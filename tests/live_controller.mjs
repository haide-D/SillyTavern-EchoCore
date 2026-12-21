import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { TTS_Reading as reader } from '../frontend/js/reading_controller.js';
import { BGM } from '../frontend/js/bgm_player.js';

// 保留实际事件订阅、自动读取、音色解析、播放循环和停止逻辑，仅替换宿主和音频 I/O。
const bus = new EventEmitter();
const types = new Proxy({}, { get: (_, key) => key });
const ctx = { chatId: 'live', chat: [{ mes: '' }] };
const opts = { liveDialogue: true, autoDialogue: false };
const played = [], notices = [], requests = [];
let hold;
globalThis.localStorage = {
    getItem: key => key === 'tts_reading_settings' ? JSON.stringify(opts) : null,
};
globalThis.document = {
    querySelector: selector => selector.endsWith('-style') ? {} : null,
    querySelectorAll: () => [],
    addEventListener() {},
};
globalThis.window = {
    SillyTavern: { getContext: () => ctx },
    TTS_State: { CACHE: { settings: { enabled: true }, mappings: { 甲: 'test', 旁白: 'other' } } },
    TTS_Utils: { showNotification: message => notices.push(message) },
    TTS_Scheduler: {
        run() {},
        async requestAudio(segment, signal) {
            requests.push({ signal, text: segment.text });
            if (hold) await hold;
            return { key: segment.text, audioUrl: 'test' };
        },
    },
    TTS_Events: { async playAudio(key) { played.push(key); return true; } },
};
BGM.init = BGM.setContext = () => {};
reader.init(bus, types);
const start = () => bus.emit('GENERATION_STARTED', 'normal');
const push = text => bus.emit('STREAM_TOKEN_RECEIVED', text);
const say = text => `<echo-say speaker="甲">${text}</echo-say>`;
async function finish(raw, reverse = false) {
    ctx.chat[0].mes = raw;
    const events = ['CHARACTER_MESSAGE_RENDERED', 'GENERATION_ENDED'];
    for (const event of reverse ? events.reverse() : events) bus.emit(event, 0);
    await delay(5);
    await reader.live?.idle();
}

// 只开即时跟读。首句先响，收尾只补未播内容，兼容宿主两种事件顺序。
for (const reverse of [false, true]) {
    start();
    push(say('首句'));
    await reader.live.idle();
    assert.deepEqual(played, ['首句'], JSON.stringify(notices));
    await finish(say('首句') + say('末句'), reverse);
    assert.deepEqual(played.splice(0), ['首句', '末句']);
}

// 结束事件先于 TTS 返回，余句仍须等首句播放完毕。
{
    start();
    let release;
    hold = new Promise(resolve => { release = resolve; });
    push(say('慢句'));
    const done = finish(say('慢句') + say('接续'));
    await delay(10);
    assert.deepEqual(played, []);
    release();
    hold = null;
    await done;
    assert.deepEqual(played.splice(0), ['慢句', '接续']);
}

// 合成晚到，打断后待播句不得再发起请求。
for (const event of ['GENERATION_STOPPED', 'MESSAGE_SWIPED', 'MESSAGE_EDITED', 'CHAT_CHANGED', 'manual']) {
    start();
    const live = reader.live;
    let release;
    hold = new Promise(resolve => { release = resolve; });
    requests.length = 0;
    push(say('旧句'));
    await Promise.resolve();
    push(say('旧句') + say('待播'));
    if (event === 'manual') reader.stop();
    else bus.emit(event);
    assert.equal(requests[0].signal.aborted, true);
    release();
    hold = null;
    await live.idle();
    await finish(say('旧句') + say('待播'));
    assert.deepEqual(requests.map(r => r.text), ['旧句']);
    assert.deepEqual(played, []);
}

// 两个开关同时启用也不能由 DOM 气泡重复播放。
opts.autoDialogue = true;
const fallback = [];
reader.readDialogue = id => fallback.push(id);
start();
push(say('仅一次'));
await finish(say('仅一次'));
assert.deepEqual(played.splice(0), ['仅一次']);
assert.deepEqual(fallback, []);
start();
push('[甲, happy] “老协议”');
await finish('[甲, happy] “老协议”');
assert.deepEqual(fallback, [0]);
assert.deepEqual(notices, []);
reader.stop();
console.log('live_controller OK');
