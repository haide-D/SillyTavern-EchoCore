import { BGM } from './bgm_player.js';
import { mixParams } from './audio_script.js';

let context;
export function routeVoice(audio, params = {}) {
    const { pan, volume } = mixParams(params);
    if (volume != null) audio.volume = volume;
    const Context = window.AudioContext || window.webkitAudioContext;
    if (!pan || !Context) return;
    try {
        if (audio.src && !/^(blob:|data:)/.test(audio.src)
            && new URL(audio.src, location.href).origin !== location.origin) return;
        context ||= new Context();
        if (context.state === 'suspended') context.resume().catch(() => {});
        const node = context.createStereoPanner();
        node.pan.value = pan;
        node.connect(context.destination);
        const source = context.createMediaElementSource(audio);
        source.connect(node);
        return () => { source.disconnect(); node.disconnect(); };
    } catch { /* Native playback when stereo panning is unavailable. */ }
}

function release(entry) {
    clearInterval(entry.timer);
    if (!active.delete(entry)) return;
    if (entry === requested) requested = null;
    if (entry === ambient) ambient = null;
    if (entry.url) URL.revokeObjectURL(entry.url);
    if (!entry.audio) return;
    entry.audio.onended = entry.audio.onerror = null;
    entry.audio.pause();
    entry.disconnect?.();
}

function fade(entry, target, ms, done) {
    clearInterval(entry.timer);
    const from = entry.audio.volume;
    let elapsed = 0;
    const update = () => {
        if (paused) return;
        elapsed += 25;
        entry.audio.volume = from + (target - from) * (ms ? Math.min(1, elapsed / ms) : 1);
        if (elapsed >= ms) {
            clearInterval(entry.timer);
            done?.();
        }
    };
    if (ms) entry.timer = setInterval(update, 25);
    else update();
}

const active = new Set();
const jobs = new Set();
let ambient, requested, music, paused = false, speaking = false;

function retire(entry, ms) {
    if (!entry) return;
    if (!ms || !entry.audio || paused) release(entry);
    else fade(entry, 0, ms, () => release(entry));
}

function schedule(delay, callback) {
    if (!delay && !paused) return callback();
    const job = { delay, callback };
    jobs.add(job);
    arm(job);
    return job;
}
function arm(job) {
    if (paused) return;
    job.start = performance.now();
    job.timer = setTimeout(() => {
        jobs.delete(job);
        job.callback();
    }, job.delay);
}

function level(entry) {
    return entry.volume * (entry.loop && speaking ? 0.4 : 1);
}

async function sound(name, loop, params) {
    if (!name) return;
    const mix = mixParams(params);
    if (loop && requested && requested !== ambient) release(requested);
    if (loop && name !== 'stop' && ambient?.name === name && ambient.pan === mix.pan) {
        ambient.volume = mix.volume ?? ambient.volume;
        fade(ambient, level(ambient), mix.fade_ms ?? 150);
        return;
    }
    if (loop && name === 'stop') {
        requested = null;
        retire(ambient, mix.fade_ms ?? 350);
        ambient = null;
        return;
    }
    if (!loop && [...active].filter(e => !e.loop).length >= 8) return;
    const entry = { name, loop, pan: mix.pan, volume: mix.volume ?? (loop ? 0.25 : 0.65), fade: mix.fade_ms ?? (loop ? 350 : 0) };
    active.add(entry);
    if (loop) requested = entry;
    try {
        const track = await BGM.localTrack(name);
        if (!active.has(entry)) return;
        if (!track?.blob) return release(entry);
        entry.url = URL.createObjectURL(track.blob);
        const audio = entry.audio = new Audio(entry.url);
        audio.loop = loop;
        audio.volume = entry.fade ? 0 : level(entry);
        entry.disconnect = routeVoice(audio, { pan: mix.pan });
        audio.onended = audio.onerror = () => release(entry);
        if (loop) {
            retire(ambient, entry.fade);
            ambient = entry;
        }
        if (entry.fade) fade(entry, level(entry), entry.fade);
        if (!paused) await audio.play();
    } catch (error) {
        if (!paused || error?.name !== 'AbortError') release(entry);
    }
}

// Only manage music started by this script. Manual changes advance BGM.epoch.
function endMusic(ms = 0) {
    const owned = music;
    if (!owned || owned.epoch !== BGM.epoch) return;
    const stop = () => {
        if (music !== owned || owned.epoch !== BGM.epoch) return;
        music = null;
        BGM.pause();
    };
    if (ms && BGM.fadeGain && BGM.playing) {
        BGM._rampGain(BGM.fadeGain, 0, ms);
        schedule(ms, stop);
    } else stop();
}

export const SoundStage = {
    cue(cue, meta = {}, enabled = true) {
        const { bgm, ambience, sfx } = cue;
        if (!bgm && !ambience && !sfx) return;
        const mix = mixParams(cue);
        const sdk = window.EchoCore;
        const stage = sdk?.stage;
        const options = { ...meta, ...mix };
        const fire = () => {
            if (bgm) {
                if (!enabled || !stage?.playBgm) sdk?.emit?.('stage:bgm', { track: bgm, ...options });
                else if (bgm === 'stop') endMusic(mix.fade_ms);
                else {
                    const before = BGM.epoch;
                    Promise.resolve(stage.playBgm(bgm, mix)).catch(() => {});
                    if (before !== BGM.epoch) music = { epoch: BGM.epoch, id: bgm, mix };
                }
            }
            if (ambience) {
                if (enabled && stage?.playAmbience) void stage.playAmbience(ambience, options);
                else {
                    if (enabled) void sound(ambience, true, mix);
                    sdk?.emit?.('stage:ambience', { ambience, ...options });
                }
            }
            if (sfx) {
                if (enabled && stage?.playSfx) stage.playSfx(sfx, options);
                else sdk?.emit?.('stage:sfx', { sfxId: sfx, ...options });
            }
        };
        const job = schedule(mix.offset_ms, fire);
        if (job) job.cue = true;
    },
    wait(delay, signal) {
        if (!delay || signal.aborted) return Promise.resolve();
        return new Promise(resolve => {
            const done = () => {
                signal.removeEventListener('abort', done);
                clearTimeout(job.timer);
                jobs.delete(job);
                resolve();
            };
            const job = schedule(delay, done);
            job.cancel = done;
            signal.addEventListener('abort', done, { once: true });
        });
    },
    ambience(name, params) { return sound(name, true, params); },
    sfx(name, params) { return sound(name, false, params); },
    duck(value) {
        speaking = value;
        if (ambient) fade(ambient, level(ambient), value ? 120 : 300);
    },
    pause(value) {
        if (paused === value) return;
        paused = value;
        for (const job of jobs) {
            if (paused) {
                clearTimeout(job.timer);
                job.delay = Math.max(0, job.delay - (performance.now() - job.start));
            } else arm(job);
        }
        for (const entry of active) {
            if (!entry.audio) continue;
            if (paused) entry.audio.pause();
            else entry.audio.play().catch(() => release(entry));
        }
        if (music && music.epoch === BGM.epoch) {
            if (paused) BGM.pause();
            else window.EchoCore?.stage?.playBgm(music.id, music.mix);
            music.epoch = BGM.epoch;
        }
    },
    finish() {
        for (const job of jobs) {
            if (!job.cue) continue;
            clearTimeout(job.timer);
            jobs.delete(job);
        }
        retire(ambient, ambient?.fade);
        ambient = null;
        if (requested && !requested.audio) release(requested);
        requested = null;
        endMusic(music?.mix.fade_ms ?? 350);
    },
    stop() {
        for (const job of jobs) {
            clearTimeout(job.timer);
            job.cancel?.();
        }
        jobs.clear();
        for (const entry of active) release(entry);
        endMusic();
        requested = music = null;
        paused = speaking = false;
    },
};
