// frontend/js/scheduler.js
import { sha256HexSync } from './sha256.js';
import { ProviderManager } from './providers/provider_manager.js';
import { getReadingSettings, hasReadingContent } from './reading_text.js';
import { bubbleVoices } from './card_voices.js';

function normalizeEmotion(rawEmotion) {
    const val = String(rawEmotion ?? '').trim();
    if (!val || /^new$/i.test(val)) return 'default';
    return val;
}

export const TTS_Scheduler = {
    queue: [],
    isRunning: false,
    waiters: new Map(),
    cloudActive: 0,
    localActive: false,
    lastLocalModel: null,
    prioritySequence: 0,

    isLocalCharacter(charName, voiceOverride) {
        return ProviderManager.getProviderForCharacter(charName, voiceOverride).name === 'GPT-SoVITS';
    },

    /**
     * 通用纯数据任务入队接口（不依赖 DOM / jQuery）。
     * @param {Object} segment - { charName|speaker, text, emotion?, key?, forceRegenerate?, readingOnly? }
     * @param {Object} options - { batch?, priority?, readingOnly?, forceRegenerate?, $btn? }
     */
    enqueueTask(segment, options = {}) {
        const CACHE = window.TTS_State.CACHE;
        const charName = segment.charName || segment.speaker || '';
        const text = segment.text;
        const emotion = normalizeEmotion(segment.emotion);
        const $btn = options.$btn || segment.$btn || null;
        const forceRegenerate = Boolean(options.forceRegenerate ?? segment.forceRegenerate);
        const readingOnly = Boolean(options.readingOnly ?? segment.readingOnly);
        const key = segment.key || this.getTaskKey(charName, text, emotion, segment.voiceOverride || segment.voice_override);

        if ($btn && typeof $btn.attr === 'function') {
            $btn.attr('data-key', key);
        }

        if (!hasReadingContent(text)) {
            this.updateStatus($btn, 'skipped', null, key);
            this.settleWaiters(key, new Error('片段没有可朗读内容。'));
            return { status: 'skipped', key };
        }

        // 一级缓存命中（非强制重生成）
        if (!forceRegenerate && CACHE.audioMemory[key]) {
            const audioUrl = window.TTS_State.touchAudioMemory?.(key) || CACHE.audioMemory[key];
            if ($btn && typeof $btn.data === 'function') {
                $btn.data('audio-url', audioUrl);
                if (typeof $btn.attr === 'function') $btn.attr('data-audio-url', audioUrl);
            }
            this.updateStatus($btn, 'ready', null, key);
            this.settleWaiters(key, null, audioUrl, CACHE.audioFilenames?.[key] || null);
            return { status: 'ready', key, audioUrl };
        }

        if (CACHE.pendingTasks.has(key)) {
            const queued = this.queue.find(task => task.key === key);
            if (queued) {
                // A bubble joined a deferred read. Canceling the read must not
                // discard a task now owned by both callers.
                if (!readingOnly) queued.readingOnly = false;
                if (!options.batch && !queued.priority) {
                    queued.priority = options.priority || ++this.prioritySequence;
                }
                if ($btn && !queued.$btn) {
                    queued.$btn = $btn;
                }
            }
            this.updateStatus($btn, 'queued', null, key);
            return { status: 'queued', key, task: queued || null };
        }

        const priority = options.priority
            ? Number(options.priority)
            : (!options.batch && readingOnly ? ++this.prioritySequence : 0);

        const task = {
            key,
            charName,
            speaker: charName,
            text,
            emotion,
            readingOnly,
            forceRegenerate,
            priority,
            voiceOverride: segment.voiceOverride || segment.voice_override || CACHE.mappings?.[charName],
            ...($btn ? { $btn } : {}),
        };

        this.updateStatus($btn, 'queued', null, key);
        CACHE.pendingTasks.add(key);
        this.queue.push(task);
        return { status: 'queued', key, task };
    },

    requestAudio(segment, signal, { batch = false, deferRun = false } = {}) {
        const CACHE = window.TTS_State.CACHE;
        const charName = segment.charName || segment.speaker || '';
        const emotion = normalizeEmotion(segment.emotion);
        const key = this.getTaskKey(charName, segment.text, emotion,
            segment.voiceOverride || segment.voice_override, segment.key);

        if (signal?.aborted) return Promise.reject(new DOMException('已停止', 'AbortError'));
        if (!segment.forceRegenerate && CACHE.audioMemory[key]) {
            return Promise.resolve({
                key,
                audioUrl: window.TTS_State.touchAudioMemory?.(key) || CACHE.audioMemory[key],
                filename: CACHE.audioFilenames?.[key] || null,
            });
        }

        return new Promise((resolve, reject) => {
            const abort = () => {
                this.waiters.get(key)?.delete(entry);
                if (!this.waiters.get(key)?.size) this.waiters.delete(key);
                // 只撤销朗读专属且尚未发出的请求，不误删普通气泡的后台预生成。
                const index = this.queue.findIndex(task => task.key === key && task.readingOnly && !this.waiters.has(key));
                if (index >= 0) {
                    this.queue.splice(index, 1);
                    CACHE.pendingTasks.delete(key);
                }
                reject(new DOMException('已停止', 'AbortError'));
            };
            const entry = {
                resolve,
                reject,
                cleanup: () => signal?.removeEventListener?.('abort', abort),
            };
            if (!this.waiters.has(key)) this.waiters.set(key, new Set());
            this.waiters.get(key).add(entry);
            signal?.addEventListener?.('abort', abort, { once: true });

            const enqueued = this.enqueueTask(
                {
                    key,
                    charName,
                    text: segment.text,
                    emotion,
                    readingOnly: true,
                    forceRegenerate: !!segment.forceRegenerate,
                    voiceOverride: segment.voiceOverride || segment.voice_override || null,
                },
                { batch }
            );

            if (enqueued.status === 'queued' && !deferRun) {
                this.run();
            }
        });
    },

    settleWaiters(key, error, audioUrl, filename = null) {
        if (!key) return;
        for (const entry of this.waiters.get(key) || []) {
            entry.cleanup();
            if (error) entry.reject(error);
            else entry.resolve({ key, audioUrl, ...(filename ? { filename } : {}) });
        }
        this.waiters.delete(key);
    },

    updateStatus($btn, status, error, keyOverride = null) {
        const key = keyOverride || ($btn && typeof $btn.attr === 'function' ? $btn.attr('data-key') : null);
        if ($btn && typeof $btn.attr === 'function' && $btn.attr('data-key') === key) {
            $btn.attr('data-status', status).removeClass('playing loading error');
            if (status === 'queued' || status === 'generating') {
                $btn.addClass('loading');
            } else if (status === 'error') {
                $btn.addClass('error');
                $btn.css('opacity', '');
            } else if (status === 'ready') {
                $btn.css('opacity', '');
            }
        }
        if (status === 'error') {
            this.settleWaiters(key, error || new Error('语音生成失败，请检查角色音色与后端配置后重新朗读。'));
        }
    },

    getTaskKey(charName, text, emotion = 'default', override, customKey) {
        const cache = window.TTS_State.CACHE;
        const voice = override || cache.mappings?.[charName];
        const provider = ProviderManager.getProviderForCharacter(charName, voice);
        return sha256HexSync(JSON.stringify([
            customKey || null, charName, text, normalizeEmotion(emotion), voice, provider.name,
            cache.settings?.default_lang, window.TTS_PromptInjector?.getModelSpeed?.(charName),
            provider.getCacheIdentity?.(charName, voice),
        ]));
    },

    validateModel(modelName, config) {
        const provider = ProviderManager.getCurrentProvider();
        if (typeof provider.validateModel === 'function') {
            return provider.validateModel(modelName, config);
        }
        return true;
    },

    scanAndSchedule() {
        const settings = window.TTS_State.CACHE.settings;

        if (settings.enabled === false) return;
        if (typeof $ !== 'function') return;

        const $lastMessage = $('.mes_text').last();
        const routes = bubbleVoices();
        $lastMessage.find('.voice-bubble[data-status="waiting"]').each((_, btn) => {
            const route = routes.resolve($(btn).data('voice-name'));
            if (route.voiceOverride) {
                this.addToQueue($(btn), route);
            }
        });
        if (this.queue.length > 0) this.run();
    },

    addToQueue($btn, route, { forceRegenerate } = {}) {
        if (!$btn || typeof $btn.attr !== 'function') return;
        if ($btn.attr('data-status') !== 'waiting') return;

        const { charName, voiceOverride } = route || bubbleVoices().resolve($btn.data('voice-name'));
        const text = $btn.attr('data-text') ?? $btn.data('text');
        const rawEmotion = $btn.data('voice-emotion');
        const key = $btn.data('generation-key') || this.getTaskKey(charName, text, rawEmotion, voiceOverride);

        return this.enqueueTask(
            {
                key,
                charName,
                voiceOverride,
                text,
                emotion: rawEmotion,
                readingOnly: !!$btn.data('reading-only'),
                forceRegenerate: forceRegenerate ?? !!$btn.data('force-regenerate'),
            },
            { $btn, batch: true }
        );
    },

    // 云端共享两个并发槽；本地切权重与合成占用同一个串行槽。
    // 每次完成重新取队列，允许前台朗读优先于尚未开始的后台任务。
    run() {
        const CACHE = window.TTS_State.CACHE;
        if (CACHE.settings?.enabled === false) {
            for (const task of this.queue.splice(0)) {
                const disabledError = new Error('TTS 功能已关闭');
                this.updateStatus(task.$btn, 'error', disabledError, task.key);
                CACHE.pendingTasks.delete(task.key);
                window.TTS_Parser?.updateState?.();
                window.EchoCore?.emit?.('speech:error', {
                    key: task.key,
                    speaker: task.charName,
                    error: disabledError.message,
                });
            }
            this.isRunning = this.localActive || this.cloudActive > 0;
            return;
        }
        while (this.queue.length) {
            const candidates = this.queue.filter(task =>
                this.isLocalCharacter(task.charName, task.voiceOverride) ? !this.localActive : this.cloudActive < 2);
            if (!candidates.length) break;
            const priority = candidates.filter(task => task.priority).sort((a, b) => a.priority - b.priority);
            // 没有前台顺序要求时，本地尽量连续使用相同模型。
            const task = priority[0] || candidates.find(task => this.isLocalCharacter(task.charName, task.voiceOverride) &&
                (task.voiceOverride || CACHE.mappings?.[task.charName]) === this.lastLocalModel) || candidates[0];
            this.queue.splice(this.queue.indexOf(task), 1);
            const local = this.isLocalCharacter(task.charName, task.voiceOverride);
            if (local) this.localActive = true;
            else this.cloudActive++;
            this.isRunning = true;
            this.executeTask(task, local).catch(error => {
                console.error('[TTS] 语音生成失败:', error);
                this.updateStatus(task.$btn, 'error', error, task.key);
                CACHE.pendingTasks.delete(task.key);
                window.TTS_Parser?.updateState?.();
                window.EchoCore?.emit?.('speech:error', {
                    key: task.key,
                    speaker: task.charName,
                    error: error?.message || String(error),
                });
                if (getReadingSettings().showReadingErrors) {
                    const provider = ProviderManager.getProviderForCharacter(task.charName, task.voiceOverride);
                    const message = provider.getErrorMessage?.(error) || error.message;
                    window.TTS_Utils?.showNotification?.(`❌ ${message}`, 'error');
                }
            }).finally(() => {
                if (local) this.localActive = false;
                else this.cloudActive--;
                this.isRunning = this.localActive || this.cloudActive > 0;
                this.run();
            });
        }
        this.isRunning = this.localActive || this.cloudActive > 0;
    },

    async executeTask(task, local) {
        const CACHE = window.TTS_State.CACHE;
        if (!task.forceRegenerate && CACHE.audioMemory[task.key]) {
            this.finishTask(task.key, CACHE.audioMemory[task.key], task);
            return;
        }
        const modelName = task.voiceOverride || CACHE.mappings?.[task.charName];
        if (!modelName) throw new Error('角色尚未绑定音色');
        const provider = ProviderManager.getProviderForCharacter(task.charName, task.voiceOverride);
        const config = local ? CACHE.models?.[modelName] : {};
        if (local) {
            const invalidModel = message => { throw new Error(message); };
            if (!config || !provider.validateModel(modelName, config, invalidModel)) throw new Error('本地模型配置不完整');
        }
        if (typeof provider.selectRefAudio === 'function') task.selectedRef = provider.selectRefAudio(task, config);
        this.updateStatus(task.$btn, 'generating', null, task.key);
        if (local) {
            const cached = task.forceRegenerate ? null : await this.checkCache(task, config);
            if (!cached?.cached) await provider.switchModel(config);
            this.lastLocalModel = modelName;
        }
        await this.processSingleTask(task, config);
    },

    finishTask(key, audioUrl, task = null) {
        const CACHE = window.TTS_State.CACHE;
        const state = window.TTS_State;
        if (state.setAudioMemory) state.setAudioMemory(key, audioUrl, Boolean(window.TTS_Reading?.session));
        else CACHE.audioMemory[key] = audioUrl;
        if (task?.filename) {
            if (!CACHE.audioFilenames) CACHE.audioFilenames = {};
            CACHE.audioFilenames[key] = task.filename;
        }
        CACHE.pendingTasks.delete(key);
        this.settleWaiters(key, null, audioUrl, task?.filename || CACHE.audioFilenames?.[key] || null);

        if (window.TTS_Parser && window.TTS_Parser.updateState) {
            window.TTS_Parser.updateState();
        }
        window.EchoCore?.emit?.('task:ready', {
            key,
            speaker: task?.charName || null,
            text: task?.text || null,
            emotion: task?.emotion || 'default',
            audioUrl,
            filename: task?.filename || null,
        });
    },

    async checkCache(task, modelConfig) {
        try {
            const provider = ProviderManager.getProviderForCharacter(task.charName, task.voiceOverride);
            return await provider.checkCache(task, modelConfig);
        } catch { return { cached: false }; }
    },

    async switchModel(config) {
        const provider = ProviderManager.getCurrentProvider();
        if (typeof provider.switchModel === 'function') {
            await provider.switchModel(config);
        }
    },

    async processSingleTask(task, modelConfig) {
        const { key } = task;
        const provider = ProviderManager.getProviderForCharacter(task.charName, task.voiceOverride);
        const { audioUrl, filename } = await provider.generateAudio(task, modelConfig);
        // A voice change can reassign the same bubble while this request is in flight.
        const $btn = task.$btn?.attr?.('data-key') === key ? task.$btn : null;
        if (!audioUrl) throw new Error('供应商未返回音频');
        if (filename) {
            task.filename = filename;
            if ($btn && typeof $btn.attr === 'function') {
                $btn.attr('data-server-filename', filename);
            }
            console.log(`[TTS] 文件名已记录: ${filename}`);
        }
        if ($btn && typeof $btn.attr === 'function') {
            $btn.attr('data-audio-url', audioUrl);
            $btn.attr('data-key', key);
        }
        this.finishTask(key, audioUrl, task);
        this.updateStatus($btn, 'ready', null, key);
    },

    selectRefAudio(task, modelConfig) {
        const provider = ProviderManager.getCurrentProvider();
        if (typeof provider.selectRefAudio === 'function') {
            return provider.selectRefAudio(task, modelConfig);
        }
        return null;
    },

    init() {
        console.log("✅[Scheduler] 调度器已加载");
    }
};
