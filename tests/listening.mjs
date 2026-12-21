import assert from 'node:assert/strict';
import { TTS_Reading as reader } from '../frontend/js/reading_controller.js';
import { bookmark } from '../frontend/js/listening.js';
import { FulltextRecording, recordingKey } from '../frontend/js/fulltext_recording.js';
import { saveReadingSettings } from '../frontend/js/reading_text.js';
import { saveDirectorSettings } from '../frontend/js/director_client.js';

const store = new Map();
// The strict-body fixture contains plain text only.
globalThis.DOMParser = class {
    parseFromString(textContent) { return { body: { textContent, querySelectorAll: () => [] } }; }
};
globalThis.localStorage = {
    setItem: (k,v) => store.set(k,v), getItem: k => store.get(k) ?? null, removeItem: k => store.delete(k),
};
const chat = Array.from({length:20}, (_,i) => ({mes:'内容'+i, swipe_id:0}));
chat[1].is_user = true;
chat[2].is_system = true;
chat[3].mes = ' ';
chat[4].mes = '<tts-body>内容4</tts-body>';
chat[6].mes = '<echo-say speaker="明">内容6</echo-say>';
const ctx = {chat, chatId:'book', characterId:0};
const heard = [], generated = [], warnings = [];
let play, failed, modelCalls = 0;
globalThis.window = {
    SillyTavern:{getContext:()=>ctx},
    TTS_State:{CACHE:{settings:{enabled:true}, mappings:{旁白:'a',明:'b'}}},
    TTS_API:{_url: s=>s},
    TTS_Utils:{showNotification:s=>warnings.push(s)},
    TTS_Scheduler:{
        run(){}, async requestAudio(seg){
            generated.push(seg.text);
            if(failed) throw new Error('模拟失败');
            return {key:seg.id, audioUrl:seg.text};
        },
    },
    TTS_Events:{
        async playAudio(key,url,options) {
            heard.push(url);
            if(play) return play(options);
            return true;
        },
    },
};
globalThis.fetch = async (_,opts) => {
    if(opts?.method === 'POST') modelCalls++;
    return {ok:false, status:404};
};
saveReadingSettings({narrator:'旁白'});
saveDirectorSettings({enabled:false,llmSource:'rule_only'});
const cached = await recordingKey(reader.snapshot(5),ctx);
FulltextRecording.batchExists = async keys => Object.fromEntries(keys.map(k=>[k,k===cached]));
await reader.listen(0);
const expected = Array.from({length:20},(_,i)=>i).filter(i=>![1,2,3].includes(i))
    .map(i=>i===5?FulltextRecording.url(cached):'内容'+i);
assert.deepEqual(heard,expected,warnings.join());
assert.equal(generated.length,16);
assert.equal(modelCalls,0);
assert.equal(bookmark(ctx),null);

play = options => { options.onTime(8); reader.stop(); return false; };
await reader.listen(5);
assert.equal(bookmark(ctx).seconds,8);
play = options => { assert.equal(options.seconds,8); reader.stop(); return false; };
await reader.resumeBook(5);
ctx.chatId = 'other';
assert.equal(bookmark(ctx),null);
ctx.chatId = 'book';
chat[5].swipe_id++;
play = options => { assert.equal(options.seconds,0); reader.stop(); return false; };
await reader.resumeBook(5);
assert.ok(warnings.some(w=>w.includes('重听')));

play = null;
failed = true;
await reader.listen(17);
assert.ok(reader.book.failed);
failed = false;
await reader.stepFloor(1);
assert.deepEqual(heard.slice(-2),['内容18','内容19']);
saveReadingSettings({listenDialogue:true});
heard.length=0;
await reader.listen(0);
assert.deepEqual(heard,['内容6']);
// 上一楼需向后越过不含对白的楼层。原先会跳回当前楼反复朗读。
chat[9].mes = '<echo-say speaker="明">内容9</echo-say>';
let nextFloor;
play = () => {
    if (heard.at(-1) === '内容9' && !nextFloor) nextFloor = reader.stepFloor(-1);
    else reader.stop();
    return false;
};
await reader.listen(9);
await nextFloor;
assert.deepEqual(heard.splice(1), ['内容9', '内容6']);
play = null;
saveReadingSettings({listenDialogue:false,listenUser:true});
let release;
const lookup = FulltextRecording.batchExists;
FulltextRecording.batchExists = () => new Promise(resolve => { release=resolve; });
const pending = reader.listen(0);
while(!release) await new Promise(r=>setImmediate(r));
reader.stop();
release({});
await pending;
assert.deepEqual(heard,['内容6']);
// 用户停止或改播后，较慢的单楼缓存命中不可抢播。
release = null;
const oldShow = reader.showRecording;
let restored = false;
reader.showRecording = () => {restored=true;};
const stale = reader.previewFulltext(0,false,{autoplay:true});
while (!release) await new Promise(r=>setImmediate(r));
reader.stop();
release({[await recordingKey(reader.snapshot(0),ctx)]:true});
assert.equal(await stale,null);
assert.equal(restored,false);
reader.showRecording = oldShow;
window.TTS_State.CACHE.settings.enabled = false;
release = null;
await reader.listen(0);
await reader.previewFulltext(0);
assert.equal(release,null);
window.TTS_State.CACHE.settings.enabled = true;
FulltextRecording.batchExists = lookup;
play = () => {reader.stop();return false;};
await reader.listen(1);
assert.equal(heard.at(-1),'内容1');
chat[19].mes = '<script>隐藏脚本</script><secret>隐藏台词</secret>&lt;think&gt;<echo-say speaker="明">不要朗读</echo-say>&lt;/think&gt;收尾';
saveReadingSettings({listenUser:false, excludeTags:'secret', listenRate:1.2});
let resume;
window.TTS_Events.resumeAudio = () => resume(true);
play = options => {
    assert.equal(options.rate,1.2);
    return new Promise(resolve => {resume=resolve;});
};
const last = reader.listen(19);
while (!resume) await new Promise(r=>setImmediate(r));
reader.togglePause();
assert.ok(reader.session.paused);
reader.togglePause();
await last;
assert.equal(heard.at(-1),'收尾');
assert.equal(bookmark(ctx),null);
console.log('20-floor playback, cached seek, revisions, failure skip, filters and stale lookup passed.');
