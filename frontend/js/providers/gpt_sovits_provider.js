// frontend/js/providers/gpt_sovits_provider.js
import { BaseTTSProvider } from './base_provider.js';

export class GPTSoVITSProvider extends BaseTTSProvider {
    constructor(config) {
        super(config);
        this.name = 'GPT-SoVITS';
    }

    validateConfig() {
        // 验证基本配置
    }

    validateModel(modelName, config, reportError = message => window.TTS_Utils.showNotification(message, 'error')) {
        let missing = [];
        if (!config.gpt_path) missing.push("GPT权重");
        if (!config.sovits_path) missing.push("SoVITS权重");

        const langs = config.languages || {};
        if (Object.keys(langs).length === 0) {
            missing.push("参考音频 (reference_audios)");
        }

        if (missing.length > 0) {
            reportError(`模型 "${modelName}" 缺失: ${missing.join(', ')}`);
            return false;
        }
        return true;
    }

    _resolveLangCode() {
        const settings = window.TTS_State ? window.TTS_State.CACHE.settings : {};
        const currentLang = settings.default_lang || 'default';
        if (currentLang === 'Japanese' || currentLang === '日语') return 'ja';
        if (currentLang === 'English' || currentLang === '英语') return 'en';
        return 'zh';
    }

    _resolveSpeaker(task, modelConfig) {
        return task.charName || task.speaker || task.character || (modelConfig && modelConfig.name) || '';
    }

    _resolveModelName(task, modelConfig) {
        const speaker = this._resolveSpeaker(task, modelConfig);
        const mapped = speaker ? window.TTS_State?.CACHE?.mappings?.[speaker] : '';
        return task.voiceOverride || mapped || (modelConfig && modelConfig.name) || speaker || '';
    }

    _resolveSpeed(task, modelConfig) {
        const speaker = this._resolveSpeaker(task, modelConfig);
        return (window.TTS_PromptInjector && typeof window.TTS_PromptInjector.getModelSpeed === 'function')
            ? window.TTS_PromptInjector.getModelSpeed(speaker)
            : 1.0;
    }

    getCacheIdentity(charName, voiceOverride) {
        const mapped = voiceOverride || window.TTS_State?.CACHE?.mappings?.[charName] || '';
        const modelCfg = window.TTS_State?.CACHE?.models?.[mapped] || {};
        const settings = window.TTS_State?.CACHE?.settings || {};
        return [
            this.name,
            mapped,
            modelCfg.gpt_path || '',
            modelCfg.sovits_path || '',
            this._resolveLangCode(),
            settings.sovits_text_split_method || '',
            window.TTS_PromptInjector?.getModelSpeed?.(charName) || 1.0,
        ];
    }

    _buildProxyParams(task, modelConfig) {
        const ref = task.selectedRef;
        const langCode = this._resolveLangCode();
        const speed = this._resolveSpeed(task, modelConfig);
        const speaker = this._resolveSpeaker(task, modelConfig);
        const modelName = this._resolveModelName(task, modelConfig);

        const params = {
            text: task.text,
            text_lang: langCode,
            ref_audio_path: ref.path,
            prompt_text: ref.text,
            prompt_lang: langCode,
            emotion: task.emotion || 'default',
            speed: speed,
            speed_factor: speed,
        };
        if (speaker) params.speaker = speaker;
        if (modelName) params.model_name = modelName;
        if (modelConfig?.gpt_path) params.gpt_path = modelConfig.gpt_path;
        if (modelConfig?.sovits_path) params.sovits_path = modelConfig.sovits_path;
        return params;
    }

    async checkCache(task, modelConfig) {
        try {
            if (!task.selectedRef) return { cached: false };
            const params = this._buildProxyParams(task, modelConfig);
            return await window.TTS_API.checkCache(params);
        } catch {
            return { cached: false };
        }
    }

    async generateAudio(task, modelConfig) {
        this.validateConfig();
        if (!task.selectedRef) {
            throw new Error("Missing reference audio for GPT-SoVITS generation");
        }

        const params = this._buildProxyParams(task, modelConfig);
        if (task.forceRegenerate) params.force_regenerate = true;
        const { blob, filename } = await window.TTS_API.generateAudio(params);

        return {
            blob: blob,
            audioUrl: URL.createObjectURL(blob),
            filename: filename
        };
    }

    /**
     * GPT-SoVITS 专属方法：切换模型权重
     */
    async switchModel(config) {
        if (!window.TTS_State) return;
        const CURRENT_LOADED = window.TTS_State.CURRENT_LOADED;

        if (CURRENT_LOADED.gpt_path === config.gpt_path && CURRENT_LOADED.sovits_path === config.sovits_path) return;

        if (CURRENT_LOADED.gpt_path !== config.gpt_path) {
            await window.TTS_API.switchWeights('proxy_set_gpt_weights', config.gpt_path);
            CURRENT_LOADED.gpt_path = config.gpt_path;
        }
        if (CURRENT_LOADED.sovits_path !== config.sovits_path) {
            await window.TTS_API.switchWeights('proxy_set_sovits_weights', config.sovits_path);
            CURRENT_LOADED.sovits_path = config.sovits_path;
        }
    }

    selectRefAudio(task, modelConfig) {
        const settings = window.TTS_State.CACHE.settings;
        const currentLang = settings.default_lang || 'default';
        let availableLangs = modelConfig.languages || {};
        let targetRefs = availableLangs[currentLang];

        if (!targetRefs) {
            if (availableLangs['default']) targetRefs = availableLangs['default'];
            else {
                const keys = Object.keys(availableLangs);
                if (keys.length > 0) targetRefs = availableLangs[keys[0]];
            }
        }

        if (!targetRefs || targetRefs.length === 0) return null;

        let matchedRefs = targetRefs.filter(r => r.emotion === task.emotion);
        if (matchedRefs.length === 0) matchedRefs = targetRefs.filter(r => r.emotion === 'default');
        if (matchedRefs.length === 0) matchedRefs = targetRefs;

        return matchedRefs[Math.floor(Math.random() * matchedRefs.length)];
    }
}
