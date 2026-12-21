import { DIRECTOR_STORAGE_KEY } from './director_client.js';

export const RUNTIME_KEY = 'echocore_runtime_mode';

// 和导演、朗读设置一样按当前浏览器保存。首次选择必须早于后端设置同步。
export function initRuntimeMode(existingSettings, storage) {
    const saved = storage.getItem(RUNTIME_KEY);
    const upgraded = Object.keys(existingSettings || {}).length > 0 ||
        ['tts_bubble_style', 'tts_plugin_remote_config', 'tts_reading_settings', DIRECTOR_STORAGE_KEY]
            .some(key => storage.getItem(key) !== null);
    const mode = saved === 'lite' || saved === 'full' ? saved : upgraded ? 'full' : 'lite';
    if (mode !== saved) storage.setItem(RUNTIME_KEY, mode);
    if (mode === 'lite' && !storage.getItem(DIRECTOR_STORAGE_KEY)) {
        storage.setItem(DIRECTOR_STORAGE_KEY, JSON.stringify({ enabled: false, llmSource: 'rule_only' }));
    }
    return mode;
}
