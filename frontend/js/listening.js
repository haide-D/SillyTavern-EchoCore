import { getReadingSettings, parseFulltext, extractBody, cleanBody, hasReadingContent } from './reading_text.js';
import { SoundStage } from './sound_stage.js';
import { visibleText } from './live_dialogue.js';
import { normalizeAudioScript, hasStageMix, parseEchoProtocol } from './audio_script.js';
import { planMessageScript, computeMessageHash } from './director_client.js';
import { FulltextRecording, recordingKey, scriptRecordingKey, hasBodyMarkers } from './fulltext_recording.js';

function storageKey(ctx) {
    const chat = ctx?.getCurrentChatId?.() || ctx?.chatId;
    return chat && 'echo:listen:' + JSON.stringify([ctx.groupId, ctx.characters?.[ctx.characterId]?.avatar ?? ctx.characterId, chat]);
}

export function bookmark(ctx) {
    try {
        const key = storageKey(ctx);
        const value = key && JSON.parse(localStorage.getItem(key));
        if (Number.isInteger(value?.id) && value.id >= 0) return value;
    } catch { /* Storage may be disabled. */ }
    return null;
}

function persist(key, value) {
    if (!key) return;
    try {
        if (value) localStorage.setItem(key, JSON.stringify(value));
        else localStorage.removeItem(key);
    } catch { /* Continue playback without a bookmark. */ }
}

function eligible(message, settings) {
    return message && !message.is_system && (!message.is_user || settings.listenUser)
        && typeof message.mes === 'string' && hasReadingContent(message.mes);
}

// Probe only the cache for the next floor. Never pre-generate the rest of a chat.
async function lookup(snapshot, ctx, settings, reader) {
    const strict = hasBodyMarkers(snapshot.raw, settings);
    const key = await recordingKey(snapshot, ctx);
    const resolved = {};
    if ((settings.soundStage === false || !hasStageMix(snapshot.raw)) && !settings.listenDialogue && !reader._dirtyRecordings.has(key) && window.TTS_API?._url) {
        try {
            const scripts = strict ? {} : { [key]: await computeMessageHash(snapshot.raw, snapshot) };
            if ((await FulltextRecording.batchExists([key], scripts, resolved))[key]) {
                return { key: resolved[key] || key, cached: true };
            }
        } catch { /* A cache miss or offline lookup can still use the scheduler. */ }
    }
    return { key, strict };
}

async function floorScript(snapshot, ctx, settings, probe, signal) {
    if (probe.cached) return { segments: [{ text: '完整录音', audio_url: FulltextRecording.url(probe.key) }] };
    if (probe.strict) {
        const raw = extractBody(snapshot.raw, settings);
        if (hasStageMix(raw)) return parseEchoProtocol(visibleText(raw, settings.excludeTags), {
            readingSettings: settings, narrator: settings.narrator, mappings: window.TTS_State.CACHE.mappings,
            includeNarration: !settings.listenDialogue,
        });
        const body = cleanBody(raw, settings);
        return normalizeAudioScript(parseFulltext(body, settings.narrator, window.TTS_State.CACHE.mappings, settings), settings);
    }
    return planMessageScript(snapshot, { context: ctx, signal, ...(snapshot.message.is_user ? { llmSource: 'rule_only' } : {}) });
}

export function stepFloor(reader, direction) {
    const run = reader.book;
    if (!run) return;
    const ctx = reader.context();
    const settings = getReadingSettings();
    for (let i = run.id + direction; i >= 0 && i < ctx.chat.length; i += direction) {
        if (eligible(ctx.chat[i], settings)) return listen(reader, i, null, run.anchor, direction);
    }
    reader.notify(direction > 0 ? '已经是最后一楼。' : '已经是第一楼。');
}

export async function listen(reader, start, saved = null, anchor = start, direction = 1) {
    const ctx = reader.context();
    const settings = getReadingSettings();
    if (!ctx?.chat?.[start]) return reader.notify('找不到这条消息，请重新选择起点。');
    if (window.TTS_State?.CACHE?.settings?.enabled === false) return reader.notify('请先开启 TTS。');
    reader.stop();
    const key = storageKey(ctx);
    const run = { id: start, anchor, total: ctx.chat.length, phase: '准备中', controller: new AbortController() };
    reader.book = run;
    const current = () => reader.book === run;
    let next = null;
    try {
        for (let id = start; id >= 0 && id < run.total && current(); id += direction) {
            if (!eligible(ctx.chat[id], settings)) continue;
            run.id = id;
            run.phase = '准备中';
            reader.setStatus();
            const snapshot = reader.snapshot(id, settings.listenUser);
            const valid = () => current() && reader.valid(snapshot);
            const cached = next?.id === id && reader.valid(next.snapshot) ? await next.promise : null;
            const probe = cached || await lookup(snapshot, ctx, settings, reader);
            if (!valid()) return;
            const fullScript = await floorScript(snapshot, ctx, settings, probe, run.controller.signal);
            if (!valid()) return;
            const segments = [];
            let pending = [];
            for (const seg of fullScript.segments) {
                if (settings.listenDialogue && seg.type !== 'dialogue') {
                    if (seg.cues) pending.push(...seg.cues);
                    continue;
                }
                if (pending.length) {
                    segments.push({ ...seg, cues: pending.concat(seg.cues || [{ sfx: seg.sfx, bgm: seg.bgm, ambience: seg.ambience }]) });
                    pending = [];
                } else segments.push(seg);
            }
            if (!segments.length) continue;
            // 找到上一条实际可播的消息后恢复正序，过滤掉的旁白不能把游标推回原楼。
            direction = 1;
            const revision = await scriptRecordingKey(probe.key, fullScript);
            if (!valid()) return;
            const mode = [!!settings.listenDialogue, !!settings.listenUser, !!probe.cached].join('/');
            const resume = saved?.id === id && saved.revision === revision && saved.mode === mode;
            if (saved?.id === id && !resume) reader.notify('消息、音色或模式已变化，从该楼开头重听。');
            const index = resume && Number.isInteger(saved.index) && segments[saved.index] ? saved.index : 0;
            const seconds = resume && probe.cached && Number.isFinite(saved.seconds) ? Math.max(0, saved.seconds) : 0;
            const position = { id, revision, mode, index, seconds };
            persist(key, position);
            next = null;
            for (let i = id + 1; i < run.total; i++) {
                if (!eligible(ctx.chat[i], settings)) continue;
                const future = reader.snapshot(i, settings.listenUser);
                next = { id: i, snapshot: future, promise: lookup(future, ctx, settings, reader).catch(() => null) };
                break;
            }
            run.phase = probe.cached ? '完整录音' : '正在收听';
            const result = await reader.playAudioScript(snapshot, { ...fullScript, segments }, '连续听剧', null, {
                book: run, fullScript, batch: false, startIndex: index, cached: probe.cached,
                seconds: position.seconds,
                onPosition(i, seconds = 0) {
                    if (!valid()) return;
                    position.index = i;
                    position.seconds = seconds;
                    persist(key, position);
                },
            });
            if (!valid()) return;
            if (!result.completed) throw new Error('本楼播放未完成，可重试或跳到下一楼。');
        }
        if (current() && direction < 0) reader.notify('没有更早的可播放内容。');
        else if (current()) persist(key, null);
    } catch (error) {
        if (current()) {
            run.failed = true;
            run.phase = '播放中断';
            reader.notify(error.message);
        }
    } finally {
        if (current()) {
            SoundStage.finish();
            if (!run.failed) reader.book = null;
            reader.setStatus();
        }
    }
}
