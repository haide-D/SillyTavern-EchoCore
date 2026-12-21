// static/js/state.js
const DEFAULT_MAX_AUDIO_CACHE = 180;

function safeRevokeObjectUrl(url) {
    if (typeof url === 'string' && url.startsWith('blob:') && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        try { URL.revokeObjectURL(url); } catch { /* ignore */ }
    }
}

export const TTS_State = {
    // 核心缓存数据
    CACHE: {
        models: {},
        mappings: {},
        settings: {
            auto_generate: true,
            enabled: true,
            iframe_mode: false // 显式初始化
        },
        audioMemory: {},
        pendingTasks: new Set(),
        API_URL: "" // 添加 API_URL 字段供其他模块使用
    },

    // 当前加载的模型记录
    CURRENT_LOADED: {
        gpt_path: null,
        sovits_path: null
    },

    // 有界 LRU 音频 Blob URL 索引，避免长时间对话导致浏览器内存泄漏
    _audioOrder: [],
    maxAudioMemoryEntries: DEFAULT_MAX_AUDIO_CACHE,

    setAudioMemory(key, audioUrl, deferTrim = false) {
        if (!key || !audioUrl) return audioUrl;
        const mem = this.CACHE.audioMemory;
        const prev = mem[key];
        if (prev && prev !== audioUrl) {
            safeRevokeObjectUrl(prev);
        }
        mem[key] = audioUrl;

        const existingIdx = this._audioOrder.indexOf(key);
        if (existingIdx !== -1) this._audioOrder.splice(existingIdx, 1);
        this._audioOrder.push(key);

        // 连续朗读期间仍需保留前面片段用于回放与合并。
        if (!deferTrim) this.trimAudioMemory();
        return audioUrl;
    },

    trimAudioMemory() {
        const limit = Math.max(10, Number(this.maxAudioMemoryEntries) || DEFAULT_MAX_AUDIO_CACHE);
        while (this._audioOrder.length > limit) this.revokeAudioMemory(this._audioOrder[0]);
    },

    touchAudioMemory(key) {
        if (!key || !Object.prototype.hasOwnProperty.call(this.CACHE.audioMemory, key)) return null;
        const idx = this._audioOrder.indexOf(key);
        if (idx !== -1) {
            this._audioOrder.splice(idx, 1);
            this._audioOrder.push(key);
        }
        return this.CACHE.audioMemory[key];
    },

    revokeAudioMemory(key) {
        if (!key) return false;
        const mem = this.CACHE.audioMemory;
        const had = Object.prototype.hasOwnProperty.call(mem, key);
        if (this.CACHE.audioFilenames) delete this.CACHE.audioFilenames[key];
        if (had) {
            safeRevokeObjectUrl(mem[key]);
            delete mem[key];
        }
        const idx = this._audioOrder.indexOf(key);
        if (idx !== -1) this._audioOrder.splice(idx, 1);
        return had;
    },

    clearAudioMemory() {
        const mem = this.CACHE.audioMemory;
        let count = 0;
        for (const key of Object.keys(mem)) {
            safeRevokeObjectUrl(mem[key]);
            delete mem[key];
            count++;
        }
        this._audioOrder.length = 0;
        this.CACHE.audioFilenames = {};
        return count;
    },

    getAudioMemoryStats() {
        const keys = Object.keys(this.CACHE.audioMemory);
        const blobCount = keys.filter(k => String(this.CACHE.audioMemory[k] || '').startsWith('blob:')).length;
        return {
            total: keys.length,
            blobCount,
            limit: this.maxAudioMemoryEntries,
        };
    },

    // 提供一个简单的初始化/重置方法（预留未来使用）
    init() {
        console.log("✅ [State] 状态管理模块已就绪");
    }
};
