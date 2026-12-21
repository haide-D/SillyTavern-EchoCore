// One music player per tab. Files remain in this browser's IndexedDB.
const STORE = 'tracks';
const PREFS = 'tts_bgm_preferences_v1';
let database;
async function db() {
    if (!database) database = new Promise((resolve, reject) => {
        const request = indexedDB.open('echocore-bgm', 1);
        request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: 'id' });
        request.onsuccess = () => {
            request.result.onversionchange = () => { request.result.close(); database = null; };
            resolve(request.result);
        };
        request.onerror = () => { database = null; reject(new Error('无法打开本机曲库，请检查浏览器存储权限。')); };
        request.onblocked = () => { database = null; reject(new Error('曲库正被其他页面使用，请关闭旧页面后重试。')); };
    });
    return database;
}
async function transaction(mode, action) {
    const connection = await db();
    return new Promise((resolve, reject) => {
        const tx = connection.transaction(STORE, mode);
        const request = action(tx.objectStore(STORE));
        tx.oncomplete = () => resolve(request.result);
        tx.onerror = tx.onabort = () => reject(new Error(tx.error?.name === 'QuotaExceededError'
            ? '本机曲库存储空间不足，请移除一些音乐后重试。' : '曲库操作失败，请检查浏览器存储权限。'));
    });
}
function validateAudio(file) {
    if (!file.size || file.size > 50 * 1024 * 1024) throw new Error('请选择 50 MB 以内的音频文件。');
    if (!/^audio\//.test(file.type) && !/\.(mp3|wav|ogg|m4a|aac|flac|opus|webm)$/i.test(file.name)) throw new Error('请选择音频文件。');
    return new Promise((resolve, reject) => {
        const audio = document.createElement('audio');
        const url = URL.createObjectURL(file);
        const finish = error => {
            clearTimeout(timer); audio.onloadedmetadata = audio.onerror = null;
            audio.removeAttribute('src'); audio.load(); URL.revokeObjectURL(url);
            error ? reject(error) : resolve();
        };
        const timer = setTimeout(() => finish(new Error('无法读取此音频，请尝试 MP3 或 WAV。')), 10000);
        audio.onloadedmetadata = () => finish(Number.isFinite(audio.duration) && audio.duration > 0 ? null : new Error('音频时长无效。'));
        audio.onerror = () => finish(new Error('浏览器无法播放此音频，请尝试 MP3 或 WAV。'));
        audio.preload = 'metadata'; audio.src = url;
    });
}

export const BGM = {
    tracks: [], selected: '', volume: 0.28, playing: false, busy: false, error: '', contextKey: '',
    audio: null, url: null, epoch: 0, loadedId: null, listeners: new Set(), ready: null,

    // Web Audio API 混音/闪避（Ducking）与包络分析节点（优雅降级，不改变 audio.volume 语义）
    audioCtx: null,
    mediaSource: null,
    duckGain: null,
    fadeGain: null,
    analyser: null,
    _analyserBuffer: null,
    duckConfig: {
        enabled: true,
        level: 0.28,
        fadeDownMs: 180,
        fadeUpMs: 360,
        releaseDelayMs: 220,
    },
    _duckDepth: 0,
    _duckReleaseTimer: null,
    _isDucked: false,
    _fadeTimer: null,

    subscribe(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); },
    changed() { for (const fn of this.listeners) fn(this); },
    init() {
        if (!this.ready) this.ready = this.refresh().catch(error => { this.error = error.message; this.changed(); });
        return this.ready;
    },
    async localTrack(name) {
        await this.init();
        const target = String(name).trim().toLowerCase();
        const track = this.tracks.find(t => t.id === target || t.name.toLowerCase() === target);
        return track && transaction('readonly', store => store.get(track.id));
    },
    async refresh() {
        this.tracks = (await transaction('readonly', store => store.getAll())).map(({ blob, ...metadata }) => metadata)
            .sort((a, b) => a.added - b.added);
        if (!this.tracks.some(track => track.id === this.selected)) this.selected = this.tracks[0]?.id || '';
        this.changed();
    },
    setContext(context = {}) {
        const key = JSON.stringify([context.chatId ?? context.chat_id ?? '', context.groupId ?? context.characterId ?? context.name2 ?? '']);
        if (key === this.contextKey) return;
        this.stop(); this.contextKey = key; this.error = '';
        try {
            const saved = JSON.parse(localStorage.getItem(PREFS) || '{}')[key] || {};
            this.selected = typeof saved.track === 'string' ? saved.track : '';
            this.volume = Number.isFinite(saved.volume) ? Math.max(0, Math.min(1, saved.volume)) : 0.28;
        } catch { this.selected = ''; this.volume = 0.28; }
        if (this.tracks.length && !this.tracks.some(track => track.id === this.selected)) this.selected = this.tracks[0].id;
        if (this.audio) this.audio.volume = this.volume;
        this.changed();
    },
    save() {
        try {
            const saved = JSON.parse(localStorage.getItem(PREFS) || '{}');
            saved[this.contextKey] = { track: this.selected, volume: this.volume };
            localStorage.setItem(PREFS, JSON.stringify(saved));
        } catch { this.error = '当前设置可用，但浏览器未能保存音乐偏好。'; }
    },
    _ensureWebAudioGraph(audio) {
        if (this.audioCtx || !audio || typeof window === 'undefined') return this.audioCtx;
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return null;
        try {
            const ctx = new AudioCtx();
            const source = ctx.createMediaElementSource(audio);
            const duckGain = ctx.createGain();
            const fadeGain = ctx.createGain();
            const analyser = ctx.createAnalyser();
            analyser.fftSize = 256;
            analyser.smoothingTimeConstant = 0.8;

            duckGain.gain.value = this._isDucked && this.duckConfig.enabled ? this.duckConfig.level : 1.0;
            fadeGain.gain.value = 1.0;

            source.connect(duckGain);
            duckGain.connect(fadeGain);
            this.panNode = ctx.createStereoPanner?.();
            if (this.panNode) {
                fadeGain.connect(this.panNode);
                this.panNode.connect(analyser);
            } else fadeGain.connect(analyser);
            analyser.connect(ctx.destination);

            this.audioCtx = ctx;
            this.mediaSource = source;
            this.duckGain = duckGain;
            this.fadeGain = fadeGain;
            this.analyser = analyser;
            this._analyserBuffer = new Uint8Array(analyser.fftSize);
            return ctx;
        } catch {
            // 浏览器不支持或测试桩环境无法创建 AudioContext 时无缝降级到原生 <audio>
            return null;
        }
    },
    _rampGain(gainNode, targetValue, durationMs) {
        if (!gainNode) return;
        const clamped = Math.max(0, Math.min(1, Number(targetValue)));
        const ctx = this.audioCtx;
        if (ctx && gainNode.gain && typeof gainNode.gain.linearRampToValueAtTime === 'function') {
            const now = ctx.currentTime;
            gainNode.gain.cancelScheduledValues(now);
            gainNode.gain.setValueAtTime(gainNode.gain.value, now);
            gainNode.gain.linearRampToValueAtTime(clamped, now + Math.max(0.01, (Number(durationMs) || 0) / 1000));
        } else if (gainNode.gain) {
            gainNode.gain.value = clamped;
        }
    },
    setDuckConfig(partial = {}) {
        if (!partial || typeof partial !== 'object') return this.duckConfig;
        if (typeof partial.enabled === 'boolean') this.duckConfig.enabled = partial.enabled;
        if (Number.isFinite(partial.level)) this.duckConfig.level = Math.max(0.05, Math.min(1, Number(partial.level)));
        if (Number.isFinite(partial.fadeDownMs)) this.duckConfig.fadeDownMs = Math.max(0, Number(partial.fadeDownMs));
        if (Number.isFinite(partial.fadeUpMs)) this.duckConfig.fadeUpMs = Math.max(0, Number(partial.fadeUpMs));
        if (Number.isFinite(partial.releaseDelayMs)) this.duckConfig.releaseDelayMs = Math.max(0, Number(partial.releaseDelayMs));
        if (!this.duckConfig.enabled && this._isDucked) {
            this._isDucked = false;
            this._applyDuckGain(1.0, this.duckConfig.fadeUpMs);
        }
        return { ...this.duckConfig };
    },
    _applyDuckGain(targetMultiplier, durationMs) {
        if (this.duckGain) {
            this._rampGain(this.duckGain, targetMultiplier, durationMs);
        } else if (this.audio) {
            // 无 Web Audio 环境下的轻量降级：基于用户 volume 计算临时有效音量
            this.audio.volume = Math.max(0, Math.min(1, this.volume * targetMultiplier));
        }
    },
    setDucking(active, options = {}) {
        if (!this.duckConfig.enabled) return false;
        const level = Number.isFinite(options.level) ? Math.max(0.05, Math.min(1, Number(options.level))) : this.duckConfig.level;
        if (active) {
            if (this._duckReleaseTimer) {
                clearTimeout(this._duckReleaseTimer);
                this._duckReleaseTimer = null;
            }
            this._duckDepth++;
            this._isDucked = true;
            this._applyDuckGain(level, options.fadeMs ?? this.duckConfig.fadeDownMs);
            return true;
        }
        this._duckDepth = Math.max(0, this._duckDepth - 1);
        if (this._duckDepth > 0) return true;
        const delay = Number.isFinite(options.releaseDelayMs) ? options.releaseDelayMs : this.duckConfig.releaseDelayMs;
        const restore = () => {
            this._duckReleaseTimer = null;
            if (this._duckDepth > 0) return;
            this._isDucked = false;
            this._applyDuckGain(1.0, options.fadeMs ?? this.duckConfig.fadeUpMs);
        };
        if (delay > 0) {
            this._duckReleaseTimer = setTimeout(restore, delay);
        } else {
            restore();
        }
        return false;
    },
    fadeTo(targetVolume, durationMs = 400) {
        const clamped = Math.max(0, Math.min(1, Number(targetVolume) || 0));
        if (this._fadeTimer) {
            clearInterval(this._fadeTimer);
            this._fadeTimer = null;
        }
        const startVolume = this.volume;
        const steps = Math.max(1, Math.round((Number(durationMs) || 0) / 25));
        if (steps <= 1 || Math.abs(clamped - startVolume) < 0.001) {
            this.setVolume(clamped);
            return Promise.resolve(clamped);
        }
        return new Promise(resolve => {
            let currentStep = 0;
            this._fadeTimer = setInterval(() => {
                currentStep++;
                const ratio = Math.min(1, currentStep / steps);
                const nextVol = startVolume + (clamped - startVolume) * ratio;
                this.volume = nextVol;
                if (this.audio) {
                    const mult = (!this.duckGain && this._isDucked && this.duckConfig.enabled) ? this.duckConfig.level : 1.0;
                    this.audio.volume = Math.max(0, Math.min(1, nextVol * mult));
                }
                if (ratio >= 1) {
                    clearInterval(this._fadeTimer);
                    this._fadeTimer = null;
                    this.save();
                    this.changed();
                    resolve(this.volume);
                }
            }, 25);
        });
    },
    getAudioLevel() {
        if (!this.playing || !this.analyser || !this._analyserBuffer) return 0;
        try {
            this.analyser.getByteTimeDomainData(this._analyserBuffer);
            let sumSquares = 0;
            for (let i = 0; i < this._analyserBuffer.length; i++) {
                const normalized = (this._analyserBuffer[i] - 128) / 128;
                sumSquares += normalized * normalized;
            }
            const rms = Math.sqrt(sumSquares / this._analyserBuffer.length);
            return Math.max(0, Math.min(1, rms * 2.5));
        } catch {
            return 0;
        }
    },
    ensureAudio() {
        if (this.audio) return this.audio;
        const audio = document.createElement('audio');
        audio.loop = true; audio.volume = this.volume;
        audio.onplay = () => { this.playing = true; this.changed(); };
        audio.onpause = () => { this.playing = false; this.changed(); };
        audio.onerror = () => { this.playing = false; this.error = '音乐无法播放，可重新导入此文件。'; this.changed(); };
        this.audio = audio;
        this._ensureWebAudioGraph(audio);
        window.addEventListener('pagehide', () => this.stop());
        return audio;
    },
    stop() {
        this.epoch++; this.busy = false;
        if (this._fadeTimer) { clearInterval(this._fadeTimer); this._fadeTimer = null; }
        if (this.audio) { this.audio.pause(); this.audio.removeAttribute('src'); this.audio.load(); }
        if (this.url) URL.revokeObjectURL(this.url);
        this.url = null; this.loadedId = null; this.playing = false; this.changed();
    },
    pause() { this.epoch++; this.busy = false; this.audio?.pause(); this.playing = false; this.changed(); },
    async play(id = this.selected || this.tracks[0]?.id, mix = {}) {
        const epoch = ++this.epoch;
        this.busy = true; this.error = ''; this.changed();
        try {
            const track = await transaction('readonly', store => store.get(id));
            if (epoch !== this.epoch) return;
            if (!track) throw new Error('请先导入或选择音乐。');
            const audio = this.ensureAudio();
            if (this.audioCtx && this.audioCtx.state === 'suspended') {
                await this.audioCtx.resume().catch(() => {});
            }
            if (epoch !== this.epoch) return;
            if (this.panNode) this.panNode.pan.value = mix.pan ?? 0;
            if (this.fadeGain) {
                if (mix.fade_ms && this.loadedId !== id) {
                    this.fadeGain.gain.cancelScheduledValues(this.audioCtx.currentTime);
                    this.fadeGain.gain.value = 0;
                }
                this._rampGain(this.fadeGain, mix.volume ?? 1, mix.fade_ms || 0);
            }
            if (this.loadedId !== id) {
                audio.pause();
                if (this.url) URL.revokeObjectURL(this.url);
                this.url = URL.createObjectURL(track.blob); audio.src = this.url; this.loadedId = id;
            }
            this.selected = id; this.save();
            await audio.play();
        } catch (error) {
            if (epoch === this.epoch) {
                this.playing = false;
                this.error = error.name === 'NotAllowedError' ? '请点击播放按钮开启音乐。' : error.message;
            }
        } finally { if (epoch === this.epoch) { this.busy = false; this.changed(); } }
    },
    async toggle() { if (this.playing || this.busy) this.pause(); else await this.play(); },
    async skip(direction) {
        if (!this.tracks.length) return;
        const index = this.tracks.findIndex(track => track.id === this.selected);
        await this.play(this.tracks[(index + direction + this.tracks.length) % this.tracks.length].id);
    },
    setVolume(value) {
        this.volume = Math.max(0, Math.min(1, Number(value) || 0));
        if (this.audio) {
            const mult = (!this.duckGain && this._isDucked && this.duckConfig.enabled) ? this.duckConfig.level : 1.0;
            this.audio.volume = Math.max(0, Math.min(1, this.volume * mult));
        }
        this.save(); this.changed();
    },
    async importFiles(files) {
        const contextKey = this.contextKey;
        let imported = 0;
        const failures = [];
        for (const file of files) {
            try {
                await validateAudio(file);
                const id = [...crypto.getRandomValues(new Uint8Array(16))].map(value => value.toString(16).padStart(2, '0')).join('');
                const record = { id, name: file.name.replace(/\.[^.]+$/, ''),
                    size: file.size, added: Date.now(), blob: file };
                await transaction('readwrite', store => store.put(record));
                if (!this.selected && contextKey === this.contextKey) { this.selected = record.id; this.save(); }
                imported++;
            } catch (error) { failures.push(`${file.name}：${error.message}`); }
        }
        await this.refresh();
        this.error = failures.join('\n'); this.changed();
        return imported;
    },
    async remove(id) {
        await transaction('readwrite', store => store.delete(id));
        if (this.selected === id) { this.stop(); this.selected = ''; }
        await this.refresh(); this.save();
    },
};

if (typeof window !== 'undefined') {
    window.TTS_BGM = BGM;
}
