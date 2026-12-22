import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ==================== 测试辅助：内存版 localStorage 与 mock window ====================
function createMemoryStorage() {
    const store = new Map();
    return {
        getItem(key) {
            return store.has(key) ? store.get(key) : null;
        },
        setItem(key, value) {
            store.set(String(key), String(value));
        },
        removeItem(key) {
            store.delete(String(key));
        },
        clear() {
            store.clear();
        },
    };
}

const mockStorage = createMemoryStorage();
globalThis.localStorage = mockStorage;
globalThis.window = {
    localStorage: mockStorage,
    TTS_State: {
        CACHE: {
            models: {},
            mappings: {},
            settings: { enabled: true },
        },
    },
    TTS_API: {
        baseUrl: 'http://127.0.0.1:3000',
        getBaseUrl() { return this.baseUrl; },
        _headers(extra = {}) { return { ...extra }; },
    },
    SillyTavern: {
        getContext: () => null,
    },
};

const {
    OnboardingWizard,
    ONBOARDING_STATE_KEY,
    DIRECTOR_SETTINGS_KEY,
    READING_SETTINGS_KEY,
    WELCOME_DEMO_TEXT,
} = await import('../frontend/js/onboarding_wizard.js');

assert.equal(window.EchoCoreWizard, OnboardingWizard, 'window.EchoCoreWizard 应挂载为 OnboardingWizard');

// ==================== 1. shouldAutoOpen() 四种核心场景 + 边界场景 ====================
mockStorage.clear();
window.TTS_State.CACHE.mappings = {};
assert.equal(OnboardingWizard.shouldAutoOpen(), true, '首次空配置应返回 true');

// 仅绑定角色、未选旁白 => 仍需引导
window.TTS_State.CACHE.mappings = { '林夏': 'minimax:voice_1' };
assert.equal(OnboardingWizard.shouldAutoOpen(), true, '有角色绑定但未选旁白时应返回 true');

// 仅有旁白、无任何角色绑定 => 仍需引导
window.TTS_State.CACHE.mappings = {};
mockStorage.setItem(READING_SETTINGS_KEY, JSON.stringify({ narrator: '旁白君' }));
assert.equal(OnboardingWizard.shouldAutoOpen(), true, '仅选旁白但无任何角色绑定时应返回 true');

// 已有角色绑定 + 旁白 => 不自动引导
window.TTS_State.CACHE.mappings = { '林夏': 'minimax:voice_1' };
assert.equal(OnboardingWizard.shouldAutoOpen(), true, '旁白绑定已失效时仍需引导');
window.TTS_State.CACHE.mappings = { '林夏': 'minimax:voice_1', '旁白君': 'minimax:narrator_1' };
assert.equal(OnboardingWizard.shouldAutoOpen(), false, '已有绑定且已选旁白时应返回 false');

// 重置为空配置再测试 completed / dismissed / reset
mockStorage.clear();
window.TTS_State.CACHE.mappings = {};
assert.equal(OnboardingWizard.shouldAutoOpen(), true);

const completedState = OnboardingWizard.markCompleted();
assert.equal(completedState.completed, true);
assert.equal(completedState.dismissed, false);
assert.ok(completedState.updatedAt > 0);
assert.equal(OnboardingWizard.shouldAutoOpen(), false, '已完成状态应返回 false');
assert.equal(JSON.parse(mockStorage.getItem(ONBOARDING_STATE_KEY)).completed, true);

OnboardingWizard.reset();
assert.equal(OnboardingWizard.shouldAutoOpen(), true, 'reset() 后空配置应恢复返回 true');

const dismissedState = OnboardingWizard.markDismissed();
assert.equal(dismissedState.completed, false);
assert.equal(dismissedState.dismissed, true);
assert.equal(OnboardingWizard.shouldAutoOpen(), false, '已忽略状态应返回 false');
assert.equal(JSON.parse(mockStorage.getItem(ONBOARDING_STATE_KEY)).dismissed, true);

OnboardingWizard.reset();

// ==================== 2. checkBackendHealth() 正常、404 回退、鉴权失败与网络异常 ====================
const originalFetch = globalThis.fetch;
try {
    // 2.1 正常命中 /api/v1/health + /api/v1/voices，并校验自定义 headers 透传
    const capturedCalls = [];
    globalThis.fetch = async (url, init = {}) => {
        capturedCalls.push({ url: String(url), headers: init.headers || {} });
        if (String(url).endsWith('/api/v1/health')) {
            return Response.json({
                status: 'ok',
                product: 'EchoCore',
                version: '4.0.1',
                api_version: 'v1',
                capabilities: ['tts', 'director', 'batch_fulltext', 'open_sdk'],
            });
        }
        if (String(url).endsWith('/api/v1/voices')) {
            return Response.json({
                active_provider: 'minimax',
                mappings: { '林夏': 'minimax:v1', '周远': 'minimax:v2', '空占位': '' },
                providers: {
                    gpt_sovits: [{ id: 'm1' }],
                    minimax: [{ id: 'v1' }, { id: 'v2' }],
                    elevenlabs: [],
                    fish_audio: [{ id: 'f1' }],
                    doubao: [],
                },
            });
        }
        return new Response(null, { status: 404 });
    };

    const healthOk = await OnboardingWizard.checkBackendHealth('http://127.0.0.1:3000/', {
        Authorization: 'Bearer test-token',
    });
    assert.equal(healthOk.ok, true);
    assert.equal(healthOk.version, '4.0.1');
    assert.deepEqual(healthOk.capabilities, ['tts', 'director', 'batch_fulltext', 'open_sdk']);
    assert.equal(healthOk.voiceCount, 4);
    assert.equal(healthOk.mappingCount, 2);
    assert.equal(healthOk.error, null);
    assert.equal(capturedCalls[0].url, 'http://127.0.0.1:3000/api/v1/health');
    assert.equal(capturedCalls[0].headers.Authorization, 'Bearer test-token');

    // 2.2 旧后端 /api/v1/health 返回 404 时无缝回退 /get_data
    const legacyCalls = [];
    globalThis.fetch = async (url) => {
        legacyCalls.push(String(url));
        if (String(url).endsWith('/api/v1/health')) {
            return new Response('Not Found', { status: 404 });
        }
        if (String(url).endsWith('/get_data')) {
            return Response.json({
                models: { alice: {}, bob: {} },
                minimax_voices: [{ id: 'm_1' }],
                mappings: { Alice: 'alice', Bob: 'bob' },
            });
        }
        return new Response(null, { status: 500 });
    };

    const legacyHealth = await OnboardingWizard.checkBackendHealth('http://192.168.1.8:3000');
    assert.equal(legacyHealth.ok, true);
    assert.match(String(legacyHealth.version), /3\.x|legacy/i);
    assert.deepEqual(legacyHealth.capabilities, ['tts']);
    assert.equal(legacyHealth.voiceCount, 3);
    assert.equal(legacyHealth.mappingCount, 2);
    assert.equal(legacyHealth.error, null);
    assert.deepEqual(legacyCalls, [
        'http://192.168.1.8:3000/api/v1/health',
        'http://192.168.1.8:3000/get_data',
    ]);

    // 2.3 鉴权失败 (HTTP 401) 返回可读错误
    globalThis.fetch = async () => new Response(null, { status: 401 });
    const unauthHealth = await OnboardingWizard.checkBackendHealth('http://127.0.0.1:3000');
    assert.equal(unauthHealth.ok, false);
    assert.match(unauthHealth.error, /401|鉴权|Token/);

    // 2.4 网络异常抛出 TypeError 时返回可读错误
    globalThis.fetch = async () => {
        throw new TypeError('Failed to fetch');
    };
    const netErrHealth = await OnboardingWizard.checkBackendHealth('http://127.0.0.1:3000');
    assert.equal(netErrHealth.ok, false);
    assert.equal(netErrHealth.version, null);
    assert.deepEqual(netErrHealth.capabilities, []);
    assert.equal(netErrHealth.voiceCount, 0);
    assert.equal(netErrHealth.mappingCount, 0);
    assert.ok(typeof netErrHealth.error === 'string' && netErrHealth.error.length > 0);
    assert.match(netErrHealth.error, /无法连接|start\.bat/);
} finally {
    globalThis.fetch = originalFetch;
}

// ==================== 3. saveDirectorChoice 与 saveQuickVoiceSetup 合并写入不覆盖已有字段 ====================
mockStorage.clear();
mockStorage.setItem(DIRECTOR_SETTINGS_KEY, JSON.stringify({
    enabled: false,
    llmSource: 'backend',
    customPrompt: 'preserve-director-field',
    temperature: 0.3,
}));

const savedDirector = OnboardingWizard.saveDirectorChoice({
    enabled: true,
    llmSource: 'sillytavern',
});
assert.equal(savedDirector.enabled, true);
assert.equal(savedDirector.llmSource, 'sillytavern');
assert.equal(savedDirector.customPrompt, 'preserve-director-field');
assert.equal(savedDirector.temperature, 0.3);

const storedDirector = JSON.parse(mockStorage.getItem(DIRECTOR_SETTINGS_KEY));
assert.deepEqual(storedDirector, {
    enabled: true,
    llmSource: 'sillytavern',
    customPrompt: 'preserve-director-field',
    temperature: 0.3,
});

// saveQuickVoiceSetup 合并写入酒馆扩展 active_provider 与 tts_reading_settings.narrator
mockStorage.setItem(READING_SETTINGS_KEY, JSON.stringify({
    autoDialogue: true,
    chunkLength: 320,
    startMarker: '<story-start>',
    narrator: '旧旁白',
}));

let saveSettingsCalled = 0;
let promptRefreshCalled = 0;
const extensionSettings = {
    st_direct_tts: {
        enabled: true,
        remote_port: 3000,
        active_provider: 'gpt_sovits',
    },
};
window.SillyTavern = {
    getContext: () => ({
        extensionSettings,
        saveSettingsDebounced: () => { saveSettingsCalled++; },
    }),
};
window.TTS_PromptInjector = {
    refreshAndInject: () => { promptRefreshCalled++; },
};

const quickSetupRes = OnboardingWizard.saveQuickVoiceSetup({
    activeProvider: 'elevenlabs',
    narrator: '旁白林夏',
});
assert.equal(quickSetupRes.activeProvider, 'elevenlabs');
assert.equal(quickSetupRes.narrator, '旁白林夏');
assert.equal(extensionSettings.st_direct_tts.active_provider, 'elevenlabs');
assert.equal(extensionSettings.st_direct_tts.remote_port, 3000, '不应覆盖扩展设置中其他字段');
assert.equal(saveSettingsCalled, 1, '应触发 saveSettingsDebounced');
assert.equal(promptRefreshCalled, 1, '应触发提示词刷新');

const storedReading = JSON.parse(mockStorage.getItem(READING_SETTINGS_KEY));
assert.deepEqual(storedReading, {
    autoDialogue: true,
    chunkLength: 320,
    startMarker: '<story-start>',
    narrator: '旁白林夏',
});

// ==================== 4. runWelcomeDemo 与 runLatestChatDemo ====================
// 4.1 无 window.EchoCore 时给出明确友好提示
delete window.EchoCore;
const noEchoRes = await OnboardingWizard.runWelcomeDemo({ speaker: '林夏' });
assert.equal(noEchoRes.ok, false);
assert.match(noEchoRes.error, /EchoCore|就绪/);

// 4.2 有 window.EchoCore 时精确调用 speak 并传回结果
const speakCalls = [];
const directCalls = [];
const playScriptCalls = [];
window.EchoCore = {
    async speak(params) {
        speakCalls.push(params);
        return {
            key: 'welcome-key',
            speaker: params.speaker,
            text: params.text,
            emotion: params.emotion,
            audioUrl: '/api/v1/audio/welcome.wav',
            played: true,
            completed: true,
        };
    },
    async direct(rawText, options) {
        directCalls.push({ rawText, options });
        return {
            version: '1.0',
            script_id: 's-latest',
            source: 'ai_director',
            segments: [{ id: 's1', index: 0, type: 'dialogue', speaker: '林夏', text: rawText, emotion: 'happy' }],
        };
    },
    async playScript(script, options) {
        playScriptCalls.push({ script, options });
        return { completed: true, scriptId: script.script_id, total: script.segments.length };
    },
};

const welcomeRes = await OnboardingWizard.runWelcomeDemo({ speaker: '林夏' });
assert.equal(welcomeRes.ok, true);
assert.equal(welcomeRes.audioUrl, '/api/v1/audio/welcome.wav');
assert.equal(welcomeRes.completed, true);
assert.deepEqual(speakCalls[0], {
    speaker: '林夏',
    text: WELCOME_DEMO_TEXT,
    emotion: 'happy',
    play: true,
});

const customWelcomeRes = await OnboardingWizard.runWelcomeDemo({ speaker: '周远', text: '自定义试播台词' });
assert.equal(customWelcomeRes.ok, true);
assert.deepEqual(speakCalls[1], {
    speaker: '周远',
    text: '自定义试播台词',
    emotion: 'happy',
    play: true,
});

const originalSpeak = window.EchoCore.speak;
window.EchoCore.speak = async () => ({ completed: false });
assert.equal((await OnboardingWizard.runWelcomeDemo()).ok, false, '中断试听不应显示完成');
window.EchoCore.speak = originalSpeak;

// 4.3 走正式朗读入口，验证仅规则模式不会请求 LLM。
const { TTS_Reading } = await import('../frontend/js/reading_controller.js');
const { EchoCore } = await import('../frontend/js/echocore_sdk.js');
const chat = [{ is_user: true, mes: '开场白' }, { mes: '雨停了，窗外透出一缕微光。' }];
window.SillyTavern = { getContext: () => ({ chatId: 'chat-demo', chat }) };
window.TTS_Reading = TTS_Reading;
window.TTS_API._url = p => p;
const requests = [];
globalThis.fetch = async url => {
    requests.push(url);
    return new Response(null, { status: 404 });
};
OnboardingWizard.saveDirectorChoice({ enabled: false, llmSource: 'rule_only' });
const latest = await OnboardingWizard.runLatestChatDemo();
assert.equal(latest.messageId, 1);
assert.equal(latest.ok, false);
assert.equal(latest.mode, 'previewFulltext');
assert.equal(directCalls.length, 0);
await EchoCore.direct(chat[1].mes, { llmSource: 'rule_only' });
assert.equal(requests.some(url => url.endsWith('/director/plan')), false);
let preview;
window.TTS_Reading = { async previewFulltext(...args) { preview = args; return { completed: true }; } };
assert.equal((await OnboardingWizard.runLatestChatDemo()).ok, true);
assert.deepEqual(preview, [1, false, { autoplay: true }]);

// ==================== 5. 静态核验 settings.html 与 settings_ui.js 挂载点 ====================
const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, '..');

const settingsHtml = fs.readFileSync(path.join(repoRoot, 'frontend', 'settings.html'), 'utf8');
assert.ok(settingsHtml.includes('id="echocore-onboarding-banner-slot"'), 'settings.html 必须包含 echocore-onboarding-banner-slot');
assert.ok(settingsHtml.includes('id="echocore-open-onboarding-btn"'), 'settings.html 必须包含 echocore-open-onboarding-btn');

const settingsUiJs = fs.readFileSync(path.join(repoRoot, 'frontend', 'js', 'settings_ui.js'), 'utf8');
assert.ok(settingsUiJs.includes("from './onboarding_wizard.js'"), 'settings_ui.js 必须导入 onboarding_wizard.js');
assert.ok(settingsUiJs.includes('#echocore-open-onboarding-btn'), 'settings_ui.js 必须绑定向导入口按钮');
assert.ok(settingsUiJs.includes('OnboardingWizard.open('), 'settings_ui.js 必须调用 OnboardingWizard.open()');
assert.ok(settingsUiJs.includes('OnboardingWizard.mountOnboardingBanner('), 'settings_ui.js 必须调用 mountOnboardingBanner');
assert.ok(settingsUiJs.includes('#echocore-onboarding-banner-slot'), 'settings_ui.js 必须挂载到 echocore-onboarding-banner-slot');

console.log('Onboarding wizard unit & integration tests passed.');
