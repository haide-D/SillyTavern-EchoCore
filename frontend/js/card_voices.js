// Card identity is independent of chat history and mutable character indices.
import { extractVoiceSpecs } from './audio_script.js';
import { getReadingSettings } from './reading_text.js';
import { readingDialog, readingButton } from './reading_ui.js';
import { sha256HexSync } from './sha256.js';
import { saveEditedScript, computeMessageHash } from './director_client.js';

const clean = value => String(value ?? '').trim();
const aliasesOf = text => [...new Set(String(text || '').split(/[,，、\n]/).map(clean).filter(Boolean))];
const cache = () => globalThis.window?.TTS_State?.CACHE || {};
const mapping = name => Object.hasOwn(cache().mappings || {}, name) ? cache().mappings[name] : null;

// 快速绑定和 SDK 共用同一次保存、提示词同步和录音失效。
export async function bindGlobalVoice(speaker, model) {
    await window.TTS_API?.bindCharacter?.(speaker, model);
    const state = cache();
    const changed = mapping(speaker) !== model;
    state.mappings ??= {};
    Object.defineProperty(state.mappings, speaker, {
        value: model, configurable: true, writable: true, enumerable: true,
    });
    if (!window.TTS_PromptInjector?.unskipSpeaker?.(speaker)) {
        window.TTS_PromptInjector?.refreshAndInject?.();
    }
    if (changed) window.TTS_Reading?.refreshRecordings?.();
}

function card(ctx) {
    if (ctx?.groupId != null && ctx.groupId !== '') return { key: 'group:' + ctx.groupId };
    const ch = ctx?.characters?.[ctx?.characterId];
    if (!ch?.avatar) return {};
    return { key: 'avatar:' + ch.avatar, ch };
}

function settings(ctx, write = false) {
    const { key } = card(ctx);
    if (!key || !ctx?.extensionSettings) {
        if (write) throw new Error('请先打开角色或群聊。');
        return {};
    }
    if (write) {
        const config = ctx.extensionSettings.st_direct_tts ??= {};
        const cards = config.cardVoices ??= {};
        return cards[key] ??= {};
    }
    return ctx.extensionSettings.st_direct_tts?.cardVoices?.[key] || {};
}

export function cardSlots(ctx) {
    const { ch } = card(ctx);
    const data = ch?.data || {};
    const entries = data.character_book?.entries;
    const notes = Array.isArray(entries) ? entries.filter(e => e && e.enabled !== false).map(e => e.content) : [];
    const specs = extractVoiceSpecs([data.description || ch?.description, data.creator_notes,
        data.extensions?.echocore, ...notes].join('\n'));
    const slots = new Map(specs.map(s => [s.speaker, {
        aliases: aliasesOf(s.attributes.aliases), hint: s.attributes.hint || s.style, voice: '',
    }]));
    for (const [name, config] of Object.entries(settings(ctx).bindings || {})) {
        slots.set(name, { ...slots.get(name), ...config, custom: true });
    }
    return slots;
}

function aliasLookup(slots) {
    const lookup = new Map();
    for (const [name, slot] of slots) {
        for (const alias of slot.aliases) {
            if (slots.has(alias)) continue;
            lookup.set(alias, lookup.has(alias) ? null : name);
        }
    }
    return lookup;
}

export function setCardVoice(ctx, name, config) {
    name = clean(name);
    if (!name) throw new Error('请填写角色名。');
    const bindings = new Map(Object.entries(settings(ctx).bindings || {}));
    if (config) {
        const aliases = aliasesOf(config.aliases).filter(alias => alias !== name);
        for (const [other, slot] of cardSlots(ctx)) {
            if (other === name) continue;
            if (slot.aliases.includes(name)) throw new Error('角色名「' + name + '」已被 ' + other + ' 作为别名使用。');
            const conflict = aliases.find(a => a === other || slot.aliases.includes(a));
            if (conflict) throw new Error('别名「' + conflict + '」已被 ' + other + ' 使用，请先修改。');
        }
        bindings.set(name, { aliases, voice: clean(config.voice) });
    } else bindings.delete(name);
    settings(ctx, true).bindings = Object.fromEntries(bindings);
    ctx.saveSettingsDebounced?.();
}

function messageKey(snapshot) {
    return sha256HexSync(JSON.stringify([snapshot.chatId, snapshot.id, snapshot.swipe, snapshot.raw]));
}

function lineKey(segment) {
    return sha256HexSync(JSON.stringify([segment.id, segment.text]));
}

export function cardVoiceKey(ctx, snapshot) {
    const slots = [...cardSlots(ctx)].map(([name, slot]) => [name, slot.voice, slot.aliases]);
    const lines = settings(ctx).lines;
    const edits = snapshot && lines?.[messageKey(snapshot)];
    return slots.length || edits ? [slots, edits || null] : null;
}

// Build once per DOM scan so a long chat only parses the card once.
export function bubbleVoices(ctx = globalThis.window?.SillyTavern?.getContext?.()) {
    const slots = cardSlots(ctx);
    const aliases = aliasLookup(slots);
    return {
        names: [...slots.keys(), ...aliases.keys()],
        resolve(raw) {
            const charName = aliases.get(raw) || raw;
            const voiceOverride = slots.get(charName)?.voice || mapping(charName);
            return { charName, voiceOverride };
        },
    };
}

export function resolveCardScript(script, ctx, snapshot) {
    const slots = cardSlots(ctx);
    const lookup = aliasLookup(slots);
    const edits = settings(ctx).lines;
    const lines = snapshot && edits?.[messageKey(snapshot)];
    const segments = script.segments.map(seg => {
        if (seg.audio_url) return seg;
        const edit = lines?.[lineKey(seg)];
        if (edit) return { ...seg, ...edit, audio_key: null, audio_url: null, fallback: false };
        if (seg.voice_override) return seg;
        const raw = seg.source_speaker || seg.speaker;
        const name = lookup.get(raw) || raw;
        const voice = slots.get(name)?.voice;
        if (!voice && !mapping(name)) return seg;
        return { ...seg, speaker: name, fallback: false, voice_override: voice || null };
    });
    return { ...script, segments };
}

// Preserve the full author-edited script. Legacy template playback bypasses the
// director store, so only the specific line's override is saved in that case.
export async function editCardLine(ctx, snapshot, script, segment, speaker, voice) {
    if (!snapshot || !segment || !voice || !speaker) throw new Error('请选择当前句的角色与音色。');
    const change = { speaker, source_speaker: speaker, voice_override: voice };
    const hash = await computeMessageHash(snapshot.raw, snapshot);
    const target = script.segments.findIndex(s => s.id === segment.id && s.text === segment.text);
    if (script.script_id === hash && target >= 0) {
        const segments = script.segments.map((s, i) => i === target ?
            { ...s, ...change, audio_url: null, audio_key: null, fallback: false } : s);
        return saveEditedScript(hash, { ...script, segments, fallback: false });
    }
    const lines = settings(ctx, true).lines ??= {};
    const row = lines[messageKey(snapshot)] ??= {};
    row[lineKey(segment)] = change;
    ctx.saveSettingsDebounced?.();
}

function voiceOptions() {
    const result = new Map();
    for (const [name, id] of Object.entries(cache().mappings || {})) {
        if (id) result.set(id, name + ' · ' + id);
    }
    const providers = window.EchoCore?.voices?.list?.().providers || {};
    for (const [provider, voices] of Object.entries(providers)) {
        for (const voice of voices) {
            const id = typeof voice === 'string' ? voice : voice.id || voice.voice_id;
            if (!id) continue;
            const value = provider === 'gpt_sovits' ? id : provider + ':' + id;
            if (!result.has(value)) result.set(value, provider + ' · ' + (voice.name || id));
        }
    }
    return result;
}

export function openCardVoices(ctx, { script, fullScript, index, snapshot, onChanged } = {}) {
    const dialog = readingDialog('本卡声音');
    const body = dialog.find('.tts-r-body');
    const footer = dialog.find('.tts-r-footer').css('flex-wrap', 'wrap');
    const slots = cardSlots(ctx);
    const aliases = aliasLookup(slots);
    const seg = script?.segments?.[index];
    const current = seg?.source_speaker || seg?.speaker;
    const narrator = script?.narrator || getReadingSettings().narrator;
    const names = new Set([current, narrator, card(ctx).ch?.name, ...slots.keys(),
        ...(script?.segments || []).map(s => s.source_speaker || s.speaker),
        ...Object.keys(cache().mappings || {})].filter(Boolean).map(s => aliases.get(s) || s));
    const voices = voiceOptions();
    const preview = new AbortController();
    dialog.on('close', () => preview.abort());
    const message = $('<p class="tts-r-note" role="status">').appendTo(body);
    if (seg) $('<blockquote>').text(seg.text).appendTo(body);
    const field = (label, input) => {
        $('<label class="tts-r-field">').append($('<span>').text(label), input).appendTo(body);
        return input;
    };
    const person = field('当前角色', $('<select>'));
    for (const name of names) $('<option>').text(name).val(name).appendTo(person);
    $('<option>').text('＋ 添加角色').val('').appendTo(person);
    const name = field('角色名', $('<input type="text">'));
    const aliasesInput = field('本卡别名', $('<input type="text" placeholder="用逗号分隔">'));
    const search = field('查找音色', $('<input type="text" placeholder="角色、引擎或音色名">'));
    const select = field('本卡音色', $('<select>'));
    const fill = preferred => {
        select.empty().append($('<option>').text('沿用全局绑定').val(''));
        for (const [id, title] of voices) {
            if (title.toLowerCase().includes(search.val().trim().toLowerCase())) {
                $('<option>').text(title).val(id).appendTo(select);
            }
        }
        if (preferred && voices.has(preferred)) select.val(preferred);
        else if (search.val().trim() && select[0].options.length > 1) select.prop('selectedIndex', 1);
    };
    const refresh = () => {
        const who = person.val();
        const slot = slots.get(who);
        name.val(who).prop('readOnly', Boolean(who));
        aliasesInput.val(slot?.aliases.join('，') || '');
        search.val('');
        if (slot?.voice && !voices.has(slot.voice)) voices.set(slot.voice, slot.voice);
        fill(slot?.voice);
        message.text([slot?.hint, mapping(who) && '全局音色 · ' + mapping(who),
            ...[...aliases].filter(([, target]) => !target).map(([a]) => '别名冲突，请修改 · ' + a)].filter(Boolean).join(' / '));
    };
    person.on('change', refresh);
    search.on('input', () => fill());
    refresh();

    const action = (icon, title, callback) => readingButton(icon, title).appendTo(footer).on('click', async function () {
        $(this).prop('disabled', true);
        try {
            const live = window.SillyTavern?.getContext?.() || ctx;
            if (card(live).key !== card(ctx).key || (snapshot && window.TTS_Reading?.valid?.(snapshot) === false)) {
                throw new Error('当前聊天已变更，请重新打开。');
            }
            const who = clean(name.val());
            if (!who) throw new Error('请填写角色名。');
            await callback(who, select.val() || mapping(who));
        } catch (err) { message.text(err.message); }
        finally { $(this).prop('disabled', false); }
    });
    const changed = () => { dialog[0].close(); onChanged?.(); };
    action('play', '试听', async (speaker, voice) => {
        if (!voice) throw new Error('请先选择音色。');
        await window.EchoCore.speak({ speaker, voice_override: voice, text: seg?.text || '你好，这是我的声音。',
            emotion: seg?.emotion, signal: preview.signal });
    });
    if (snapshot && seg) action('voice', '只改这句', async (speaker, voice) => {
        await editCardLine(ctx, snapshot, fullScript || script, seg, speaker, voice);
        changed();
    });
    action('check', '本卡沿用', who => {
        setCardVoice(ctx, who, { voice: select.val(), aliases: aliasesInput.val() });
        changed();
    }).addClass('tts-r-primary');
    action('trash', '清除本卡覆盖', who => { setCardVoice(ctx, who, null); changed(); });
    return dialog;
}
