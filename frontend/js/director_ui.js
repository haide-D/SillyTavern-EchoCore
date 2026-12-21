// frontend/js/director_ui.js
// EchoCore 4.0 剧本编排与单句纠错抽屉/对话框 UI。

import { readingDialog, readingButton, readingIcon } from './reading_ui.js';
import { cardSlots, resolveCardScript } from './card_voices.js';
import {
    COMMON_EMOTIONS,
    getDirectorSettings,
    saveDirectorSettings,
} from './director_client.js';

export const SOURCE_LABELS = Object.freeze({
    ai_director: 'AI 自动导演',
    user_edited: '已手动修订',
    protocol: 'Echo 协议',
    rule: '规则标签',
    rule_fallback: '规则降级',
    external: '外部剧本',
});

export const LLM_SOURCE_OPTIONS = Object.freeze([
    { value: 'auto', label: '自动（后端优先，回退酒馆）' },
    { value: 'backend', label: '后端 LLM' },
    { value: 'sillytavern', label: '酒馆主连接' },
    { value: 'rule_only', label: '仅规则分句' },
]);

const CUSTOM_SPEAKER_VALUE = '__custom_speaker__';

/**
 * 注入剧本抽屉专用样式（幂等，亮暗色自适应）。
 */
export function installDirectorStyles() {
    if (typeof document === 'undefined' || !document.head) return;
    if (document.getElementById('tts-director-styles')) return;

    const style = document.createElement('style');
    style.id = 'tts-director-styles';
    style.textContent = `
#tts-reading-dialog.tts-director-dialog {
    --d-bg: #171e25;
    --d-surface: rgba(149, 179, 197, 0.06);
    --d-surface-strong: #111920;
    --d-footer-bg: #1a222a;
    --d-ink: #e7edf0;
    --d-muted: #9daab4;
    --d-line: rgba(174, 197, 210, 0.16);
    --d-accent: #8adcc9;
    --d-accent-ink: #112b28;
    --d-warn-bg: rgba(245, 185, 76, 0.12);
    --d-warn-border: rgba(245, 185, 76, 0.32);
    --d-warn-ink: #f6cd7b;
    --d-badge-nar-bg: rgba(148, 176, 199, 0.14);
    --d-badge-nar-ink: #b9cad8;
    --d-badge-dlg-bg: rgba(138, 220, 201, 0.15);
    --d-badge-dlg-ink: #8adcc9;
    --d-danger: #f08a8a;
    --d-ok: #8adcc9;

    width: min(820px, calc(100vw - 28px));
    max-height: min(880px, calc(100dvh - 32px));
    background: var(--d-bg);
    color: var(--d-ink);
    border-color: var(--d-line);
}
@media (prefers-color-scheme: light) {
    #tts-reading-dialog.tts-director-dialog {
        --d-bg: #f8fafb;
        --d-surface: rgba(15, 23, 42, 0.035);
        --d-surface-strong: #ffffff;
        --d-footer-bg: #eef3f6;
        --d-ink: #1a2430;
        --d-muted: #5c6b7a;
        --d-line: rgba(26, 36, 48, 0.14);
        --d-accent: #188a74;
        --d-accent-ink: #ffffff;
        --d-warn-bg: rgba(217, 119, 6, 0.1);
        --d-warn-border: rgba(217, 119, 6, 0.32);
        --d-warn-ink: #92400e;
        --d-badge-nar-bg: rgba(71, 85, 105, 0.11);
        --d-badge-nar-ink: #334155;
        --d-badge-dlg-bg: rgba(24, 138, 116, 0.13);
        --d-badge-dlg-ink: #0f6b5a;
        --d-danger: #c63636;
        --d-ok: #188a74;
        color-scheme: light;
    }
    #tts-reading-dialog.tts-director-dialog h3 { color: var(--d-ink); }
    #tts-reading-dialog.tts-director-dialog .tts-r-footer { background: var(--d-footer-bg); }
    #tts-reading-dialog.tts-director-dialog .tts-r-footer .tts-r-primary { background: var(--d-accent); color: var(--d-accent-ink); }
    #tts-reading-dialog.tts-director-dialog :is(input[type=text], select) {
        background: var(--d-surface-strong);
        color: var(--d-ink);
        border-color: var(--d-line);
    }
}

.tts-d-toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 12px 14px;
    border-radius: 12px;
    background: var(--d-surface);
    border: 1px solid var(--d-line);
    margin-bottom: 12px;
}
.tts-d-meta {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
}
.tts-d-pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 4px 10px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 600;
    background: var(--d-badge-dlg-bg);
    color: var(--d-badge-dlg-ink);
    border: 1px solid transparent;
}
.tts-d-pill.is-muted {
    background: var(--d-badge-nar-bg);
    color: var(--d-badge-nar-ink);
    font-weight: 500;
}
.tts-d-pill.is-warn {
    background: var(--d-warn-bg);
    color: var(--d-warn-ink);
    border-color: var(--d-warn-border);
}
.tts-d-pill.is-dirty {
    background: var(--d-warn-bg);
    color: var(--d-warn-ink);
}
.tts-d-source-switch {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    font-size: 12px;
    color: var(--d-muted);
}
#tts-reading-dialog.tts-director-dialog .tts-d-source-switch select {
    width: auto;
    min-height: 32px;
    margin: 0;
    padding: 4px 10px;
    font-size: 12px;
}

.tts-d-warning {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    padding: 10px 13px;
    margin-bottom: 12px;
    border-radius: 10px;
    background: var(--d-warn-bg);
    border: 1px solid var(--d-warn-border);
    color: var(--d-warn-ink);
    font-size: 12px;
    line-height: 1.6;
}

.tts-d-list {
    display: flex;
    flex-direction: column;
    gap: 10px;
}
.tts-d-empty {
    padding: 28px 16px;
    text-align: center;
    color: var(--d-muted);
    border: 1px dashed var(--d-line);
    border-radius: 12px;
}
.tts-d-row {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 12px 14px;
    border-radius: 12px;
    background: var(--d-surface);
    border: 1px solid var(--d-line);
    transition: border-color 0.15s;
}
.tts-d-row:hover {
    border-color: rgba(138, 220, 201, 0.32);
}
.tts-d-row.is-low-conf {
    border-color: var(--d-warn-border);
}
.tts-d-row-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
}
.tts-d-idx {
    font-size: 11px;
    font-weight: 700;
    color: var(--d-accent);
    min-width: 24px;
    font-variant-numeric: tabular-nums;
}
.tts-d-type {
    display: inline-flex;
    align-items: center;
    padding: 2px 8px;
    border-radius: 6px;
    font-size: 11px;
    font-weight: 600;
}
.tts-d-type.is-narration {
    background: var(--d-badge-nar-bg);
    color: var(--d-badge-nar-ink);
}
.tts-d-type.is-dialogue {
    background: var(--d-badge-dlg-bg);
    color: var(--d-badge-dlg-ink);
}
.tts-d-controls {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    flex: 1 1 280px;
}
#tts-reading-dialog.tts-director-dialog .tts-d-speaker-wrap {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-width: 140px;
}
#tts-reading-dialog.tts-director-dialog .tts-d-speaker-select,
#tts-reading-dialog.tts-director-dialog .tts-d-speaker-custom,
#tts-reading-dialog.tts-director-dialog .tts-d-emotion-input {
    width: auto;
    min-height: 32px;
    margin: 0;
    padding: 4px 9px;
    font-size: 12px;
}
#tts-reading-dialog.tts-director-dialog .tts-d-speaker-select {
    min-width: 132px;
    max-width: 190px;
}
#tts-reading-dialog.tts-director-dialog .tts-d-speaker-custom {
    width: 120px;
}
#tts-reading-dialog.tts-director-dialog .tts-d-emotion-input {
    width: 124px;
}
.tts-d-unbound {
    font-size: 10px;
    padding: 2px 6px;
    border-radius: 6px;
    background: var(--d-warn-bg);
    color: var(--d-warn-ink);
    white-space: nowrap;
}
.tts-d-audition-wrap {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    margin-left: auto;
}
#tts-reading-dialog.tts-director-dialog .tts-d-audition-btn {
    min-height: 32px;
    padding: 5px 10px;
    font-size: 12px;
}
.tts-d-audition-status {
    font-size: 11px;
    color: var(--d-muted);
    max-width: 120px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}
.tts-d-audition-status.is-ok { color: var(--d-ok); }
.tts-d-audition-status.is-error { color: var(--d-danger); }

.tts-d-text {
    margin: 0;
    padding: 8px 10px;
    border-radius: 8px;
    background: var(--d-surface-strong);
    border: 1px solid var(--d-line);
    font-size: 13px;
    line-height: 1.75;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    user-select: text;
}
.tts-d-submeta {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    font-size: 11px;
    color: var(--d-muted);
}
.tts-d-footer-left,
.tts-d-footer-right {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
}

@media (max-width: 600px) {
    .tts-d-audition-wrap {
        margin-left: 0;
        width: 100%;
        justify-content: flex-end;
    }
    #tts-reading-dialog.tts-director-dialog .tts-r-footer {
        flex-direction: column;
        align-items: stretch;
    }
    .tts-d-footer-left,
    .tts-d-footer-right {
        justify-content: flex-end;
    }
}
`;
    document.head.appendChild(style);
}

function resolveSourceLabel(script) {
    if (!script) return SOURCE_LABELS.rule;
    if (script.source === 'rule' && script.fallback) return SOURCE_LABELS.rule_fallback;
    return SOURCE_LABELS[script.source] || SOURCE_LABELS.external;
}

function cloneScript(script) {
    if (!script || typeof script !== 'object') {
        return {
            version: '1.0',
            script_id: '',
            source: 'rule',
            narrator: '旁白',
            scene: { bgm: null, ambience: null, mood: 'neutral' },
            segments: [],
        };
    }
    return {
        ...script,
        scene: { ...(script.scene || { bgm: null, ambience: null, mood: 'neutral' }) },
        segments: Array.isArray(script.segments) ? script.segments.map(seg => ({ ...seg })) : [],
    };
}

function buildSpeakerCandidates(script, knownSpeakers = []) {
    const set = new Set(cardSlots(window.SillyTavern?.getContext?.()).keys());
    const mappings = (typeof window !== 'undefined' && window.TTS_State?.CACHE?.mappings) || {};
    for (const [name, model] of Object.entries(mappings)) {
        if (name && model) set.add(String(name).trim());
    }
    for (const name of knownSpeakers || []) {
        const clean = String(name || '').trim();
        if (clean) set.add(clean);
    }
    const narrator = String(script?.narrator || '旁白').trim() || '旁白';
    set.add(narrator);
    set.add('旁白');
    for (const seg of script?.segments || []) {
        const clean = String(seg?.speaker || '').trim();
        if (clean) set.add(clean);
    }
    return [...set];
}

function buildEmotionSuggestions(speaker, speakerEmotions = {}) {
    const set = new Set(COMMON_EMOTIONS);
    const specific = speakerEmotions?.[speaker];
    if (Array.isArray(specific)) {
        for (const em of specific) {
            const clean = String(em || '').trim();
            if (clean) set.add(clean);
        }
    }
    return [...set];
}

function isSpeakerBound(speaker) {
    return Boolean(window.EchoCore?.voices?.getBinding?.(speaker) || window.TTS_State?.CACHE?.mappings?.[speaker]);
}

async function playAuditionUrl(key, audioUrl, signal) {
    if (typeof window !== 'undefined' && typeof window.TTS_Events?.playAudio === 'function') {
        return window.TTS_Events.playAudio(key, audioUrl, { signal, managed: true });
    }
    if (typeof Audio !== 'function') return true;
    return new Promise((resolve, reject) => {
        const audio = new Audio(audioUrl);
        const onAbort = () => {
            audio.pause();
            resolve(false);
        };
        if (signal?.aborted) {
            resolve(false);
            return;
        }
        signal?.addEventListener?.('abort', onAbort, { once: true });
        audio.onended = () => {
            signal?.removeEventListener?.('abort', onAbort);
            resolve(true);
        };
        audio.onerror = () => {
            signal?.removeEventListener?.('abort', onAbort);
            reject(new Error('试听音频播放失败'));
        };
        audio.play().catch(err => {
            signal?.removeEventListener?.('abort', onAbort);
            reject(err);
        });
    });
}

/**
 * 打开剧本编排与单句纠错抽屉/对话框。
 */
export function openDirectorDialog({
    script,
    knownSpeakers = [],
    speakerEmotions = {},
    title = 'AI 导演剧本 · 单句纠错与试听',
    onReanalyze = null,
    onSave = null,
    onPlay = null,
    onAudition = null,
    onLlmSourceChange = null,
} = {}) {
    if (typeof document === 'undefined' || typeof $ !== 'function') {
        return null;
    }

    installDirectorStyles();

    let workingScript = cloneScript(script);
    let isDirty = false;
    let isBusy = false;
    let activeAuditionController = null;
    const customSpeakers = new Set();

    const $dialog = readingDialog(title).addClass('tts-director-dialog');
    const $body = $dialog.find('.tts-r-body');
    const $footer = $dialog.find('.tts-r-footer');

    const abortAudition = () => {
        if (activeAuditionController) {
            activeAuditionController.abort();
            activeAuditionController = null;
        }
    };

    $dialog.on('close', () => {
        abortAudition();
    });

    const $toolbar = $('<div class="tts-d-toolbar">').appendTo($body);
    const $meta = $('<div class="tts-d-meta">').appendTo($toolbar);
    const $sourceWrap = $('<label class="tts-d-source-switch">').append(
        $('<span>').text('导演源'),
    ).appendTo($toolbar);
    const $sourceSelect = $('<select aria-label="AI 导演模型来源">').appendTo($sourceWrap);
    for (const opt of LLM_SOURCE_OPTIONS) {
        $('<option>').val(opt.value).text(opt.label).appendTo($sourceSelect);
    }
    $sourceSelect.val(getDirectorSettings().llmSource);
    $sourceSelect.on('change', () => {
        const nextSource = String($sourceSelect.val() || 'auto');
        saveDirectorSettings({ llmSource: nextSource });
        onLlmSourceChange?.(nextSource);
    });

    const $warningBox = $('<div class="tts-d-warning" hidden>').appendTo($body);
    const $list = $('<div class="tts-d-list">').appendTo($body);

    const renderMeta = () => {
        $meta.empty();
        const sourceText = resolveSourceLabel(workingScript);
        const $sourceBadge = $('<span class="tts-d-pill">').text(sourceText);
        if (workingScript.fallback) $sourceBadge.addClass('is-warn');
        $meta.append($sourceBadge);

        if (workingScript.cached) {
            $meta.append($('<span class="tts-d-pill is-muted">').text('已缓存'));
        }
        const segCount = workingScript.segments?.length || 0;
        $meta.append($('<span class="tts-d-pill is-muted">').text(`${segCount} 段`));

        if (workingScript.scene?.bgm) {
            $meta.append($('<span class="tts-d-pill is-muted">').text(`BGM: ${workingScript.scene.bgm}`));
        }
        if (workingScript.scene?.mood && workingScript.scene.mood !== 'neutral') {
            $meta.append($('<span class="tts-d-pill is-muted">').text(`氛围: ${workingScript.scene.mood}`));
        }
        if (workingScript.scene?.ambience) {
            $meta.append($('<span class="tts-d-pill is-muted">').text(`环境: ${workingScript.scene.ambience}`));
        }
        if (isDirty) {
            $meta.append($('<span class="tts-d-pill is-dirty">').text('未保存修订'));
        }

        if (workingScript.warning) {
            $warningBox.text(`⚠ ${workingScript.warning}`).prop('hidden', false);
        } else {
            $warningBox.text('').prop('hidden', true);
        }
    };

    const markDirty = () => {
        if (!isDirty) {
            isDirty = true;
            renderMeta();
        }
    };

    const renderSegments = () => {
        $list.empty();
        const segments = workingScript.segments || [];
        if (!segments.length) {
            $('<div class="tts-d-empty">').text('当前剧本没有可朗读的片段。').appendTo($list);
            return;
        }

        const baseCandidates = buildSpeakerCandidates(workingScript, [...knownSpeakers, ...customSpeakers]);

        segments.forEach((seg, idx) => {
            const isDialogue = seg.type === 'dialogue';
            const $row = $('<div class="tts-d-row">').attr('data-seg-id', seg.id || `s${idx + 1}`);
            if (typeof seg.confidence === 'number' && seg.confidence < 0.5) {
                $row.addClass('is-low-conf');
            }

            const $head = $('<div class="tts-d-row-head">').appendTo($row);
            $('<span class="tts-d-idx">').text(String(idx + 1).padStart(2, '0')).appendTo($head);
            $('<span class="tts-d-type">')
                .addClass(isDialogue ? 'is-dialogue' : 'is-narration')
                .text(isDialogue ? '对白' : '旁白')
                .attr('title', typeof seg.confidence === 'number' ? `置信度: ${Math.round(seg.confidence * 100)}%` : '')
                .appendTo($head);

            const $controls = $('<div class="tts-d-controls">').appendTo($head);

            // 说话人选择器（下拉 + 自定义输入）
            const $speakerWrap = $('<div class="tts-d-speaker-wrap">').appendTo($controls);
            const $speakerSelect = $('<select class="tts-d-speaker-select" aria-label="选择说话人">').appendTo($speakerWrap);
            const $speakerCustom = $('<input type="text" class="tts-d-speaker-custom" placeholder="输入角色名" hidden aria-label="自定义说话人">').appendTo($speakerWrap);
            const $unboundBadge = $('<span class="tts-d-unbound" hidden>').text('未绑定').appendTo($speakerWrap);

            const populateSpeakerSelect = currentVal => {
                $speakerSelect.empty();
                const allSpeakers = [...new Set([...baseCandidates, ...customSpeakers, currentVal].filter(Boolean))];
                for (const spk of allSpeakers) {
                    $('<option>').val(spk).text(spk).appendTo($speakerSelect);
                }
                $('<option>').val(CUSTOM_SPEAKER_VALUE).text('＋ 自定义角色…').appendTo($speakerSelect);
                $speakerSelect.val(currentVal);
                $unboundBadge.prop('hidden', Boolean(seg.voice_override) || isSpeakerBound(currentVal));
            };

            const datalistId = `tts-d-emo-${idx}-${Math.random().toString(36).slice(2, 7)}`;
            const $datalist = $('<datalist>').attr('id', datalistId).appendTo($controls);
            const refreshEmotionDatalist = speakerName => {
                $datalist.empty();
                for (const em of buildEmotionSuggestions(speakerName, speakerEmotions)) {
                    $('<option>').val(em).appendTo($datalist);
                }
            };

            populateSpeakerSelect(seg.speaker || workingScript.narrator || '旁白');
            refreshEmotionDatalist(seg.speaker);

            $speakerSelect.on('change', () => {
                const chosen = String($speakerSelect.val() || '');
                if (chosen === CUSTOM_SPEAKER_VALUE) {
                    $speakerCustom.val(seg.speaker || '').prop('hidden', false).trigger('focus');
                    return;
                }
                $speakerCustom.prop('hidden', true);
                seg.speaker = chosen;
                seg.source_speaker = chosen;
                seg.voice_override = null;
                seg.audio_key = null;
                seg.audio_url = null;
                $unboundBadge.prop('hidden', isSpeakerBound(chosen));
                refreshEmotionDatalist(chosen);
                markDirty();
            });

            const commitCustomSpeaker = () => {
                const entered = String($speakerCustom.val() || '').trim();
                $speakerCustom.prop('hidden', true);
                if (entered) {
                    customSpeakers.add(entered);
                    seg.speaker = entered;
                    seg.source_speaker = entered;
                    seg.voice_override = null;
                    seg.audio_key = null;
                    seg.audio_url = null;
                    populateSpeakerSelect(entered);
                    refreshEmotionDatalist(entered);
                    markDirty();
                } else {
                    $speakerSelect.val(seg.speaker);
                }
            };
            $speakerCustom.on('blur', commitCustomSpeaker);
            $speakerCustom.on('keydown', event => {
                if (event.key === 'Enter') {
                    event.preventDefault();
                    commitCustomSpeaker();
                } else if (event.key === 'Escape') {
                    event.preventDefault();
                    $speakerCustom.prop('hidden', true);
                    $speakerSelect.val(seg.speaker);
                }
            });

            // 情绪输入/选择器
            const $emotionInput = $('<input type="text" class="tts-d-emotion-input" placeholder="情绪(default)" aria-label="选择或输入情绪">')
                .attr('list', datalistId)
                .val(seg.emotion || 'default')
                .appendTo($controls);
            $emotionInput.on('input change', () => {
                const val = String($emotionInput.val() || '').trim() || 'default';
                seg.emotion = val;
                seg.audio_key = null;
                seg.audio_url = null;
                markDirty();
            });

            // 单句重配试听按钮 + 局部状态
            const $auditionWrap = $('<div class="tts-d-audition-wrap">').appendTo($head);
            const $auditionStatus = $('<span class="tts-d-audition-status">').appendTo($auditionWrap);
            const $auditionBtn = readingButton('play', '重配试听').addClass('tts-d-audition-btn').appendTo($auditionWrap);

            $auditionBtn.on('click', async () => {
                if (!onAudition) return;
                abortAudition();
                const controller = new AbortController();
                activeAuditionController = controller;

                $auditionBtn.prop('disabled', true);
                $auditionStatus.removeClass('is-ok is-error').text('重配中…').attr('title', '');

                try {
                    const ctx = window.SillyTavern?.getContext?.();
                    const [routed] = resolveCardScript({ segments: [seg] }, ctx).segments;
                    const result = await onAudition({ ...routed }, controller.signal);
                    if (controller.signal.aborted) return;
                    // 调度器已缓存本次试听，剧本只保存语义参数。
                    seg.audio_key = null;
                    seg.audio_url = null;
                    $auditionStatus.addClass('is-ok').text('试听中…');
                    await playAuditionUrl(result.key, result.audioUrl, controller.signal);
                    if (!controller.signal.aborted) {
                        $auditionStatus.addClass('is-ok').text('✓ 已重配');
                    }
                } catch (err) {
                    if (!controller.signal.aborted) {
                        const msg = err?.message || '重配失败';
                        $auditionStatus.addClass('is-error').text('✕ 失败').attr('title', msg);
                        window.TTS_Utils?.showNotification?.(msg, 'warning');
                    }
                } finally {
                    if (activeAuditionController === controller) {
                        activeAuditionController = null;
                    }
                    $auditionBtn.prop('disabled', false);
                }
            });

            // 只读原句文本（严禁篡改原文）
            $('<p class="tts-d-text">').text(seg.text || '').appendTo($row);

            if (seg.tone_hint || seg.sfx) {
                const $sub = $('<div class="tts-d-submeta">').appendTo($row);
                if (seg.tone_hint) $('<span>').text(`语调提示：${seg.tone_hint}`).appendTo($sub);
                if (seg.sfx) $('<span>').text(`音效：${seg.sfx}`).appendTo($sub);
            }

            $list.append($row);
        });
    };

    const renderAll = () => {
        renderMeta();
        renderSegments();
    };

    // 底部操作栏
    const $footerLeft = $('<div class="tts-d-footer-left">').appendTo($footer);
    const $footerRight = $('<div class="tts-d-footer-right">').appendTo($footer);

    const $reanalyzeBtn = readingButton('bolt', '🤖 AI 重新导演').appendTo($footerLeft);
    const $saveBtn = readingButton('check', '💾 保存修订').appendTo($footerRight);
    const $playBtn = readingButton('play', '▶ 按此剧本播放').addClass('tts-r-primary').appendTo($footerRight);

    const setBusy = busy => {
        isBusy = busy;
        $reanalyzeBtn.prop('disabled', busy);
        $saveBtn.prop('disabled', busy);
        $playBtn.prop('disabled', busy);
    };

    $reanalyzeBtn.on('click', async () => {
        if (isBusy || !onReanalyze) return;
        abortAudition();
        setBusy(true);
        const $label = $reanalyzeBtn.find('span');
        const oldText = $label.text();
        $label.text('分析中…');
        try {
            const llmSource = String($sourceSelect.val() || getDirectorSettings().llmSource);
            const nextScript = await onReanalyze(llmSource);
            if (nextScript) {
                workingScript = cloneScript(nextScript);
                isDirty = false;
                renderAll();
            }
        } catch (err) {
            window.TTS_Utils?.showNotification?.(err?.message || 'AI 重新导演失败', 'warning');
        } finally {
            $label.text(oldText);
            setBusy(false);
        }
    });

    $saveBtn.on('click', async () => {
        if (isBusy || !onSave) return;
        setBusy(true);
        const $label = $saveBtn.find('span');
        const oldText = $label.text();
        $label.text('保存中…');
        try {
            const saved = await onSave(cloneScript(workingScript));
            if (saved) {
                workingScript = cloneScript(saved);
            } else {
                workingScript.source = 'user_edited';
            }
            isDirty = false;
            renderAll();
            window.TTS_Utils?.showNotification?.('剧本修订已保存。', 'success');
        } catch (err) {
            window.TTS_Utils?.showNotification?.(err?.message || '保存剧本修订失败', 'warning');
        } finally {
            $label.text(oldText);
            setBusy(false);
        }
    });

    $playBtn.on('click', async () => {
        if (isBusy || !onPlay) return;
        abortAudition();
        setBusy(true);
        try {
            const snapshotToPlay = cloneScript(workingScript);
            const wasDirty = isDirty;
            $dialog[0].close();
            await onPlay(snapshotToPlay, { dirty: wasDirty });
        } catch (err) {
            window.TTS_Utils?.showNotification?.(err?.message || '启动剧本播放失败', 'warning');
        } finally {
            setBusy(false);
        }
    });

    renderAll();

    return {
        $dialog,
        getScript: () => cloneScript(workingScript),
        setScript(nextScript) {
            workingScript = cloneScript(nextScript);
            isDirty = false;
            renderAll();
        },
        close() {
            $dialog[0]?.close?.();
        },
    };
}
