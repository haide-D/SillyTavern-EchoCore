import assert from 'node:assert/strict';

// 1. 测试 TTS_State 有界 LRU Blob URL 回收
const revokedUrls = [];
const origRevoke = URL.revokeObjectURL;
const origCreate = URL.createObjectURL;
URL.revokeObjectURL = (u) => { revokedUrls.push(u); };
URL.createObjectURL = () => `blob:mock-${Math.random().toString(16).slice(2)}`;

globalThis.window = {
    location: { protocol: 'http:', hostname: '127.0.0.1' },
    addEventListener() {},
};
globalThis.localStorage = {
    _store: new Map(),
    getItem(k) { return this._store.has(k) ? this._store.get(k) : null; },
    setItem(k, v) { this._store.set(k, String(v)); },
    removeItem(k) { this._store.delete(k); },
};

const { TTS_State } = await import('../frontend/js/state.js');
TTS_State.maxAudioMemoryEntries = 10;
for (let i = 0; i < 13; i++) {
    TTS_State.setAudioMemory(`k${i}`, `blob:test-${i}`);
}
assert.equal(Object.keys(TTS_State.CACHE.audioMemory).length, 10, 'LRU 应将 audioMemory 控制在上限内');
assert.deepEqual(revokedUrls.slice(0, 3), ['blob:test-0', 'blob:test-1', 'blob:test-2'], '淘汰最旧键时必须调用 revokeObjectURL');
const clearedCount = TTS_State.clearAudioMemory();
assert.equal(clearedCount, 10);
assert.equal(Object.keys(TTS_State.CACHE.audioMemory).length, 0);

// 2. 测试 GPTSoVITSProvider 修复：task.charName 独立语速 + 非中文语言码一致 + 透传模型标识
window.TTS_State = TTS_State;
TTS_State.CACHE.settings.default_lang = 'Japanese';
TTS_State.CACHE.mappings = { Alice: 'Model_Alice', Guide: 'edge:zh-CN-XiaoxiaoNeural' };
TTS_State.CACHE.models = {
    Model_Alice: { gpt_path: '/m/alice.ckpt', sovits_path: '/m/alice.pth', languages: {} },
};
let speedQueriedFor = null;
window.TTS_PromptInjector = {
    getModelSpeed(name) { speedQueriedFor = name; return 1.25; },
};
const capturedCheckParams = [];
const capturedGenParams = [];
window.TTS_API = {
    apiToken: 'secret-ws-token',
    async checkCache(p) { capturedCheckParams.push(p); return { cached: false }; },
    async generateAudio(p) { capturedGenParams.push(p); return { blob: new Blob(['x']), filename: 'a.wav' }; },
};

const { GPTSoVITSProvider } = await import('../frontend/js/providers/gpt_sovits_provider.js');
const sovits = new GPTSoVITSProvider({});
const task = {
    charName: 'Alice',
    text: 'おはよう',
    emotion: 'happy',
    selectedRef: { path: '/m/alice/ref.wav', text: 'ref' },
};
await sovits.checkCache(task, TTS_State.CACHE.models.Model_Alice);
await sovits.generateAudio(task, TTS_State.CACHE.models.Model_Alice);

assert.equal(speedQueriedFor, 'Alice', '应优先按 task.charName 获取角色独立语速');
assert.equal(capturedCheckParams[0].speed, 1.25);
assert.equal(capturedCheckParams[0].text_lang, 'ja', 'checkCache 与 generateAudio 必须使用一致的非中文语种');
assert.equal(capturedGenParams[0].text_lang, 'ja');
assert.equal(capturedGenParams[0].model_name, 'Model_Alice');
assert.equal(capturedGenParams[0].gpt_path, '/m/alice.ckpt');
assert.equal(capturedGenParams[0].sovits_path, '/m/alice.pth');

// 3. 测试 EdgeTTSProvider 与 ProviderManager 分发
const { ProviderManager } = await import('../frontend/js/providers/provider_manager.js');
const edgeProvider = ProviderManager.getProviderForCharacter('Guide');
assert.equal(edgeProvider.name, 'Edge-TTS');
await edgeProvider.generateAudio({ charName: 'Guide', text: '欢迎使用 EchoCore', emotion: 'happy' });
assert.equal(capturedGenParams[1].provider, 'edge_tts');
assert.equal(capturedGenParams[1].voice_id, 'zh-CN-XiaoxiaoNeural');

// 4. 测试 WebSocketManager 自动附带 token 且 4401 不触发重连
const createdWsUrls = [];
class FakeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    constructor(url) {
        this.url = url;
        this.readyState = FakeWebSocket.OPEN;
        createdWsUrls.push(url);
    }
    close() {}
    send() {}
}
globalThis.WebSocket = FakeWebSocket;
TTS_State.CACHE.API_URL = 'https://tts.example.com';
const { WebSocketManager } = await import('../frontend/js/websocket_manager.js');
WebSocketManager.connect('Alice');
assert.equal(createdWsUrls[0], 'wss://tts.example.com/api/ws/phone_call/Alice?token=secret-ws-token');
WebSocketManager.reconnectAttempts = 0;
WebSocketManager.ws.onclose({ code: 4401, reason: 'Unauthorized', wasClean: true });
assert.equal(WebSocketManager.reconnectTimer, null, '4401 鉴权失败后不得进入无限重连');
WebSocketManager.disconnect();

// 5. 测试 BGM Web Audio API 混音/闪避与降级行为
const gainCalls = [];
class FakeGainNode {
    constructor() {
        this.gain = {
            value: 1,
            cancelScheduledValues: () => {},
            setValueAtTime: (v) => { this.gain.value = v; },
            linearRampToValueAtTime: (v) => { this.gain.value = v; gainCalls.push(v); },
        };
    }
    connect() {}
}
class FakeAnalyser {
    constructor() { this.fftSize = 256; }
    connect() {}
    getByteTimeDomainData(buf) { buf.fill(192); }
}
class FakeAudioContext {
    constructor() { this.currentTime = 0; this.state = 'running'; }
    createMediaElementSource() { return { connect() {} }; }
    createGain() { return new FakeGainNode(); }
    createAnalyser() { return new FakeAnalyser(); }
    resume() { return Promise.resolve(); }
}
window.AudioContext = FakeAudioContext;
globalThis.document = {
    createElement(tag) {
        if (tag === 'audio') {
            return { loop: false, volume: 1, pause() {}, removeAttribute() {}, load() {}, play: () => Promise.resolve() };
        }
        return {};
    },
    body: { getAttribute: () => 'default', setAttribute() {} },
    querySelector: () => null,
};

const { BGM } = await import('../frontend/js/bgm_player.js');
BGM.setVolume(0.5);
const audioEl = BGM.ensureAudio();
assert.equal(audioEl.volume, 0.5, '启用 Web Audio 后 audio.volume 必须保持用户设定值');
BGM.playing = true;
assert.ok(BGM.getAudioLevel() > 0.5, '播放态应能通过 AnalyserNode 读取归一化实时音量包络');
BGM.setDuckConfig({ enabled: true, level: 0.25, releaseDelayMs: 0 });
BGM.setDucking(true);
BGM.setDucking(true); // 嵌套引用计数
assert.equal(BGM.duckGain.gain.value, 0.25);
BGM.setDucking(false); // 仍有一层占用，不应恢复
assert.equal(BGM.duckGain.gain.value, 0.25);
BGM.setDucking(false); // 计数归零，平滑恢复
assert.equal(BGM.duckGain.gain.value, 1.0);
assert.equal(audioEl.volume, 0.5, '闪避与恢复全程不破坏 audio.volume');

// 6. 测试 TTS_Parser 增量扫描与未变更跳过缓存
let htmlStore = new Map();
const makeEl = (html) => {
    const el = { isConnected: true, nodeType: 1 };
    htmlStore.set(el, html);
    return el;
};
const elA = makeEl('[Alice, happy] “你好呀！”');
const elB = makeEl('普通纯文本旁白无标签');
globalThis.$ = (target) => {
    if (typeof target === 'string') {
        if (target === '.mes_text, .message-body, .markdown-content, #chat .mes_text, .mes .text') {
            return { each(fn) { fn.call(elA, 0, elA); fn.call(elB, 1, elB); } };
        }
        return { length: 0, append() {}, on() {}, each() {} };
    }
    return {
        html(val) {
            if (val === undefined) return htmlStore.get(target);
            htmlStore.set(target, val);
        },
    };
};
window.TTS_Utils = { getStyleContent: () => '' };
window.TTS_Scheduler = { getTaskKey: (c, t, e) => `${c}_${e}_${t}`, scanAndSchedule() {} };
TTS_State.CACHE.settings.enabled = true;
TTS_State.CACHE.settings.auto_generate = false;

const { TTS_Parser } = await import('../frontend/js/dom_parser.js');
TTS_Parser.scan([elA]);
assert.ok(htmlStore.get(elA).includes('class="voice-bubble'), '增量扫描应正确渲染目标消息气泡');
const metricsAfterFirst = TTS_Parser.getScanMetrics();
assert.equal(metricsAfterFirst.incrementalScans, 1);
assert.equal(metricsAfterFirst.nodesMutated, 1);

// 再次扫描未变更节点应命中签名跳过
TTS_Parser.scan([elA]);
const metricsAfterSecond = TTS_Parser.getScanMetrics();
assert.equal(metricsAfterSecond.nodesSkippedUnchanged, 1, '内容未变更节点必须 O(1) 跳过正则扫描');

// 同源 iframe 按钮和宿主共用点击处理，不注册跨窗口播放监听。
const { TTS_Events } = await import('../frontend/js/events.js');
assert.equal(TTS_Events.bindMessageEvents, undefined);
assert.equal(typeof TTS_Events.handleBubbleClick, 'function');

// 模拟追加一条消息。只将新节点传给气泡和朗读控件。
let observed;
globalThis.MutationObserver = class {
    constructor(fn) { observed = fn; }
    observe() {}
};
const message = { isConnected: true };
const chat = { querySelectorAll: () => { throw new Error('不应扫描全部历史'); } };
const added = { nodeType: 1, closest: selector => selector === '#chat .mes' ? message :
    selector.startsWith('.mes_text') ? added : null };
document.querySelector = () => chat;
let rendered, mounted;
TTS_Parser._executeScan = targets => { rendered = targets; };
TTS_Parser.onMessagesChanged = nodes => { mounted = [...nodes]; };
TTS_Parser.startObserver();
observed([{ type: 'childList', target: chat, addedNodes: [added] }]);
await new Promise(r => setTimeout(r, 200));
assert.deepEqual(rendered, [added]);
assert.deepEqual(mounted, [message]);

URL.revokeObjectURL = origRevoke;
URL.createObjectURL = origCreate;
console.log('Hardening & Platform frontend tests passed (LRU blob cache, SoVITS speed/lang/isolation, Edge-TTS, WS auth, BGM Web Audio ducking, incremental parser, shared listener).');
