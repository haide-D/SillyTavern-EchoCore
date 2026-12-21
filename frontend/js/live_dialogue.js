import { parseEchoProtocol } from './audio_script.js';

// 流式文本还不是完整 HTML，不能以浏览器自动补齐的闭合标签作为开播信号。
const HIDDEN = 'script style iframe object embed svg canvas template code pre details button input select textarea think thinking analysis status options system';
const VOID = new Set('area base br col embed hr img input link meta param source track wbr'.split(' '));

// 转义的隐藏区和对白标签应一起还原，保留普通文本里的比较符。
function decodeTags(text) {
    return text.replace(/&lt;!--/gi, '<!--').replace(/--&gt;/gi, '-->')
        .replace(/&lt;(\/?[a-z][\w-]*\b(?:(?!&lt;)[^<>])*?)&gt;/gi, '<$1>');
}

export function visibleText(text, excludeTags) {
    return maskHidden(decodeTags(text), excludeTags);
}

function maskHidden(text, excludeTags) {
    const excluded = new Set((HIDDEN + ' ' + (excludeTags || '')).toLowerCase().split(/[,，\s]+/));
    const tokens = /<!--|~{3,}|`+|<(\/?)([a-z][\w-]*)\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi;
    const stack = [];
    let cursor = 0, out = '';
    // 空格遮盖以保留位置，便于直接按原位置推进游标。
    function mask(start, end) {
        out += text.slice(cursor, start) + ' '.repeat(end - start);
        cursor = end;
    }
    let hiddenStart = 0;
    for (let match; (match = tokens.exec(text));) {
        const [token, closing, name] = match;
        if (!name) {
            const end = token === '<!--' ? '-->' : token;
            const pos = text.indexOf(end, tokens.lastIndex);
            if (pos < 0) return out + text.slice(cursor, stack.length ? hiddenStart : match.index);
            tokens.lastIndex = pos + end.length;
            if (!stack.length) mask(match.index, tokens.lastIndex);
            continue;
        }
        const tag = name.toLowerCase();
        if (closing) {
            if (stack.at(-1) === tag) {
                stack.pop();
                if (!stack.length) mask(hiddenStart, tokens.lastIndex);
            }
            continue;
        }
        const hidden = excluded.has(tag) ||
            /\s(?:hidden\b|aria-hidden\s*=\s*["']?true|(?:id|class)\s*=\s*["']?[^>"']*(?:\b|_)(?:status|options|thinking|analysis)(?:\b|_)|style\s*=\s*["']?[^>"']*(?:display\s*:\s*none|visibility\s*:\s*hidden))/i.test(token);
        if (!stack.length && !hidden) continue;
        if (!stack.length) hiddenStart = match.index;
        if (!VOID.has(tag) && !token.endsWith('/>')) stack.push(tag);
        else if (!stack.length) mask(hiddenStart, tokens.lastIndex);
    }
    return out + text.slice(cursor, stack.length ? hiddenStart : undefined);
}

// 每次普通生成独占一个实例。宿主等待事件回调，回调内只提交队列，不等待合成。
export function createLiveDialogue({ readingSettings = {}, mappings, play, onAbort }) {
    const abort = new AbortController();
    let consumed = '', finished = false, taken = false;
    let pending = Promise.resolve();

    function cancel(reason) {
        if (abort.signal.aborted) return;
        abort.abort();
        if (reason) onAbort?.(reason);
    }

    function accept(raw, final) {
        if (abort.signal.aborted || typeof raw !== 'string') return;
        const text = decodeTags(raw.trimStart());
        if (!text.startsWith(consumed)) return cancel('rewrite');
        const tail = text.slice(consumed.length);
        if (!final && !/<\/echo-say>/i.test(tail)) return;
        // 只在可见的完整标签后切断。隐藏区里的闭合符不会移动游标。
        const visible = maskHidden(tail, readingSettings.excludeTags);
        let last = -1, open = false;
        for (const token of visible.matchAll(/<echo-say\b[^>]*>|<\/echo-say>/gi)) {
            if (token[0][1] === '/') {
                if (open) last = token.index;
                open = false;
            } else {
                if (open) return; // 嵌套标签无法确认归属，等待修正。
                open = true;
            }
        }
        if (!final && last < 0) return;
        if (final && !taken && !/(?:<|&lt;)echo-say\b/i.test(text)) return;
        const slice = final ? visible : visible.slice(0, last + '</echo-say>'.length);
        const script = parseEchoProtocol(slice, {
            readingSettings, mappings, narrator: readingSettings.narrator, includeNarration: false,
        });
        script.segments = script.segments.filter(segment => segment.type === 'dialogue');
        if (!script.segments.length) return;
        if (!final) consumed += tail.slice(0, slice.length);
        taken = true;
        pending = pending.then(async () => {
            if (abort.signal.aborted) return;
            const result = await play(script, abort.signal);
            if (result?.completed === false) cancel('failed');
        }).catch(() => cancel('failed'));
    }

    return {
        push(raw) { if (!finished) accept(raw, false); },
        finish(raw) {
            if (!finished) {
                finished = true;
                accept(raw, true);
                taken ||= /(?:<|&lt;)echo-say\b/i.test(raw);
            }
            return taken || abort.signal.aborted;
        },
        cancel: () => cancel(),
        idle: () => pending,
    };
}
