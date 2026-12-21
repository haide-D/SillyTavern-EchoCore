// static/js/events.js
import { bubbleVoices } from './card_voices.js';
import { routeVoice, SoundStage } from './sound_stage.js';
let currentAudio = null;
let finishCurrentAudio = null;
// A pending SDK request must yield when playback is stopped or replaced, even
// before the first audio element exists.
let pendingSpeech = null;
export function reserveSpeech(controller) {
    pendingSpeech?.abort();
    pendingSpeech = controller;
    return () => { if (pendingSpeech === controller) pendingSpeech = null; };
}
const BUBBLE_LONG_PRESS_MS = 550;
const BUBBLE_LONG_PRESS_MOVE_PX = 12;

export const TTS_Events = {
    // 事件监听器存储
    _listeners: {},

    /**
     * 注册事件监听器
     * @param {string} eventName - 事件名称
     * @param {Function} callback - 回调函数
     */
    on(eventName, callback) {
        if (!this._listeners[eventName]) {
            this._listeners[eventName] = [];
        }
        this._listeners[eventName].push(callback);
        console.log(`[TTS_Events] ✅ 已注册事件监听: ${eventName}`);
    },

    /**
     * 移除事件监听器
     * @param {string} eventName - 事件名称
     * @param {Function} callback - 回调函数
     */
    off(eventName, callback) {
        if (!this._listeners[eventName]) return;

        const index = this._listeners[eventName].indexOf(callback);
        if (index > -1) {
            this._listeners[eventName].splice(index, 1);
            console.log(`[TTS_Events] ✅ 已移除事件监听: ${eventName}`);
        }
    },

    /**
     * 触发事件
     * @param {string} eventName - 事件名称
     * @param {*} data - 事件数据
     */
    emit(eventName, data) {
        if (!this._listeners[eventName]) return;

        console.log(`[TTS_Events] 📤 触发事件: ${eventName}`, data);
        this._listeners[eventName].forEach(callback => {
            try {
                callback(data);
            } catch (error) {
                console.error(`[TTS_Events] ❌ 事件回调执行失败 (${eventName}):`, error);
            }
        });
    },

    init() {
        this.bindClickEvents();
        this.bindMenuEvents();
        console.log("✅[Events] 事件监听器已加载");
    },

    stopAudio() {
        pendingSpeech?.abort();
        pendingSpeech = null;
        if (currentAudio) currentAudio.pause();
        if (finishCurrentAudio) finishCurrentAudio(false);
        currentAudio = null;
        $('.voice-bubble').removeClass('playing');
    },

    pauseAudio() { currentAudio?.pause(); },

    resumeAudio() {
        const audio = currentAudio;
        const finish = finishCurrentAudio;
        if (audio) audio.play().catch(() => finish?.(false));
    },

    playAudio(key, audioUrl, { signal, managed = false, mix, seconds = 0, onTime, rate = 1 } = {}) {
        if (!audioUrl || signal?.aborted) return Promise.resolve(false);
        if (!managed) window.TTS_Reading?.stop();
        this.stopAudio();

        // 定义动画同步函数 (使用 filter 方法避免特殊字符导致选择器语法错误)
        const setAnim = (active) => {
            const func = active ? 'addClass' : 'removeClass';
            // 使用 filter + 属性比较，避免 key 中的特殊字符破坏选择器
            $('.voice-bubble').filter(function () {
                return $(this).attr('data-key') === key;
            })[func]('playing');
            $('iframe').each(function () {
                try {
                    $(this).contents().find('.voice-bubble').filter(function () {
                        return $(this).attr('data-key') === key;
                    })[func]('playing');
                } catch (e) { }
            });
        };

        const audio = new Audio(audioUrl);
        const disconnect = routeVoice(audio, mix);
        SoundStage.duck(true);
        if (seconds > 0) audio.currentTime = seconds;
        audio.playbackRate = rate;
        let last = -1;
        if (onTime) audio.ontimeupdate = () => {
            const now = Math.floor(audio.currentTime);
            if (now !== last) onTime(last = now);
        };
        currentAudio = audio;

        setAnim(true);
        window.TTS_BGM?.setDucking?.(true);
        this.emit('audio_playback_start', { key, audioUrl });

        return new Promise(resolve => {
            let settled = false;
            const abort = () => { audio.pause(); finish(false); };
            const finish = success => {
                if (settled) return;
                settled = true;
                disconnect?.();
                SoundStage.duck(false);
                audio.onended = null;
                audio.onerror = null;
                audio.ontimeupdate = null;
                signal?.removeEventListener('abort', abort);
                setAnim(false);
                if (currentAudio === audio) {
                    currentAudio = null;
                    finishCurrentAudio = null;
                    window.TTS_BGM?.setDucking?.(false);
                }
                this.emit('audio_playback_end', { key, audioUrl, completed: Boolean(success) });
                resolve(success);
            };
            finishCurrentAudio = finish;
            audio.onended = () => finish(true);
            audio.onerror = () => finish(false);
            signal?.addEventListener('abort', abort, { once: true });
            audio.play().catch(() => finish(false));
        });
    },

    openBubbleMenu($btn, clientX, clientY) {
        if ($btn.attr('data-status') !== 'ready') return;

        const $menu = $('#tts-bubble-menu');
        if (!$menu.length) return;
        $menu.data('target', $btn);

        let left = Number(clientX) + 10;
        let top = Number(clientY) + 10;
        if (!Number.isFinite(left)) left = 10;
        if (!Number.isFinite(top)) top = 10;
        if (left + 150 > $(window).width()) left = $(window).width() - 160;
        if (top + 160 > $(window).height()) top = $(window).height() - 170;
        left = Math.max(8, left);
        top = Math.max(8, top);

        $menu.css({ top: top + 'px', left: left + 'px' }).fadeIn(150);
    },

    handleContextMenu(e, $btn, frameElement = null) {
        e.preventDefault();
        const original = e.originalEvent || e;
        const rect = frameElement?.getBoundingClientRect?.() || { left: 0, top: 0 };
        this.openBubbleMenu($btn, (original.clientX || 0) + rect.left, (original.clientY || 0) + rect.top);
    },

    consumeBubbleLongPressClick(element, event) {
        if (!element || Number(element.__ttsLongPressSuppressUntil || 0) < Date.now()) return false;
        element.__ttsLongPressSuppressUntil = 0;
        event?.preventDefault?.();
        event?.stopImmediatePropagation?.();
        event?.stopPropagation?.();
        return true;
    },

    bindBubbleMenuGestures($root, frameElement = null) {
        if (!$root?.length) return;
        $root.off('.ttsBubbleMenuGesture', '.voice-bubble');
        let press = null;
        const cancel = () => {
            if (press?.timer) clearTimeout(press.timer);
            press = null;
        };
        const framePoint = (x, y) => {
            const rect = frameElement?.getBoundingClientRect?.() || { left: 0, top: 0 };
            return { x: x + rect.left, y: y + rect.top };
        };

        $root.on('pointerdown.ttsBubbleMenuGesture', '.voice-bubble', (e) => {
            const original = e.originalEvent || e;
            if (original.pointerType === 'mouse' || original.isPrimary === false || original.button !== 0) return;
            const $btn = $(e.currentTarget);
            if ($btn.attr('data-status') !== 'ready') return;
            cancel();
            press = { pointerId: original.pointerId, x: original.clientX, y: original.clientY, $btn };
            press.timer = setTimeout(() => {
                if (!press) return;
                const point = framePoint(press.x, press.y);
                press.triggered = true;
                press.$btn[0].__ttsLongPressSuppressUntil = Date.now() + 900;
                this.openBubbleMenu(press.$btn, point.x, point.y);
                window.navigator?.vibrate?.(20);
                press.timer = null;
            }, BUBBLE_LONG_PRESS_MS);
        });
        $root.on('pointermove.ttsBubbleMenuGesture', '.voice-bubble', (e) => {
            if (!press) return;
            const original = e.originalEvent || e;
            if (original.pointerId !== press.pointerId) return;
            if (Math.hypot(original.clientX - press.x, original.clientY - press.y) > BUBBLE_LONG_PRESS_MOVE_PX) cancel();
        });
        $root.on('pointerup.ttsBubbleMenuGesture', '.voice-bubble', () => {
            if (press?.triggered) press.$btn[0].__ttsLongPressSuppressUntil = Date.now() + 900;
            cancel();
        });
        $root.on('pointercancel.ttsBubbleMenuGesture', '.voice-bubble', cancel);
        $root.on('contextmenu.ttsBubbleMenuGesture', '.voice-bubble', (e) => {
            cancel();
            const original = e.originalEvent || e;
            if (original.pointerType !== 'mouse') e.currentTarget.__ttsLongPressSuppressUntil = Date.now() + 900;
            this.handleContextMenu(e, $(e.currentTarget), frameElement);
        });
    },

    bindClickEvents() {
        this.bindBubbleMenuGestures($(document));
        $(document).on('click', '.voice-bubble', e => this.handleBubbleClick(e));
        $(document).on('click', (e) => {
            if (!$(e.target).closest('#tts-bubble-menu').length) $('#tts-bubble-menu').fadeOut(100);
        });
    },

    handleBubbleClick(e) {
        if (this.consumeBubbleLongPressClick(e.currentTarget, e)) return;
        const $btn = $(e.currentTarget);
        const route = bubbleVoices().resolve($btn.data('voice-name'));
        const { charName, voiceOverride } = route;
        const CACHE = window.TTS_State.CACHE;
        const Scheduler = window.TTS_Scheduler;

        // 手动点读始终接管播放，包括尚未生成的语音。
        const wasPlaying = $btn.hasClass('playing');
        window.TTS_Reading?.stop();
        if (wasPlaying) { this.stopAudio(); return; }

        const key = Scheduler.getTaskKey(charName, $btn.attr('data-text'), $btn.data('voice-emotion'), voiceOverride);
        if ($btn.attr('data-key') !== key) {
            $btn.removeClass('loading error unbound').removeAttr('data-audio-url data-server-filename title')
                .removeData('audio-url').attr('data-status', 'waiting');
        }
        $btn.attr('data-key', key);
        if (CACHE.settings.enabled === false) { alert('TTS 功能已关闭'); return; }
        const audio = window.TTS_State.touchAudioMemory?.(key) || CACHE.audioMemory[key];
        if (audio) {
            $btn.attr('data-status', 'ready').attr('data-audio-url', audio);
            if (CACHE.audioFilenames?.[key]) $btn.attr('data-server-filename', CACHE.audioFilenames[key]);
            this.playAudio(key, audio);
            return;
        }
        if (!CACHE.pendingTasks?.has(key)) {
            if (!voiceOverride) {
                // 优先调起轻量快捷绑定弹窗
                if (window.TTS_Parser && typeof window.TTS_Parser.openQuickBindModal === 'function') {
                    window.TTS_Parser.openQuickBindModal(charName);
                    return;
                }

                if (window.TTS_UI) {
                    // 降级处理：打开 Dashboard 面板
                    const showPanelAndFill = () => {
                        window.TTS_UI.showDashboard();
                        $('#tts-new-char').val(charName);
                        $('#tts-new-model').focus();
                    };

                    if (window.TTS_UI.CTX && window.TTS_UI.CTX.Callbacks && window.TTS_UI.CTX.Callbacks.refreshData) {
                        window.TTS_UI.CTX.Callbacks.refreshData()
                            .then(showPanelAndFill)
                            .catch(() => showPanelAndFill());
                    } else {
                        showPanelAndFill();
                    }
                }
                return;
            }

            $btn.removeClass('error').attr('data-status', 'waiting');
            Scheduler.addToQueue($btn, route);
            Scheduler.run();
        }
    },

    async downloadAudio(audioUrl, speaker, text) {
        if (!audioUrl) {
            alert("无法下载:音频文件不存在");
            return;
        }

        const cleanText = text.substring(0, 50).replace(/[<>:"/\\|?*\x00-\x1F]/g, '_');
        const filename = `${speaker}:${cleanText}.wav`;

        try {
            const authHeaders = (window.TTS_Utils && typeof window.TTS_Utils.getAuthHeaders === 'function')
                ? window.TTS_Utils.getAuthHeaders()
                : {};
            const response = await fetch(audioUrl, { headers: authHeaders });
            if (!response.ok) {
                throw new Error(`HTTP error! status: ${response.status}`);
            }

            const blob = await response.blob();
            const downloadUrl = URL.createObjectURL(blob);

            const a = document.createElement('a');
            a.href = downloadUrl;
            a.download = filename;
            document.body.appendChild(a);
            a.click();

            setTimeout(() => {
                document.body.removeChild(a);
                URL.revokeObjectURL(downloadUrl);
            }, 100);

            console.log('[Download] ✅ 下载成功:', filename);
            window.TTS_Utils.showNotification("✅ 下载成功: " + filename, "success");
        } catch (e) {
            console.error("[Download] ❌ 下载失败:", e);
            alert("❌下载失败: " + e.message);
        }
    },

    bindMenuEvents() {
        $(document).on('click', '#tts-action-download', async () => {
            const $btn = $('#tts-bubble-menu').data('target');
            $('#tts-bubble-menu').fadeOut(100);

            if (!$btn || !$btn.length) return;

            const audioUrl = $btn.attr('data-audio-url') || $btn.data('audio-url');
            const speaker = $btn.data('voice-name') || 'Unknown';
            const text = $btn.data('text') || '';

            await window.TTS_Events.downloadAudio(audioUrl, speaker, text);
        });

        $(document).on('click', '#tts-action-reroll', async () => {
            const $btn = $('#tts-bubble-menu').data('target');
            $('#tts-bubble-menu').fadeOut(100);

            if (!$btn || !$btn.length) return;

            const serverFilename = $btn.attr('data-server-filename');

            if (!serverFilename) {
                console.warn("未找到服务器文件名记录,跳过删除缓存,直接重新生成");
                resetAndRegen($btn);
                return;
            }

            if (!confirm("确定要清除缓存并重新生成吗?")) return;

            try {
                console.log(`准备删除服务器缓存: ${serverFilename}`);
                await window.TTS_API.deleteCache(serverFilename);
                console.log(`[Re-roll] 服务器缓存 ${serverFilename} 已删除`);
            } catch (e) {
                console.warn("删除服务器缓存失败,可能文件已不存在,继续执行重新生成", e);
            }

            $btn.removeAttr('data-server-filename');
            resetAndRegen($btn);
        });

        function resetAndRegen($btn) {
            const key = $btn.attr('data-key');
            const CACHE = window.TTS_State.CACHE;
            const Scheduler = window.TTS_Scheduler;

            if (key && CACHE.audioMemory[key]) {
                if (window.TTS_State && typeof window.TTS_State.revokeAudioMemory === 'function') {
                    window.TTS_State.revokeAudioMemory(key);
                } else {
                    URL.revokeObjectURL(CACHE.audioMemory[key]);
                    delete CACHE.audioMemory[key];
                }
            }

            if ($btn.hasClass('playing')) {
                window.TTS_Events.stopAudio();
            }

            $btn.attr('data-status', 'waiting')
                .removeClass('ready error playing')
                .css('opacity', '0.6');

            Scheduler.addToQueue($btn, undefined, { forceRegenerate: true });
            Scheduler.run();
        }


        $(document).on('click', '#tts-action-fav', async () => {
            const $btn = $('#tts-bubble-menu').data('target');
            $('#tts-bubble-menu').fadeOut(100);
            if (!$btn) return;

            const serverFilename = $btn.attr('data-server-filename');
            if (!serverFilename) {
                alert("无法收藏:未找到源文件(可能是旧缓存)");
                return;
            }

            const msgFingerprint = window.TTS_Utils.getEnhancedFingerprint($btn);
            const branchId = window.TTS_Utils.getCurrentChatBranch();

            let context = [];
            try {
                if (window.SillyTavern && window.SillyTavern.getContext) {
                    const stContext = window.SillyTavern.getContext();
                    const chatMessages = stContext.chat;

                    const recentMessages = chatMessages.slice(-4, -1);
                    context = recentMessages.map(msg => {
                        const text = msg.mes || '';
                        return text.substring(0, 100) + (text.length > 100 ? "..." : "");
                    });
                } else {
                    throw new Error('API not available');
                }
            } catch (e) {
                let $msgContainer = $btn.closest('.mes, .message-body');
                if ($msgContainer.length) {
                    let $prev = $msgContainer.prevAll('.mes, .message-body').slice(0, 3);
                    $($prev.get().reverse()).each((i, el) => {
                        let text = $(el).find('.mes_text, .markdown-content').text() || $(el).text();
                        context.push(text.substring(0, 100) + "...");
                    });
                }
            }

            const favItem = {
                char_name: $btn.data('voice-name') || "Unknown",
                text: $btn.data('text'),
                filename: serverFilename,
                audio_url: $btn.attr('data-audio-url'),
                fingerprint: msgFingerprint,
                chat_branch: branchId,
                context: context,
                emotion: $btn.data('voice-emotion') || $btn.attr('data-voice-emotion') || ""
            };

            try {
                await window.TTS_API.addFavorite(favItem);
                window.TTS_Utils.showNotification("✅ 已收藏到分支: " + branchId, "success");
            } catch (e) {
                console.error(e);
                alert("收藏失败: " + e.message);
            }
        });
    }
};
