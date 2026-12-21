// frontend/js/director_client.js
// EchoCore 4.0 AI 自动导演前端客户端：双源 LLM 编排（后端 LLM / 酒馆主连接）、
// 确定性原文锁定、SQLite 剧本读写与单句局部重配试听。

import { sha256Hex } from './sha256.js';
import { visibleText } from './live_dialogue.js';
import { normalizeAudioScript, parseEchoProtocol } from './audio_script.js';
import { getReadingSettings, hasReadingContent, splitReadingParagraphs } from './reading_text.js';

export const DIRECTOR_STORAGE_KEY = 'echocore_director_settings';
export const DIRECTOR_LLM_SOURCES = Object.freeze(['auto', 'backend', 'sillytavern', 'rule_only']);
export const DIRECTOR_DEFAULTS = Object.freeze({
    enabled: true,
    llmSource: 'auto',
});

export const COMMON_EMOTIONS = Object.freeze([
    'default',
    'happy',
    'sad',
    'angry',
    'fear',
    'whisper',
    'excited',
    'surprise',
]);

const DEFAULT_NARRATOR = '旁白';
function getWindow() {
    return typeof globalThis !== 'undefined' && globalThis.window ? globalThis.window : globalThis;
}

function getStorage() {
    try {
        return typeof globalThis !== 'undefined' ? globalThis.localStorage : null;
    } catch {
        return null;
    }
}

function getSTContext(explicitContext) {
    if (explicitContext) return explicitContext;
    try {
        return getWindow()?.SillyTavern?.getContext?.() || null;
    } catch {
        return null;
    }
}

function hasBackendApi() {
    const api = getWindow()?.TTS_API;
    return Boolean(api && typeof api._url === 'function' && typeof fetch === 'function');
}

function backendHeaders(extra = {}) {
    const api = getWindow()?.TTS_API;
    if (api && typeof api._headers === 'function') {
        return api._headers(extra);
    }
    return { ...extra };
}

function backendUrl(path) {
    const api = getWindow()?.TTS_API;
    return api._url(path);
}

function normalizeLlmSource(raw) {
    const val = String(raw || '').trim();
    return DIRECTOR_LLM_SOURCES.includes(val) ? val : DIRECTOR_DEFAULTS.llmSource;
}

/**
 * 读取导演设置（localStorage['echocore_director_settings']）。
 */
export function getDirectorSettings() {
    const storage = getStorage();
    if (!storage || typeof storage.getItem !== 'function') {
        return { ...DIRECTOR_DEFAULTS };
    }
    try {
        const raw = storage.getItem(DIRECTOR_STORAGE_KEY);
        if (!raw) return { ...DIRECTOR_DEFAULTS };
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') return { ...DIRECTOR_DEFAULTS };
        return {
            ...parsed,
            enabled: parsed.enabled !== undefined ? Boolean(parsed.enabled) : DIRECTOR_DEFAULTS.enabled,
            llmSource: normalizeLlmSource(parsed.llmSource),
        };
    } catch {
        return { ...DIRECTOR_DEFAULTS };
    }
}

/**
 * 增量保存导演设置并返回最新配置。
 */
export function saveDirectorSettings(patch = {}) {
    const current = getDirectorSettings();
    const next = {
        ...current,
        enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : current.enabled,
        llmSource: patch.llmSource !== undefined ? normalizeLlmSource(patch.llmSource) : current.llmSource,
    };
    const storage = getStorage();
    if (storage && typeof storage.setItem === 'function') {
        try {
            storage.setItem(DIRECTOR_STORAGE_KEY, JSON.stringify(next));
        } catch {
            // 隐私模式或存储配额满时不阻断运行
        }
    }
    return next;
}

/**
 * 计算消息剧本唯一哈希（与后端 SHA-256 保持一致）。
 */
export function computeMessageHash(rawText, { chatId = '', id = null, swipe = null } = {}) {
    const raw = String(rawText ?? '');
    return sha256Hex(chatId || id != null || swipe != null
        ? JSON.stringify(['director-v2', String(chatId || ''), id == null ? null : Number(id), swipe == null ? null : Number(swipe), raw]) : raw);
}

function extractEmotionsFromModelConfig(modelConfig) {
    const set = new Set(['default']);
    if (!modelConfig || typeof modelConfig !== 'object') return [...set];
    if (modelConfig.languages && typeof modelConfig.languages === 'object') {
        for (const langList of Object.values(modelConfig.languages)) {
            if (!Array.isArray(langList)) continue;
            for (const ref of langList) {
                const em = String(ref?.emotion ?? '').trim();
                if (em) set.add(em);
            }
        }
    }
    if (Array.isArray(modelConfig.emotions)) {
        for (const em of modelConfig.emotions) {
            const clean = String(em ?? '').trim();
            if (clean) set.add(clean);
        }
    } else if (modelConfig.emotions && typeof modelConfig.emotions === 'object') {
        for (const em of Object.keys(modelConfig.emotions)) {
            const clean = String(em ?? '').trim();
            if (clean) set.add(clean);
        }
    }
    return [...set];
}

function extractPrimaryCharacterName(context) {
    if (!context || typeof context !== 'object') return '';
    const characters = Array.isArray(context.characters) ? context.characters : [];
    const byAvatar = characters.find(ch => ch && ch.avatar === context.characterId);
    const byIndex = Number.isInteger(context.characterId) ? characters[context.characterId] : null;
    return String(byAvatar?.name || byIndex?.name || context.name2 || '').trim();
}

/**
 * 汇总已绑定角色、酒馆当前角色名与各角色可用情绪池。
 * @returns {{ knownSpeakers: string[], speakerEmotions: Record<string, string[]> }}
 */
export function collectKnownSpeakers(context = null) {
    const win = getWindow();
    const ctx = getSTContext(context);
    const mappings = win?.TTS_State?.CACHE?.mappings || {};
    const models = win?.TTS_State?.CACHE?.models || {};
    const boundMap = win?.TTS_PromptInjector?.boundSpeakersMap || {};

    const speakerSet = new Set();
    const speakerEmotions = {};

    const addSpeaker = name => {
        const clean = String(name ?? '').trim();
        if (clean) speakerSet.add(clean);
    };

    const mergeEmotions = (speaker, list) => {
        const cleanSpeaker = String(speaker ?? '').trim();
        if (!cleanSpeaker || !Array.isArray(list) || !list.length) return;
        const set = new Set(speakerEmotions[cleanSpeaker] || ['default']);
        for (const item of list) {
            const em = String(item ?? '').trim();
            if (em && !/^new$/i.test(em)) set.add(em);
        }
        speakerEmotions[cleanSpeaker] = [...set];
    };

    // 1. 已绑定角色映射
    for (const [charName, modelName] of Object.entries(mappings)) {
        if (!charName || !modelName) continue;
        const cleanChar = String(charName).trim();
        if (!cleanChar) continue;
        addSpeaker(cleanChar);
        const modelCfg = models[modelName];
        if (modelCfg) {
            mergeEmotions(cleanChar, extractEmotionsFromModelConfig(modelCfg));
        }
    }

    // 2. PromptInjector 当前分支已解析的情绪池
    for (const [charName, info] of Object.entries(boundMap)) {
        const cleanChar = String(charName).trim();
        if (!cleanChar) continue;
        addSpeaker(cleanChar);
        if (Array.isArray(info)) {
            mergeEmotions(cleanChar, info);
        } else if (info && typeof info === 'object' && Array.isArray(info.emotions)) {
            mergeEmotions(cleanChar, info.emotions);
        }
    }

    // 3. 酒馆当前角色名（name2 及 characterId 对应角色）
    const primaryName = extractPrimaryCharacterName(ctx);
    if (primaryName) addSpeaker(primaryName);
    if (ctx?.name2) addSpeaker(ctx.name2);

    return {
        knownSpeakers: [...speakerSet],
        speakerEmotions,
    };
}

function buildLocalRuleScript(rawText, { messageHash, chatId, messageId, narrator, readingSettings, warning = null, fallback = true } = {}) {
    const effNarrator = String(narrator || DEFAULT_NARRATOR).trim() || DEFAULT_NARRATOR;
    const rawStr = String(rawText ?? '');

    // 对普通无标签文本做确定性引号切分（旁白 + 对白）
    const cleaned = rawStr
        .replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g, '')
        .replace(/<(?:think|thinking|analysis|status|options|system)\b[^>]*>[\s\S]*?<\/(?:think|thinking|analysis|status|options|system)\s*>/gi, '')
        .replace(/<\/?tts-body\b[^>]*>/gi, '')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<[^>]+>/g, '')
        .trim();

    const segments = [];
    const quoteRe = /“([^”]+)”|「([^」]+)」|『([^』]+)』|"([^"\n]+)"/g;
    const paragraphs = cleaned.split(/\n+/).map(p => p.trim()).filter(Boolean);

    const pushPiece = (type, text) => {
        const piece = String(text || '').trim();
        if (!hasReadingContent(piece)) return;
        const chunks = type === 'narration'
            ? splitReadingParagraphs(piece, segments.length === 0, readingSettings || {})
            : [piece];
        for (const chunk of chunks) {
            if (!hasReadingContent(chunk)) continue;
            const idx = segments.length;
            segments.push({
                id: `s${idx + 1}`,
                index: idx,
                type,
                speaker: effNarrator,
                source_speaker: effNarrator,
                text: chunk,
                emotion: 'default',
                tone_hint: '',
                sfx: null,
                pause_ms: type === 'dialogue' ? 250 : 200,
                confidence: type === 'narration' ? 0.9 : 0.35,
                voice_override: null,
                audio_key: null,
                audio_url: null,
            });
        }
    };

    for (const para of paragraphs) {
        let cursor = 0;
        quoteRe.lastIndex = 0;
        let match;
        while ((match = quoteRe.exec(para)) !== null) {
            if (match.index > cursor) {
                pushPiece('narration', para.slice(cursor, match.index));
            }
            const spoken = match[1] || match[2] || match[3] || match[4] || '';
            pushPiece('dialogue', spoken);
            cursor = quoteRe.lastIndex;
        }
        if (cursor < para.length) {
            pushPiece('narration', para.slice(cursor));
        }
    }

    return {
        version: '1.0',
        script_id: messageHash,
        source: 'rule',
        chat_id: chatId ?? '',
        message_id: messageId ?? null,
        narrator: effNarrator,
        scene: { bgm: null, ambience: null, mood: 'neutral' },
        segments,
        updated_at: new Date().toISOString(),
        cached: false,
        fallback: Boolean(fallback),
        warning,
    };
}

function resolveGenerateRawFn(context) {
    const ctx = getSTContext(context);
    if (typeof ctx?.generateRaw === 'function') return ctx.generateRaw.bind(ctx);
    const win = getWindow();
    if (typeof win?.generateRaw === 'function') return win.generateRaw.bind(win);
    return null;
}

async function callSillyTavernGenerateRaw(context, promptPayload) {
    const generateRaw = resolveGenerateRawFn(context);
    if (!generateRaw) {
        throw new Error('酒馆当前上下文未提供 generateRaw 接口');
    }

    const systemPrompt = String(promptPayload?.system_prompt || promptPayload?.systemPrompt || '');
    const userPrompt = String(promptPayload?.user_prompt || promptPayload?.prompt || '');
    const combinedPrompt = systemPrompt ? `${systemPrompt}\n\n${userPrompt}` : userPrompt;

    try {
        const result = await generateRaw({ prompt: userPrompt, systemPrompt, quietToLoud: false });
        return typeof result === 'string' ? result : '';
    } catch (err) {
        // 只有参数签名不兼容才尝试旧接口。网络或额度错误不重复发起模型调用。
        if (!(err instanceof TypeError) || (err.message && !/prompt.*string|expected.*string|prompt\.\w+ is not a function/i.test(err.message))) throw err;
        const result = await generateRaw(combinedPrompt);
        return typeof result === 'string' ? result : '';
    }
}

async function fetchCachedScript(messageHash, signal) {
    if (!hasBackendApi()) return null;
    try {
        const resp = await fetch(backendUrl(`/api/v1/director/scripts/${encodeURIComponent(messageHash)}`), {
            method: 'GET',
            headers: backendHeaders(),
            signal,
        });
        if (!resp.ok) return null;
        return await resp.json();
    } catch {
        return null;
    }
}

async function requestDirector(action, payload, signal) {
    const response = await fetch(backendUrl('/api/v1/director/' + action), {
        method: 'POST',
        headers: backendHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
        signal,
    });
    if (!response.ok) throw new Error('导演服务异常 (HTTP ' + response.status + ')');
    return response.json();
}

async function persistScriptToBackend(messageHash, script, sourceOverride = null, signal = undefined) {
    if (!hasBackendApi()) return null;
    const body = {
        version: script?.version || '1.0',
        source: sourceOverride || script?.source || 'ai_director',
        chat_id: script?.chat_id ?? '',
        message_id: script?.message_id ?? null,
        narrator: script?.narrator || DEFAULT_NARRATOR,
        scene: script?.scene || { bgm: null, ambience: null, mood: 'neutral' },
        segments: script.segments.map(({ audio_key, audio_url, ...segment }) => segment),
    };

    const resp = await fetch(backendUrl(`/api/v1/director/scripts/${encodeURIComponent(messageHash)}`), {
        method: 'PUT',
        headers: backendHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(body),
        signal,
    });

    if (!resp.ok) {
        let detail = `HTTP ${resp.status}`;
        try {
            const errData = await resp.json();
            if (errData?.detail) detail = String(errData.detail);
        } catch { /* ignore */ }
        throw new Error(`保存剧本失败：${detail}`);
    }

    return resp.json();
}

function finalizeScriptResponse(data, { messageHash, chatId, messageId, narrator, cached, fallback, warning, llmSourceUsed }) {
    const normalized = normalizeAudioScript(data, {
        script_id: messageHash,
        chat_id: chatId ?? data?.chat_id ?? '',
        message_id: messageId ?? data?.message_id ?? null,
        narrator: narrator || data?.narrator || DEFAULT_NARRATOR,
        source: data?.source || 'ai_director',
    });

    // 确保锁定原始 segments 中的 text 字符不被二次更改
    if (Array.isArray(data?.segments) && data.segments.length === normalized.segments.length) {
        for (let i = 0; i < normalized.segments.length; i++) {
            if (typeof data.segments[i]?.text === 'string') {
                normalized.segments[i].text = data.segments[i].text;
            }
        }
    }

    return {
        ...normalized,
        script_id: messageHash,
        chat_id: chatId ?? normalized.chat_id ?? '',
        message_id: messageId ?? normalized.message_id ?? null,
        cached: Boolean(cached ?? data?.cached),
        fallback: Boolean(fallback ?? data?.fallback),
        warning: warning !== undefined ? warning : (data?.warning ?? null),
        llmSourceUsed: llmSourceUsed || null,
    };
}

// 所有入口共享设置、消息身份和降级规则。酒馆只负责调用模型，标注由后端按原文合并。
export async function planMessageScript(snapshot, options = {}) {
    const snap = typeof snapshot === 'string' ? { raw: snapshot } : snapshot;
    const raw = String(snap.raw ?? '');
    const context = getSTContext(options.context);
    const settings = getDirectorSettings();
    const readingSettings = getReadingSettings();
    const narrator = options.narrator || readingSettings.narrator || DEFAULT_NARRATOR;
    const chatId = String(options.chatId ?? snap.chatId ?? context?.getCurrentChatId?.() ?? context?.chatId ?? '');
    const id = options.messageId ?? snap.id;
    const messageId = id == null ? null : Number(id);
    const swipe = snap.swipe == null ? null : Number(snap.swipe);
    const messageHash = await computeMessageHash(raw, { chatId, id: messageId, swipe });
    const info = { messageHash, chatId, messageId, narrator, readingSettings };
    const mode = normalizeLlmSource(options.llmSource ?? (settings.enabled ? settings.llmSource : 'rule_only'));
    const force = Boolean(options.forceReanalyze);
    const signal = options.signal;
    signal?.throwIfAborted();
    const readable = visibleText(raw, options.excludeTags ?? readingSettings.excludeTags);
    const protocol = parseEchoProtocol(readable, {
        narrator, readingSettings, script_id: messageHash, chat_id: chatId, message_id: messageId,
        mappings: getWindow()?.TTS_State?.CACHE?.mappings || {},
    });
    // 普通后端计划自身会查库。仅在本地解析和酒馆调用前单独查人工修订。
    if (!force && (protocol.has_protocol_tags || mode === 'sillytavern' || mode === 'rule_only')) {
        const cached = await fetchCachedScript(messageHash, signal);
        signal?.throwIfAborted();
        if (cached?.segments?.length && cached.source !== 'rule' && !cached.fallback &&
            (mode !== 'rule_only' || cached.source === 'user_edited')) {
            return finalizeScriptResponse(cached, { ...info, cached: true, llmSourceUsed: 'cache' });
        }
    }
    if (!options.forceAI && !options.preferBackend && protocol.has_protocol_tags && protocol.segments.length) {
        return protocol;
    }
    if (mode === 'rule_only' || !readable.trim()) {
        return buildLocalRuleScript(readable, { ...info, fallback: false });
    }
    const speakers = collectKnownSpeakers(context);
    const payload = {
        raw_text: raw, message_hash: messageHash, chat_id: chatId, message_id: messageId,
        swipe_id: swipe, narrator, force_reanalyze: force,
        known_speakers: options.knownSpeakers ?? speakers.knownSpeakers,
        speaker_emotions: options.speakerEmotions ?? speakers.speakerEmotions,
        exclude_tags: options.excludeTags ?? readingSettings.excludeTags,
        llm_config: options.llmConfig ?? null,
    };
    let fallback;
    try {
        if (!hasBackendApi()) throw new Error('后端未连接');
        if (mode !== 'sillytavern') {
            const data = await requestDirector('plan', payload, signal);
            const result = finalizeScriptResponse(data, { ...info, llmSourceUsed: 'backend' });
            if (!result.fallback || mode === 'backend' || !resolveGenerateRawFn(context)) return result;
            fallback = result;
        }
        const { prompt_payload, segments } = await requestDirector('segment', {
            raw_text: raw, exclude_tags: payload.exclude_tags, narrator,
            known_speakers: payload.known_speakers, speaker_emotions: payload.speaker_emotions,
        }, signal);
        signal?.throwIfAborted();
        if (segments?.length === 0) return fallback || buildLocalRuleScript('', { ...info, fallback: false });
        const output = await callSillyTavernGenerateRaw(context, prompt_payload);
        signal?.throwIfAborted();
        const data = await requestDirector('plan', { ...payload, llm_config: null, llm_output: output }, signal);
        return finalizeScriptResponse(data, { ...info, llmSourceUsed: 'sillytavern' });
    } catch (error) {
        signal?.throwIfAborted();
        if (error?.name === 'AbortError') throw error;
        const warning = '导演分析失败，使用规则剧本：' + error.message;
        return fallback ? { ...fallback, warning } : buildLocalRuleScript(readable, { ...info, warning });
    }
}

export async function saveEditedScript(messageHash, script, signal = undefined) {
    const cleanHash = String(messageHash || script?.script_id || '').trim();
    if (!cleanHash) throw new Error('缺少剧本标识 messageHash，无法保存修订。');
    if (!script || !Array.isArray(script.segments) || script.segments.length === 0) {
        throw new Error('剧本片段为空，无法保存。');
    }

    const edited = {
        ...script,
        script_id: cleanHash,
        source: 'user_edited',
        updated_at: new Date().toISOString(),
    };

    if (!hasBackendApi()) {
        throw new Error('后端未连接，无法持久化保存剧本修订。');
    }

    const saved = await persistScriptToBackend(cleanHash, edited, 'user_edited', signal);
    return finalizeScriptResponse(saved || edited, {
        messageHash: cleanHash,
        chatId: edited.chat_id,
        messageId: edited.message_id,
        narrator: edited.narrator,
        cached: false,
        fallback: false,
        warning: null,
        llmSourceUsed: 'user_edited',
    });
}

/**
 * 单句局部重配试听：仅重生成目标句，完全不触碰其他句子缓存。
 */
export async function auditionSingleSegment(segment, signal = undefined, options = { forceRegenerate: true }) {
    const scheduler = getWindow()?.TTS_Scheduler;
    if (!scheduler || typeof scheduler.requestAudio !== 'function') {
        throw new Error('语音调度器 TTS_Scheduler 尚未就绪。');
    }
    const speaker = String(segment?.speaker || segment?.charName || '').trim();
    const text = String(segment?.text || '').trim();
    const emotion = String(segment?.emotion || 'default').trim() || 'default';
    if (!speaker) throw new Error('请先为该句选择说话人。');
    if (!text) throw new Error('该句没有可朗读的文本内容。');

    const forceRegenerate = options?.forceRegenerate !== false;
    const reqPayload = {
        charName: speaker,
        text,
        emotion,
        forceRegenerate,
        ...(segment?.voice_override ? { voice_override: segment.voice_override } : {}),
    };

    const result = await scheduler.requestAudio(reqPayload, signal);
    return {
        key: result.key,
        audioUrl: result.audioUrl,
        ...(result.filename ? { filename: result.filename } : {}),
    };
}
