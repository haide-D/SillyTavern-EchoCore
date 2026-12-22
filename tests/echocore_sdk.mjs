import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { sha256Hex, sha256HexSync } from '../frontend/js/sha256.js';
import { normalizeAudioScript, parseEchoProtocol, extractVoiceSpecs } from '../frontend/js/audio_script.js';
import { TTS_Parser } from '../frontend/js/dom_parser.js';
import { TTS_Events } from '../frontend/js/events.js';
import {
    EchoCore,
    installEchoCore,
    registerEchoSlashCommands,
    resetEchoCoreStateForTests,
} from '../frontend/js/echocore_sdk.js';

// ==================== 1. SHA-256 与 Node crypto 一致性测试（含无 crypto.subtle 回退） ====================
const samples = [
    '',
    'hello world',
    'a'.repeat(55),
    'a'.repeat(56),
    'a'.repeat(64),
    'a'.repeat(1000),
    '门外突然传来敲门声。林夏轻声说：“别出声……😀🎙️”',
    JSON.stringify([['fulltext-v1', ['voice-config-v2', [['林夏', 'elevenlabs:v1']]]], 'chat-1', 0, null, 12, 0, '正文测试']),
];

for (const sample of samples) {
    const expected = crypto.createHash('sha256').update(sample, 'utf8').digest('hex');
    assert.equal(sha256HexSync(sample), expected, `pure JS sha256 mismatch for length=${sample.length}`);
    assert.equal(await sha256Hex(sample), expected, `async sha256 mismatch for length=${sample.length}`);
}

// 模拟非 HTTPS 局域网环境 (crypto.subtle 不可用)
const originalCryptoDesc = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true });
try {
    const fallbackSample = 'HTTP 局域网无 crypto.subtle 回退验证 🌙';
    const expected = crypto.createHash('sha256').update(fallbackSample, 'utf8').digest('hex');
    assert.equal(await sha256Hex(fallbackSample), expected, 'fallback sha256Hex without crypto.subtle failed');
} finally {
    if (originalCryptoDesc) Object.defineProperty(globalThis, 'crypto', originalCryptoDesc);
}

// ==================== 2. Echo Protocol v1 与 AudioScript 归一化测试 ====================
const protocolSample = `
<echo-voice speaker="林夏" gender="female" style="清冷、低沉、轻微气声" speed="0.95" />
<echo-stage bgm="rain_night" ambience="light_rain" mood="tense" />
窗外的雨越下越大。[sfx: knock] 门外忽然传来三声轻叩。
<echo-say speaker="林夏" emotion="whisper" pause_ms="250">别出声……先看看猫眼。</echo-say>
[周远, angry] “外面到底是谁？”
[bgm: suspense_theme]
`;

const specs = extractVoiceSpecs(protocolSample);
assert.equal(specs.length, 1);
assert.equal(specs[0].speaker, '林夏');
assert.equal(specs[0].gender, 'female');
assert.equal(specs[0].style, '清冷、低沉、轻微气声');
assert.equal(specs[0].speed, 0.95);

const parsed = parseEchoProtocol(protocolSample, { narrator: '旁白' });
assert.equal(parsed.version, '1.0');
assert.equal(parsed.source, 'protocol');
assert.equal(parsed.scene.bgm, 'rain_night');
assert.equal(parsed.scene.ambience, 'light_rain');
assert.equal(parsed.scene.mood, 'tense');
assert.equal(parsed.has_protocol_tags, true);
assert.equal(parsed.voice_specs.length, 1);
assert.ok(parsed.stage_directives.some(d => d.sfx === 'knock'));
assert.ok(parsed.stage_directives.some(d => d.bgm === 'suspense_theme'));

const dialogueSegs = parsed.segments.filter(s => s.type === 'dialogue');
assert.equal(dialogueSegs.length, 2);
assert.equal(dialogueSegs[0].speaker, '林夏');
assert.equal(dialogueSegs[0].emotion, 'whisper');
assert.equal(dialogueSegs[0].text, '别出声……先看看猫眼。');
assert.equal(dialogueSegs[0].pause_ms, 250);
assert.equal(dialogueSegs[1].speaker, '周远');
assert.equal(dialogueSegs[1].emotion, 'angry');
assert.equal(dialogueSegs[1].text, '外面到底是谁？');
assert.ok(parsed.segments.some(s => s.sfx === 'knock'), 'inline [sfx: knock] should attach to following segment');

const normalizedFromArray = normalizeAudioScript([
    { charName: '旁白', sourceName: '旁白', text: '测试旁白', emotion: 'New' },
    { speaker: '林夏', text: '测试台词', emotion: 'happy', sfx: 'chime' },
]);
assert.equal(normalizedFromArray.segments.length, 2);
assert.equal(normalizedFromArray.segments[0].id, 's1');
assert.equal(normalizedFromArray.segments[0].type, 'narration');
assert.equal(normalizedFromArray.segments[0].emotion, 'default');
assert.equal(normalizedFromArray.segments[1].type, 'dialogue');
assert.equal(normalizedFromArray.segments[1].sfx, 'chime');

// 验证 dom_parser 的 Echo Protocol HTML 转换（含 Markdown 转义形态及属性免疫保护）
const renderedHtml = TTS_Parser.transformEchoProtocolHtml(
    `<echo-stage bgm="rain_night" sfx="knock" /><echo-voice speaker="林夏" gender="female" />[sfx: wind]<echo-say speaker="林夏" emotion="whisper">别出声</echo-say>&lt;echo-say speaker=&quot;周远&quot; emotion=&quot;sad&quot;&gt;听见[sfx: knock]了吗&lt;/echo-say&gt;`,
    (name, emotion, text) => `<span class="voice-bubble" data-voice-name="${name}" data-voice-emotion="${emotion}" data-text="${text}"></span>`
);
assert.ok(renderedHtml.includes('class="voice-bubble"'));
assert.ok(renderedHtml.includes('data-voice-name="林夏"'));
assert.ok(renderedHtml.includes('data-voice-emotion="whisper"'));
assert.ok(renderedHtml.includes('data-voice-name="周远"'));
assert.ok(renderedHtml.includes('data-text="听见[sfx: knock]了吗"'), 'HTML attributes must not be corrupted by inline stage replacement');
assert.ok(renderedHtml.includes('class="echo-say-text">别出声</span>'));
assert.ok(renderedHtml.includes('class="echo-stage-marker"'));
assert.ok(renderedHtml.includes('class="echo-voice-marker"'));
assert.ok(!renderedHtml.includes('<echo-say'));
assert.ok(!renderedHtml.includes('<echo-stage'));
assert.ok(!renderedHtml.includes('[sfx: wind]'));

// ==================== 3. window.EchoCore SDK 与事件总线测试 ====================
const windowListeners = new Map();
const mockWindow = {
    TTS_State: {
        CACHE: {
            models: { linxia_v2: {} },
            mappings: { '林夏': 'linxia_v2', '旁白': 'minimax:narrator_1' },
            settings: { enabled: true },
            audioMemory: {},
            pendingTasks: new Set(),
        },
    },
    TTS_Scheduler: {
        async requestAudio(seg) {
            return { key: `key:${seg.charName}:${seg.text}`, audioUrl: `/audio/${encodeURIComponent(seg.charName)}.wav` };
        },
        isLocalCharacter: () => false,
        run() {},
    },
    TTS_Events: {
        played: [],
        stopped: 0,
        async playAudio(key, audioUrl) {
            this.played.push({ key, audioUrl });
            return true;
        },
        stopAudio() { this.stopped++; },
        pauseAudio() {},
        resumeAudio() {},
    },
    TTS_API: {
        _url: p => `http://127.0.0.1:3000${p}`,
        _headers: extra => ({ ...extra }),
        bound: [],
        async bindCharacter(speaker, model) { this.bound.push([speaker, model]); },
    },
    SillyTavern: {
        getContext: () => ({
            chatId: 'chat-test',
            name2: '林夏',
            chat: [
                { is_user: true, mes: '你好' },
                { is_user: false, is_system: false, mes: '<echo-say speaker="林夏" emotion="happy">早安！</echo-say>' },
            ],
            extensionSettings: { st_direct_tts: { active_provider: 'minimax' } },
        }),
    },
    addEventListener(type, fn) {
        if (!windowListeners.has(type)) windowListeners.set(type, new Set());
        windowListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
        windowListeners.get(type)?.delete(fn);
    },
    dispatchMessage(event) {
        for (const fn of [...(windowListeners.get('message') || [])]) fn(event);
    },
};

globalThis.window = mockWindow;
globalThis.localStorage = { getItem: () => null, setItem() {} };

resetEchoCoreStateForTests();
let invalidations = 0;
mockWindow.TTS_Reading = { refreshRecordings() { invalidations++; } };
await EchoCore.voices.bind('测试换声', 'fish:alternate');
await EchoCore.voices.bind('测试换声', 'fish:alternate');
assert.equal(EchoCore.voices.getBinding('测试换声'), 'fish:alternate');
assert.equal(invalidations, 1);
delete mockWindow.TTS_Reading;
installEchoCore(mockWindow);
assert.equal(mockWindow.EchoCore, EchoCore);
assert.equal(EchoCore.version, '4.0.1');
assert.equal(EchoCore.apiVersion, '1');

// 事件总线 on / off / emit 与取消订阅
const log = [];
const unsubStart = EchoCore.on('speech:start', p => log.push(['start', p.speaker, p.emotion]));
const unsubEnd = EchoCore.on('speech:end', p => log.push(['end', p.speaker, p.completed]));

const speakRes = await EchoCore.speak({ speaker: '林夏', text: '早安呀', emotion: 'happy', play: true });
assert.equal(speakRes.played, true);
assert.equal(speakRes.completed, true);
assert.equal(speakRes.audioUrl, `/audio/${encodeURIComponent('林夏')}.wav`);
assert.deepEqual(log, [['start', '林夏', 'happy'], ['end', '林夏', true]]);

unsubStart();
unsubEnd();
log.length = 0;
await EchoCore.speak({ speaker: '林夏', text: '取消监听后', play: true });
assert.deepEqual(log, []);

// Switching chats takes ownership before a delayed SDK synthesis can play.
const originalRequest = mockWindow.TTS_Scheduler.requestAudio;
let returnLate;
mockWindow.TTS_Scheduler.requestAudio = () => new Promise(resolve => { returnLate = resolve; });
const count = mockWindow.TTS_Events.played.length;
const pending = EchoCore.speak({ speaker: '林夏', text: '已取消' });
globalThis.$ = () => ({ removeClass() {} });
TTS_Events.stopAudio();
delete globalThis.$;
returnLate({ key:'stale', audioUrl:'stale.wav' });
await assert.rejects(pending, { name:'AbortError' });
assert.equal(mockWindow.TTS_Events.played.length,count);
mockWindow.TTS_Scheduler.requestAudio = originalRequest;

// playScript（不依赖 DOM / TTS_Reading 的兜底播放与事件触发）
const scriptEvents = [];
const u1 = EchoCore.on('script:start', p => scriptEvents.push(['script:start', p.total]));
const u2 = EchoCore.on('script:segment', p => scriptEvents.push(['script:segment', p.index, p.segment.speaker]));
const u3 = EchoCore.on('stage:sfx', p => scriptEvents.push(['stage:sfx', p.sfxId]));
const u4 = EchoCore.on('script:end', p => scriptEvents.push(['script:end', p.completed]));

const playResult = await EchoCore.playScript(parsed);
assert.equal(playResult.completed, true);
assert.equal(scriptEvents[0][0], 'script:start');
assert.ok(scriptEvents.some(e => e[0] === 'stage:sfx' && e[1] === 'knock'));
assert.equal(scriptEvents.at(-1)[0], 'script:end');
assert.equal(scriptEvents.at(-1)[1], true);
u1(); u2(); u3(); u4();

assert.equal(EchoCore.registerSceneCard, undefined);
assert.equal(EchoCore.registerContextProvider, undefined);
assert.ok(!EchoCore.getCapabilities().capabilities.includes('iframe_bridge'));
let responseCount = 0;
mockWindow.dispatchMessage({ source: { postMessage(){ responseCount++; } },
    data: { type: 'ECHOCORE_REQUEST', method: 'getCapabilities' } });
assert.equal(responseCount, 0);

// ==================== 5. STScript 斜杠命令注册与执行测试（新版 + 经典双兼容） ====================
const modernCommands = new Map();
const modernCtx = {
    ...mockWindow.SillyTavern.getContext(),
    SlashCommandParser: {
        addCommandObject(cmd) { modernCommands.set(cmd.name, cmd); },
    },
    SlashCommand: { fromProps: props => props },
    SlashCommandNamedArgument: { fromProps: props => props },
    SlashCommandArgument: { fromProps: props => props },
};

const registeredModern = registerEchoSlashCommands(modernCtx, { force: true });
assert.deepEqual(registeredModern, ['echo-say', 'echo-play', 'echo-direct', 'echo-stop', 'echo-bgm', 'echo-sfx', 'echo-call']);

const pipedUrl = await modernCommands.get('echo-say').callback({ speaker: '林夏', emotion: 'happy', play: 'false' }, '斜杠命令测试');
assert.equal(pipedUrl, `/audio/${encodeURIComponent('林夏')}.wav`);

const directedJson = await modernCommands.get('echo-direct').callback({ id: 'last' }, '');
const directedObj = JSON.parse(directedJson);
assert.equal(directedObj.segments[0].speaker, '林夏');
assert.equal(directedObj.segments[0].text, '早安！');

assert.equal(modernCommands.get('echo-stop').callback(), 'stopped');
assert.equal(modernCommands.get('echo-sfx').callback({}, 'knock'), 'knock');

// 经典 registerSlashCommand 兼容路径
const legacyCommands = new Map();
const legacyCtx = {
    registerSlashCommand(name, cb) { legacyCommands.set(name, cb); },
};
const registeredLegacy = registerEchoSlashCommands(legacyCtx, { force: true });
assert.equal(registeredLegacy.length, 7);
assert.equal(legacyCommands.get('echo-stop')(), 'stopped');

console.log('EchoCore SDK, SHA-256, Echo Protocol, and STScript command tests passed.');
