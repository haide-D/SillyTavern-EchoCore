import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { parseEchoProtocol } from '../frontend/js/audio_script.js';
import { BGM } from '../frontend/js/bgm_player.js';
import { SoundStage, routeVoice } from '../frontend/js/sound_stage.js';
import { EchoCore } from '../frontend/js/echocore_sdk.js';
import { TTS_Reading as reader } from '../frontend/js/reading_controller.js';

const audio = [], pans = [], music = [], voices = [], effects = [];
globalThis.Audio = class {
    constructor(src) { this.src = src; audio.push(this); }
    async play() { this.playing = true; }
    pause() { this.playing = false; }
};
globalThis.window = {
    EchoCore, TTS_Reading: reader,
    AudioContext: class {
        createStereoPanner() {
            const node = { pan: {}, connect() {}, disconnect() {} };
            pans.push(node.pan);
            return node;
        }
        createMediaElementSource() { return { connect() {}, disconnect() {} }; }
    },
    TTS_State: { CACHE: { settings: { enabled: true }, mappings: {} } },
    TTS_Scheduler: { run() {} },
    TTS_Events: {
        async playAudio(key, url, { mix }) { voices.push(mix?.pan); await wait(12); return true; },
        stopAudio() {},
    },
};
globalThis.document = { querySelectorAll: () => [] };
BGM.tracks = [{ id: 'id', name: 'night' }];
BGM.play = async function(id, mix) { this.epoch++; this.playing = true; music.push({ id, mix }); };
BGM.pause = function() { this.epoch++; this.playing = false; };
const blob = new Blob(['PCM']);
BGM.localTrack = async name => ['rain', 'wind', 'door'].includes(name) ? { blob } : null;
EchoCore.on('stage:sfx', e => effects.push(e.sfxId));
const script = parseEchoProtocol([
    '<echo-stage bgm="night" ambience="rain" volume="0.2" fade_ms="0"/>',
    '<echo-say speaker="A" pan="-0.7">Listen.</echo-say>',
    '[sfx: door]<echo-stage sfx="door" pan="2" offset_ms="3"/>',
    '<echo-say speaker="B" pan="0.5" offset_ms="9">Who?</echo-say>',
    '[sfx: end]',
].join(''));
assert.equal(script.segments.length, 2);
assert.equal(script.segments[1].cues.length, 2);
for (const seg of script.segments) seg.audio_url = 'blob:voice';
const result = await EchoCore.playScript(script);
assert.ok(result.completed);
assert.deepEqual(voices, [-0.7, 0.5]);
assert.deepEqual(effects, ['door', 'door', 'end']);
assert.equal(music.length, 1);
assert.equal(music[0].mix.volume, 0.2);
assert.equal(BGM.playing, false);
assert.equal(audio.length, 3);
assert.ok(audio[0].loop && !audio[0].playing);
assert.equal(pans.at(-1).value, 1);
for (const a of audio.slice(1)) a.onended();
const disconnect = routeVoice({ src: 'blob:v' }, { pan: -0.6 });
assert.equal(pans.at(-1).value, -0.6);
disconnect();
SoundStage.cue({ ambience: 'rain', fade_ms: 0, volume: 0.5 });
await wait(1);
const rain = audio.at(-1);
assert.ok(rain.playing);
SoundStage.duck(true);
await wait(175);
assert.equal(rain.volume, 0.2);
SoundStage.cue({ ambience: 'wind', fade_ms: 0 });
await wait(1);
assert.ok(!rain.playing);
const wind = audio.at(-1);
SoundStage.cue({ sfx: 'door', offset_ms: 25 });
SoundStage.pause(true);
assert.ok(!wind.playing);
await wait(40);
assert.equal(effects.length, 3);
SoundStage.pause(false);
assert.ok(wind.playing);
await wait(40);
assert.equal(effects.length, 4);
SoundStage.cue({ ambience: 'stop', fade_ms: 0 });
assert.ok(!wind.playing);
SoundStage.cue({ bgm: 'night' });
await BGM.play('manual');
SoundStage.stop();
assert.equal(BGM.playing, true);
const count = audio.length;
SoundStage.cue({ ambience: 'rain', offset_ms: 20 });
SoundStage.finish();
await wait(35);
assert.equal(audio.length, count);
let resolve;
BGM.localTrack = () => new Promise(done => { resolve = done; });
SoundStage.cue({ ambience: 'rain' });
SoundStage.stop();
resolve({ blob });
await wait(1);
assert.equal(audio.length, count);
const interrupted = reader.playAudioScript(null, [{ text: 'delay', offset_ms: 5000, audio_url: 'blob:voice' }]);
await wait(10);
reader.stop();
assert.equal((await interrupted).completed, false);
assert.equal(voices.length, 2);
const beforeMute = music.length;
await reader.playAudioScript(null, script, 'muted stage', null, { autoStage: false });
assert.equal(audio.length, count);
assert.equal(music.length, beforeMute);
assert.deepEqual(voices.slice(-2), [undefined, undefined]);
BGM.localTrack = async () => null;
await EchoCore.stage.playAmbience('missing');
await SoundStage.sfx('missing');
assert.equal(audio.length, count);
SoundStage.stop();
console.log('stage: ordered cues, mix, ducking, replace, pause, cancellation and music ownership passed');
