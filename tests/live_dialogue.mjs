import assert from 'node:assert/strict';
import { createLiveDialogue } from '../frontend/js/live_dialogue.js';

const say = text => `<echo-say speaker="甲" emotion="happy">${text}</echo-say>`;
const first = say('好');
const second = say('下一句');
const escaped = second.replaceAll('<', '&lt;').replaceAll('>', '&gt;');
function fixture(play) {
    const spoken = [], reasons = [];
    const live = createLiveDialogue({
        readingSettings: { narrator: '旁白', excludeTags: 'memo' },
        play: async (script, signal) => {
            for (const segment of script.segments) {
                assert.equal(segment.source_speaker, '甲');
                spoken.push(segment.text);
            }
            return play?.(signal);
        },
        onAbort: reason => reasons.push(reason),
    });
    return { live, spoken, reasons };
}

{
    const { live, spoken } = fixture();
    for (let i = 0; i < first.length; ++i) live.push(first.slice(0, i));
    await live.idle();
    assert.deepEqual(spoken, []);
    live.push(first);
    live.push(first);
    await live.idle();
    assert.deepEqual(spoken, ['好']);
    live.push(first + first + escaped.slice(0, -2));
    assert.equal(live.finish(first + first + escaped), true);
    live.finish(first + first + escaped);
    live.push(first + first + escaped + first);
    await live.idle();
    assert.deepEqual(spoken, ['好', '好', '下一句']);
}
{
    const { live, spoken } = fixture();
    const hidden = [
        '<think><status>~</status></think>', '<details>~</details>', '<div class="status-box">~</div>',
        '<memo>~</memo>', '<!--~-->', '```html\n~\n```', '`~`', '~~~\n#\n~~~'.replace('#', first),
        '<div style="display:none">~</div>', '&lt;analysis&gt;~&lt;/analysis&gt;', '&lt;!--~--&gt;',
    ].map(block => block.includes('~~~') ? block : block.replace('~', first)).join('\n');
    const raw = hidden + second + '<system>' + first;
    for (let i = 0; i <= raw.length; ++i) live.push(raw.slice(0, i));
    assert.equal(live.finish(raw), true);
    await live.idle();
    assert.deepEqual(spoken, ['下一句']);
}
{
    const { live, spoken, reasons } = fixture();
    live.push(first);
    await live.idle();
    live.push(first + second);
    assert.equal(live.finish(second), true);
    await live.idle();
    assert.deepEqual(reasons, ['rewrite']);
    assert.deepEqual(spoken, ['好']);
}
{
    let unblock;
    const { live, spoken, reasons } = fixture(signal => new Promise(resolve => {
        unblock = () => { assert.ok(signal.aborted); resolve({ completed: false }); };
    }));
    live.push(first);
    await Promise.resolve();
    live.push(first + second);
    live.cancel();
    unblock();
    await live.idle();
    assert.deepEqual(spoken, ['好']);
    assert.deepEqual(reasons, []);
}
{
    const { live, spoken, reasons } = fixture(() => { throw new Error('failed'); });
    live.push(first);
    live.push(first + second);
    await live.idle();
    assert.deepEqual(spoken, ['好']);
    assert.deepEqual(reasons, ['failed']);
}
for (const text of ['无标签正文', '[甲, happy] “旧标签”']) {
    const { live, spoken } = fixture();
    live.push(text);
    assert.equal(live.finish(text), false);
    await live.idle();
    assert.deepEqual(spoken, []);
}
{
    const { live, spoken } = fixture();
    const raw = first + '[甲, happy] “旧标签”';
    live.push(raw);
    live.finish(raw);
    await live.idle();
    assert.deepEqual(spoken, ['好', '旧标签']);
}
console.log('live_dialogue OK');
