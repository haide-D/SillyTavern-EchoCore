import { ElevenLabsProvider } from './elevenlabs_provider.js';
// frontend/js/providers/provider_manager.js
import { GPTSoVITSProvider } from './gpt_sovits_provider.js';
import { MiniMaxProvider } from './minimax_provider.js';
import { DoubaoProvider } from './doubao_provider.js';
import { FishAudioProvider } from './fish_audio_provider.js';
import { EdgeTTSProvider } from './edge_tts_provider.js';

const BUILTINS = {
    gpt_sovits: GPTSoVITSProvider, elevenlabs: ElevenLabsProvider, minimax: MiniMaxProvider,
    doubao: DoubaoProvider, fish: FishAudioProvider, fish_audio: FishAudioProvider,
    edge: EdgeTTSProvider, edge_tts: EdgeTTSProvider,
};

export const ProviderManager = {
    setActiveProvider(providerId) {
        const context = window.SillyTavern?.getContext?.();
        if (!context?.extensionSettings) throw new Error('酒馆设置尚未就绪');
        const config = context.extensionSettings.st_direct_tts ??= {};
        config.active_provider = providerId;
        context.saveSettingsDebounced?.();
        window.TTS_PromptInjector?.refreshAndInject?.();
        this.onProviderChanged?.(providerId);
    },

    /**
     * 动态扩展 Provider 注册表 (id -> 工厂函数或类)
     */
    registry: Object.create(null),

    /**
     * 注册第三方/扩展 TTS Provider
     * @param {string} id - 供应商唯一标识 (如 'elevenlabs', 'edge', 'custom_tts')
     * @param {Function} factory - 接收 providerConfig 返回 Provider 实例的工厂函数或类构造器
     */
    registerProvider(id, factory) {
        if (!id || typeof factory !== 'function') {
            console.error(`[ProviderManager] 注册 Provider 失败: 无效的 id 或 factory`);
            return;
        }
        this.registry[id] = factory;
        console.log(`[ProviderManager] ✅ 成功注册扩展 Provider: ${id}`);
    },

    getCurrentProvider() {
        return this.getProviderForCharacter(null);
    },

    getProviderForCharacter(charName, override = null) {
        const config = window.SillyTavern?.getContext?.()?.extensionSettings?.st_direct_tts || {};
        const model = override || (charName && window.TTS_State?.CACHE?.mappings?.[charName]);
        let id = config.active_provider || 'gpt_sovits';
        if (model) {
            if (model.includes(':')) id = model.split(':', 1)[0].toLowerCase();
            else if (model.startsWith('minimax_')) id = 'minimax';
            else if (model.startsWith('fish_')) id = 'fish_audio';
            else id = 'gpt_sovits';
        }
        const settings = config.provider_settings?.[id] || {};
        const Factory = this.registry[id];
        if (Factory) {
            try {
                return Factory.prototype ? new Factory(settings) : Factory(settings);
            } catch (err) { console.warn('[ProviderManager] 扩展供应商初始化失败', id, err); }
        }
        const Provider = Object.hasOwn(BUILTINS, id) ? BUILTINS[id] : GPTSoVITSProvider;
        return new Provider(settings);
    },
};
