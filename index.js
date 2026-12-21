// ================= ES6 模块导入 =================
// 导入 SillyTavern 核心 API
// 插件路径: data/default-user/extensions/st-direct-tts/index.js
// 参考 LittleWhiteBox: public/ 目录在浏览器中被映射为根路径 /
// 从当前目录向上4级到达 SillyTavern 根,然后访问 script.js 和 scripts/extensions.js
import { eventSource, event_types } from '../../../../script.js';
import { extension_settings, getContext } from '../../../extensions.js';

// 导入子模块
import * as TTS_Utils from './frontend/js/utils.js';
import { BackendError, TTS_API } from './frontend/js/api.js';
import { TTS_State } from './frontend/js/state.js';
import { TTS_Parser } from './frontend/js/dom_parser.js';
import { TTS_Scheduler } from './frontend/js/scheduler.js';
import { TTS_Events } from './frontend/js/events.js';
import { TTS_Reading } from './frontend/js/reading_controller.js';
import * as TTS_Templates from './frontend/js/ui_templates.js';

import { TTS_UI } from './frontend/js/ui_main.js';
import './frontend/js/ui_dashboard.js';  // 导入 ui_dashboard.js 以加载事件绑定函数
import { initSettingsUI } from './frontend/js/settings_ui.js';
import { PromptInjector } from './frontend/js/prompt_injector.js';
import { EchoCore, installEchoCore, registerEchoSlashCommands } from './frontend/js/echocore_sdk.js';
// import { DailyEgg } from './frontend/js/daily_egg.js';

// ================= 1. 配置区域 =================
import { initRuntimeMode } from './frontend/js/runtime_mode.js';

// 读取旧配置前先区分新安装，远程设置同步可能会填充 st_direct_tts。
const mode = initRuntimeMode(extension_settings.st_direct_tts, localStorage);
window.EchoCoreRuntimeMode = mode;
PromptInjector.enabled = mode === 'full';
let themeTester;
const remoteConfig = TTS_Utils.getLatestRemoteConfig();

// 统一解析后端 API 地址 (彻底支持反代 HTTPS 与动态端口，解决 Issue #2)
const backendUrls = TTS_Utils.resolveBackendUrls(remoteConfig);
const MANAGER_API = backendUrls.httpUrl;

// ================= 暴露模块到 window 对象 (向后兼容) =================
// 由于部分模块内部仍使用 window.TTS_* 引用,需要暴露到全局
window.TTS_Utils = TTS_Utils;
window.TTS_API = TTS_API;
window.TTS_State = TTS_State;
window.TTS_Parser = TTS_Parser;
window.TTS_Scheduler = TTS_Scheduler;
window.TTS_Events = TTS_Events;
window.TTS_Reading = TTS_Reading;
window.TTS_Templates = TTS_Templates;
window.TTS_PromptInjector = PromptInjector;  // 暴露 PromptInjector 供全局消费
window.EchoCore = EchoCore;  // EchoCore v4.0 开放服务总线 SDK (保持所有 TTS_* 全局别名兼容)
// window.TTS_DailyEgg = DailyEgg;  // 每日盲盒暂未开放
// 不要覆盖整个 window.TTS_UI,只添加 Templates
// ui_main.js 的 IIFE 已经初始化了 window.TTS_UI.CTX
if (!window.TTS_UI.Templates) {
    window.TTS_UI.Templates = TTS_Templates;
}
if (!window.TTS_UI.CTX) {
    window.TTS_UI.CTX = null;  // 如果 ui_main.js 还没设置,则初始化为 null
}

// ================= 2. 主逻辑函数 =================
function initPlugin() {
    console.log("✅ [TTS] 开始初始化插件核心...");

    const cachedStyle = localStorage.getItem('tts_bubble_style');
    const styleToApply = cachedStyle || 'default';

    document.body.setAttribute('data-bubble-style', styleToApply);
    console.log(`🎨 [Init] 皮肤已加载: ${styleToApply}`);

    // 2. 模块初始化
    TTS_API.init(MANAGER_API, remoteConfig.token || "");
    TTS_State.init();
    if (extension_settings.st_direct_tts?.enabled === false) TTS_State.CACHE.settings.enabled = false;
    TTS_State.CACHE.API_URL = MANAGER_API; // 保存 API URL 供其他模块使用
    if (TTS_Parser.init) TTS_Parser.init(nodes => TTS_Reading.mount(nodes));
    if (TTS_Events.init) TTS_Events.init();
    if (TTS_Scheduler.init) TTS_Scheduler.init();
    if (PromptInjector.init) PromptInjector.init();
    TTS_Reading.init(eventSource, event_types);
    installEchoCore(window);

    // 3. 建立局部引用
    const CACHE = TTS_State.CACHE;
    const Scheduler = TTS_Scheduler;

    // 3. 加载全局 CSS
    const styleCssUrl = `${MANAGER_API}/static/css/style.css?t=${new Date().getTime()}`;
    TTS_Utils.loadGlobalCSS(styleCssUrl, (cssContent) => {
        // CSS加载完毕后，手动扫描一次
        if (TTS_Parser.scan) TTS_Parser.scan();

        // 修复 Iframe 样式
        $('iframe').each(function () {
            try {
                const head = $(this).contents().find('head');
                if (head.length > 0 && head.find('#sovits-iframe-style').length === 0) {
                    const iframeLink = document.createElement('link');
                    iframeLink.id = 'sovits-iframe-style';
                    iframeLink.rel = 'stylesheet';
                    iframeLink.type = 'text/css';
                    iframeLink.href = styleCssUrl;
                    head.append(iframeLink);
                }
            } catch (e) { }
        });
    });

    // 4. 定义核心回调函数 (传给 UI 模块使用)
    let refreshVersion = 0;
    async function refreshData() {
        const version = ++refreshVersion;
        // 动态获取最新配置并同步 API 地址
        const currentCfg = TTS_Utils.getLatestRemoteConfig();
        const currentUrls = TTS_Utils.resolveBackendUrls(currentCfg);
        TTS_API.init(currentUrls.httpUrl, currentCfg.token || "");
        CACHE.API_URL = currentUrls.httpUrl;
        const isCurrent = () => version === refreshVersion &&
            TTS_API.baseUrl === currentUrls.httpUrl && TTS_API.apiToken === (currentCfg.token || '');

        try {
            TTS_Utils.injectStyles();
            $('#tts-manager-btn').css({ 'border-color': 'rgba(255,255,255,0.3)', 'color': '#fff' }).text('🔊 TTS配置');

            const data = await TTS_API.getData();
            if (!isCurrent()) return;
            $('#tts-emergency-box').remove();

            // 更新 State
            const bindingsChanged = JSON.stringify(CACHE.mappings) !== JSON.stringify(data.mappings);
            CACHE.models = data.models;
            CACHE.mappings = data.mappings;
            if (data.minimax_voices) CACHE.minimax_voices = data.minimax_voices;
            if (data.elevenlabs_voices) CACHE.elevenlabs_voices = data.elevenlabs_voices;
            if (data.fish_audio_voices) CACHE.fish_audio_voices = data.fish_audio_voices;
            if (data.settings) {
                CACHE.settings = { ...CACHE.settings, ...data.settings };
                if (extension_settings.st_direct_tts?.enabled === false) CACHE.settings.enabled = false;
                $('#tts-ext-master-enabled').prop('checked', CACHE.settings.enabled !== false);
                if (mode === 'lite') {
                    // 模型语速仍要生效，轻量模式无需通过提示词刷新来读取配置。
                    PromptInjector.modelsConfig = data.settings.prompt_injector?.models || {};
                }
                if (window.TTS_SettingsUI && typeof window.TTS_SettingsUI.syncUIFromBackendSettings === 'function') {
                    window.TTS_SettingsUI.syncUIFromBackendSettings(data.settings);
                }
            }

            if (CACHE.settings.bubble_style) {
                document.body.setAttribute('data-bubble-style', CACHE.settings.bubble_style);
                localStorage.setItem('tts_bubble_style', CACHE.settings.bubble_style);

                const currentStyle = CACHE.settings.bubble_style || 'default';
                const $trigger = $('.select-trigger');
                const $targetOption = $(`.option-item[data-value="${currentStyle}"]`);

                if ($targetOption.length > 0) {
                    $trigger.find('span').text($targetOption.text());
                    $trigger.attr('data-value', currentStyle);
                }
            }

            // 强制覆盖 iframe_mode
            const localIframeMode = localStorage.getItem('tts_plugin_iframe_mode');
            if (localIframeMode !== null) CACHE.settings.iframe_mode = (localIframeMode === 'true');

            // 任务生命周期由调度器管理。配置刷新不能让同一段在合成期间重新入队。
            PromptInjector.refreshAndInject();
            if (bindingsChanged) TTS_Reading.refreshRecordings();
            window.EchoCoreWizard?._refreshMountedBanners();

            // 刷新 UI
            if (TTS_UI.renderModelOptions) {
                TTS_UI.renderModelOptions();
                TTS_UI.renderDashboardList();
            }

            // 自动生成检查
            if (CACHE.settings.enabled !== false && CACHE.settings.auto_generate) {
                Scheduler.scanAndSchedule();
            }

            // 开发者模式主题测试器
            themeTester?.init(CACHE.settings);
            return data;
        } catch (e) {
            if (!isCurrent()) return;
            console.error('[TTS] 刷新失败', e);
            if (!(e instanceof BackendError)) {
                TTS_Utils.showNotification('TTS 插件刷新异常，请刷新酒馆页面。若仍失败，请查看控制台。', 'error');
                return;
            }
            $('#tts-manager-btn').css({ 'border-color': '#ff5252', 'color': '#ff5252' }).text('⚠️ TTS 加载失败');
            showEmergencyConfig(currentUrls.httpUrl, e);
        }
    }

    async function toggleMasterSwitch(checked, { localOnly = false } = {}) {
        CACHE.settings.enabled = checked;
        $('#tts-ext-master-enabled').prop('checked', checked);
        if (extension_settings.st_direct_tts) {
            extension_settings.st_direct_tts.enabled = checked;
            getContext()?.saveSettingsDebounced?.();
        }
        if (!checked) TTS_Reading.stop();
        PromptInjector.refreshAndInject();
        if (checked && TTS_Parser.scan) TTS_Parser.scan();
        if (!localOnly) {
            try { await TTS_API.updateSettings({ enabled: checked }); } catch (e) { }
        }
    }

    async function toggleAutoGenerate(checked) {
        CACHE.settings.auto_generate = checked;
        try {
            await TTS_API.updateSettings({ auto_generate: checked });
            if (checked && CACHE.settings.enabled !== false) Scheduler.scanAndSchedule();
        } catch (e) { }
    }

    async function changeBubbleStyle(styleName) {
        console.log("🎨 正在切换风格为:", styleName);

        document.body.setAttribute('data-bubble-style', styleName);
        localStorage.setItem('tts_bubble_style', styleName);

        try {
            await TTS_API.updateSettings({ bubble_style: styleName });
            console.log("✅ 风格已永久保存:", styleName);
            if (TTS_State.CACHE.settings) {
                TTS_State.CACHE.settings.bubble_style = styleName;
            }
        } catch (e) {
            console.error("❌ 保存风格失败:", e);
        }
    }

    async function saveSettings(base, cache) {
        const b = base !== undefined ? base : $('#tts-base-path').val().trim();
        const c = cache !== undefined ? cache : $('#tts-cache-path').val().trim();
        try {
            await TTS_API.updateSettings({ base_dir: b, cache_dir: c });
            return true;
        } catch (e) { return false; }
    }

    // 5. 初始化 UI 模块
    if (TTS_UI.init) {
        TTS_UI.init({
            CACHE: CACHE,
            API_URL: MANAGER_API,
            Utils: TTS_Utils,
            Callbacks: { refreshData, saveSettings, toggleMasterSwitch, toggleAutoGenerate, changeBubbleStyle }
        }, false);
    }

    // 自定义下拉菜单交互逻辑
    $('body').on('click', '.select-trigger', function (e) {
        e.stopPropagation();
        $(this).parent('.tts-custom-select').toggleClass('open');
    });

    $('body').on('click', '.option-item', function () {
        const val = $(this).attr('data-value');
        const text = $(this).text();
        const $wrapper = $(this).closest('.tts-custom-select');

        const $trigger = $wrapper.find('.select-trigger');
        $trigger.find('span').text(text);
        $trigger.attr('data-value', val);

        $wrapper.removeClass('open');
        changeBubbleStyle(val);
    });

    $(document).on('click', function () {
        $('.tts-custom-select').removeClass('open');
    });

    // 6. 事件驱动 DOM 扫描 + #chat 容器防抖观测 + 轻量样式保活（取代高频 1500ms 轮询与全 document.body 无防抖扫描）
    function ensureStyleInjected() {
        if (TTS_Utils.getStyleContent) {
            const currentCSS = TTS_Utils.getStyleContent();
            if ($('#sovits-iframe-style-main').length === 0 && currentCSS) {
                $('head').append(`<style id='sovits-iframe-style-main'>${currentCSS}</style>`);
            }
        }
    }

    refreshData();

    function refreshChat() {
        TTS_Parser.rebindChatObserver();
        if (document.hidden) return;
        ensureStyleInjected();
        TTS_Parser.scan();
        TTS_Reading.scheduleMount();
    }
    if (event_types.CHAT_CHANGED) eventSource.on(event_types.CHAT_CHANGED, refreshChat);
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden) refreshChat();
    });

    // 暴露全局刷新
    window.refreshTTS = refreshData;
    setTimeout(refreshChat, 500);
}

// ================= [新增] 救援模式 UI (手动 IP 配置) =================
function showEmergencyConfig(currentApi, error) {
    if ($('#tts-emergency-box').length > 0) {
        updateEmergencyMessage(currentApi, error);
        return;
    }

    const html = `
        <div id="tts-emergency-box" style="
            position: fixed; top: 10px; right: 10px; z-index: 999999;
            background: #2d3436; color: #fff; padding: 15px;
            border-radius: 8px; box-shadow: 0 4px 15px rgba(0,0,0,0.5);
            font-family: sans-serif; font-size: 14px; border: 1px solid #ff7675;
            box-sizing:border-box; width:min(350px, 95vw); max-height:95vh; overflow:auto; overflow-wrap:anywhere;
        ">
            <div id="tts-emergency-title" role="alert" style="font-weight:bold; color:#ff9090; margin-bottom:8px;"></div>
            <div id="tts-emergency-hint" style="line-height:1.5; margin-bottom:8px;"></div>
            <div id="tts-emergency-endpoint" style="font-size:13px; color:#ccc; margin-bottom:10px; user-select:text;"></div>
            <label for="tts-emergency-ip">电脑 IP、域名或反代网址</label>

            <input type="text" id="tts-emergency-ip" placeholder="例如: 64.83.25.198 或 https://tts.xxx.com"
                style="width:100%; box-sizing:border-box; padding:5px; margin-bottom:6px; border-radius:4px; border:none;">
            <input type="number" id="tts-emergency-port" placeholder="端口号 (默认 3000，反代URL忽略)" value="3000"
                style="width:100%; box-sizing:border-box; padding:5px; margin-bottom:6px; border-radius:4px; border:none;">
            <input type="password" id="tts-emergency-token" placeholder="访问凭证 / API Token (开启鉴权时填写)"
                style="width:100%; box-sizing:border-box; padding:5px; margin-bottom:8px; border-radius:4px; border:none;">

            <button id="tts-emergency-save" style="
                width:100%; padding:6px; background:#0984e3; color:white;
                border:none; border-radius:4px; cursor:pointer;
            ">保存并重连</button>

            <div style="margin-top:8px; text-align:center;">
                <button id="tts-emergency-close" style="background:none; border:none; color:#aaa; font-size:12px; text-decoration:underline; cursor:pointer;">关闭</button>
            </div>
        </div>
    `;

    $('body').append(html);
    updateEmergencyMessage(currentApi, error);

    const currentSaved = TTS_Utils.getLatestRemoteConfig();
    if (currentSaved.ip) $('#tts-emergency-ip').val(currentSaved.ip);
    if (currentSaved.port) $('#tts-emergency-port').val(currentSaved.port);
    if (currentSaved.token) $('#tts-emergency-token').val(currentSaved.token);

    $('#tts-emergency-close').on('click', function () {
        $('#tts-emergency-box').remove();
    });

    $('#tts-emergency-save').on('click', function () {
        const ip = $('#tts-emergency-ip').val().trim();
        const portVal = parseInt($('#tts-emergency-port').val()) || 3000;
        const token = $('#tts-emergency-token').val().trim();
        if (!ip) return alert("请输入 IP 或反代 URL");

        // 1. 保存到 localStorage (优先凭据)
        localStorage.setItem('tts_plugin_remote_config', JSON.stringify({
            useRemote: true,
            ip: ip,
            port: portVal,
            token: token,
            updatedAt: Date.now()
        }));

        // 2. 同步覆盖酒馆扩展配置 (彻底防止刷新后被旧配置覆盖回退)
        if (window.SillyTavern && typeof window.SillyTavern.getContext === 'function') {
            try {
                const context = window.SillyTavern.getContext();
                if (context && context.extensionSettings) {
                    if (!context.extensionSettings.st_direct_tts) {
                        context.extensionSettings.st_direct_tts = {};
                    }
                    const ext = context.extensionSettings.st_direct_tts;
                    ext.use_remote = true;
                    ext.remote_ip = ip;
                    ext.remote_port = portVal;
                    ext.remote_token = token;
                    if (typeof context.saveSettingsDebounced === 'function') {
                        context.saveSettingsDebounced();
                    }
                }
            } catch (e) {
                console.warn("[TTS] 同步更新 extensionSettings 异常:", e);
            }
        }

        alert('连接设置已保存，刷新后将重新连接。');
        location.reload();
    });
}

function updateEmergencyMessage(currentApi, error) {
    const base = currentApi.split(/[?#]/)[0].replace(/^(https?:\/\/).*@/i, '$1');
    $('#tts-emergency-title').text('⚠️ ' + error.title);
    $('#tts-emergency-hint').text(error.hint);
    $('#tts-emergency-endpoint').text(base + '/get_data');
}

// ================= 3. 启动插件 =================
console.log("🚀 [TTS] 正在初始化插件...");
initPlugin();

// 轻量模式跳过主题、工坊、手机和后台分析依赖。
if (mode === 'full') {
    for (const [name, id] of [['mobile', 'mobile'], ['phone_call', 'phone-call'], ['mobile_apps', 'mobile-apps']]) {
        TTS_Utils.injectStyleLink(`tts-${id}-force-style-link`, `${MANAGER_API}/static/css/${name}.css`);
    }
    import('./frontend/js/full_runtime.js').then(async runtime => {
        themeTester = runtime.ThemeTesterUI;
        themeTester.init(TTS_State.CACHE.settings);
        await runtime.startMobile();
    }).catch(error => console.error('[EchoCore] 完整模式组件启动失败', error));
}

// 初始化原生扩展设置面板、系统提示词注入与 EchoCore STScript 斜杠命令
eventSource.on(event_types.APP_READY, () => {
    console.log("🛠️ [Loader] APP_READY: 正在挂载酒馆原生扩展设置面板与 EchoCore 命令...");
    initSettingsUI();
    if (PromptInjector && PromptInjector.refreshAndInject) {
        PromptInjector.refreshAndInject();
    }
    TTS_Parser.rebindChatObserver();
    registerEchoSlashCommands(getContext?.() || window.SillyTavern?.getContext?.());
    if (event_types?.CHAT_CHANGED) {
        eventSource.on(event_types.CHAT_CHANGED, () => {
            TTS_State.clearAudioMemory?.();
        });
    }
});

console.log("✅ [TTS] 插件初始化完成");
