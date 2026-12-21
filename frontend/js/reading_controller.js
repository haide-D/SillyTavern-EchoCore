// frontend/js/reading_controller.js
import { readingIcon, readingWave, readingButton, readingDialog, installReadingStyles } from './reading_ui.js';
import { FulltextRecording, recordingKey, scriptRecordingKey, hasBodyMarkers } from './fulltext_recording.js';
import { getReadingSettings, saveReadingSettings, extractBody, cleanBody, parseFulltext, hasReadingContent } from './reading_text.js';
import { mountReadingControls, updateReadingControls, highlightReading, clearReadingHighlight } from './reading_controls.js';
import { SoundStage } from './sound_stage.js';
import { normalizeAudioScript, parseEchoProtocol, hasStageMix } from './audio_script.js';
import {
    getDirectorSettings,
    saveDirectorSettings,
    collectKnownSpeakers,
    planMessageScript,
    saveEditedScript,
    auditionSingleSegment,
    computeMessageHash,
} from './director_client.js';
import { openDirectorDialog, installDirectorStyles, LLM_SOURCE_OPTIONS } from './director_ui.js';
import { BGM } from './bgm_player.js';
import { closeMusic } from './bgm_ui.js';
import { listen, stepFloor, bookmark } from './listening.js';
import { resolveCardScript, openCardVoices } from './card_voices.js';
import { createLiveDialogue, visibleText } from './live_dialogue.js';

export const TTS_Reading = {
    session: null,
    generation: null,
    seen: new Map(),
    restoredNodes: new WeakMap(),
    _pendingRestore: new Map(),
    _dirtyRecordings: new Set(),
    _restoreTimer: null,
    _mountTimer: null,

    context() { return window.SillyTavern?.getContext?.(); },
    notify(message) { window.TTS_Utils?.showNotification?.(message, 'warning'); },

    listen(id) { return listen(this, id); },
    stepFloor(direction) { return stepFloor(this, direction); },
    resumeBook(anchor) {
        const saved = bookmark(this.context());
        if (saved) return listen(this, saved.id, saved, anchor);
        this.notify('当前聊天没有收听进度。');
    },
    refreshRecordings() {
        this.stop();
        this._restoreVersion = (this._restoreVersion || 0) + 1;
        this._pendingRestore.clear();
        this.restoredNodes = new WeakMap();
        this.mount();
    },
    voices() {
        const session = this.session;
        if (session && !session.paused) this.togglePause();
        return openCardVoices(this.context(), {
            script: session?.cached ? undefined : session?.originalScript,
            fullScript: session?.cached ? undefined : session?.fullScript,
            index: session ? session.index - 1 : 0, snapshot: session?.snapshot,
            onChanged: () => this.refreshRecordings(),
        });
    },

    snapshot(id, allowUser = false) {
        const ctx = this.context();
        const message = ctx?.chat?.[id];
        if (!message || (!allowUser && message.is_user) || message.is_system) throw new Error('请选择一条 AI 正文消息。');
        return { id, chat: ctx.chat, chatId: ctx.getCurrentChatId?.() || ctx.chatId, message, raw: message.mes, swipe: message.swipe_id };
    },

    valid(snapshot) {
        if (!snapshot) return true;
        const ctx = this.context();
        const message = ctx?.chat?.[snapshot.id];
        return ctx?.chat === snapshot.chat && (ctx?.getCurrentChatId?.() || ctx?.chatId) === snapshot.chatId &&
            message === snapshot.message && message?.mes === snapshot.raw && message?.swipe_id === snapshot.swipe;
    },

    setStatus(text = '') {
        if (typeof document === 'undefined') return;
        updateReadingControls(this, text);
    },

    stop(keepAudio = null) {
        SoundStage.stop();
        this.preview?.abort();
        this.preview = null;
        this.generation = null;
        this.live?.cancel();
        this.live = null;
        this.book?.controller.abort();
        this.book = null;
        this.stopSession(keepAudio);
    },

    stopSession(keepAudio = null) {
        clearReadingHighlight();
        if (typeof document !== 'undefined') {
            document.querySelectorAll('.tts-fulltext-player audio').forEach(audio => {
                if (audio !== keepAudio) audio.pause();
            });
        }
        const session = this.session;
        this.session = null;
        if (session) {
            session.abort.abort();
            clearInterval(session.watch);
            session.resume?.();
            window.TTS_State?.trimAudioMemory?.();
        }
        window.TTS_Events?.stopAudio?.();
        this.setStatus();
    },

    togglePause() {
        const session = this.session;
        if (!session) return;
        session.paused = !session.paused;
        SoundStage.pause(session.paused);
        if (session.paused) window.TTS_Events?.pauseAudio?.();
        else { session.resume?.(); window.TTS_Events?.resumeAudio?.(); }
        session.progress?.();
    },

    seekSegment(index) {
        const session = this.session;
        if (!session || session.phase !== '播放' || !session.readyIndices.has(index)) return;
        SoundStage.stop();
        session.restoreStage = true;
        session.seekTo = index; session.paused = false; session.highlightOffset = 0;
        session.resume?.();
        window.TTS_Events?.stopAudio?.();
    },

    /**
     * 统一剧本播放引擎：既支持绑定聊天消息 snapshot，也支持脱离 DOM (snapshotOrNull = null) 直接播放 AudioScript。
     */
    async playAudioScript(snapshotOrNull, audioScript, label = '剧本朗读', recording = null, options = {}) {
        const snapshot = snapshotOrNull || null;
        if (snapshot && !this.valid(snapshot)) { this.notify('消息已改变，请重新打开朗读。'); return { completed: false }; }
        if (window.TTS_State?.CACHE?.settings?.enabled === false) { this.notify('请先开启 TTS。'); return { completed: false }; }

        const originalScript = normalizeAudioScript(audioScript, {
            narrator: getReadingSettings().narrator || '旁白',
            ...options,
        });
        const script = resolveCardScript(originalScript, this.context(), snapshot);
        const segments = script.segments.map(seg => ({
            ...seg,
            charName: seg.speaker,
            sourceName: seg.source_speaker || seg.speaker,
            key: seg.audio_key || undefined,
            forceRegenerate: !!seg.force_regenerate,
        }));

        if (!segments.length) {
            this.notify('当前剧本没有可朗读的片段。');
            return { completed: false, scriptId: script.script_id };
        }

        const mappings = window.TTS_State?.CACHE?.mappings || {};
        const missing = [...new Set(
            segments
                .filter(s => !s.audio_url && !s.voice_override && !mappings[s.charName])
                .map(s => s.charName || '旁白')
        )];
        if (missing.length) {
            this.notify(`请先绑定音色：${missing.join('、')}。旁白在朗读设置中选择。`);
            return { completed: false, missing };
        }

        if (options.book || options.live) this.stopSession();
        else this.stop();
        const scheduler = window.TTS_Scheduler;
        const readingSettings = getReadingSettings();
        const batch = options.batch !== undefined
            ? Boolean(options.batch)
            : (recording ? readingSettings.paragraphPlayback === false : true)
                && readingSettings.localStrategy === 'batch'
                && segments.some(segment => !segment.audio_url && scheduler.isLocalCharacter(segment.charName, segment.voice_override));

        const session = {
            abort: new AbortController(),
            paused: false,
            originalScript, fullScript: options.fullScript, cached: options.cached,
            snapshot,
            scriptId: script.script_id,
            prepared: 0,
            index: 0,
            total: segments.length,
            readyIndices: new Set(),
            seekTo: null,
            highlightOffset: 0,
            phase: batch ? '批量准备' : '准备第一段',
        };
        this.session = session;
        this.activeMessageId = snapshot ? snapshot.id : null;

        const progress = () => {
            if (this.session === session) {
                this.setStatus(`${label} · ${session.paused ? '已暂停' : session.phase}${session.index ? ` ${session.index}/${segments.length}` : ''} · 已准备 ${session.prepared}/${segments.length}`);
            }
        };
        session.progress = progress;

        const stageEnabled = options.autoStage !== false && readingSettings.soundStage !== false;
        const dispatch = (cue, i) => SoundStage.cue(cue, {
            scriptId: script.script_id, segmentId: segments[i]?.id, index: i,
        }, stageEnabled);

        const pending = new Map();
        let saving = null;
        const saveCompleteAudio = () => {
            if (!recording || !snapshot || saving || session.prepared !== segments.length || session.abort.signal.aborted) return;
            saving = Promise.all([...pending.values()]).then(async results => {
                if (results.some(result => !result.audio)) return;
                await FulltextRecording.save(recording.key, results.map(result => result.audio.audioUrl), session.abort.signal);
                if (this.valid(snapshot) && !session.abort.signal.aborted) {
                    this._dirtyRecordings.delete(recording.baseKey || recording.key);
                    this.showRecording(snapshot, recording.key);
                }
            }).catch(error => { if (!session.abort.signal.aborted) this.notify(error.message); });
        };

        const prepare = index => {
            if (index >= segments.length || pending.has(index) || session.abort.signal.aborted) return;
            const seg = segments[index];
            if (seg.audio_url) {
                pending.set(index, Promise.resolve({
                    audio: { key: seg.key || seg.id || `seg_${index}`, audioUrl: seg.audio_url },
                }).then(res => {
                    session.prepared++;
                    session.readyIndices.add(index);
                    progress();
                    queueMicrotask(saveCompleteAudio);
                    return res;
                }));
                return;
            }
            // 立即挂错误处理，预取失败也不会产生未处理的 Promise 拒绝。
            pending.set(index, scheduler.requestAudio(seg, session.abort.signal, { batch, deferRun: true }).then(audio => {
                session.prepared++;
                session.readyIndices.add(index);
                progress();
                queueMicrotask(saveCompleteAudio);
                return { audio };
            }, error => {
                return { error };
            }));
        };

        if (snapshot) {
            session.watch = setInterval(() => {
                if (!this.valid(snapshot) || window.TTS_State?.CACHE?.settings?.enabled === false) this.stop();
            }, 200);
        }

        let completed = false;
        window.EchoCore?.emit?.('script:start', {
            scriptId: script.script_id,
            source: script.source,
            total: segments.length,
            scene: script.scene,
        });

        // Protocol scene fields summarize the first cue, even if it occurs later.
        const standaloneScene = !script.stage_directives?.length && !segments.some(seg => seg.cues?.length || seg.after?.length);
        if (standaloneScene) dispatch(script.scene, 0);

        try {
            progress();
            if (batch) {
                segments.forEach((_, index) => prepare(index));
                scheduler.run();
                await Promise.all(pending.values());
            }
            for (let i = options.startIndex || 0; i < segments.length; i++) {
                if (session.abort.signal.aborted) break;
                const seg = segments[i];
                session.index = i + 1;
                session.phase = i === 0 ? '准备第一段' : '等待语音';
                progress();
                prepare(i);
                if (!batch) prepare(i + 1);
                scheduler.run();
                const { audio, error } = await pending.get(i);
                if (session.abort.signal.aborted) break;
                if (error) throw error;
                if (session.paused) await new Promise(resolve => { session.resume = resolve; });
                session.resume = null;
                if (session.abort.signal.aborted || (snapshot && !this.valid(snapshot))) break;
                if (!batch) { prepare(i + 2); scheduler.run(); }

                session.phase = '播放';
                session.speaker = seg.sourceName || seg.charName;
                options.onPosition?.(i, options.seconds || 0);
                if (snapshot && typeof document !== 'undefined') {
                    const messageNode = [...document.querySelectorAll('#chat .mes')].find(node => Number(node.getAttribute('mesid')) === snapshot.id);
                    session.highlightOffset = highlightReading(messageNode, seg.text, session.highlightOffset);
                }
                progress();

                if (session.restoreStage || (i === options.startIndex && i > 0)) {
                    if (session.restoreStage && standaloneScene) dispatch(script.scene, i);
                    session.restoreStage = false;
                    const previous = segments.slice(0, i).flatMap(s => s.cues || [s]);
                    for (const key of ['bgm', 'ambience']) {
                        const last = previous.findLast(cue => cue[key]);
                        if (last) dispatch({ ...last, bgm: null, ambience: null, sfx: null, [key]: last[key], offset_ms: 0 }, i);
                    }
                }
                if (seg.cues?.length) {
                    for (const cue of seg.cues) dispatch(cue, i);
                } else {
                    dispatch({ bgm: seg.bgm, ambience: seg.ambience, sfx: seg.sfx }, i);
                }
                if (stageEnabled && seg.offset_ms) {
                    await SoundStage.wait(seg.offset_ms, session.abort.signal);
                    if (session.abort.signal.aborted) break;
                    if (session.seekTo !== null) {
                        i = session.seekTo - 1; session.seekTo = null; continue;
                    }
                }

                window.EchoCore?.emit?.('script:segment', {
                    scriptId: script.script_id,
                    index: i,
                    total: segments.length,
                    segment: seg,
                });
                window.EchoCore?.emit?.('speech:start', {
                    key: audio.key,
                    speaker: seg.charName,
                    text: seg.text,
                    emotion: seg.emotion || 'default',
                    audioUrl: audio.audioUrl,
                    segmentId: seg.id,
                    index: i,
                });

                const ended = await window.TTS_Events.playAudio(audio.key, audio.audioUrl, {
                    signal: session.abort.signal,
                    managed: true,
                    mix: stageEnabled ? seg : undefined,
                    seconds: options.seconds,
                    onTime: options.cached ? time => options.onPosition?.(i, time) : undefined,
                    rate: options.book ? Number(readingSettings.listenRate) || 1 : 1,
                });

                window.EchoCore?.emit?.('speech:end', {
                    key: audio.key,
                    speaker: seg.charName,
                    text: seg.text,
                    emotion: seg.emotion || 'default',
                    completed: Boolean(ended),
                    segmentId: seg.id,
                    index: i,
                });

                if (session.seekTo !== null && !session.abort.signal.aborted) {
                    i = session.seekTo - 1; session.seekTo = null; continue;
                }
                if (!ended && !session.abort.signal.aborted) {
                    throw new Error('播放未能完成。若浏览器拦截自动播放，请点击“连续读”后重试。');
                }
                if (seg.pause_ms > 0 && i < segments.length - 1 && !session.abort.signal.aborted) {
                    await SoundStage.wait(seg.pause_ms, session.abort.signal);
                    if (session.seekTo !== null) {
                        i = session.seekTo - 1; session.seekTo = null; continue;
                    }
                }
                if (i === segments.length - 1 && ended && !session.abort.signal.aborted) {
                    for (const cue of seg.after || []) dispatch(cue, i);
                    completed = true;
                }
            }
        } catch (error) {
            if (!session.abort.signal.aborted) this.notify(error.message);
        } finally {
            if (completed && saving && !session.abort.signal.aborted) {
                session.phase = '保存完整音频';
                progress();
                await saving;
            }
            window.EchoCore?.emit?.('script:end', {
                scriptId: script.script_id,
                completed,
                total: segments.length,
            });
            if (this.session === session) {
                if (!completed) SoundStage.stop();
                else if (!options.live && !options.book) SoundStage.finish();
                this.stopSession();
                if (completed) this.setStatus(`${label} · 播放完毕 ${segments.length}/${segments.length}`);
            }
        }
        return { completed, scriptId: script.script_id, total: segments.length };
    },

    async start(snapshot, segments, label, recording = null) {
        if (!this.valid(snapshot)) { this.notify('消息已改变，请重新打开朗读。'); return; }
        if (window.TTS_State.CACHE.settings.enabled === false) { this.notify('请先开启 TTS。'); return; }
        if (!segments.length) { this.notify('当前消息没有可连续朗读的语音气泡。'); return; }
        return this.playAudioScript(snapshot, segments, label, recording);
    },

    dialogueSegments(id) {
        window.TTS_Parser.scan();
        const message = [...document.querySelectorAll('#chat .mes')].find(node => Number(node.getAttribute('mesid')) === id);
        if (!message) return [];
        const buttons = [];
        const collect = root => {
            for (const node of root.querySelectorAll('.voice-bubble, iframe')) {
                if (node.matches('iframe')) {
                    if (!window.TTS_State.CACHE.settings.iframe_mode) continue;
                    try { if (node.contentDocument) collect(node.contentDocument); } catch { /* 跨域 iframe 无法读取 */ }
                } else buttons.push(node);
            }
        };
        collect(message);
        return buttons.map(node => ({
            charName: node.getAttribute('data-voice-name'),
            text: node.getAttribute('data-text'),
            emotion: node.getAttribute('data-voice-emotion') || 'default',
        })).filter(segment => hasReadingContent(segment.text));
    },

    readDialogue(id, { automatic = false } = {}) {
        try {
            const snapshot = this.snapshot(id);
            if (hasStageMix(snapshot.raw)) {
                const settings = getReadingSettings();
                const script = parseEchoProtocol(visibleText(snapshot.raw, settings.excludeTags), {
                    readingSettings: settings, mappings: window.TTS_State.CACHE.mappings,
                    narrator: settings.narrator, includeNarration: false,
                });
                if (script.segments.length) return this.playAudioScript(snapshot, script, '连续读');
            }
            const segments = this.dialogueSegments(id);
            if (automatic && !segments.length) return;
            return this.start(snapshot, segments, '连续读');
        } catch (error) { this.notify(error.message); }
    },

    scheduleAutoRead(generation) {
        setTimeout(() => {
            if (this.generation !== generation || !generation.ended || !generation.ids.size) return;
            this.generation = null;
            const settings = getReadingSettings();
            if (!settings.autoDialogue && !settings.liveDialogue) return;
            const id = [...generation.ids].at(-1);
            try {
                const snapshot = this.snapshot(id);
                const handled = generation.live?.finish(snapshot.raw);
                if (generation.live) {
                    generation.live.idle().then(() => {
                        if (this.live === generation.live) {
                            SoundStage.finish();
                            this.live = null;
                            this.setStatus();
                        }
                    });
                }
                if (handled) return;
                if (this.seen.get(id) === snapshot.raw) return;
                this.seen.set(id, snapshot.raw);
                this.readDialogue(id, { automatic: true });
            } catch (error) { this.notify(error.message); }
        }, 0);
    },

    dialog(title) { return readingDialog(title); },

    clearRecording(snapshot, key = null) {
        if (key) this._dirtyRecordings.add(key);
        if (this.session?.snapshot?.message === snapshot?.message && snapshot) this.stop();
        if (!snapshot || typeof document === 'undefined' || typeof $ !== 'function') return;
        const node = [...document.querySelectorAll('#chat .mes')].find(item => Number(item.getAttribute('mesid')) === snapshot.id);
        if (!node) return;
        const $players = $(node).find('.tts-fulltext-player');
        if ($players.length) {
            $players.find('audio').each((_, audio) => audio.pause());
            $players.remove();
            this.setStatus();
        }
    },

    async openDirectorDrawer(id, options = {}) {
        if (window.TTS_State?.CACHE?.settings?.enabled === false) { this.notify('请先开启 TTS。'); return null; }
        try {
            const snapshot = options.snapshot || this.snapshot(id);
            const ctx = this.context();
            const recKey = options.recordingKey || await recordingKey(snapshot, ctx);
            const messageHash = options.messageHash || await computeMessageHash(snapshot.raw, snapshot);

            let script = options.script || null;
            if (!script) {
                this.setStatus('AI 自动导演 · 正在编排剧本…');
                try {
                    script = await planMessageScript(snapshot, {
                        forceReanalyze: Boolean(options.forceReanalyze || options.regenerate),
                        llmSource: options.llmSource,
                        context: ctx,
                    });
                } finally {
                    this.setStatus();
                }
            }
            if (!this.valid(snapshot)) return null;

            const { knownSpeakers, speakerEmotions } = collectKnownSpeakers(ctx);
            const playWithScript = async (targetScript, { dirty = false } = {}) => {
                let scriptToPlay = targetScript;
                let canSave = !targetScript.fallback;
                if (dirty) {
                    try {
                        scriptToPlay = await saveEditedScript(messageHash, targetScript);
                        this.clearRecording(snapshot, recKey);
                        canSave = true;
                    } catch (err) {
                        canSave = false;
                        this.notify(`剧本暂未保存到后端（${err?.message || err}），仍将按当前修订播放。`);
                    }
                }
                const prepared = {
                    ...scriptToPlay,
                    segments: (scriptToPlay.segments || []).map(seg => {
                        if (!options.regenerate) return { ...seg };
                        const nonce = `${Date.now()}-${Math.random()}`;
                        return {
                            ...seg,
                            audio_url: null,
                            audio_key: `director-regenerate:${nonce}:${seg.id || seg.index}:${seg.speaker}:${seg.emotion}`,
                            force_regenerate: true,
                        };
                    }),
                };
                const key = await scriptRecordingKey(recKey, scriptToPlay);
                return this.playAudioScript(snapshot, prepared, 'AI 导演朗读', canSave ? { key, baseKey: recKey } : null);
            };

            const dialogHandle = openDirectorDialog({
                script,
                knownSpeakers,
                speakerEmotions,
                title: options.regenerate ? 'AI 导演剧本 · 重新生成与纠错' : 'AI 导演剧本 · 单句纠错与试听',
                onReanalyze: async (llmSource) => {
                    const next = await planMessageScript(snapshot, {
                        forceAI: true, forceReanalyze: true,
                        llmSource,
                        context: ctx,
                    });
                    if (!next.fallback) this.clearRecording(snapshot, recKey);
                    return next;
                },
                onSave: async (editedScript) => {
                    const saved = await saveEditedScript(messageHash, editedScript);
                    this.clearRecording(snapshot, recKey);
                    return saved;
                },
                onAudition: async (segment, signal) => {
                    const [voice] = resolveCardScript({ segments: [segment] }, ctx, snapshot).segments;
                    return auditionSingleSegment(voice, signal, { forceRegenerate: true });
                },
                onPlay: playWithScript,
            });

            return {
                script,
                messageHash,
                recordingKey: recKey,
                dialog: dialogHandle,
                play: () => playWithScript(script, { dirty: false }),
            };
        } catch (error) {
            this.notify(error.message);
            return null;
        }
    },

    async previewFulltext(id, regenerate = false, options = {}) {
        if (window.TTS_State?.CACHE?.settings?.enabled === false) { this.notify('请先开启 TTS。'); return null; }
        this.stop();
        const request = this.preview = new AbortController();
        try {
            const snapshot = this.snapshot(id);
            const current = () => !request.signal.aborted && this.valid(snapshot);
            const ctx = this.context();
            const key = await recordingKey(snapshot, ctx);
            if (!current()) return null;

            const settings = getReadingSettings();
            const raw = String(snapshot.raw || '');
            const hasStrictMarkers = hasBodyMarkers(raw, settings);
            const messageHash = hasStrictMarkers ? null : await computeMessageHash(raw, snapshot);
            if (!current()) return null;
            const resolved = {};
            if ((settings.soundStage === false || !hasStageMix(raw)) && !regenerate && !this._dirtyRecordings.has(key) && window.TTS_API?._url) {
                let hasSavedRecording = false;
                try {
                    hasSavedRecording = (await FulltextRecording.batchExists([key], messageHash ? { [key]: messageHash } : {}, resolved))[key];
                } catch {
                    hasSavedRecording = false;
                }
                if (!current()) return null;
                if (hasSavedRecording) {
                    this.showRecording(snapshot, resolved[key] || key, true);
                    return { restored: true, key: resolved[key] || key };
                }
            }

            // 1. 优先尝试既有 <tts-body> 严格规则提取
            if (hasStrictMarkers) {
                const body = extractBody(raw, settings);
                const staged = hasStageMix(body) ? parseEchoProtocol(visibleText(body, settings.excludeTags), {
                    readingSettings: settings, mappings: window.TTS_State.CACHE.mappings, narrator: settings.narrator,
                }) : null;
                const segments = staged?.segments || parseFulltext(cleanBody(body, settings), settings.narrator, window.TTS_State.CACHE.mappings, settings);
                const play = () => {
                    if (regenerate) {
                        const nonce = `${Date.now()}-${Math.random()}`;
                        segments.forEach(segment => { segment.key = `fulltext-regenerate:${nonce}:${JSON.stringify(segment)}`; segment.forceRegenerate = true; });
                    }
                    if (staged) return this.playAudioScript(snapshot, staged, '声音演出', options.stageOnly ? null : { key });
                    return this.start(snapshot, segments, '全文朗读', { key });
                };
                if (options.autoplay) return play();
                const $dialog = this.dialog(regenerate ? '重新生成全文 · 提取预览' : '全文朗读 · 提取预览');
                if (regenerate) $('<p class="tts-r-note">').text('将重新合成所有片段，云端可能产生费用；成功保存后替换旧成品。').appendTo($dialog.find('.tts-r-body'));
                $('<p class="tts-r-note">').text('人物与旁白依次呈现。确认内容后，点一次即可开始朗读。').appendTo($dialog.find('.tts-r-body'));
                const $list = $('<ol class="tts-r-preview">').appendTo($dialog.find('.tts-r-body'));
                for (const segment of segments) {
                    $('<li>')
                        .text(`${segment.sourceName || segment.source_speaker}${segment.fallback ? '（未绑定，使用旁白音色）' : ''}：${segment.text}`).appendTo($list);
                }
                readingButton('play', regenerate ? '确认重新生成' : '开始全文朗读').addClass('tts-r-primary').on('click', () => {
                    $dialog[0].close();
                    play();
                }).appendTo($dialog.find('.tts-r-footer'));
                return { mode: 'rule', segments, key };
            }

            this.setStatus('正在准备剧本…');
            let script;
            try {
                script = await planMessageScript(snapshot, {
                    forceReanalyze: regenerate,
                    context: ctx,
                    signal: request.signal,
                });
            } finally {
                if (current()) this.setStatus();
            }
            if (!current()) return null;

            if (!script.segments.length) { this.notify('没有可朗读的正文。'); return null; }
            if (options.autoplay) {
                const recording = script.fallback || options.stageOnly ? null : { key: await scriptRecordingKey(key, script), baseKey: key };
                if (!current()) return null;
                return this.playAudioScript(snapshot, script, 'AI 导演朗读', recording);
            }
            return this.openDirectorDrawer(id, {
                snapshot,
                script,
                messageHash,
                recordingKey: key,
                regenerate,
            });
        } catch (error) {
            if (!request.signal.aborted) this.notify(error.message);
            return null;
        } finally {
            if (this.preview === request) this.preview = null;
        }
    },

    showRecording(snapshot, key, autoplay = false) {
        if (key) this._dirtyRecordings.delete(key);
        if (!this.valid(snapshot)) return;
        const node = [...document.querySelectorAll('#chat .mes')].find(node => Number(node.getAttribute('mesid')) === snapshot.id);
        if (!node) return;
        $(node).find('.tts-fulltext-player audio').each((_, audio) => audio.pause());
        $(node).find('.tts-fulltext-player').remove();
        const $player = $('<div class="tts-fulltext-player" hidden>').data('snapshot', snapshot);
        const $audio = $('<audio preload="metadata">').attr({ src: FulltextRecording.url(key), 'aria-label': '全文朗读完整音频' }).appendTo($player);
        $audio.on('error', () => this.notify('完整音频暂时不可读取，请检查后端连接。'));
        $audio.on('pause ended timeupdate loadedmetadata', () => this.setStatus());
        $audio.on('play', () => {
            if (!this.valid(snapshot)) { $audio[0].pause(); $player.remove(); return; }
            this.stop($audio[0]);
        });
        $(node).find('.tts-reading-bar').after($player);
        this.setStatus();
        if (autoplay) $audio[0].play().catch(() => this.notify('完整音频已恢复，请点击播放'));
    },

    pruneInvalidRecordings() {
        if (typeof $ !== 'function') return;
        let removed = false;
        $('.tts-fulltext-player').each((_, node) => {
            if (!this.valid($(node).data('snapshot'))) {
                $(node).find('audio').each((_, audio) => audio.pause());
                $(node).remove();
                removed = true;
            }
        });
        if (removed) this.setStatus();
    },

    enqueueRestore(id, node) {
        if (!window.TTS_API?._url) return;
        try {
            const snapshot = this.snapshot(id);
            this._pendingRestore.set(node, { snapshot, node });
            if (this._restoreTimer) clearTimeout(this._restoreTimer);
            this._restoreTimer = setTimeout(() => {
                this._restoreTimer = null;
                void this.flushRestoreQueue();
            }, 50);
        } catch { /* 非 AI 正文消息忽略 */ }
    },

    async flushRestoreQueue() {
        if (!window.TTS_API?._url || !this._pendingRestore.size) return;
        const version = this._restoreVersion;
        const batch = [...this._pendingRestore.values()];
        this._pendingRestore.clear();
        try {
            const ctx = this.context();
            const resolved = await Promise.all(batch.map(async item => {
                if (!item.node.isConnected || !this.valid(item.snapshot)) return null;
                const key = await recordingKey(item.snapshot, ctx);
                const raw = item.snapshot.raw;
                return { ...item, key, scriptId: hasBodyMarkers(raw) ? null : await computeMessageHash(raw, item.snapshot) };
            }));
            const validItems = resolved.filter(Boolean);
            if (!validItems.length) return;
            const keys = {};
            const scripts = Object.fromEntries(validItems.map(item => [item.key, item.scriptId]));
            const existsMap = await FulltextRecording.batchExists(validItems.map(item => item.key), scripts, keys);
            if (version !== this._restoreVersion) return;
            for (const item of validItems) {
                if (existsMap[item.key] && !this._dirtyRecordings.has(item.key) && item.node.isConnected && this.valid(item.snapshot)) {
                    this.showRecording(item.snapshot, keys[item.key] || item.key);
                }
            }
        } catch { /* 后端离线不阻塞普通气泡与设置；点击全文时明确提示。 */ }
    },

    async restoreRecording(id, node) {
        this.enqueueRestore(id, node);
    },

    openSettings() {
        const settings = getReadingSettings();
        const directorSettings = getDirectorSettings();
        const $dialog = this.dialog('朗读设置');
        const $body = $dialog.find('.tts-r-body');
        const section = (icon, title) => {
            const $section = $('<section class="tts-r-section">').appendTo($body);
            $('<h4 class="tts-r-section-title">').append(readingIcon(icon), $('<span>').text(title)).appendTo($section);
            return $section;
        };
        const copy = (title, description) => $('<span class="tts-r-copy">').append($('<strong>').text(title), $('<small>').text(description));
        const toggle = ($parent, icon, title, description, checked) => {
            const $input = $('<input type="checkbox">').prop('checked', checked);
            $('<label class="tts-r-toggle">').append(readingIcon(icon), copy(title, description), $input).appendTo($parent);
            return $input;
        };
        const field = ($parent, label, $input) => {
            $('<label class="tts-r-field">').append($('<span>').text(label), $input).appendTo($parent);
            return $input;
        };
        const $director = section('book', 'AI 自动导演');
        const directorEnabled = toggle(
            $director,
            'bolt',
            '开启 AI 自动导演（免标签朗读）',
            '无 <tts-body> 标签的普通历史消息，也能自动分句并分配旁白、角色与情绪。',
            directorSettings.enabled
        );
        const $directorSourceSelect = $('<select aria-label="AI 导演 LLM 来源">');
        for (const opt of LLM_SOURCE_OPTIONS) {
            $('<option>').val(opt.value).text(opt.label).appendTo($directorSourceSelect);
        }
        $directorSourceSelect.val(directorSettings.llmSource);
        const directorSource = field($director, 'LLM 来源', $directorSourceSelect);
        $('<p class="tts-r-note">').text('「自动」模式优先调用后端独立 LLM；若后端未配置，则自动借用酒馆当前主连接分析并缓存剧本。').appendTo($director);
        const $modes = section('play', '朗读方式');
        const auto = toggle($modes, 'play', '自动连播对白', '新回复完成后，自动播放已有对白气泡。', settings.autoDialogue);
        const live = toggle($modes, 'bolt', '即时跟读（实验）', '普通单人回复中，完整的 echo-say 对白提前播放。其他对白等回复结束。', settings.liveDialogue);
        const stage = toggle($modes, 'music', '沉浸式声音导演', '按剧本播放本机曲库的音乐、环境音和音效，启用对白声像。素材按文件名匹配。', settings.soundStage !== false);
        const only = toggle($modes, 'voice', '听剧时只听对白', '跳过旁白和没有对白的楼层。', settings.listenDialogue);
        const user = toggle($modes, 'book', '听剧时读我的消息', '默认跳过自己的发言。', settings.listenUser);
        const rate = field($modes, '听剧倍速', $('<select>').append([0.8, 1, 1.2, 1.5, 2].map(n => $('<option>').val(n).text(n + '×'))).val(settings.listenRate || 1));
        const errors = toggle($modes, 'voice', '显示朗读失败提示', '语音生成失败时，在页面顶部显示原因。', settings.showReadingErrors);
        const template = toggle($modes, 'book', '全文朗读模板', '让后续回复包含可提取的人物对白与旁白。', settings.fulltextTemplate);
        const paragraphs = toggle($modes, 'bolt', '段落接力播放', '首段就绪立即播放，同时准备后两段；每段都是完整音频。', settings.paragraphPlayback);
        const emotional = toggle($modes, 'voice', '启用有感情的旁白', '全文模板为旁白添加情绪；未标注时使用默认语气。', settings.enableEmotionalNarration);
        const $voices = section('voice', '旁白声音');
        const narrator = field($voices, '使用已绑定的音色', $('<select>').append($('<option value="">').text('选择旁白音色')));
        for (const name of Object.keys(window.TTS_State.CACHE.mappings)) {
            if (window.TTS_State.CACHE.mappings[name]) narrator.append($('<option>').val(name).text(name));
        }
        narrator.val(settings.narrator);
        $('<p class="tts-r-note">').text('人物沿用各自音色；未绑定的人物使用旁白声音。').appendTo($voices);
        const $generation = section('layers', '播放准备');
        $('<p class="tts-r-note tts-r-cloud">').append(readingIcon('cloud'), $('<span>').text('云端自动边生成边播，最多同时准备 2 段。')).appendTo($generation);
        const $options = $('<div class="tts-r-options" role="radiogroup" aria-label="本地模型朗读方式">').appendTo($generation);
        for (const [value, icon, title, description] of [
            ['eager', 'bolt', '尽快开播', '本地按正文生成，边播边准备。'],
            ['batch', 'layers', '批量准备', '本地按模型生成，备齐再播放。'],
        ]) {
            $('<label class="tts-r-option">').append(
                $('<input type="radio" name="tts-r-strategy">').val(value).prop('checked', settings.localStrategy === value),
                readingIcon(icon), copy(title, description)).appendTo($options);
        }
        $('<p class="tts-r-note">').text('开启段落接力后，全文优先尽快开播；关闭后按此策略准备本地音频。').appendTo($generation);
        const $advanced = $('<details>').append($('<summary>').append(readingIcon('chevron'), $('<span>').text('高级 · 正文提取规则'))).appendTo($body);
        const start = field($advanced, '正文开始标记', $('<input type="text">').val(settings.startMarker));
        const end = field($advanced, '正文结束标记', $('<input type="text">').val(settings.endMarker));
        const exclude = field($advanced, '额外排除标签 · 逗号分隔', $('<input type="text">').val(settings.excludeTags));
        $('<p class="tts-r-note">').text('完整标记内的正文按模板提取。普通无标记消息默认由旁白朗读，开启导演后可自动分角。').appendTo($advanced);
        const $footer = $dialog.find('.tts-r-footer');
        $('<small>').text('设置保存在当前浏览器').appendTo($footer);
        readingButton('check', '保存设置').addClass('tts-r-primary').on('click', () => {
            try {
                const next = { ...settings, showReadingErrors: errors.prop('checked'), paragraphPlayback: paragraphs.prop('checked'), enableEmotionalNarration: emotional.prop('checked'), autoDialogue: auto.prop('checked'), fulltextTemplate: template.prop('checked'), narrator: narrator.val() || '', localStrategy: $options.find('input:checked').val(),
                    startMarker: start.val().trim(), endMarker: end.val().trim(), excludeTags: exclude.val().trim() };
                saveReadingSettings({ ...next, soundStage: stage.prop('checked'), listenRate: Number(rate.val()), liveDialogue: live.prop('checked'),
                    listenDialogue: only.prop('checked'), listenUser: user.prop('checked') });
                saveDirectorSettings({
                    enabled: directorEnabled.prop('checked'),
                    llmSource: directorSource.val() || 'auto',
                });
                if (['narrator', 'startMarker', 'endMarker', 'excludeTags', 'enableEmotionalNarration'].some(k => settings[k] !== next[k])) {
                    this.refreshRecordings();
                } else {
                    this.stop();
                }
                window.TTS_PromptInjector.refreshAndInject();
                $dialog[0].close();
            } catch (error) { this.notify(error.message); }
        }).appendTo($footer);
    },

    mount(nodes = null) {
        const ctx = this.context();
        if (!nodes) {
            BGM.setContext(this.context());
            this.pruneInvalidRecordings();
        }
        if (typeof document === 'undefined') return;
        for (const node of nodes || document.querySelectorAll('#chat .mes')) {
            const messageId = Number(node.getAttribute('mesid'));
            const currentMessage = ctx?.chat?.[messageId];
            const signature = JSON.stringify([ctx?.getCurrentChatId?.() || ctx?.chatId, messageId, currentMessage?.mes, currentMessage?.swipe_id]);
            if (currentMessage && !currentMessage.is_user && !currentMessage.is_system && this.restoredNodes.get(node) !== signature) {
                this.restoredNodes.set(node, signature);
                if (typeof $ === 'function') {
                    $(node).find('.tts-fulltext-player audio').each((_, audio) => audio.pause());
                    $(node).find('.tts-fulltext-player').remove();
                }
                this.enqueueRestore(messageId, node);
            }
            if (node.querySelector('.tts-reading-bar')) continue;
            if (!currentMessage || currentMessage.is_user || currentMessage.is_system) continue;
            mountReadingControls(node, this);
        }
    },

    scheduleMount(delay = 50) {
        if (this._mountTimer) clearTimeout(this._mountTimer);
        this._mountTimer = setTimeout(() => {
            this._mountTimer = null;
            this.mount();
        }, delay);
    },

    init(eventSource, eventTypes) {
        installReadingStyles();
        installDirectorStyles();
        window.addEventListener?.('pagehide', () => this.stop());
        BGM.setContext(this.context());
        void BGM.init();
        document.addEventListener('pointerdown', event => {
            document.querySelectorAll('.tts-reading-more[open]').forEach(menu => {
                if (!menu.contains(event.target)) menu.open = false;
            });
        });
        const on = (name, handler) => { if (eventTypes[name]) eventSource.on(eventTypes[name], handler); };
        for (const name of ['CHAT_CHANGED', 'MESSAGE_SWIPED', 'MESSAGE_UPDATED', 'MESSAGE_EDITED', 'MESSAGE_DELETED', 'GENERATION_STOPPED']) {
            on(name, () => {
                this.stop();
                this.pruneInvalidRecordings();
                if (name === 'CHAT_CHANGED') {
                    this.seen.clear();
                    this._dirtyRecordings.clear();
                    this._pendingRestore.clear();
                    closeMusic();
                    BGM.setContext(this.context());
                }
                this.scheduleMount(50);
            });
        }
        on('GENERATION_STARTED', (type, options, dryRun) => {
            if (dryRun || type === 'quiet') return;
            this.stop();
            this.generation = { ids: new Set() };
            const settings = getReadingSettings();
            if (settings.liveDialogue && (!type || type === 'normal') && !this.context()?.groupId) {
                const live = createLiveDialogue({
                    readingSettings: settings, mappings: window.TTS_State?.CACHE?.mappings || {},
                    play: (script, signal) => {
                        if (signal?.aborted || this.live !== live) return { completed: false };
                        return this.playAudioScript(null, script, '即时跟读', null, { live: true, batch: false });
                    },
                    onAbort: reason => {
                        if (this.live !== live) return;
                        SoundStage.stop();
                        this.stopSession();
                        if (reason === 'rewrite') this.notify('回复已改写，即时跟读已停止。');
                    },
                });
                this.live = this.generation.live = live;
            }
        });
        on('STREAM_TOKEN_RECEIVED', text => this.generation?.live?.push(text));
        on('CHARACTER_MESSAGE_RENDERED', (id) => {
            const node = document.querySelector('#chat .mes[mesid="' + Number(id) + '"]');
            if (node) this.mount([node]);
            this.generation?.ids.add(Number(id));
            if (this.generation?.ended) this.scheduleAutoRead(this.generation);
        });
        on('GENERATION_ENDED', () => {
            const generation = this.generation;
            if (!generation) return;
            // 宿主流式生成可能先结束、后异步发出最终渲染事件；两者齐备后才读。
            generation.ended = true;
            this.scheduleAutoRead(generation);
        });
        // 手机外壳会阻止冒泡，在捕获阶段处理动态插入的设置入口。
        document.addEventListener('click', (event) => {
            if (event.target instanceof Element && event.target.closest('#tts-open-reading-settings')) {
                this.openSettings();
            }
        }, { capture: true });
        this.mount();
    },
};
