// frontend/js/onboarding_wizard.js
// EchoCore 4.0 M3 极简 3 步首次使用向导 + 自动试播演示（零外部框架纯 ES6 模块）

export const ONBOARDING_STATE_KEY = 'echocore_onboarding_v4_state';
import { DIRECTOR_STORAGE_KEY, getDirectorSettings, saveDirectorSettings } from './director_client.js';
import { READING_SETTINGS_KEY, getReadingSettings, saveReadingSettings } from './reading_text.js';
import { ProviderManager } from './providers/provider_manager.js';
import { requestError } from './api.js';

export { DIRECTOR_STORAGE_KEY as DIRECTOR_SETTINGS_KEY, READING_SETTINGS_KEY };
export const WELCOME_DEMO_TEXT = '欢迎来到 EchoCore 4.0，现在打开任意聊天就能一键体验广播剧配音。';

const VALID_PROVIDERS = [
    { id: 'gpt_sovits', label: 'GPT-SoVITS（本地推理）' },
    { id: 'elevenlabs', label: 'ElevenLabs（云端高表现力）' },
    { id: 'fish_audio', label: 'Fish.audio（云端 API）' },
    { id: 'minimax', label: 'MiniMax（云端商业级）' },
    { id: 'edge_tts', label: 'Edge TTS（需安装 edge-tts）' },
    { id: 'doubao', label: '豆包 TTS（实验性）' },
];

const DIRECTOR_CHOICES = [
    { id: 'backend', title: '仅用后端模型', desc: '仅调用已配置的后端模型，失败时按规则分句。' },
    {
        id: 'auto',
        llmSource: 'auto',
        enabled: true,
        title: '智能自动',
        desc: '优先使用后端已配置的 LLM；若后端尚未配置，自动借用酒馆当前聊天模型完成分角与情绪标注。',
    },
    {
        id: 'sillytavern',
        llmSource: 'sillytavern',
        enabled: true,
        badge: '免填 Key',
        title: '直接借用酒馆当前模型',
        desc: '直接复用 SillyTavern 当前主连接的聊天模型，无需在后端重复填写额外的 API Key。',
    },
    {
        id: 'rule_only',
        llmSource: 'rule_only',
        enabled: false,
        badge: '推荐',
        title: '本地规则与旁白',
        desc: '按已有角色和全文标记配音，普通正文用旁白朗读。无需额外调用分角模型。',
    },
];

function getWindow() {
    return typeof window !== 'undefined' ? window : null;
}

function getStorage() {
    try {
        if (typeof localStorage !== 'undefined' && localStorage) return localStorage;
    } catch { /* ignore */ }
    const win = getWindow();
    try {
        if (win?.localStorage) return win.localStorage;
    } catch { /* ignore */ }
    return null;
}

function readJsonStorage(key, fallback = {}) {
    const storage = getStorage();
    if (!storage) return { ...fallback };
    try {
        const raw = storage.getItem(key);
        if (!raw) return { ...fallback };
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return { ...fallback, ...parsed };
        }
    } catch { /* ignore malformed json */ }
    return { ...fallback };
}

function writeJsonStorage(key, value) {
    const storage = getStorage();
    if (!storage) return false;
    try {
        storage.setItem(key, JSON.stringify(value));
        return true;
    } catch {
        return false;
    }
}

function getSTContext() {
    const win = getWindow();
    try {
        return win?.SillyTavern?.getContext?.() || null;
    } catch {
        return null;
    }
}

function notifyUser(message, type = 'info') {
    const win = getWindow();
    try {
        if (typeof win?.TTS_Utils?.showNotification === 'function') {
            win.TTS_Utils.showNotification(message, type);
        }
    } catch { /* ignore */ }
}

function resolveCurrentMappings() {
    const win = getWindow();
    const stateMappings = win?.TTS_State?.CACHE?.mappings;
    if (stateMappings && typeof stateMappings === 'object') return stateMappings;
    try {
        const listed = win?.EchoCore?.voices?.list?.();
        if (listed?.mappings && typeof listed.mappings === 'object') return listed.mappings;
    } catch { /* ignore */ }
    return {};
}

function countBindings(mappings) {
    if (!mappings || typeof mappings !== 'object') return 0;
    return Object.entries(mappings).filter(([speaker, target]) => {
        if (!String(speaker || '').trim()) return false;
        return typeof target === 'string' ? target.trim().length > 0 : Boolean(target);
    }).length;
}

function countVoicesFromProviders(providers) {
    if (!providers || typeof providers !== 'object') return 0;
    let total = 0;
    for (const list of Object.values(providers)) {
        if (Array.isArray(list)) total += list.length;
        else if (list && typeof list === 'object') total += Object.keys(list).length;
    }
    return total;
}

function countLegacyDataVoices(data) {
    if (!data || typeof data !== 'object') return 0;
    let total = 0;
    if (data.models && typeof data.models === 'object') {
        total += Array.isArray(data.models) ? data.models.length : Object.keys(data.models).length;
    }
    if (Array.isArray(data.minimax_voices)) total += data.minimax_voices.length;
    if (Array.isArray(data.fish_audio_voices)) total += data.fish_audio_voices.length;
    if (Array.isArray(data.elevenlabs_voices)) total += data.elevenlabs_voices.length;
    return total;
}

function findLatestAiMessage() {
    const ctx = getSTContext();
    const chat = ctx?.chat;
    if (!Array.isArray(chat) || !chat.length) return null;
    for (let i = chat.length - 1; i >= 0; i--) {
        const msg = chat[i];
        if (msg && !msg.is_user && !msg.is_system && String(msg.mes || '').trim()) {
            return { id: i, message: msg, chatId: ctx.chatId ?? null };
        }
    }
    return null;
}

function resolveDefaultDemoSpeaker(explicitSpeaker) {
    const explicit = String(explicitSpeaker ?? '').trim();
    if (explicit) return explicit;
    const reading = getReadingSettings();
    if (String(reading.narrator || '').trim()) return String(reading.narrator).trim();
    const ctx = getSTContext();
    const mappings = resolveCurrentMappings();
    if (ctx?.name2 && mappings[ctx.name2]) return String(ctx.name2).trim();
    const firstBound = Object.keys(mappings).find(k => mappings[k]);
    if (firstBound) return firstBound;
    if (ctx?.name2 && String(ctx.name2).trim()) return String(ctx.name2).trim();
    return undefined;
}

function getActiveProviderValue() {
    const ctx = getSTContext();
    return ctx?.extensionSettings?.st_direct_tts?.active_provider || 'gpt_sovits';
}

function el(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [key, val] of Object.entries(attrs || {})) {
        if (val === undefined || val === null || val === false) continue;
        if (key === 'className') node.className = String(val);
        else if (key === 'text') node.textContent = String(val);
        else if (key === 'dataset' && typeof val === 'object') {
            for (const [dk, dv] of Object.entries(val)) node.dataset[dk] = String(dv);
        } else if (key.startsWith('on') && typeof val === 'function') {
            node.addEventListener(key.slice(2).toLowerCase(), val);
        } else if (val === true) {
            node.setAttribute(key, '');
        } else {
            node.setAttribute(key, String(val));
        }
    }
    for (const child of Array.isArray(children) ? children : [children]) {
        if (child === undefined || child === null || child === false) continue;
        node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
    }
    return node;
}

export const OnboardingWizard = {
    _dialog: null,
    _bannerContainers: new Set(),

    getState() {
        const raw = readJsonStorage(ONBOARDING_STATE_KEY, {
            completed: false,
            dismissed: false,
            updatedAt: 0,
        });
        return {
            completed: Boolean(raw.completed),
            dismissed: Boolean(raw.dismissed),
            updatedAt: Number(raw.updatedAt) || 0,
        };
    },

    shouldAutoOpen() {
        const state = this.getState();
        if (state.completed || state.dismissed) return false;
        const mappings = resolveCurrentMappings();
        const narrator = String(getReadingSettings().narrator || '').trim();
        return !narrator || !Object.hasOwn(mappings, narrator) || !String(mappings[narrator] ?? '').trim();
    },

    markCompleted() {
        const next = { completed: true, dismissed: false, updatedAt: Date.now() };
        writeJsonStorage(ONBOARDING_STATE_KEY, next);
        this._refreshMountedBanners();
        return next;
    },

    markDismissed() {
        const next = { completed: false, dismissed: true, updatedAt: Date.now() };
        writeJsonStorage(ONBOARDING_STATE_KEY, next);
        this._refreshMountedBanners();
        return next;
    },

    reset() {
        const storage = getStorage();
        if (storage) {
            try {
                storage.removeItem(ONBOARDING_STATE_KEY);
            } catch { /* ignore */ }
        }
        this._refreshMountedBanners();
        return this.getState();
    },

    async checkBackendHealth(apiBase, headers) {
        const api = getWindow()?.TTS_API;
        const base = String(apiBase || api?.getBaseUrl?.() || api?.baseUrl || '').replace(/\/+$/, '');
        const load = async path => {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 4000);
            try {
                return await fetch(base + path, { headers: headers || api?._headers?.(), signal: controller.signal });
            } finally { clearTimeout(timer); }
        };
        try {
            const health = await load('/api/v1/health');
            const legacy = health.status === 404;
            if (!health.ok && !legacy) throw requestError(base, health.status);
            const info = legacy ? {} : await health.json();
            const voices = await load(legacy ? '/get_data' : '/api/v1/voices');
            if (!voices.ok) throw requestError(base, voices.status);
            const data = await voices.json();
            return {
                ok: true, error: null, version: info.version || (legacy ? '3.x' : '4.x'),
                capabilities: info.capabilities || ['tts'],
                voiceCount: legacy ? countLegacyDataVoices(data) : countVoicesFromProviders(data.providers),
                mappingCount: countBindings(data.mappings),
            };
        } catch (err) {
            return { ok: false, version: null, capabilities: [], voiceCount: 0, mappingCount: 0,
                error: err.hint ? err.message : requestError(base).message };
        }
    },

    saveDirectorChoice({ enabled, llmSource } = {}) {
        return saveDirectorSettings({ enabled: enabled ?? llmSource !== 'rule_only', llmSource });
    },

    saveQuickVoiceSetup({ activeProvider, narrator } = {}) {
        const previous = getReadingSettings();
        const readingSettings = narrator === undefined ? previous : saveReadingSettings({ narrator });
        if (activeProvider) ProviderManager.setActiveProvider(activeProvider);
        if (previous.narrator !== readingSettings.narrator) getWindow()?.TTS_Reading?.refreshRecordings?.();
        return { activeProvider, narrator, readingSettings };
    },

    async runWelcomeDemo({ speaker, text } = {}) {
        const win = getWindow();
        const echo = win?.EchoCore;
        if (!echo || typeof echo.speak !== 'function') {
            const error = 'EchoCore 语音引擎尚未就绪，请先确认插件已启用并刷新页面后重试。';
            notifyUser(error, 'warning');
            return { ok: false, error };
        }

        const finalText = String(text || '').trim() || WELCOME_DEMO_TEXT;
        const finalSpeaker = resolveDefaultDemoSpeaker(speaker);

        try {
            const res = await echo.speak({
                speaker: finalSpeaker,
                text: finalText,
                emotion: 'happy',
                play: true,
            });
            if (res?.completed === false || res?.played === false) {
                return { ...res, ok: false, error: '试听未完成，请检查播放权限或重试。' };
            }
            return { ok: true, ...(res && typeof res === 'object' ? res : { result: res }) };
        } catch (err) {
            const error = err?.message || String(err) || '欢迎试播失败，请检查音色绑定与后端连接。';
            notifyUser(`欢迎试播失败：${error}`, 'warning');
            return { ok: false, error };
        }
    },

    async runLatestChatDemo() {
        const win = getWindow();
        const latest = findLatestAiMessage();
        if (!latest) {
            const error = '当前聊天还没有可朗读的 AI 回复，请先打开任意角色对话后再试听。';
            notifyUser(error, 'warning');
            return { ok: false, error };
        }

        const preview = win?.TTS_Reading;
        if (!preview?.previewFulltext) return { ok: false, error: '朗读模块尚未就绪' };
        const result = await preview.previewFulltext(latest.id, false, { autoplay: true });
        return { ok: Boolean(result?.completed || result?.restored), mode: 'previewFulltext', messageId: latest.id };
    },

    mountOnboardingBanner(container) {
        if (typeof document === 'undefined' || !container) return null;
        const target = typeof container === 'string'
            ? document.querySelector(container)
            : (container instanceof Element ? container : container?.[0] || null);
        if (!target) return null;

        this._bannerContainers.add(target);
        target.innerHTML = '';

        if (!this.shouldAutoOpen()) return null;


        const startBtn = el('button', {
            type: 'button',
            className: 'ec-onboard-banner-btn is-primary',
            text: '立即开始 3 步配置',
            onClick: () => this.open(),
        });
        const dismissBtn = el('button', {
            type: 'button',
            className: 'ec-onboard-banner-btn',
            text: '暂不需要',
            onClick: () => {
                this.markDismissed();
            },
        });

        const banner = el('div', { className: 'ec-onboard-banner', role: 'region', 'aria-label': 'EchoCore 4.0 新手引导' }, [
            el('div', { className: 'ec-onboard-banner-main' }, [
                el('span', { className: 'ec-onboard-banner-badge', text: 'EchoCore 4.0' }),
                el('span', { text: '检查连接、选择配音方式，试听一段对话。' }),
            ]),
            el('div', { className: 'ec-onboard-banner-actions' }, [startBtn, dismissBtn]),
        ]);

        target.appendChild(banner);
        return banner;
    },

    _refreshMountedBanners() {
        for (const container of [...this._bannerContainers]) {
            if (!container?.isConnected) {
                this._bannerContainers.delete(container);
                continue;
            }
            if (!this.shouldAutoOpen()) {
                container.innerHTML = '';
            }
        }
    },

    close() {
        if (this._dialog) {
            try {
                if (this._dialog.open) this._dialog.close();
            } catch { /* ignore */ }
            this._dialog.remove();
            this._dialog = null;
        }
    },

    open() {
        this.close();
        const dialog = el('dialog', { className: 'ec-setup', 'aria-labelledby': 'ec-setup-title' });
        this._dialog = dialog;
        const title = el('h2', { id: 'ec-setup-title' });
        const body = el('section');
        const status = el('p', { role: 'status', 'aria-live': 'polite' });
        const button = (text, onClick, primary = false) => el('button', {
            type: 'button', text, onClick, className: primary ? 'is-primary' : '',
        });
        const back = button('上一步', () => show(step - 1));
        const next = button('下一步', () => {
            if (step < 3) return show(step + 1);
            if (save()) {
                this.markCompleted();
                this.close();
            }
        }, true);
        const director = getDirectorSettings();
        let choice = director.enabled ? director.llmSource : 'rule_only';
        let step = 1;
        const provider = el('select', {}, VALID_PROVIDERS.map(item => el('option', { value: item.id, text: item.label })));
        provider.value = getActiveProviderValue();
        const narrator = el('select');
        const save = () => {
            try {
                this.saveDirectorChoice({ enabled: choice !== 'rule_only', llmSource: choice });
                this.saveQuickVoiceSetup({ activeProvider: provider.value, narrator: narrator.value });
                return true;
            } catch (err) {
                status.textContent = err.message;
                return false;
            }
        };
        const demo = async (event, run) => {
            if (!save()) return;
            const target = event.currentTarget;
            target.disabled = true;
            status.textContent = '正在试听…';
            try {
                const result = await run();
                status.textContent = result.ok ? '试听完成' : result.error || '未能播放，请检查绑定或正文标记。';
            } catch (err) { status.textContent = err.message; }
            finally { target.disabled = false; }
        };
        const check = async () => {
            status.textContent = '正在检查后端连接…';
            const health = await this.checkBackendHealth();
            if (step !== 1 || !dialog.isConnected) return;
            status.textContent = health.ok
                ? '后端 ' + health.version + ' 已连接 · ' + health.voiceCount + ' 个音色 · ' + health.mappingCount + ' 个绑定'
                : health.error;
        };
        const show = number => {
            step = number;
            title.textContent = ['检查后端连接', '选择配音方式', '选择声音并试听'][step - 1];
            dialog.dataset.step = step;
            back.hidden = step === 1;
            next.textContent = step === 3 ? '保存并完成' : '下一步';
            body.replaceChildren();
            status.textContent = '';
            if (step === 1) {
                body.append(el('p', { text: '先启动 EchoCore 后端。远程使用时，请在扩展设置中填写地址和访问令牌。' }),
                    button('重新检查', check));
                void check();
            } else if (step === 2) {
                for (const option of DIRECTOR_CHOICES) {
                    const radio = el('input', { type: 'radio', name: 'ec-director-mode',
                        checked: option.id === choice, onChange: () => { choice = option.id; } });
                    body.append(el('label', { className: 'ec-choice' }, [radio,
                        el('span', {}, [el('strong', { text: option.title }), el('small', { text: option.desc })])]));
                }
            } else {
                // 后端配置可能在向导打开后才返回。进入声音步骤时读取当前绑定。
                const saved = narrator.options.length ? narrator.value : (getReadingSettings().narrator || null);
                const voices = Object.entries(resolveCurrentMappings()).filter(([, target]) => target).map(([name]) => name);
                narrator.replaceChildren(el('option', { value: '', text: '暂不选择' }),
                    ...voices.map(name => el('option', { value: name, text: name })));
                if (saved && !voices.includes(saved)) narrator.append(el('option', { value: saved, text: saved + '（未绑定）' }));
                narrator.value = saved ?? voices[0] ?? '';
                body.append(el('label', {}, ['默认供应商', provider]), el('label', {}, ['旁白角色', narrator]),
                    el('small', { text: voices.length ? '已绑定角色沿用各自的音色。试听会保存当前选择。'
                        : '还没有音色绑定。请先在管理面板绑定角色，再回来试听。' }),
                    el('div', {}, [button('试听欢迎语', e => demo(e, () => this.runWelcomeDemo({ speaker: narrator.value }))),
                        button('试听最新回复', e => demo(e, () => this.runLatestChatDemo()))]));
            }
        };
        dialog.append(el('header', {}, [el('b', { text: 'EchoCore' }), button('关闭', () => this.close())]),
            title, body, status, el('footer', {}, [back, next]));
        document.body.append(dialog);
        dialog.addEventListener('cancel', () => this.close());
        dialog.showModal();
        show(1);
        return dialog;
    },
};

if (typeof window !== 'undefined') window.EchoCoreWizard = OnboardingWizard;
