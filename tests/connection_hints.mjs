import assert from 'node:assert/strict';
import { BackendError, TTS_API } from '../frontend/js/api.js';

globalThis.window = { location: { protocol: 'https:' } };
const remote = 'http://100.64.0.1:3000';
const offline = async () => { throw new TypeError('Failed to fetch'); };
async function check(url, fetch, expected) {
    TTS_API.baseUrl = url;
    globalThis.fetch = fetch;
    await assert.rejects(TTS_API.getData(), err =>
        err instanceof BackendError && expected.test(err.message));
}

await check(remote, offline, /可能拦截.*HTTPS 反代/);
await check('http://127.0.0.1:3000', offline, /浏览器所在设备/);
await check('https://tts.example.org', offline, /跨域/);
for (const [status, hint] of [[401, /401.*Token/], [403, /403.*Token/], [404, /404.*路径/], [502, /502.*日志/]]) {
    await check(remote, async () => new Response(null, { status }), hint);
}
for (const body of ['<html>Login</html>', '{}']) {
    await check(remote, async () => new Response(body), /数据格式/);
}
await check(remote, async (_, { signal }) => new Promise((_, reject) =>
    signal.addEventListener('abort', () => reject(signal.reason))), /超时.*3 秒/);
window.location.protocol = 'http:';
await check(remote, offline, /组网/);
const valid = { models: {}, mappings: {} };
globalThis.fetch = async () => Response.json(valid);
assert.deepEqual(await TTS_API.getData(), valid);
console.log('Connection hints passed');
