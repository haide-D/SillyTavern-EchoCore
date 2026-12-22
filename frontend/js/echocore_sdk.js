// frontend/js/echocore_sdk.js
// EchoCore v4.0 开放服务总线：window.EchoCore v1 SDK、STScript 斜杠命令注册。

import { ProviderManager } from './providers/provider_manager.js';
import { TTS_Parser } from './dom_parser.js';
import { BGM } from './bgm_player.js';
import { PhoneCallAPIClient } from './phone_call_api_client.js';
import { normalizeAudioScript, parseEchoProtocol, extractVoiceSpecs } from './audio_script.js';
import { planMessageScript } from './director_client.js';
import { getReadingSettings } from './reading_text.js';
import { bindGlobalVoice, resolveCardScript } from './card_voices.js';
import { SoundStage } from './sound_stage.js';
import { reserveSpeech } from './events.js';

export const ECHOCORE_VERSION = '4.0.1';
export const ECHOCORE_API_VERSION = '1';

export const STANDARD_EVENTS = Object.freeze([
    'echocore:ready',
    'speech:start',
    'speech:end',
    'speech:error',
    'script:start',
    'script:segment',
    'script:end',
    'stage:bgm',
    'stage:sfx',
    'stage:ambience',
]);

// 严格遵守安全边界：绝不暴露修改 API Key、后端地址、绑定写入或执行任意脚本的敏感方法。
const _listeners = new Map();         // eventName -> Set<Function>
const _sfxHandlers = new Set();       // (sfxId, options) => void

let _activeSpeakController = null;
let _slashCommandsRegistered = false;

function getSTContext() {
    try {
        return window.SillyTavern?.getContext?.() || null;
    } catch {
        return null;
    }
}

function resolveDefaultSpeaker(explicitSpeaker) {
    const clean = String(explicitSpeaker ?? '').trim();
    if (clean) return clean;
    const ctx = getSTContext();
    if (ctx?.name2 && String(ctx.name2).trim()) return String(ctx.name2).trim();
    const narrator = getReadingSettings().narrator;
    if (narrator) return narrator;
    const mappings = window.TTS_State?.CACHE?.mappings || {};
    const firstMapped = Object.keys(mappings).find(k => mappings[k]);
    return firstMapped || '旁白';
}

function parseBooleanArg(value, defaultValue = true) {
    if (value === undefined || value === null || value === '') return defaultValue;
    if (typeof value === 'boolean') return value;
    const lower = String(value).trim().toLowerCase();
    if (['false', '0', 'no', 'off'].includes(lower)) return false;
    if (['true', '1', 'yes', 'on'].includes(lower)) return true;
    return defaultValue;
}

function findMessageBySelector(idSelector = 'last') {
    const ctx = getSTContext();
    const chat = ctx?.chat;
    if (!Array.isArray(chat) || !chat.length) return null;

    if (idSelector === undefined || idSelector === null || idSelector === '' || String(idSelector).toLowerCase() === 'last') {
        for (let i = chat.length - 1; i >= 0; i--) {
            const msg = chat[i];
            if (msg && !msg.is_user && !msg.is_system) return { id: i, message: msg };
        }
        return null;
    }

    const num = Number(idSelector);
    if (Number.isInteger(num) && num >= 0 && num < chat.length) {
        return { id: num, message: chat[num] };
    }
    return null;
}

export const EchoCore = {
    version: ECHOCORE_VERSION,
    apiVersion: ECHOCORE_API_VERSION,

    // ==================== 事件总线 ====================

    on(eventName, handler) {
        if (!eventName || typeof handler !== 'function') return () => {};
        if (!_listeners.has(eventName)) _listeners.set(eventName, new Set());
        _listeners.get(eventName).add(handler);
        return () => this.off(eventName, handler);
    },

    off(eventName, handler) {
        if (!eventName || !_listeners.has(eventName)) return;
        const set = _listeners.get(eventName);
        set.delete(handler);
        if (!set.size) _listeners.delete(eventName);
    },

    emit(eventName, payload) {
        if (!eventName) return;
        const set = _listeners.get(eventName);
        if (set) {
            for (const handler of [...set]) {
                try {
                    handler(payload);
                } catch (err) {
                    console.error(`[EchoCore] 事件监听异常 (${eventName}):`, err);
                }
            }
        }
        const wildcard = _listeners.get('*');
        if (wildcard) {
            for (const handler of [...wildcard]) {
                try {
                    handler({ event: eventName, payload });
                } catch (err) {
                    console.error(`[EchoCore] 通配事件监听异常 (${eventName}):`, err);
                }
            }
        }
    },

    // ==================== 核心语音合成与播放 ====================

    async speak({ text, speaker, voice_override, emotion = 'default', play = true, forceRegenerate = false, signal } = {}) {
        const cleanText = String(text ?? '').trim();
        if (!cleanText) throw new Error('speak() 缺少文本内容 (text)');

        const [route] = resolveCardScript({ segments: [{ speaker: resolveDefaultSpeaker(speaker), voice_override }] }, getSTContext()).segments;
        const targetSpeaker = route.speaker;
        const targetEmotion = String(emotion ?? 'default').trim() || 'default';
        const scheduler = window.TTS_Scheduler;
        if (!scheduler || typeof scheduler.requestAudio !== 'function') {
            throw new Error('TTS_Scheduler 未就绪');
        }

        const controller = new AbortController();
        signal?.throwIfAborted?.();
        const abort = () => controller.abort();
        signal?.addEventListener('abort', abort, { once: true });
        let release;
        if (play !== false) {
            _activeSpeakController?.abort();
            _activeSpeakController = controller;
            window.TTS_Reading?.stop?.();
            release = reserveSpeech(controller);
        }

        let audioResult;
        try {
            audioResult = await scheduler.requestAudio(
                { charName: targetSpeaker, speaker: targetSpeaker, voice_override: route.voice_override,
                    text: cleanText, emotion: targetEmotion, forceRegenerate: Boolean(forceRegenerate) },
                controller.signal
            );
            controller.signal.throwIfAborted();
        } catch (err) {
            signal?.removeEventListener('abort', abort);
            if (_activeSpeakController === controller) _activeSpeakController = null;
            if (controller.signal.aborted) throw err;
            this.emit('speech:error', {
                key: null,
                speaker: targetSpeaker,
                error: err?.message || String(err),
            });
            throw err;
        } finally {
            release?.();
        }

        const { key, audioUrl } = audioResult;
        if (play === false) {
            signal?.removeEventListener('abort', abort);
            return { key, speaker: targetSpeaker, text: cleanText, emotion: targetEmotion, audioUrl, played: false, completed: false };
        }

        this.emit('speech:start', { key, speaker: targetSpeaker, text: cleanText, emotion: targetEmotion, audioUrl });
        let completed = false;
        try {
            if (window.TTS_Events && typeof window.TTS_Events.playAudio === 'function') {
                completed = Boolean(await window.TTS_Events.playAudio(key, audioUrl, { signal: controller.signal, managed: true }));
            }
        } finally {
            signal?.removeEventListener('abort', abort);
            if (_activeSpeakController === controller) _activeSpeakController = null;
            this.emit('speech:end', { key, speaker: targetSpeaker, text: cleanText, emotion: targetEmotion, completed });
        }

        return { key, speaker: targetSpeaker, text: cleanText, emotion: targetEmotion, audioUrl, played: true, completed };
    },

    async direct(rawText, options = {}) {
        let text = rawText;
        let resolvedMessageId = options.message_id ?? options.messageId ?? null;
        if ((text === undefined || text === null || String(text).trim() === '') && (options.id !== undefined || options.messageId !== undefined)) {
            const found = findMessageBySelector(options.id ?? options.messageId);
            if (found) {
                text = found.message.mes || '';
                resolvedMessageId = found.id;
            }
        }
        const sourceText = String(text ?? '');
        if (!sourceText.trim()) {
            throw new Error('direct() 缺少待分析文本');
        }

        const ctx = getSTContext();
        const message = ctx?.chat?.[resolvedMessageId];
        return planMessageScript({
            raw: sourceText, id: resolvedMessageId, chatId: options.chat_id ?? ctx?.getCurrentChatId?.() ?? ctx?.chatId,
            swipe: options.swipe_id ?? message?.swipe_id,
        }, {
            ...options, context: ctx,
            forceReanalyze: options.force_reanalyze ?? options.forceAI ?? options.forceReanalyze,
            knownSpeakers: options.known_speakers ?? options.knownSpeakers,
            speakerEmotions: options.speaker_emotions ?? options.speakerEmotions,
            excludeTags: options.exclude_tags ?? options.excludeTags,
            llmConfig: options.llm_config ?? options.llmConfig,
        });
    },

    async playScript(script, options = {}) {
        const normalized = normalizeAudioScript(script, {
            narrator: options.narrator || getReadingSettings().narrator || '旁白',
        });

        if (window.TTS_Reading && typeof window.TTS_Reading.playAudioScript === 'function') {
            return window.TTS_Reading.playAudioScript(
                options.snapshot || null,
                normalized,
                options.label || '剧本播放',
                options.recording || null,
                options
            );
        }

        // 极简无 Reading 控制器时的兜底顺序播放
        this.emit('script:start', {
            scriptId: normalized.script_id,
            source: normalized.source,
            total: normalized.segments.length,
            scene: normalized.scene,
        });
        if (normalized.scene?.bgm) {
            await this.stage.playBgm(normalized.scene.bgm).catch(() => {});
        }
        let completed = true;
        for (let i = 0; i < normalized.segments.length; i++) {
            const seg = normalized.segments[i];
            if (seg.bgm && seg.bgm !== normalized.scene?.bgm) {
                await this.stage.playBgm(seg.bgm).catch(() => {});
            }
            if (seg.sfx) {
                this.stage.playSfx(seg.sfx, { scriptId: normalized.script_id, segmentId: seg.id, index: i });
            }
            this.emit('script:segment', { scriptId: normalized.script_id, index: i, total: normalized.segments.length, segment: seg });
            const res = await this.speak({
                text: seg.text,
                speaker: seg.source_speaker || seg.speaker,
                voice_override: seg.voice_override,
                emotion: seg.emotion,
                play: true,
                forceRegenerate: Boolean(seg.force_regenerate),
            });
            if (!res.completed) {
                completed = false;
                break;
            }
        }
        this.emit('script:end', { scriptId: normalized.script_id, completed, total: normalized.segments.length });
        return { completed, scriptId: normalized.script_id, total: normalized.segments.length };
    },

    stop() {
        SoundStage.stop();
        _activeSpeakController?.abort();
        _activeSpeakController = null;
        window.TTS_Reading?.stop?.();
        window.TTS_Events?.stopAudio?.();
    },

    pause() {
        if (window.TTS_Reading?.session && !window.TTS_Reading.session.paused) {
            window.TTS_Reading.togglePause();
        } else {
            window.TTS_Events?.pauseAudio?.();
        }
    },

    resume() {
        if (window.TTS_Reading?.session?.paused) {
            window.TTS_Reading.togglePause();
        } else {
            window.TTS_Events?.resumeAudio?.();
        }
    },

    // ==================== 音色与映射查询 ====================

    voices: {
        list() {
            const cache = window.TTS_State?.CACHE || {};
            const ctx = getSTContext();
            const activeProvider = ctx?.extensionSettings?.st_direct_tts?.active_provider || 'gpt_sovits';
            const minimax = window.TTS_Utils?.getAllMiniMaxVoices?.() || { presetVoices: [], customVoices: [] };
            const fish = window.TTS_Utils?.getAllFishAudioVoices?.() || { presetVoices: [], customVoices: [] };
            const eleven = window.TTS_Utils?.getAllElevenLabsVoices?.() || (cache.elevenlabs_voices || []);

            return {
                active_provider: activeProvider,
                mappings: { ...(cache.mappings || {}) },
                providers: {
                    gpt_sovits: Object.keys(cache.models || {}),
                    minimax: [...(minimax.customVoices || []), ...(minimax.presetVoices || [])],
                    elevenlabs: [...eleven],
                    fish_audio: [...(fish.customVoices || []), ...(fish.presetVoices || [])],
                    doubao: [],
                },
            };
        },

        getBinding(speaker) {
            if (!speaker) return null;
            const [route] = resolveCardScript({ segments: [{ speaker }] }, getSTContext()).segments;
            return route.voice_override || window.TTS_State?.CACHE?.mappings?.[route.speaker] || null;
        },

        async bind(speaker, modelValue) {
            const cleanSpeaker = String(speaker ?? '').trim();
            const cleanModel = String(modelValue ?? '').trim();
            if (!cleanSpeaker || !cleanModel) {
                throw new Error('voices.bind(speaker, modelValue) 需要提供有效的角色名与音色值');
            }
            await bindGlobalVoice(cleanSpeaker, cleanModel);
            return { speaker: cleanSpeaker, model: cleanModel };
        },
    },

    // ==================== 声景与 BGM ====================

    stage: {
        listBgm() {
            return (BGM.tracks || []).map(({ id, name, size, added }) => ({ id, name, size, added }));
        },

        async playBgm(trackIdOrName, mix) {
            const tracks = BGM.tracks || [];
            let matched = null;
            if (trackIdOrName) {
                const target = String(trackIdOrName).trim();
                const lower = target.toLowerCase();
                matched = tracks.find(t => t.id === target)
                    || tracks.find(t => String(t.name || '').toLowerCase() === lower)
                    || (!mix && tracks.find(t => String(t.name || '').toLowerCase().includes(lower)));
            }

            let played = false;
            if (matched && typeof BGM.play === 'function') {
                await BGM.play(matched.id, mix);
                played = true;
            } else if (!trackIdOrName && tracks.length && typeof BGM.play === 'function') {
                await BGM.play();
                played = true;
            }

            const payload = {
                action: 'play',
                track: trackIdOrName || BGM.selected || null,
                matchedId: matched?.id || (played ? BGM.selected : null),
                matchedName: matched?.name || null,
                played,
            };
            EchoCore.emit('stage:bgm', payload);
            return payload;
        },

        pauseBgm() {
            BGM.pause?.();
            const payload = { action: 'pause', track: BGM.selected || null };
            EchoCore.emit('stage:bgm', payload);
            return payload;
        },

        setBgmVolume(volume) {
            BGM.setVolume?.(volume);
            const payload = { action: 'volume', volume: BGM.volume };
            EchoCore.emit('stage:bgm', payload);
            return payload;
        },

        playAmbience(name, options = {}) {
            EchoCore.emit('stage:ambience', { ...options, ambience: name });
            return SoundStage.ambience(name, options);
        },

        playSfx(sfxId, options = {}) {
            const cleanId = String(sfxId ?? '').trim();
            if (!cleanId) return { ok: false, sfxId: '' };
            const payload = { sfxId: cleanId, ...options };
            void SoundStage.sfx(cleanId, options);
            for (const handler of _sfxHandlers) {
                try {
                    handler(cleanId, payload);
                } catch (err) {
                    console.warn('[EchoCore] SFX 处理器异常:', err);
                }
            }
            EchoCore.emit('stage:sfx', payload);
            return { ok: true, sfxId: cleanId };
        },

        registerSfxHandler(handler) {
            if (typeof handler !== 'function') return () => {};
            _sfxHandlers.add(handler);
            return () => _sfxHandlers.delete(handler);
        },
    },

    // ==================== 平行世界 / 互动触发 ====================

    world: {
        async triggerCall(options = {}) {
            if (window.EchoCoreRuntimeMode === 'lite') return { status: 'disabled', reason: '请先切换到完整模式' };
            const speaker = resolveDefaultSpeaker(options.speaker || options.charName || options.char_name);
            const reason = options.reason || options.scene || '';
            const payload = { ...options, speaker, reason };
            EchoCore.emit('world:call', payload);
            if (typeof PhoneCallAPIClient?.triggerAutoCall === 'function') {
                return PhoneCallAPIClient.triggerAutoCall(speaker, { reason, ...options });
            }
            return { status: 'queued', speaker, reason };
        },

        async triggerEavesdrop(options = {}) {
            if (window.EchoCoreRuntimeMode === 'lite') return { status: 'disabled', reason: '请先切换到完整模式' };
            EchoCore.emit('world:eavesdrop', options);
            if (window.TTS_API && typeof window.TTS_API._url === 'function' && typeof fetch === 'function' && options.backend !== false) {
                try {
                    const resp = await fetch(window.TTS_API._url('/api/eavesdrop/trigger'), {
                        method: 'POST',
                        headers: window.TTS_API._headers({ 'Content-Type': 'application/json' }),
                        body: JSON.stringify(options),
                    });
                    if (resp.ok) return await resp.json();
                } catch { /* 回退到打开对话追踪 UI */ }
            }
            if (window.TTS_ThemeEngine && typeof window.TTS_ThemeEngine.showScene === 'function') {
                if (!window.TTS_ThemeEngine.isOpen?.()) window.TTS_ThemeEngine.open?.();
                window.TTS_ThemeEngine.showScene('eavesdrop', options);
                return { status: 'opened_ui', scene: 'eavesdrop' };
            }
            return { status: 'emitted', options };
        },
    },

    // ==================== 微内核扩展注册入口 ====================

    registerProvider(id, factory) {
        ProviderManager.registerProvider(id, factory);
        return this;
    },

    registerParser(formatId, handler) {
        TTS_Parser.registerParser(formatId, handler);
        return this;
    },

    registerApp(appConfig) {
        if (window.TTS_ThemeEngine && typeof window.TTS_ThemeEngine.registerApp === 'function') {
            window.TTS_ThemeEngine.registerApp(appConfig);
        } else {
            console.warn('[EchoCore] ThemeEngine 尚未就绪，暂存 App 注册:', appConfig?.id);
        }
        return this;
    },

    // 便捷协议工具（不破坏契约，供角色卡/脚本读取声线配方）
    extractVoiceSpecs,
    parseProtocol: parseEchoProtocol,

    // ==================== 协议能力查询 ====================

    getCapabilities() {
        return {
            product: 'EchoCore',
            version: this.version,
            apiVersion: this.apiVersion,
            capabilities: ['tts', 'director', 'protocol_v1', 'batch_fulltext', 'open_sdk', 'stscript'],
            events: [...STANDARD_EVENTS],
            registered: {
                providers: Object.keys(ProviderManager.registry || {}),
                parsers: [...(TTS_Parser.customParsers?.keys?.() || [])],
                apps: (window.TTS_ThemeEngine?.getRegisteredApps?.({ includeHidden: true }) || []).map(a => a.id),
            },
        };
    },
};

function buildCommandSpecs() {
    return [
        {
            name: 'echo-say',
            helpString: '合成并播放角色语音，并将 audioUrl 返回管道 {{pipe}}。示例: /echo-say speaker="林夏" emotion="happy" play=true 你好呀',
            namedArguments: [
                { name: 'speaker', description: '角色名（留空默认当前角色）' },
                { name: 'emotion', description: '情绪标签（默认 default）' },
                { name: 'play', description: '是否立即播放（默认 true）' },
                { name: 'force', description: '是否忽略缓存重新生成（默认 false）' },
            ],
            unnamedArgument: { description: '要合成的台词文本', isRequired: true },
            callback: async (args = {}, value = '') => {
                const text = String(value ?? args.text ?? '').trim();
                if (!text) return '';
                const res = await EchoCore.speak({
                    text,
                    speaker: args.speaker || args.char || undefined,
                    emotion: args.emotion || 'default',
                    play: parseBooleanArg(args.play, true),
                    forceRegenerate: parseBooleanArg(args.force ?? args.forceRegenerate, false),
                });
                return res.audioUrl || '';
            },
        },
        {
            name: 'echo-play',
            helpString: '朗读最新或指定楼层的 AI 消息（支持声明式协议与自动导演）。示例: /echo-play id=last',
            namedArguments: [
                { name: 'id', description: '消息楼层编号或 last（默认 last）' },
                { name: 'mode', description: '播放模式: auto | dialogue | director（默认 auto）' },
            ],
            unnamedArgument: { description: '可选楼层号或 last', isRequired: false },
            callback: async (args = {}, value = '') => {
                const selector = args.id ?? (String(value || '').trim() || 'last');
                const found = findMessageBySelector(selector);
                if (!found) throw new Error('未找到可朗读的 AI 消息');
                const mode = String(args.mode || 'auto').toLowerCase();

                if (mode === 'dialogue' && window.TTS_Reading?.readDialogue) {
                    await window.TTS_Reading.readDialogue(found.id);
                    return `playing:${found.id}`;
                }

                const script = await EchoCore.direct(found.message.mes || '', {
                    messageId: found.id,
                    forceAI: mode === 'director',
                });
                const snapshot = window.TTS_Reading?.snapshot ? window.TTS_Reading.snapshot(found.id) : null;
                await EchoCore.playScript(script, { snapshot, label: '消息朗读' });
                return `played:${found.id}:${script.segments.length}`;
            },
        },
        {
            name: 'echo-direct',
            helpString: '触发 AI 导演或协议解析并返回 AudioScript JSON 到管道 {{pipe}}。示例: /echo-direct id=last',
            namedArguments: [
                { name: 'id', description: '消息楼层编号或 last（默认 last）' },
                { name: 'force', description: '强制重新调用 AI 导演（默认 false）' },
            ],
            unnamedArgument: { description: '可选直接传入原始正文', isRequired: false },
            callback: async (args = {}, value = '') => {
                const rawInput = String(value || '').trim();
                const script = rawInput
                    ? await EchoCore.direct(rawInput, { forceAI: parseBooleanArg(args.force, false) })
                    : await EchoCore.direct('', {
                        id: args.id ?? 'last',
                        forceAI: parseBooleanArg(args.force, false),
                    });
                return JSON.stringify(script);
            },
        },
        {
            name: 'echo-stop',
            helpString: '立即停止当前语音合成与朗读播放。',
            namedArguments: [],
            unnamedArgument: null,
            callback: () => {
                EchoCore.stop();
                return 'stopped';
            },
        },
        {
            name: 'echo-bgm',
            helpString: '控制声景 BGM 播放/暂停/音量。示例: /echo-bgm action=play track="rain_night" 或 /echo-bgm action=pause',
            namedArguments: [
                { name: 'action', description: 'play | pause | volume | list（默认 play）' },
                { name: 'track', description: '曲目名称或 ID' },
                { name: 'volume', description: '音量 0.0~1.0' },
            ],
            unnamedArgument: { description: '可选操作或曲目名', isRequired: false },
            callback: async (args = {}, value = '') => {
                const rawVal = String(value || '').trim();
                let action = String(args.action || '').trim().toLowerCase();
                let track = args.track || '';
                if (!action) {
                    if (['pause', 'stop', 'list'].includes(rawVal.toLowerCase())) {
                        action = rawVal.toLowerCase();
                    } else {
                        action = 'play';
                        if (!track && rawVal) track = rawVal;
                    }
                }
                if (action === 'pause' || action === 'stop') {
                    EchoCore.stage.pauseBgm();
                    return 'paused';
                }
                if (action === 'volume') {
                    const vol = Number(args.volume ?? rawVal);
                    const res = EchoCore.stage.setBgmVolume(vol);
                    return String(res.volume);
                }
                if (action === 'list') {
                    return JSON.stringify(EchoCore.stage.listBgm());
                }
                const res = await EchoCore.stage.playBgm(track || rawVal || undefined);
                return res.matchedName || res.track || '';
            },
        },
        {
            name: 'echo-sfx',
            helpString: '触发音效事件。示例: /echo-sfx knock',
            namedArguments: [
                { name: 'id', description: '音效 ID' },
            ],
            unnamedArgument: { description: '音效 ID（如 knock / rain）', isRequired: false },
            callback: (args = {}, value = '') => {
                const sfxId = String(args.id || value || '').trim();
                if (!sfxId) return '';
                const res = EchoCore.stage.playSfx(sfxId);
                return res.sfxId;
            },
        },
        {
            name: 'echo-call',
            helpString: '拉起角色主动来电/工坊剧本。示例: /echo-call speaker="林夏" scene="midnight"',
            namedArguments: [
                { name: 'speaker', description: '来电角色名' },
                { name: 'scene', description: '场景/来电原因' },
                { name: 'reason', description: '来电理由（同 scene）' },
            ],
            unnamedArgument: { description: '可选来电原因', isRequired: false },
            callback: async (args = {}, value = '') => {
                const res = await EchoCore.world.triggerCall({
                    speaker: args.speaker || undefined,
                    scene: args.scene || String(value || '').trim() || undefined,
                    reason: args.reason || args.scene || String(value || '').trim() || undefined,
                });
                return typeof res === 'string' ? res : JSON.stringify(res);
            },
        },
    ];
}

export function registerEchoSlashCommands(context = null, { force = false } = {}) {
    if (_slashCommandsRegistered && !force) return [];
    const ctx = context || getSTContext();
    if (!ctx) return [];

    const specs = buildCommandSpecs();
    const registered = [];

    const parser = ctx.SlashCommandParser || window.SlashCommandParser;
    const SlashCommand = ctx.SlashCommand || window.SlashCommand;
    const SlashCommandNamedArgument = ctx.SlashCommandNamedArgument || window.SlashCommandNamedArgument;
    const SlashCommandArgument = ctx.SlashCommandArgument || window.SlashCommandArgument;

    const canUseModernParser = Boolean(
        parser && typeof parser.addCommandObject === 'function' &&
        SlashCommand && typeof SlashCommand.fromProps === 'function'
    );

    for (const spec of specs) {
        try {
            if (canUseModernParser) {
                const namedArgumentList = SlashCommandNamedArgument?.fromProps
                    ? spec.namedArguments.map(arg => SlashCommandNamedArgument.fromProps({
                        name: arg.name,
                        description: arg.description,
                        isRequired: false,
                    }))
                    : [];
                const unnamedArgumentList = spec.unnamedArgument && SlashCommandArgument?.fromProps
                    ? [SlashCommandArgument.fromProps({
                        description: spec.unnamedArgument.description,
                        isRequired: Boolean(spec.unnamedArgument.isRequired),
                    })]
                    : [];
                parser.addCommandObject(SlashCommand.fromProps({
                    name: spec.name,
                    callback: spec.callback,
                    namedArgumentList,
                    unnamedArgumentList,
                    helpString: spec.helpString,
                    returns: 'string',
                }));
                registered.push(spec.name);
            } else if (typeof ctx.registerSlashCommand === 'function') {
                ctx.registerSlashCommand(spec.name, spec.callback, [], spec.helpString, true, true);
                registered.push(spec.name);
            }
        } catch (err) {
            console.warn(`[EchoCore] 注册斜杠命令 /${spec.name} 失败，已优雅跳过:`, err);
        }
    }

    if (registered.length > 0) {
        _slashCommandsRegistered = true;
        console.log(`✅ [EchoCore] 已注册 STScript 斜杠命令: ${registered.map(n => '/' + n).join(', ')}`);
    }
    return registered;
}

export function resetEchoCoreStateForTests() {
    _listeners.clear();
    _sfxHandlers.clear();
    _activeSpeakController?.abort();
    _activeSpeakController = null;
    _slashCommandsRegistered = false;
}

export function installEchoCore(targetWindow = window) {
    if (targetWindow) {
        targetWindow.EchoCore = EchoCore;
    }
    EchoCore.emit('echocore:ready', {
        version: EchoCore.version,
        apiVersion: EchoCore.apiVersion,
    });
    return EchoCore;
}
