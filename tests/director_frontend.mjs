import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import {
    DIRECTOR_STORAGE_KEY,
    getDirectorSettings,
    saveDirectorSettings,
    collectKnownSpeakers,
    computeMessageHash,
    planMessageScript,
    saveEditedScript,
    auditionSingleSegment,
} from '../frontend/js/director_client.js';
import { TTS_Scheduler } from '../frontend/js/scheduler.js';
import { ProviderManager } from '../frontend/js/providers/provider_manager.js';
import { TTS_Reading } from '../frontend/js/reading_controller.js';

// ==================== 测试基础设施（无 DOM 纯 Node 环境） ====================
const storageMap = new Map();
globalThis.localStorage = {
    getItem: key => (storageMap.has(key) ? storageMap.get(key) : null),
    setItem: (key, val) => storageMap.set(key, String(val)),
    removeItem: key => storageMap.delete(key),
    clear: () => storageMap.clear(),
};

const notifications = [];
globalThis.window = {
    TTS_State: {
        CACHE: {
            models: {
                linxia_local: {
                    languages: {
                        zh: [
                            { emotion: 'default' },
                            { emotion: 'whisper' },
                            { emotion: 'sad' },
                        ],
                    },
                },
            },
            mappings: {
                '林夏': 'mockdir:voice_linxia',
                '周远': 'mockdir:voice_zhouyuan',
                '旁白': 'mockdir:voice_narrator',
                '苏晴': 'linxia_local',
            },
            settings: { enabled: true, default_lang: 'zh' },
            audioMemory: {},
            pendingTasks: new Set(),
        },
    },
    TTS_PromptInjector: {
        boundSpeakersMap: {
            '林夏': { modelName: 'mockdir:voice_linxia', emotions: ['default', 'whisper', 'happy'] },
            '周远': ['default', 'angry'],
        },
    },
    TTS_Utils: {
        showNotification(msg, level = 'info') {
            notifications.push({ msg, level });
        },
    },
    TTS_Parser: { updateState() {} },
    TTS_API: {
        _url: path => `http://127.0.0.1:3000${path}`,
        _headers: extra => ({ ...extra }),
    },
    EchoCore: { emit() {} },
};

// ==================== 1. 导演设置读写与角色/情绪收集 ====================
storageMap.clear();
assert.deepEqual(getDirectorSettings(), { enabled: true, llmSource: 'auto' });

const savedSettings = saveDirectorSettings({ llmSource: 'sillytavern' });
assert.deepEqual(savedSettings, { enabled: true, llmSource: 'sillytavern' });
assert.deepEqual(JSON.parse(storageMap.get(DIRECTOR_STORAGE_KEY)), { enabled: true, llmSource: 'sillytavern' });

// 非法 llmSource 回退 auto
saveDirectorSettings({ llmSource: 'invalid_source' });
assert.equal(getDirectorSettings().llmSource, 'auto');

const collected = collectKnownSpeakers({
    name2: '陈默',
    characterId: 0,
    characters: [{ name: '陈默', avatar: 'chenmo.png' }],
});
assert.ok(collected.knownSpeakers.includes('林夏'));
assert.ok(collected.knownSpeakers.includes('周远'));
assert.ok(collected.knownSpeakers.includes('苏晴'));
assert.ok(collected.knownSpeakers.includes('陈默'));
assert.deepEqual(collected.speakerEmotions['林夏'], ['default', 'whisper', 'happy']);
assert.deepEqual(collected.speakerEmotions['周远'], ['default', 'angry']);
assert.deepEqual(collected.speakerEmotions['苏晴'], ['default', 'whisper', 'sad']);

// ==================== 3. planMessageScript 四种核心模式 + 落盘验证 ====================
const sampleRaw = '门外忽然传来敲门声。林夏压低声音道：“别出声，先别开门。”';
const expectedHash = crypto.createHash('sha256').update(JSON.stringify(['director-v2', 'chat-director', 7, 0, sampleRaw]), 'utf8').digest('hex');
const sampleSnapshot = { id: 7, chatId: 'chat-director', raw: sampleRaw, swipe: 0 };

// 3a. 缓存命中模式：GET /api/v1/director/scripts/{hash} 返回 200，零后续请求
{
    const calls = [];
    let generateRawCalled = 0;
    globalThis.fetch = async (url, init = {}) => {
        calls.push({ method: init.method || 'GET', url });
        if (url.endsWith(`/api/v1/director/scripts/${expectedHash}`) && (init.method || 'GET') === 'GET') {
            return Response.json({
                version: '1.0',
                script_id: expectedHash,
                source: 'user_edited',
                chat_id: 'chat-director',
                message_id: 7,
                narrator: '旁白',
                scene: { bgm: 'rain_night', ambience: null, mood: 'tense' },
                segments: [
                    { id: 's1', index: 0, type: 'narration', speaker: '旁白', text: '门外忽然传来敲门声。', emotion: 'default' },
                    { id: 's2', index: 1, type: 'dialogue', speaker: '林夏', text: '别出声，先别开门。', emotion: 'whisper' },
                ],
            });
        }
        throw new Error(`unexpected fetch in cache hit test: ${init.method || 'GET'} ${url}`);
    };

    const res = await planMessageScript(sampleSnapshot, {
        llmSource: 'sillytavern',
        context: { generateRaw: async () => { generateRawCalled++; return ''; } },
    });
    assert.equal(res.cached, true);
    assert.equal(res.source, 'user_edited');
    assert.equal(res.script_id, expectedHash);
    assert.equal(calls.length, 1);
    assert.equal(generateRawCalled, 0);
}

// 3b. backend 模式：直接 POST /api/v1/director/plan
{
    const calls = [];
    let planBody = null;
    globalThis.fetch = async (url, init = {}) => {
        const method = init.method || 'GET';
        calls.push({ method, url });
        if (method === 'GET' && url.includes('/api/v1/director/scripts/')) {
            return new Response(null, { status: 404 });
        }
        if (method === 'POST' && url.endsWith('/api/v1/director/plan')) {
            planBody = JSON.parse(init.body);
            return Response.json({
                version: '1.0',
                script_id: expectedHash,
                source: 'ai_director',
                chat_id: 'chat-director',
                message_id: 7,
                narrator: '旁白',
                scene: { bgm: null, ambience: null, mood: 'tense' },
                segments: [
                    { id: 's1', index: 0, type: 'narration', speaker: '旁白', text: '门外忽然传来敲门声。', emotion: 'default' },
                    { id: 's2', index: 1, type: 'dialogue', speaker: '林夏', text: '别出声，先别开门。', emotion: 'whisper' },
                ],
                cached: false,
                fallback: false,
                warning: null,
            });
        }
        throw new Error(`unexpected fetch in backend mode: ${method} ${url}`);
    };

    const res = await planMessageScript(sampleSnapshot, { llmSource: 'backend' });
    assert.equal(res.source, 'ai_director');
    assert.equal(res.fallback, false);
    assert.equal(res.llmSourceUsed, 'backend');
    assert.equal(planBody.message_hash, expectedHash);
    assert.equal(planBody.chat_id, 'chat-director');
    assert.equal(planBody.message_id, 7);
    assert.ok(planBody.known_speakers.includes('林夏'));
    assert.deepEqual(calls.map(c => c.method), ['POST']);
}

// 酒馆和自动补跑共用后端编号校验。禁止客户端自行提交整份 LLM 剧本。
for (const mode of ['sillytavern', 'auto']) {
    const trace = [];
    const response = { source: 'ai_director', segments: [{ id: 's1', text: sampleRaw, speaker: '林夏', emotion: 'whisper' }] };
    const llm = JSON.stringify({ assignments: [{ id: 's1', speaker: '林夏', text: '不得改写' }] });
    let put;
    globalThis.fetch = async (url, init) => {
        trace.push(init.method);
        if (init.method === 'GET') return new Response(null, { status: 404 });
        const body = JSON.parse(init.body);
        if (init.method === 'PUT') {
            put = body;
            return Response.json(body);
        }
        if (url.endsWith('/segment')) return Response.json({
            prompt_payload: { system_prompt: 'SYSTEM', user_prompt: 'PROMPT' },
        });
        assert.ok(url.endsWith('/plan'));
        assert.equal(body.message_hash, expectedHash);
        if (body.llm_output === undefined) return Response.json({ ...response, fallback: true, warning: '未配置可用 LLM' });
        assert.equal(body.llm_output, llm);
        return Response.json(response);
    };
    let generateRawArgs;
    const context = { generateRaw: async args => { generateRawArgs = args; return llm; } };
    const script = await planMessageScript(sampleSnapshot, { llmSource: mode, context });
    assert.equal(script.llmSourceUsed, 'sillytavern');
    assert.equal(script.segments[0].text, sampleRaw);
    assert.equal(generateRawArgs.systemPrompt, 'SYSTEM');
    assert.equal(generateRawArgs.prompt, 'PROMPT');
    assert.deepEqual(trace, mode === 'auto' ? ['POST','POST','POST'] : ['GET','POST','POST']);
    const legacy = await planMessageScript(sampleSnapshot, { llmSource: mode, context: {
        generateRaw: async arg => { if (typeof arg !== 'string') throw new TypeError(); return llm; }
    } });
    assert.equal(legacy.source, 'ai_director');
    let calls = 0;
    const failed = await planMessageScript(sampleSnapshot, { llmSource: mode, context: {
        generateRaw: async () => { calls++; throw new TypeError('Failed to fetch'); },
    } });
    assert.ok(failed.fallback);
    assert.equal(calls, 1, 'do not submit a second generation after a network error');
    const empty = await planMessageScript('<think>隐藏内容</think>', { llmSource: mode, context: {
        generateRaw: async () => { calls++; return llm; },
    } });
    assert.equal(empty.segments.length, 0);
    assert.equal(calls, 1);
    const saved = await saveEditedScript(expectedHash, script);
    assert.equal(saved.source, 'user_edited');
    assert.equal(put.segments[0].text, sampleRaw);
}
assert.notEqual(await computeMessageHash(sampleRaw, { ...sampleSnapshot, swipe: 1 }), expectedHash);
assert.notEqual(await computeMessageHash(sampleRaw, { ...sampleSnapshot, chatId: 'other' }), expectedHash);

// 3e. 后端离线兜底：不崩溃且返回可用分段
{
    globalThis.fetch = async () => { throw new Error('ECONNREFUSED'); };
    const offlineScript = await planMessageScript(sampleSnapshot, {
        llmSource: 'auto',
        context: { chatId: 'chat-director' },
    });
    assert.equal(offlineScript.fallback, true);
    assert.ok(offlineScript.segments.length >= 2);
    assert.equal(offlineScript.segments.some(s => s.type === 'dialogue' && s.text === '别出声，先别开门。'), true);
}

// ==================== 4. auditionSingleSegment 单句局部重配（不触碰其他句） ====================
const providerCalls = [];
let synthSeq = 0;
ProviderManager.registerProvider('mockdir', () => ({
    name: 'MockDirProvider',
    validateModel: () => true,
    async checkCache() { return { cached: false }; },
    async generateAudio(task) {
        synthSeq++;
        providerCalls.push({
            charName: task.charName,
            text: task.text,
            emotion: task.emotion,
            forceRegenerate: task.forceRegenerate,
        });
        return {
            audioUrl: `/audio/dir_${synthSeq}.wav`,
            filename: `dir_${synthSeq}.wav`,
        };
    },
}));

window.TTS_Scheduler = TTS_Scheduler;

const seg1 = { id: 's1', speaker: '旁白', text: '第一句旁白内容。', emotion: 'default' };
const seg2 = { id: 's2', speaker: '林夏', text: '第二句需要单句重配。', emotion: 'whisper' };

// 先把两句都生成进入一级缓存
const ac = new AbortController();
const init1 = await TTS_Scheduler.requestAudio({ charName: seg1.speaker, text: seg1.text, emotion: seg1.emotion }, ac.signal);
const init2 = await TTS_Scheduler.requestAudio({ charName: seg2.speaker, text: seg2.text, emotion: seg2.emotion }, ac.signal);
assert.equal(providerCalls.length, 2);
assert.equal(window.TTS_State.CACHE.audioMemory[init1.key], '/audio/dir_1.wav');
assert.equal(window.TTS_State.CACHE.audioMemory[init2.key], '/audio/dir_2.wav');

// 仅对 seg2 执行单句重配试听
providerCalls.length = 0;
const auditionRes = await auditionSingleSegment(seg2, ac.signal);
assert.equal(providerCalls.length, 1, 'auditionSingleSegment must regenerate ONLY the target segment');
assert.equal(providerCalls[0].charName, '林夏');
assert.equal(providerCalls[0].text, seg2.text);
assert.equal(providerCalls[0].emotion, 'whisper');
assert.equal(providerCalls[0].forceRegenerate, true);
assert.equal(auditionRes.audioUrl, '/audio/dir_3.wav');

// 验证 seg1 缓存完全未被触碰，再次请求 seg1 零网络/零重生成
const check1 = await TTS_Scheduler.requestAudio({ charName: seg1.speaker, text: seg1.text, emotion: seg1.emotion }, ac.signal);
assert.equal(check1.audioUrl, '/audio/dir_1.wav');
assert.equal(providerCalls.length, 1, 'other segments must remain untouched in cache');

// ==================== 5. 普通无 <tts-body> 消息调用 TTS_Reading.previewFulltext() ====================
notifications.length = 0;
saveDirectorSettings({ enabled: true, llmSource: 'backend' });

const plainMessage = '窗外的雪下得很大。林夏转身说道：“你终于来了。”';
const plainHash = crypto.createHash('sha256').update(plainMessage, 'utf8').digest('hex');
const echoSayMessage = '<echo-say speaker="林夏" emotion="happy">这是 Echo 协议对白。</echo-say>';
const mockChat = [
    { is_user: false, is_system: false, mes: plainMessage, swipe_id: 0 },
    { is_user: false, is_system: false, mes: echoSayMessage, swipe_id: 0 },
];

const playedSegments = [];
window.SillyTavern = {
    getContext: () => ({
        chatId: 'chat-plain-test',
        characterId: 0,
        groupId: null,
        name2: '林夏',
        chat: mockChat,
        extensionSettings: {},
    }),
};
window.TTS_Events = {
    async playAudio(key, audioUrl) {
        playedSegments.push({ key, audioUrl });
        return true;
    },
    stopAudio() {},
    pauseAudio() {},
    resumeAudio() {},
};

let directorPlanHits = 0;
globalThis.fetch = async (url, init = {}) => {
    const method = init.method || 'GET';
    if (url.includes('/api/fulltext-audio/') && url.endsWith('/status')) {
        return Response.json({ exists: false });
    }
    if (url.endsWith('/batch-status')) {
        return Response.json({ exists: {} });
    }
    if (method === 'GET' && url.includes('/api/v1/director/scripts/')) {
        return new Response(null, { status: 404 });
    }
    if (method === 'POST' && url.endsWith('/api/v1/director/plan')) {
        directorPlanHits++;
        return Response.json({
            version: '1.0',
            script_id: plainHash,
            source: 'ai_director',
            chat_id: 'chat-plain-test',
            message_id: 0,
            narrator: '旁白',
            scene: { bgm: null, ambience: null, mood: 'calm' },
            segments: [
                { id: 's1', index: 0, type: 'narration', speaker: '旁白', text: '窗外的雪下得很大。林夏转身说道：', emotion: 'default' },
                { id: 's2', index: 1, type: 'dialogue', speaker: '林夏', text: '你终于来了。', emotion: 'happy' },
            ],
            cached: false,
            fallback: false,
            warning: null,
        });
    }
    throw new Error(`unexpected fetch in previewFulltext test: ${method} ${url}`);
};

// 5a. 普通无 <tts-body> 消息不再报缺标记错，自动走 AI 导演流程并可播放
const drawerRes = await TTS_Reading.previewFulltext(0, false);
assert.ok(drawerRes && drawerRes.script, 'previewFulltext must return director script for plain message');
assert.equal(directorPlanHits, 1);
assert.equal(drawerRes.script.source, 'ai_director');
assert.equal(drawerRes.script.segments.length, 2);
assert.equal(drawerRes.script.segments[1].speaker, '林夏');
assert.equal(notifications.length, 0, 'must NOT notify missing <tts-body> marker error');

// 验证通过返回句柄直接播放该导演剧本
playedSegments.length = 0;
const playRes = await drawerRes.play();
assert.equal(playRes.completed, true);
assert.equal(playedSegments.length, 2);

// 验证 autoplay: true 可直接走 playAudioScript 立即播放
playedSegments.length = 0;
const autoPlayRes = await TTS_Reading.previewFulltext(0, false, { autoplay: true });
assert.equal(autoPlayRes.completed, true);
assert.equal(playedSegments.length, 2);

// 5b. 无 <tts-body> 但有 <echo-say> 消息优先走 Echo Protocol，不额外调后端 /plan
const prevPlanHits = directorPlanHits;
const echoRes = await TTS_Reading.previewFulltext(1, false);
assert.ok(echoRes && echoRes.script);
assert.equal(echoRes.script.source, 'protocol');
assert.equal(echoRes.script.segments[0].speaker, '林夏');
assert.equal(echoRes.script.segments[0].text, '这是 Echo 协议对白。');
assert.equal(directorPlanHits, prevPlanHits, 'Echo Protocol message should not hit backend /plan');

// 5c. 关闭导演后仍可用规则旁白，无需发起模型请求
notifications.length = 0;
saveDirectorSettings({ enabled: false });
const disabledRes = await TTS_Reading.previewFulltext(0, false);
assert.equal(disabledRes.script.source, 'rule');
assert.ok(disabledRes.script.segments.length);
assert.equal(directorPlanHits, prevPlanHits);
assert.equal(notifications.length, 0);

console.log('Director frontend client, scoped cache, 4 planning modes, single-segment audition, and tagless previewFulltext tests passed.');
