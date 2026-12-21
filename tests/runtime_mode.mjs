import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { initRuntimeMode, RUNTIME_KEY } from '../frontend/js/runtime_mode.js';
import { DIRECTOR_STORAGE_KEY } from '../frontend/js/director_client.js';

function storage() {
    const map = new Map();
    return { getItem: key => map.get(key) ?? null, setItem: (key, value) => map.set(key, value) };
}

const fresh = storage();
assert.equal(initRuntimeMode(undefined, fresh), 'lite');
assert.deepEqual(JSON.parse(fresh.getItem(DIRECTOR_STORAGE_KEY)), { enabled: false, llmSource: 'rule_only' });
assert.equal(initRuntimeMode({ enabled: true }, fresh), 'lite');
fresh.setItem(RUNTIME_KEY, 'full');
assert.equal(initRuntimeMode({}, fresh), 'full');
const old = storage();
assert.equal(initRuntimeMode({ active_provider: 'gpt_sovits' }, old), 'full');
const legacy = storage();
legacy.setItem('tts_bubble_style', 'standard');
assert.equal(initRuntimeMode(undefined, legacy), 'full');
const choice = JSON.stringify({ enabled: true, llmSource: 'backend' });
old.setItem(DIRECTOR_STORAGE_KEY, choice);
old.setItem(RUNTIME_KEY, 'lite');
assert.equal(initRuntimeMode({}, old), 'lite');
assert.equal(old.getItem(DIRECTOR_STORAGE_KEY), choice);

// 递归检查启动导入图，抓住经设置面板、SDK 等间接引入的后台模块。
const root = new URL('../', import.meta.url);
function dependencies(entry, seen = new Set()) {
    if (!entry.href.startsWith(root.href) || seen.has(entry.href)) return seen;
    seen.add(entry.href);
    const source = readFileSync(entry, 'utf8');
    for (const [, path] of source.matchAll(/^(?:import|export)\s+(?:[^;'"]*?\sfrom\s+)?['"](\.[^'"]+)['"]/gm)) {
        dependencies(new URL(path, entry), seen);
    }
    return seen;
}
const lite = dependencies(new URL('index.js', root));
const full = dependencies(new URL('frontend/js/full_runtime.js', root));
for (const name of ['mobile_ui', 'chat_event_listener', 'theme_engine', 'websocket_manager',
    'context_data_collector', 'continuous_analysis_handler', 'mobile_apps/workshop_app']) {
    const uri = new URL('frontend/js/' + name + '.js', root).href;
    assert(!lite.has(uri), name + ' leaked into core');
    assert(full.has(uri), name + ' missing in full mode');
}
const prompts = [];
globalThis.localStorage = fresh;
globalThis.window = {
    EchoCoreRuntimeMode: 'lite',
    SillyTavern: { getContext: () => ({ setExtensionPrompt: (_, value) => prompts.push(value) }) },
};
let requests = 0;
globalThis.fetch = async () => { requests++; throw new Error('unexpected request'); };
const { EchoCore } = await import('../frontend/js/echocore_sdk.js');
assert.equal((await EchoCore.world.triggerCall()).status, 'disabled');
assert.equal((await EchoCore.world.triggerEavesdrop()).status, 'disabled');
const { PromptInjector } = await import('../frontend/js/prompt_injector.js');
PromptInjector.enabled = false;
PromptInjector.init();
PromptInjector.refreshAndInject();
PromptInjector.enabled = true;
window.TTS_State = { CACHE: { settings: { enabled: false } } };
PromptInjector.refreshAndInject();
assert.deepEqual(prompts.filter(Boolean), []);
assert.equal(requests, 0);
const index = readFileSync(new URL('index.js', root), 'utf8');
const settings = readFileSync(new URL('frontend/js/settings_ui.js', root), 'utf8');
assert.doesNotMatch(index, /pendingTasks\.clear\(/, '刷新后端配置时必须保留正在合成的任务');
assert.doesNotMatch(settings, /\.getData\(/, '设置面板应复用主入口的刷新逻辑');
console.log('runtime_mode ok');
