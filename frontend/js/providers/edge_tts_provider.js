// frontend/js/providers/edge_tts_provider.js
import { BaseTTSProvider } from './base_provider.js';

/**
 * 零配置免费兜底语音供应商 (Microsoft Edge-TTS)
 * - 优先调用 EchoCore 后端 /tts_proxy?provider=edge_tts 获取可缓存音频流
 * - 同时提供 speakWithBrowserFallback() 作为离线/无后端时的浏览器原生 Web Speech 兜底
 */
export class EdgeTTSProvider extends BaseTTSProvider {
    constructor(config) {
        super(config || {});
        this.name = 'Edge-TTS';
    }

    validateConfig() {
        return true;
    }

    validateModel() {
        return true;
    }

    _resolveVoiceId(charName, voiceOverride) {
        const mapped = voiceOverride || window.TTS_State?.CACHE?.mappings?.[charName] || '';
        if (mapped.startsWith('edge_tts:')) return mapped.slice('edge_tts:'.length).trim();
        if (mapped.startsWith('edge:')) return mapped.slice('edge:'.length).trim();
        return this.config?.default_voice_id || '';
    }

    _resolveSpeed(charName) {
        return (window.TTS_PromptInjector && typeof window.TTS_PromptInjector.getModelSpeed === 'function')
            ? window.TTS_PromptInjector.getModelSpeed(charName)
            : 1.0;
    }

    getCacheIdentity(charName, voiceOverride) {
        return [
            this.name,
            this._resolveVoiceId(charName, voiceOverride),
            this._resolveSpeed(charName),
        ];
    }

    _buildParams(task) {
        const charName = task.charName || task.speaker || '';
        return {
            text: task.text,
            emotion: task.emotion || 'default',
            provider: 'edge_tts',
            voice_id: this._resolveVoiceId(charName, task.voiceOverride),
            speed: this._resolveSpeed(charName),
        };
    }

    async checkCache(task) {
        try {
            return await window.TTS_API.checkCache(this._buildParams(task));
        } catch {
            return { cached: false };
        }
    }

    async generateAudio(task) {
        const params = this._buildParams(task);
        if (task.forceRegenerate) params.force_regenerate = true;
        const result = await window.TTS_API.generateAudio(params);
        return {
            ...result,
            audioUrl: URL.createObjectURL(result.blob),
        };
    }

    getErrorMessage(error) {
        return error?.message || 'Edge-TTS 免费语音合成失败，请确认后端已安装 edge-tts 或网络连接正常';
    }

    /**
     * 浏览器原生 Web Speech API 免后端极速兜底试听（用于新手向导或离线测试）
     */
    static speakWithBrowserFallback(text, { lang = 'zh-CN', rate = 1.0 } = {}) {
        if (typeof window === 'undefined' || !window.speechSynthesis || typeof window.SpeechSynthesisUtterance !== 'function') {
            return Promise.resolve(false);
        }
        return new Promise((resolve) => {
            try {
                window.speechSynthesis.cancel();
                const utter = new window.SpeechSynthesisUtterance(String(text || ''));
                utter.lang = lang;
                utter.rate = Math.max(0.5, Math.min(2.0, Number(rate) || 1.0));
                utter.onend = () => resolve(true);
                utter.onerror = () => resolve(false);
                window.speechSynthesis.speak(utter);
            } catch {
                resolve(false);
            }
        });
    }
}
