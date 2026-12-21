import assert from 'node:assert/strict';
import { cardSlots, setCardVoice, resolveCardScript, editCardLine } from '../frontend/js/card_voices.js';
import { recordingKey } from '../frontend/js/fulltext_recording.js';
import { EchoCore } from '../frontend/js/echocore_sdk.js';
import { computeMessageHash } from '../frontend/js/director_client.js';
import { TTS_Scheduler } from '../frontend/js/scheduler.js';
import { TTS_Events } from '../frontend/js/events.js';

let writes = 0;
const ctx = {
    characterId: 0, characters: [
        { avatar: 'a.png', data: { creator_notes: '<echo-voice speaker="林夏" aliases="夏夏,林小姐" hint="低声"/>' } },
        { avatar: 'b.png' },
    ],
    extensionSettings: {}, saveSettingsDebounced() { writes++; },
};
const snapshot = { chatId: 'test', id: 2, swipe: 1, raw: '甲。乙。' };
let payload;
globalThis.window = {
    SillyTavern: { getContext: () => ctx },
    TTS_API: { _url: s => s },
    TTS_State: { CACHE: { settings: {}, mappings: { 林夏: 'default', 旁白: 'reader' } } },
    TTS_Scheduler: { requestAudio: async seg => { payload = seg; return { key: 'ok', audioUrl: 'test' }; } },
};
const script = { segments: [
    { id: 'a', text: '甲。', speaker: '旁白', source_speaker: '夏夏', fallback: true },
    { id: 'b', text: '乙。', speaker: '旁白' },
] };
const resolve = (c = ctx, snap = snapshot) => resolveCardScript(script, c, snap).segments;
const segmentKey = seg => TTS_Scheduler.getTaskKey(seg.speaker, seg.text, 'default', seg.voice_override);
assert.equal(cardSlots(ctx).get('林夏').hint, '低声');
assert.equal(resolve()[0].speaker, '林夏');
const before = await recordingKey(snapshot, ctx);
const prior = resolve().map(segmentKey);
setCardVoice(ctx, '林夏', { aliases: '小夏，夏夏', voice: 'elevenlabs:temp' });
assert.equal(writes, 1);
assert.equal(resolve()[0].voice_override, 'elevenlabs:temp');
assert.notEqual(await recordingKey(snapshot, ctx), before);
assert.notEqual(segmentKey(resolve()[0]), prior[0]);
assert.equal(segmentKey(resolve()[1]), prior[1]);
assert.equal(script.segments[0].speaker, '旁白');
assert.throws(() => setCardVoice(ctx, '其他', { aliases: '夏夏' }), /已被/);
assert.throws(() => setCardVoice(ctx, '夏夏', { aliases: '', voice: 'other' }), /已被/);
assert.equal(resolve({ ...ctx, characterId: 1 })[0].speaker, '旁白');
assert.equal(resolve({ ...ctx, groupId: 'abc' })[0].speaker, '旁白');
assert.equal(resolve(JSON.parse(JSON.stringify(ctx)))[0].voice_override, 'elevenlabs:temp');
await EchoCore.speak({ speaker: '小夏', text: '甲。', play: false });
assert.equal(payload.charName, '林夏');
assert.equal(payload.voice_override, 'elevenlabs:temp');
await EchoCore.speak({ speaker: '小夏', text: '甲。', voice_override: 'single', play: false });
assert.equal(payload.voice_override, 'single');
const attrs = { 'data-status': 'waiting', 'data-text': '甲。' };
const bubble = {
    data(k) { return { 'voice-name': '夏夏', 'voice-emotion': 'default' }[k]; },
    attr(k, v) { if (v === undefined) return attrs[k]; attrs[k] = v; return this; },
    removeAttr(k) { k.split(' ').forEach(key => delete attrs[key]); return this; },
    removeData() { return this; }, hasClass() { return false; },
    addClass() { return this; }, removeClass() { return this; }, css() { return this; },
};
const cache = window.TTS_State.CACHE;
cache.audioMemory = {};
cache.pendingTasks = new Set();
const task = TTS_Scheduler.addToQueue(bubble).task;
assert.equal(task.charName, '林夏');
assert.equal(task.voiceOverride, 'elevenlabs:temp');
assert.equal(task.key, segmentKey(resolve()[0]));
TTS_Scheduler.queue.length = 0;
cache.pendingTasks.clear();
cache.audioMemory[task.key] = 'new.wav';
cache.audioFilenames = { [task.key]: 'current.wav' };
attrs['data-key'] = prior[0];
attrs['data-audio-url'] = 'old.wav';
globalThis.$ = () => bubble;
window.TTS_Scheduler = TTS_Scheduler;
let played;
TTS_Events.handleBubbleClick.call({ ...TTS_Events, playAudio: (_, url) => { played = url; } }, { currentTarget: bubble });
assert.equal(played, 'new.wav');
assert.equal(attrs['data-audio-url'], 'new.wav');
assert.equal(attrs['data-server-filename'], 'current.wav');
attrs['data-status'] = 'waiting';
assert.equal(TTS_Scheduler.addToQueue(bubble, undefined, {forceRegenerate:true}).task.forceRegenerate, true);
TTS_Scheduler.queue.length = 0;
cache.pendingTasks.clear();
attrs['data-status'] = 'ready';
TTS_Scheduler.updateStatus(bubble, 'queued', null, prior[0]);
assert.equal(attrs['data-status'], 'ready');
delete globalThis.$;
const deferred = new AbortController();
attrs['data-status'] = 'waiting';
attrs['data-text'] = '共享请求';
const request = TTS_Scheduler.requestAudio({ speaker: '林夏', text: attrs['data-text'],
    voice_override: 'elevenlabs:temp' }, deferred.signal, { deferRun: true });
TTS_Scheduler.addToQueue(bubble);
deferred.abort();
await assert.rejects(request, {name:'AbortError'});
assert.equal(TTS_Scheduler.queue.length, 1);
assert.equal(TTS_Scheduler.queue[0].readingOnly, false);
TTS_Scheduler.queue.length = 0;
cache.pendingTasks.clear();
setCardVoice(ctx, '林夏', null);
assert.equal(await recordingKey(snapshot, ctx), before);
await editCardLine(ctx, snapshot, script, script.segments[0], '角色', 'single');
assert.equal(resolve()[0].voice_override, 'single');
assert.equal(resolve()[1].voice_override, null);
assert.equal(resolve(ctx, { ...snapshot, swipe: 2 })[0].voice_override, null);
assert.equal(resolve(ctx, { ...snapshot, raw: '改写' })[0].voice_override, null);
assert.equal(resolve(ctx, { ...snapshot, chatId: 'other' })[0].voice_override, null);
assert.notEqual(await recordingKey(snapshot, ctx), before);

script.script_id = await computeMessageHash(snapshot.raw, snapshot);
let saved;
globalThis.fetch = async (url, options) => {
    assert.ok(url.endsWith(script.script_id));
    assert.equal(options.method, 'PUT');
    saved = JSON.parse(options.body);
    return { ok: true, json: async () => saved };
};
await editCardLine(ctx, snapshot, script, script.segments[1], '乙', 'new-actor');
assert.equal(saved.segments.length, 2);
assert.deepEqual(saved.segments[0], script.segments[0]);
assert.equal(saved.segments[1].voice_override, 'new-actor');
assert.equal(saved.source, 'user_edited');
assert.equal(saved.segments[1].text, '乙。');
window.EchoCoreRuntimeMode = 'lite';
assert.equal((await EchoCore.world.triggerCall()).status, 'disabled');
assert.equal((await EchoCore.world.triggerEavesdrop()).status, 'disabled');
const strict = { ...snapshot, raw: '<tts-body>内容</tts-body>' };
const opts = { narrator: '林夏' };
globalThis.localStorage = { getItem: () => JSON.stringify(opts) };
const strictKey = await recordingKey(strict,ctx);
opts.narrator = '旁白';
assert.notEqual(await recordingKey(strict,ctx), strictKey);
opts.narrator = '林夏';
opts.excludeTags = 'hide';
assert.notEqual(await recordingKey(strict,ctx), strictKey);
console.log('Card voice routing, alias conflict, isolated overrides, revision and SDK tests passed.');
