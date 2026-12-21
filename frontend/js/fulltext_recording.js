// frontend/js/fulltext_recording.js
import { getReadingSettings } from './reading_text.js';
import { cardVoiceKey } from './card_voices.js';
import { elevenLabsCredentialFingerprint } from './providers/elevenlabs_provider.js';
import { sha256Hex } from './sha256.js';

const BATCH_STATUS_LIMIT = 200;

export function hasBodyMarkers(raw, settings = getReadingSettings()) {
    return Boolean(settings.startMarker && settings.endMarker &&
        raw.includes(settings.startMarker) && raw.includes(settings.endMarker));
}

// 成品标识包含声音配置的不可逆版本，不保存密钥。
// v4.0 起在前端本地直接计算 UTF-8 SHA-256，与后端 hashlib.sha256 100% 字节一致，免除正文网络往返。
export async function recordingKey(snapshot, context = {}) {
    const reading = getReadingSettings();
    const readingVariant = reading.enableEmotionalNarration
        ? ['emotional-narration-v1', reading.narrator, window.TTS_State?.CACHE?.mappings?.[reading.narrator]] : 'fulltext-v1';
    const cache = window.TTS_State?.CACHE || {};
    const mappings = Object.entries(cache.mappings || {}).sort(([left], [right]) => left.localeCompare(right));
    const eleven = cache.settings?.elevenlabs_tts || {};
    const voiceVariant = ['voice-config-v2', mappings, ['elevenlabs', eleven.api_base,
        eleven.model || 'eleven_v3', elevenLabsCredentialFingerprint(eleven.api_key),
        eleven.default_voice_id, eleven.stability ?? 0.5, eleven.audio_tags !== false]];
    const variant = [readingVariant, voiceVariant];
    const card = cardVoiceKey(context, snapshot);
    if (card) variant.push(['card-voices-v1', card]);
    // 模板正文同样受旁白、速度与排除规则影响，切换后不能沿用旧成品。
    const source = hasBodyMarkers(snapshot.raw, reading)
        ? ['template-v2', reading.startMarker, reading.endMarker] : ['director-v2'];
    variant.push([...source, reading.narrator, reading.excludeTags, cache.settings?.default_lang,
        cache.settings?.sovits_text_split_method, mappings.map(([name]) => window.TTS_PromptInjector?.getModelSpeed?.(name))]);
    const identity = JSON.stringify([variant, context.getCurrentChatId?.() || snapshot.chatId,
        context.characterId, context.groupId, snapshot.id, snapshot.swipe, snapshot.raw]);
    return sha256Hex(identity);
}

export async function mergeAudio(urls, signal) {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    const context = new AudioContextClass({ sampleRate: 24000 });
    const parts = [];
    let frames = 0;
    try {
        for (const url of urls) {
            signal?.throwIfAborted?.();
            const response = await fetch(url, { signal });
            if (!response.ok) throw new Error('无法读取已生成的语音片段');
            const buffer = await context.decodeAudioData(await response.arrayBuffer());
            signal?.throwIfAborted?.();
            frames += buffer.length;
            if (frames * 2 + 44 > 200 * 1024 * 1024) throw new Error('完整音频超过 200MB，请缩短正文');
            const pcm = new Int16Array(buffer.length);
            const channels = Array.from({ length: buffer.numberOfChannels }, (_, channel) => buffer.getChannelData(channel));
            for (let i = 0; i < buffer.length; i++) {
                const sample = channels.reduce((sum, channel) => sum + channel[i], 0) / channels.length;
                pcm[i] = Math.round(Math.max(-1, Math.min(1, sample)) * 32767);
            }
            parts.push(pcm);
        }
        const header = new ArrayBuffer(44);
        const view = new DataView(header);
        const ascii = (offset, str) => [...str].forEach((c, i) => view.setUint8(offset + i, c.charCodeAt(0)));
        ascii(0, 'RIFF'); view.setUint32(4, frames * 2 + 36, true); ascii(8, 'WAVE');
        ascii(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
        view.setUint16(22, 1, true); view.setUint32(24, 24000, true); view.setUint32(28, 48000, true);
        view.setUint16(32, 2, true); view.setUint16(34, 16, true);
        ascii(36, 'data'); view.setUint32(40, frames * 2, true);
        return new Blob([header, ...parts], { type: 'audio/wav' });
    } finally { await context.close(); }
}

export function scriptRecordingKey(baseKey, script) {
    if (!script?.updated_at || script.fallback || !['ai_director', 'user_edited'].includes(script.source)) return baseKey;
    return sha256Hex(baseKey + ':' + script.updated_at);
}

export const FulltextRecording = {
    async exists(key) {
        const response = await fetch(window.TTS_API._url(`/api/fulltext-audio/${key}/status`), {
            headers: window.TTS_API._headers?.() || {},
        });
        if (!response.ok) throw new Error('无法读取全文音频记录，请确认后端已更新并重启');
        return (await response.json()).exists;
    },

    /**
     * 一次批量查询最多 200 条全文录音存在状态；若旧后端返回 404/405，自动安全降级为逐条 exists()。
     * @param {string[]} keys
     * @returns {Promise<Record<string, boolean>>}
     */
    async batchExists(keys, scripts = {}, resolved = {}) {
        const uniqueKeys = [...new Set((keys || []).filter(k => typeof k === 'string' && k.length > 0))];
        if (!uniqueKeys.length) return {};

        const result = {};
        for (let offset = 0; offset < uniqueKeys.length; offset += BATCH_STATUS_LIMIT) {
            const chunk = uniqueKeys.slice(offset, offset + BATCH_STATUS_LIMIT);
            const response = await fetch(window.TTS_API._url('/api/fulltext-audio/batch-status'), {
                method: 'POST',
                headers: window.TTS_API._headers({ 'Content-Type': 'application/json' }),
                body: JSON.stringify({ keys: chunk, scripts: Object.fromEntries(chunk.filter(k => scripts[k]).map(k => [k, scripts[k]])) }),
            });

            if (response.status === 404 || response.status === 405 || response.status === 501) {
                for (const key of chunk) {
                    try {
                        result[key] = Boolean(await this.exists(key));
                    } catch {
                        result[key] = false;
                    }
                }
                continue;
            }

            if (!response.ok) {
                throw new Error(`批量读取全文音频记录失败 (HTTP ${response.status})`);
            }

            const data = await response.json();
            const map = data?.exists && typeof data.exists === 'object' ? data.exists : {};
            for (const key of chunk) {
                resolved[key] = data.resolved?.[key] || key;
                result[key] = Boolean(map[key]);
            }
        }
        return result;
    },

    url(key) { return window.TTS_API._url(`/api/fulltext-audio/${key}`); },

    async save(key, urls, signal) {
        const blob = await mergeAudio(urls, signal);
        const response = await fetch(this.url(key), {
            method: 'PUT',
            body: blob,
            signal,
            headers: window.TTS_API._headers({ 'Content-Type': 'audio/wav' }),
        });
        if (!response.ok) throw new Error('完整音频保存失败，请检查后端空间及版本');
        return response.json().catch(() => ({ exists: true }));
    },
};
