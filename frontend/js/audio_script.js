// frontend/js/audio_script.js
// EchoCore v4.0 统一剧本模型 (AudioScript v1) 与 Echo Protocol v1 声明式文本协议解析器。

import { hasReadingContent, splitReadingParagraphs, splitReadingText } from './reading_text.js';

const QUOTE_PAIRS = { '“': '”', '"': '"', '「': '」', '『': '』' };
const VALID_SOURCES = new Set(['rule', 'ai_director', 'protocol', 'user_edited', 'external']);

function decodeEntities(text) {
    if (!text || typeof text !== 'string') return '';
    return text
        .replace(/&quot;/gi, '"')
        .replace(/&#39;|&apos;/gi, "'")
        .replace(/&ldquo;/gi, '“')
        .replace(/&rdquo;/gi, '”')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&');
}

function stripInlineMarkup(text) {
    return decodeEntities(String(text || ''))
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

export function hasStageMix(raw) {
    return /(?:<|&lt;)echo-stage\b|\[(?:bgm|sfx|ambience)\s*[:：]|(?:<|&lt;)echo-say\b[^>]*?\s(?:pan|volume|sfx|offset_ms|fade_ms)\s*=/i.test(raw);
}

export function mixParams(attrs = {}) {
    const result = {};
    for (const [key, min, max] of [['volume', 0, 1], ['pan', -1, 1], ['fade_ms', 0, 5000], ['offset_ms', 0, 10000]]) {
        const value = attrs[key];
        if (value != null && value !== '' && Number.isFinite(Number(value))) {
            result[key] = Math.max(min, Math.min(max, Number(value)));
        }
    }
    return result;
}

export function parseTagAttributes(rawAttrs = '') {
    const attrs = {};
    if (!rawAttrs) return attrs;
    const decoded = decodeEntities(String(rawAttrs));
    const regex = /([a-zA-Z_][\w-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|“([^”]*)”|([^\s"'=<>`]+))/g;
    let match;
    while ((match = regex.exec(decoded)) !== null) {
        const key = match[1].toLowerCase();
        const value = match[2] ?? match[3] ?? match[4] ?? match[5] ?? '';
        attrs[key] = value.trim();
    }
    return attrs;
}

function normalizeEmotion(raw) {
    const val = String(raw ?? '').trim();
    if (!val || /^new$/i.test(val)) return 'default';
    return val;
}

function isNarrationSpeaker(name, narrator) {
    const clean = String(name || '').trim();
    if (!clean) return true;
    if (narrator && clean === narrator) return true;
    return /^(?:旁白|narration|narrator)$/i.test(clean);
}

/**
 * 从角色卡描述、备注或世界书中提取 <echo-voice ... /> 声线配方。
 * 支持自闭合 <echo-voice ... /> 与成对 <echo-voice ...></echo-voice> 及 HTML 转义形式。
 */
export function extractVoiceSpecs(text) {
    if (!text || typeof text !== 'string') return [];
    const normalized = text.replace(/&lt;(\/?echo-voice\b[\s\S]*?)&gt;/gi, '<$1>');
    const regex = /<echo-voice\b([^>]*?)(?:\/>|>(?:[\s\S]*?<\/echo-voice>)?)/gi;
    const bySpeaker = new Map();
    let match;
    while ((match = regex.exec(normalized)) !== null) {
        const attrs = parseTagAttributes(match[1]);
        const speaker = (attrs.speaker || attrs.name || '').trim();
        if (!speaker) continue;
        const speedNum = attrs.speed !== undefined ? Number(attrs.speed) : undefined;
        const prev = bySpeaker.get(speaker) || {};
        bySpeaker.set(speaker, {
            ...prev,
            speaker,
            gender: attrs.gender || prev.gender || null,
            style: attrs.style || attrs.description || prev.style || null,
            voice: attrs.voice || attrs.voice_id || attrs.model || prev.voice || null,
            provider: attrs.provider || prev.provider || null,
            lang: attrs.lang || attrs.language || prev.lang || null,
            speed: Number.isFinite(speedNum) ? speedNum : (prev.speed ?? null),
            attributes: { ...(prev.attributes || {}), ...attrs },
        });
    }
    return [...bySpeaker.values()];
}

/**
 * 将任意规则段落、AI 导演结果、外部数组或原始文本标准化为契约定义的 AudioScript v1 对象。
 */
export function normalizeAudioScript(raw, options = {}) {
    if (typeof raw === 'string') {
        return parseEchoProtocol(raw, options);
    }

    const unwrapped = raw && typeof raw === 'object' && !Array.isArray(raw) && raw.script && Array.isArray(raw.script.segments)
        ? raw.script
        : raw;

    const isObj = unwrapped && typeof unwrapped === 'object' && !Array.isArray(unwrapped);
    const narrator = String(options.narrator ?? (isObj ? unwrapped.narrator : null) ?? '旁白').trim() || '旁白';
    const rawSegments = Array.isArray(unwrapped)
        ? unwrapped
        : (isObj && Array.isArray(unwrapped.segments) ? unwrapped.segments : []);

    const rawScene = isObj && unwrapped.scene && typeof unwrapped.scene === 'object' ? unwrapped.scene : {};
    const scene = {
        bgm: rawScene.bgm ?? options.scene?.bgm ?? null,
        ambience: rawScene.ambience ?? options.scene?.ambience ?? null,
        mood: rawScene.mood ?? options.scene?.mood ?? null,
    };

    const segments = [];
    for (const seg of rawSegments) {
        if (!seg || typeof seg !== 'object') continue;
        const text = String(seg.text ?? '').trim();
        if (!text) continue;

        const speaker = String(seg.speaker ?? seg.charName ?? seg.char_name ?? narrator).trim() || narrator;
        const sourceSpeaker = String(seg.source_speaker ?? seg.sourceName ?? seg.source_name ?? speaker).trim() || speaker;
        const explicitType = seg.type === 'narration' || seg.type === 'dialogue' ? seg.type : null;
        const type = explicitType || (isNarrationSpeaker(sourceSpeaker, narrator) ? 'narration' : 'dialogue');
        const index = segments.length;
        const pauseCandidate = seg.pause_ms ?? seg.pauseMs;
        const pauseMs = Number.isFinite(Number(pauseCandidate)) ? Math.max(0, Math.round(Number(pauseCandidate))) : 0;
        const confidenceCandidate = seg.confidence;
        const confidence = Number.isFinite(Number(confidenceCandidate))
            ? Math.max(0, Math.min(1, Number(confidenceCandidate)))
            : 1;

        const normalizedSeg = {
            ...mixParams(seg),
            id: seg.id ? String(seg.id) : `s${index + 1}`,
            index,
            type,
            speaker,
            source_speaker: sourceSpeaker,
            text,
            emotion: normalizeEmotion(seg.emotion),
            tone_hint: seg.tone_hint ?? seg.toneHint ?? null,
            sfx: seg.sfx ? String(seg.sfx).trim() : null,
            pause_ms: pauseMs,
            confidence,
            voice_override: seg.voice_override ?? seg.voiceOverride ?? null,
            audio_key: seg.audio_key ?? seg.key ?? null,
            audio_url: seg.audio_url ?? seg.audioUrl ?? null,
        };

        if (seg.ambience) normalizedSeg.ambience = String(seg.ambience).trim();
        if (Array.isArray(seg.after)) normalizedSeg.after = seg.after.map(item => ({ ...item }));
        if (Array.isArray(seg.cues)) normalizedSeg.cues = seg.cues.map(item => ({ ...item }));
        if (seg.bgm) normalizedSeg.bgm = String(seg.bgm).trim();
        if (seg.fallback) normalizedSeg.fallback = true;
        if (seg.forceRegenerate || seg.force_regenerate) normalizedSeg.force_regenerate = true;

        segments.push(normalizedSeg);
    }

    const candidateSource = options.source || (isObj ? unwrapped.source : null) || 'external';
    const source = VALID_SOURCES.has(candidateSource) ? candidateSource : 'external';

    const script = {
        version: '1.0',
        script_id: String(options.script_id ?? (isObj ? unwrapped.script_id || unwrapped.message_hash : '') ?? ''),
        source,
        chat_id: options.chat_id ?? (isObj ? unwrapped.chat_id : null) ?? null,
        message_id: options.message_id ?? (isObj ? unwrapped.message_id : null) ?? null,
        narrator,
        scene,
        segments,
        updated_at: (isObj && unwrapped.updated_at) || new Date().toISOString(),
    };

    if (isObj && Array.isArray(unwrapped.stage_directives)) {
        script.stage_directives = unwrapped.stage_directives.map(item => ({ ...item }));
    }
    if (isObj && Array.isArray(unwrapped.voice_specs)) {
        script.voice_specs = unwrapped.voice_specs.map(item => ({ ...item }));
    }
    if (isObj && typeof unwrapped.has_protocol_tags === 'boolean') {
        script.has_protocol_tags = unwrapped.has_protocol_tags;
    }
    if (isObj && unwrapped.fallback) {
        script.fallback = true;
    }
    if (isObj && unwrapped.warning) {
        script.warning = unwrapped.warning;
    }
    return script;
}

/**
 * 解析 Echo Protocol v1 声明式文本协议：
 * - <echo-say speaker="林夏" emotion="whisper">...</echo-say>
 * - <echo-stage bgm="..." ambience="..." mood="..." sfx="..." />
 * - 行内简写 [bgm: ...] / [sfx: ...] / [ambience: ...] / [mood: ...]
 * - <echo-voice speaker="..." gender="..." style="..." />
 * - 兼容 v3 标签 [角色, 情绪] “台词” 与 [旁白, 情绪]
 */
export function parseEchoProtocol(rawText, options = {}) {
    const narrator = String(options.narrator || '旁白').trim() || '旁白';
    const mappings = options.mappings || null;
    const includeNarration = options.includeNarration !== false;
    const splitSettings = options.readingSettings || options;
    const rawInput = String(rawText ?? '');

    const voiceSpecs = extractVoiceSpecs(rawInput);

    // 统一解开被 Markdown/HTML 转义的 echo 标签，并移除 voice 配方块（不作为朗读文本）
    let text = rawInput
        .replace(/&lt;(\/?echo-(?:say|stage|voice)\b[\s\S]*?)&gt;/gi, '<$1>')
        .replace(/<echo-voice\b[^>]*?(?:\/>|>(?:[\s\S]*?<\/echo-voice>)?)/gi, '');

    const scene = { bgm: null, ambience: null, mood: null };
    const stageDirectives = [];
    const segments = [];
    let cues = [];
    let pendingSfx = null;
    let pendingBgm = null;
    let narrationEmotion = 'default';
    let hasStructuredProtocol = false;
    let hasRuleTag = false;

    const recordStage = ({ bgm = null, ambience = null, mood = null, sfx = null, kind = 'stage', mix = {} }) => {
        if (bgm) {
            if (!scene.bgm) scene.bgm = bgm;
            pendingBgm = bgm;
        }
        if (ambience && !scene.ambience) scene.ambience = ambience;
        if (mood && !scene.mood) scene.mood = mood;
        if (sfx) pendingSfx = sfx;
        stageDirectives.push({
            ...mix,
            type: kind,
            bgm: bgm || null,
            ambience: ambience || null,
            mood: mood || null,
            sfx: sfx || null,
            segment_index: segments.length,
        });
        cues.push(stageDirectives.at(-1));
    };

    const resolveSpeaker = (sourceSpeaker, isNarration) => {
        if (isNarration) return { speaker: narrator, fallback: false };
        if (mappings && Object.keys(mappings).length > 0 && !mappings[sourceSpeaker]) {
            return { speaker: narrator, fallback: true };
        }
        return { speaker: sourceSpeaker, fallback: false };
    };

    const pushSegment = ({ sourceSpeaker, emotion, content, isNarration, sfx = null, mix = {}, pauseMs = 0, toneHint = null, voiceOverride = null }) => {
        const cleaned = stripInlineMarkup(content);
        if (!hasReadingContent(cleaned)) return;

        const chunks = splitSettings.paragraphPlayback === false
            ? splitReadingText(cleaned)
            : splitReadingParagraphs(cleaned, segments.length === 0, splitSettings);

        const { speaker, fallback } = resolveSpeaker(sourceSpeaker, isNarration);
        for (let idx = 0; idx < chunks.length; idx++) {
            const chunk = chunks[idx];
            if (!hasReadingContent(chunk)) continue;
            const seg = {
                id: `s${segments.length + 1}`,
                index: segments.length,
                type: isNarration ? 'narration' : 'dialogue',
                speaker,
                source_speaker: isNarration ? narrator : sourceSpeaker,
                text: chunk,
                emotion: normalizeEmotion(emotion),
                tone_hint: toneHint || null,
                sfx: idx === 0 ? (sfx || pendingSfx || null) : null,
                pause_ms: idx === chunks.length - 1 ? pauseMs : 0,
                confidence: 1,
                voice_override: voiceOverride || null,
                audio_key: null,
                audio_url: null,
            };
            Object.assign(seg, mix);
            if (idx) delete seg.offset_ms;
            if (!idx && cues.length) {
                seg.cues = cues;
                cues = [];
                if (sfx) seg.cues.push({ sfx });
            }
            if (idx === 0 && pendingBgm) {
                seg.bgm = pendingBgm;
                pendingBgm = null;
            }
            if (idx === 0 && (sfx || pendingSfx)) {
                pendingSfx = null;
            }
            if (fallback) seg.fallback = true;
            segments.push(seg);
        }
    };

    const tokenRegex = /<echo-say\b([^>]*)>([\s\S]*?)<\/echo-say>|<echo-stage\b([^>]*?)(?:\/>|>(?:[\s\S]*?<\/echo-stage>)?)|\[(bgm|sfx|ambience|mood)\s*[:：]\s*([^\]\n]+)\]|[\[【]([^\],:【】\[\]\n]{1,30})\s*[,，]\s*([^\]】\n]{1,30})[\]】]/gi;

    let cursor = 0;
    let match;
    while ((match = tokenRegex.exec(text)) !== null) {
        if (match.index > cursor && includeNarration) {
            pushSegment({
                sourceSpeaker: narrator,
                emotion: narrationEmotion,
                content: text.slice(cursor, match.index),
                isNarration: true,
            });
        }

        if (match[1] !== undefined || match[2] !== undefined) {
            // <echo-say ...>...</echo-say>
            hasStructuredProtocol = true;
            const attrs = parseTagAttributes(match[1]);
            const sourceSpeaker = (attrs.speaker || attrs.name || narrator).trim() || narrator;
            const isNarration = isNarrationSpeaker(sourceSpeaker, narrator);
            const pauseMs = Number.isFinite(Number(attrs.pause_ms ?? attrs.pause))
                ? Math.max(0, Math.round(Number(attrs.pause_ms ?? attrs.pause)))
                : 0;
            pushSegment({
                sourceSpeaker,
                emotion: attrs.emotion || 'default',
                content: match[2],
                isNarration,
                sfx: attrs.sfx || null,
                mix: mixParams(attrs),
                pauseMs,
                toneHint: attrs.tone || attrs.tone_hint || null,
                voiceOverride: attrs.voice || attrs.voice_id || null,
            });
            cursor = tokenRegex.lastIndex;
            continue;
        }

        if (match[3] !== undefined) {
            // <echo-stage ... />
            hasStructuredProtocol = true;
            const attrs = parseTagAttributes(match[3]);
            recordStage({
                kind: 'stage',
                mix: mixParams(attrs),
                bgm: attrs.bgm || null,
                ambience: attrs.ambience || null,
                mood: attrs.mood || null,
                sfx: attrs.sfx || null,
            });
            cursor = tokenRegex.lastIndex;
            continue;
        }

        if (match[4] !== undefined) {
            // [bgm: ...] / [sfx: ...] / [ambience: ...] / [mood: ...]
            hasStructuredProtocol = true;
            const kind = match[4].toLowerCase();
            const val = match[5].trim();
            if (val) {
                recordStage({ kind, [kind]: val });
            }
            cursor = tokenRegex.lastIndex;
            continue;
        }

        // 兼容 [角色, 情绪] “台词” 与 [旁白, 情绪]
        const rawSpeaker = match[6].trim();
        const rawEmotion = match[7].trim();
        if (/^(?:旁白|narration)$/i.test(rawSpeaker)) {
            hasRuleTag = true;
            narrationEmotion = normalizeEmotion(rawEmotion);
            cursor = tokenRegex.lastIndex;
            continue;
        }

        let start = tokenRegex.lastIndex;
        while (start < text.length && /\s/.test(text[start])) start++;
        const closeQuote = QUOTE_PAIRS[text[start]];
        const endQuote = closeQuote ? text.indexOf(closeQuote, start + 1) : -1;
        if (endQuote > start) {
            hasRuleTag = true;
            pushSegment({
                sourceSpeaker: rawSpeaker,
                emotion: rawEmotion,
                content: text.slice(start + 1, endQuote),
                isNarration: false,
            });
            narrationEmotion = 'default';
            cursor = endQuote + 1;
            tokenRegex.lastIndex = cursor;
        } else {
            // 非对白方括号标签按普通文本保留
            if (includeNarration) {
                pushSegment({
                    sourceSpeaker: narrator,
                    emotion: narrationEmotion,
                    content: match[0],
                    isNarration: true,
                });
            }
            cursor = tokenRegex.lastIndex;
        }
    }

    if (cursor < text.length && includeNarration) {
        pushSegment({
            sourceSpeaker: narrator,
            emotion: narrationEmotion,
            content: text.slice(cursor),
            isNarration: true,
        });
    }

    if (cues.length && segments.length) segments.at(-1).after = cues;
    const source = hasStructuredProtocol
        ? 'protocol'
        : (hasRuleTag ? 'rule' : (options.source || 'external'));

    return normalizeAudioScript({
        script_id: options.script_id || '',
        source,
        chat_id: options.chat_id ?? null,
        message_id: options.message_id ?? null,
        narrator,
        scene,
        segments,
        stage_directives: stageDirectives,
        voice_specs: voiceSpecs,
        has_protocol_tags: hasStructuredProtocol || hasRuleTag || stageDirectives.length > 0 || voiceSpecs.length > 0,
    }, { narrator, source });
}
