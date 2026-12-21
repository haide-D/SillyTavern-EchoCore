import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { TTS_Scheduler } from '../frontend/js/scheduler.js';
import { ProviderManager } from '../frontend/js/providers/provider_manager.js';
import { FulltextRecording, recordingKey, scriptRecordingKey } from '../frontend/js/fulltext_recording.js';
import { TTS_Reading } from '../frontend/js/reading_controller.js';

// ==================== 1. Scheduler 纯数据队列（严禁依赖 $ / DOM） ====================
// 刻意不定义 globalThis.$，验证 requestAudio 与 enqueueTask 彻底移除了 $('<span>') hack
delete globalThis.$;

const emittedEvents = [];
const generatedCalls = [];

globalThis.localStorage = { getItem: () => null, setItem() {} };
globalThis.window = {
    TTS_State: {
        CACHE: {
            models: {},
            mappings: { '林夏': 'mockcloud:voice_linxia', '旁白': 'mockcloud:voice_narrator' },
            settings: { enabled: true, default_lang: 'zh' },
            audioMemory: {},
            pendingTasks: new Set(),
        },
    },
    TTS_Utils: { showNotification() {} },
    TTS_Parser: { updateState() {} },
    EchoCore: { emit(name, payload) { emittedEvents.push({ name, payload }); } },
};

ProviderManager.registerProvider('mockcloud', () => ({
    name: 'MockCloud',
    validateModel: () => true,
    async checkCache() { return { cached: false }; },
    async generateAudio(task) {
        generatedCalls.push({ key: task.key, charName: task.charName, text: task.text, emotion: task.emotion, hasBtn: '$btn' in task });
        if (task.text === 'FAIL_ME') throw new Error('模拟合成失败');
        return { audioUrl: `/audio/mock_${generatedCalls.length}.wav`, filename: `mock_${generatedCalls.length}.wav` };
    },
}));

const controller = new AbortController();
const res1 = await TTS_Scheduler.requestAudio(
    { charName: '林夏', text: '纯数据调度无需 jQuery', emotion: 'happy' },
    controller.signal
);
assert.equal(res1.audioUrl, '/audio/mock_1.wav');
assert.equal(generatedCalls.length, 1);
assert.equal(generatedCalls[0].hasBtn, false, 'pure-data task must not carry fake $btn');
assert.ok(emittedEvents.some(e => e.name === 'task:ready' && e.payload.speaker === '林夏'));

// 一级缓存命中不再重复请求供应商
const res1Cached = await TTS_Scheduler.requestAudio(
    { charName: '林夏', text: '纯数据调度无需 jQuery', emotion: 'happy' },
    controller.signal
);
assert.equal(res1Cached.audioUrl, '/audio/mock_1.wav');
assert.equal(generatedCalls.length, 1);

// 失败路径触发 speech:error 且不依赖 $btn
await assert.rejects(
    TTS_Scheduler.requestAudio({ charName: '林夏', text: 'FAIL_ME', emotion: 'sad' }, controller.signal),
    /模拟合成失败/
);
assert.ok(emittedEvents.some(e => e.name === 'speech:error' && e.payload.speaker === '林夏'));

// 向后兼容：传统气泡 addToQueue($btn) 仍正常工作并更新 DOM 状态
const attrs = { 'data-status': 'waiting', 'data-text': '气泡向后兼容测试' };
const dataBag = { 'voice-name': '林夏', 'voice-emotion': 'default' };
const classes = new Set();
const fakeBtn = {
    attr(k, v) { if (v === undefined) return attrs[k]; attrs[k] = v; return this; },
    data(k, v) { if (v === undefined) return dataBag[k]; dataBag[k] = v; return this; },
    addClass(c) { c.split(/\s+/).filter(Boolean).forEach(x => classes.add(x)); return this; },
    removeClass(c) { c.split(/\s+/).filter(Boolean).forEach(x => classes.delete(x)); return this; },
    css() { return this; },
};
TTS_Scheduler.addToQueue(fakeBtn);
TTS_Scheduler.run();
await new Promise(r => setTimeout(r, 20));
assert.equal(attrs['data-status'], 'ready');
assert.equal(attrs['data-audio-url'], '/audio/mock_3.wav');
assert.equal(attrs['data-server-filename'], 'mock_3.wav');

// ==================== 2. recordingKey 前端本地 SHA-256（零 /identity 网络请求） ====================
const fetchCalls = [];
window.TTS_API = {
    _url: p => `http://127.0.0.1:3000${p}`,
    _headers: extra => ({ ...extra }),
};

globalThis.fetch = async (url, init = {}) => {
    fetchCalls.push({ url, method: init.method || 'GET', body: init.body });
    throw new Error(`unexpected fetch: ${url}`);
};

const sampleSnapshot = { id: 3, chatId: 'chat-local', raw: '测试正文内容', swipe: 0 };
const localKey = await recordingKey(sampleSnapshot, { characterId: 1, groupId: null, getCurrentChatId: () => 'chat-local' });
assert.match(localKey, /^[a-f0-9]{64}$/);
assert.equal(fetchCalls.length, 0, 'recordingKey must compute SHA-256 locally without calling /identity');

// 验证与 Python hashlib.sha256 / Node crypto.createHash 字节一致
const expectedIdentity = JSON.stringify([
    [
        'fulltext-v1',
        [
            'voice-config-v2',
            Object.entries(window.TTS_State.CACHE.mappings).sort(([a], [b]) => a.localeCompare(b)),
            ['elevenlabs', undefined, 'eleven_v3', '811c9dc5', undefined, 0.5, true],
        ],
        ['director-v2', '', 'think,thinking,analysis,status,options,system', 'zh', undefined, [undefined, undefined]],
    ],
    'chat-local', 1, null, 3, 0, '测试正文内容',
]);
assert.equal(localKey, crypto.createHash('sha256').update(expectedIdentity, 'utf8').digest('hex'));

// ==================== 3. 50 条消息挂载批量恢复仅发 1 次 batch-status 请求 ====================
fetchCalls.length = 0;
const chatMessages = Array.from({ length: 50 }, (_, i) => ({
    is_user: false,
    is_system: false,
    mes: `第 ${i} 条 AI 故事消息正文`,
    swipe_id: 0,
}));
const fakeNodes = chatMessages.map((_, i) => ({
    isConnected: true,
    getAttribute: attr => (attr === 'mesid' ? String(i) : null),
    querySelector: sel => (sel === '.tts-reading-bar' ? {} : null), // 假定控制条已挂载
}));

globalThis.document = {
    querySelectorAll: sel => (sel === '#chat .mes' ? fakeNodes : []),
};
window.SillyTavern = {
    getContext: () => ({ chatId: 'chat-batch-50', characterId: 0, groupId: null, chat: chatMessages, extensionSettings: {} }),
};

const restoredSnapshots = [];
const originalShowRecording = TTS_Reading.showRecording;
TTS_Reading.showRecording = (snapshot, key) => {
    restoredSnapshots.push({ id: snapshot.id, key });
};

let batchRequestCount = 0;
let batchKeysReceived = [];
globalThis.fetch = async (url, init = {}) => {
    fetchCalls.push({ url, method: init.method || 'GET', body: init.body });
    if (url.endsWith('/api/fulltext-audio/batch-status')) {
        batchRequestCount++;
        const parsedBody = JSON.parse(init.body);
        batchKeysReceived = parsedBody.keys;
        const exists = {};
        parsedBody.keys.forEach((k, idx) => { exists[k] = idx === 0 || idx === 49; });
        return Response.json({ exists });
    }
    throw new Error(`unexpected fetch during batch restore: ${url}`);
};

try {
    TTS_Reading.mount();
    // 等待 50ms 防抖批量恢复完成
    await new Promise(r => setTimeout(r, 120));
} finally {
    TTS_Reading.showRecording = originalShowRecording;
}

assert.equal(batchRequestCount, 1, '50 messages must be coalesced into 1 batch-status request');
assert.equal(batchKeysReceived.length, 50);
assert.equal(restoredSnapshots.length, 2);
assert.deepEqual(restoredSnapshots.map(r => r.id).sort((a, b) => a - b), [0, 49]);

// 旧后端返回 404 时，batchExists 安全降级逐条 exists()
const fallbackHits = [];
globalThis.fetch = async (url) => {
    if (url.endsWith('/api/fulltext-audio/batch-status')) return new Response(null, { status: 404 });
    fallbackHits.push(url);
    return Response.json({ exists: url.includes('k1') });
};
const degraded = await FulltextRecording.batchExists(['k1', 'k2']);
assert.deepEqual(degraded, { k1: true, k2: false });
assert.equal(fallbackHits.length, 2);

// 4. 浏览器端唯一合并路径，修订后录音标识随版本改变。
const revision = '2026-12-21T12:00:00.123456+00:00';
const updatedKey = await scriptRecordingKey(localKey, { source: 'user_edited', updated_at: revision });
assert.equal(updatedKey, crypto.createHash('sha256').update(localKey + ':' + revision).digest('hex'));
assert.notEqual(updatedKey, localKey);
const saveTrace = [];
let audioContextCreated = 0;
window.AudioContext = class MockAudioContext {
    constructor() { audioContextCreated++; }
    async decodeAudioData() {
        return {
            length: 4,
            numberOfChannels: 1,
            getChannelData: () => new Float32Array([0.1, -0.1, 0.2, -0.2]),
        };
    }
    async close() {}
};

let uploadedBlob = null;
globalThis.fetch = async (url, init = {}) => {
    saveTrace.push({ url, method: init.method || 'GET' });
    if (url.startsWith('/audio/')) {
        return new Response(new Uint8Array([1, 2, 3, 4]));
    }
    if (init.method === 'PUT' && url.endsWith(`/api/fulltext-audio/${localKey}`)) {
        uploadedBlob = init.body;
        return Response.json({ exists: true });
    }
    throw new Error(`unexpected fetch during audio upload: ${url}`);
};

const fallbackResult = await FulltextRecording.save(localKey, ['/audio/seg1.mp3', '/audio/seg2.mp3'], new AbortController().signal);
assert.equal(fallbackResult.exists, true);
assert.equal(audioContextCreated, 1, 'must merge once');
assert.ok(uploadedBlob instanceof Blob);
assert.equal(uploadedBlob.type, 'audio/wav');
assert.equal(uploadedBlob.size, 44 + 8 * 2); // WAV header (44B) + 2 segments * 4 frames * 2 bytes
assert.deepEqual(saveTrace.map(t => `${t.method} ${t.url}`), [
    'GET /audio/seg1.mp3',
    'GET /audio/seg2.mp3',
    `PUT http://127.0.0.1:3000/api/fulltext-audio/${localKey}`,
]);

// ==================== 5. TTS_Reading.playAudioScript 脱离消息 DOM 直接播放 AudioScript ====================
const readingEvents = [];
const playedUrls = [];
window.TTS_Scheduler = TTS_Scheduler;
window.TTS_Events = {
    async playAudio(key, audioUrl) {
        playedUrls.push({ key, audioUrl });
        return true;
    },
    stopAudio() {},
    pauseAudio() {},
    resumeAudio() {},
};
window.EchoCore = {
    emit(name, payload) { readingEvents.push({ name, payload }); },
    stage: {
        playBgm(track) { readingEvents.push({ name: 'stage:bgm', payload: { track } }); return Promise.resolve(); },
        playSfx(sfxId) { readingEvents.push({ name: 'stage:sfx', payload: { sfxId } }); },
    },
};

const scriptRes = await TTS_Reading.playAudioScript(null, {
    script_id: 'standalone_1',
    source: 'protocol',
    scene: { bgm: 'rain_night', mood: 'tense' },
    segments: [
        { speaker: '旁白', text: '脱离消息 DOM 的旁白。', emotion: 'default', sfx: 'knock', pause_ms: 10 },
        { speaker: '林夏', text: '脱离消息 DOM 的对白。', emotion: 'whisper', audio_url: '/audio/prebuilt.wav' },
    ],
}, '剧本直放');

assert.equal(scriptRes.completed, true);
assert.equal(playedUrls.length, 2);
assert.equal(playedUrls[1].audioUrl, '/audio/prebuilt.wav');
assert.ok(readingEvents.some(e => e.name === 'script:start' && e.payload.scriptId === 'standalone_1'));
assert.ok(readingEvents.some(e => e.name === 'stage:bgm' && e.payload.track === 'rain_night'));
assert.ok(readingEvents.some(e => e.name === 'stage:sfx' && e.payload.sfxId === 'knock'));
assert.equal(readingEvents.filter(e => e.name === 'script:segment').length, 2);
assert.equal(readingEvents.filter(e => e.name === 'speech:start').length, 2);
assert.equal(readingEvents.filter(e => e.name === 'speech:end').length, 2);
assert.ok(readingEvents.some(e => e.name === 'script:end' && e.payload.completed === true));

console.log('Pure-data scheduler, local SHA-256, 50-message batch restore, browser WAV upload, and playAudioScript tests passed.');

const same = { charName: '林夏', text: '同句不同音色' };
const one = await TTS_Scheduler.requestAudio({...same, voice_override:'mockcloud:a'}, new AbortController().signal);
const two = await TTS_Scheduler.requestAudio({...same, voice_override:'mockcloud:b'}, new AbortController().signal);
assert.notEqual(one.key, two.key);
assert.notEqual(one.audioUrl, two.audioUrl);

// 绑定为 mockcloud 的角色临时切到 Edge，实际发送的音色与缓存隔离。
const callsToEdge = [];
window.TTS_API.generateAudio = async params => {
    callsToEdge.push(params);
    return { blob: new Blob(['test']), filename: 'edge_test.mp3' };
};
for (const voice of ['edge:voice1', 'edge:voice2', 'edge:voice1']) {
    const res = await TTS_Scheduler.requestAudio({ ...same, voice_override: voice }, new AbortController().signal);
    assert.ok(res.audioUrl.startsWith('blob:'));
}
assert.deepEqual(callsToEdge.map(item => [item.provider, item.voice_id]), [['edge_tts','voice1'], ['edge_tts','voice2']]);
assert.equal(window.TTS_State.CACHE.mappings['林夏'], 'mockcloud:voice_linxia');
