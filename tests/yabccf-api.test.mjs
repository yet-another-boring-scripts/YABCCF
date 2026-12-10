// YABCCF API: ck_ keys from Settings, custom models on /v1/messages and /v1/chat/completions, upstream keys kept on the server.
//   node --test tests/yabccf-api.test.mjs   (CLOUDCLI_APP=<path to @cloudcli-ai/cloudcli> if not the global install)
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { copyFile, cp, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const APP = process.env.CLOUDCLI_APP || path.join(execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim(), '@cloudcli-ai', 'cloudcli');
const here = path.dirname(fileURLToPath(import.meta.url));
const overlay = path.join(here, '..', 'overlay', 'dist-server', 'server', 'modules');
const root = await mkdtemp(path.join(os.tmpdir(), 'yabccf-api-'));
process.env.DATABASE_PATH = path.join(root, 'test.db');
// A copy of the app's server with this repo's overlay on top, using the app's node_modules.
await cp(path.join(APP, 'dist-server', 'server'), path.join(root, 'server'), { recursive: true });
await cp(path.join(overlay, 'database'), path.join(root, 'server', 'modules', 'database'), { recursive: true });
await mkdir(path.join(root, 'server', 'modules', 'yabccf-api'), { recursive: true });
await copyFile(path.join(overlay, 'yabccf-api', 'yabccf-api.routes.js'), path.join(root, 'server', 'modules', 'yabccf-api', 'yabccf-api.routes.js'));
await copyFile(path.join(overlay, 'yabccf-api', 'gateway-plugins.js'), path.join(root, 'server', 'modules', 'yabccf-api', 'gateway-plugins.js'));
await copyFile(path.join(overlay, 'yabccf-api', 'chat-responses.js'), path.join(root, 'server', 'modules', 'yabccf-api', 'chat-responses.js'));
await copyFile(path.join(overlay, 'providers', 'services', 'key-list.js'), path.join(root, 'server', 'modules', 'providers', 'services', 'key-list.js'));
await cp(path.join(overlay, 'production'), path.join(root, 'server', 'modules', 'production'), { recursive: true });
await symlink(path.join(APP, 'node_modules'), path.join(root, 'node_modules'));

const db = await import(pathToFileURL(path.join(root, 'server', 'modules', 'database', 'index.js')).href);
process.env.YABCCF_ERROR_LOG = path.join(root, 'gateway-errors.jsonl');
process.env.YABCCF_PEEK_WAIT_MS = '300'; process.env.YABCCF_THINK_WAIT_MS = '2500'; process.env.YABCCF_RETRY_NAP_MS = '5';
const { default: router } = await import(pathToFileURL(path.join(root, 'server', 'modules', 'yabccf-api', 'yabccf-api.routes.js')).href);
const express = (await import(pathToFileURL(path.join(APP, 'node_modules', 'express', 'index.js')).href)).default;

await db.initializeDatabase();
const user = db.userDb.createUser('tester', 'hash');
const key = db.apiKeysDb.createApiKey(user.id, 'test').apiKey;

// Fake upstream: records what it receives and answers like an Anthropic / OpenAI endpoint.
const seen = [];
const upstream = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
        const body = raw ? JSON.parse(raw) : {};
        seen.push({ url: req.url, headers: req.headers, body });
        if (body.model === 'rate-limited') {
            res.writeHead(429, { 'content-type': 'application/json' });
            return res.end('{"error":"slow down"}');
        }
        if (body.stream) {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.write('event: message_start\ndata: {}\n\n');
            return res.end('event: message_stop\ndata: {}\n\n');
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'msg_1', model: body.model }));
    });
});
await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
const upstreamBase = `http://127.0.0.1:${upstream.address().port}`;

db.providerModelsDb.createCustomProviderModel('claude', { id: 'claude-mine', model: 'Mine', config: { baseUrl: upstreamBase, apiKey: 'UPSTREAM-SECRET', authType: 'api_key' } });
db.providerModelsDb.createCustomProviderModel('claude', { id: 'claude-renamed', model: 'Renamed', config: { baseUrl: `${upstreamBase}/v1`, apiKey: 'TOKEN-SECRET', authType: 'auth_token', upstreamId: 'real-model' } });
db.providerModelsDb.createCustomProviderModel('claude', { id: 'claude-no-key', model: 'No key', config: { baseUrl: upstreamBase } });
db.providerModelsDb.createCustomProviderModel('claude', { id: 'rate-limited', model: 'Limited', config: { baseUrl: upstreamBase, apiKey: 'UPSTREAM-SECRET', authType: 'api_key' } });
db.providerModelsDb.createCustomProviderModel('codex', { id: 'gpt-mine', model: 'GPT mine', config: { baseUrl: `${upstreamBase}/v1`, apiKey: 'OPENAI-SECRET' } });
db.providerModelsDb.createCustomProviderModel('codex', { id: 'gpt-sol#2', model: 'gpt-sol', config: { baseUrl: `${upstreamBase}/v1`, apiKey: 'SOL-KEY-2', upstreamId: 'gpt-sol-real' } });
db.providerModelsDb.createCustomProviderModel('codex', { id: 'gpt-sol#3', model: 'gpt-sol', config: { baseUrl: `${upstreamBase}/v1`, apiKey: 'SOL-KEY-3', upstreamId: 'gpt-sol-real' } });

const app = express();
app.use('/v1', router);
const api = http.createServer(app);
await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${api.address().port}`;
test.after(async () => {
    api.closeAllConnections();
    upstream.closeAllConnections();
    api.close();
    upstream.close();
    await rm(root, { recursive: true, force: true });
});

const call = (route, { apiKey, body, headers = {} } = {}) => fetch(base + route, {
    method: body ? 'POST' : 'GET',
    headers: {
        ...(apiKey ? { 'x-api-key': apiKey } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
});

test('requests need a ck_ key from Settings, in x-api-key or as a Bearer token', async () => {
    assert.equal((await call('/v1/models')).status, 401);
    assert.equal((await call('/v1/models', { apiKey: 'sk-other' })).status, 401);
    assert.equal((await call('/v1/models', { apiKey: 'ck_wrong' })).status, 401);
    assert.match((await (await call('/v1/models', { apiKey: 'ck_wrong' })).json()).error.message, /newkey/);
    assert.match((await (await call('/v1/models', { apiKey: 'sk-other' })).json()).error.message, /start with "ck_"/);
    assert.equal((await call('/v1/models', { apiKey: key })).status, 200);
    assert.equal((await call('/v1/models', { headers: { authorization: `Bearer ${key}` } })).status, 200);
});

test('the model list holds only custom models with an endpoint and a key', async () => {
    const ids = (await (await call('/v1/models', { apiKey: key })).json()).data.map((model) => model.id).sort();
    assert.deepEqual(ids, ['claude-mine', 'claude-renamed', 'gpt-mine', 'gpt-sol', 'rate-limited']);
});

test('a Claude request goes to its endpoint with the stored key, never the client key', async () => {
    seen.length = 0;
    const res = await call('/v1/messages', { apiKey: key, body: { model: 'claude-mine', max_tokens: 5, messages: [] }, headers: { 'anthropic-version': '2023-06-01' } });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { id: 'msg_1', model: 'claude-mine' });
    const [sent] = seen;
    assert.equal(sent.url, '/v1/messages');
    assert.equal(sent.headers['x-api-key'], 'UPSTREAM-SECRET');
    assert.equal(sent.headers.authorization, undefined);
    assert.ok(!JSON.stringify(sent.headers).includes(key));
});

test('the upstream model name and the Bearer key come from the model settings', async () => {
    seen.length = 0;
    await call('/v1/messages', { apiKey: key, body: { model: 'claude-renamed', max_tokens: 5, messages: [] } });
    const [sent] = seen;
    assert.equal(sent.url, '/v1/messages');
    assert.equal(sent.headers.authorization, 'Bearer TOKEN-SECRET');
    assert.equal(sent.body.model, 'real-model');
});

test('a streamed answer is passed through as it arrives', async () => {
    const res = await call('/v1/messages', { apiKey: key, body: { model: 'claude-mine', stream: true, max_tokens: 5, messages: [] } });
    assert.equal(res.headers.get('content-type'), 'text/event-stream');
    const text = await res.text();
    assert.match(text, /event: message_start/);
    assert.match(text, /event: message_stop/);
});

test('an OpenAI-compatible model answers /v1/chat/completions with its own Bearer key', async () => {
    seen.length = 0;
    const res = await call('/v1/chat/completions', { apiKey: key, body: { model: 'gpt-mine', messages: [] } });
    assert.equal(res.status, 200);
    const [sent] = seen;
    assert.equal(sent.url, '/v1/chat/completions');
    assert.equal(sent.headers.authorization, 'Bearer OPENAI-SECRET');
});

test('a base URL that already ends in a version (z.ai /api/paas/v4) gets no extra /v1', async () => {
    seen.length = 0;
    const record = db.providerModelsDb.createCustomProviderModel('codex', { id: 'glm-v4', model: 'glm-v4', config: { baseUrl: `${upstreamBase}/api/paas/v4`, apiKey: 'Z-KEY' } });
    const res = await call('/v1/chat/completions', { apiKey: key, body: { model: 'glm-v4', messages: [] } });
    assert.equal(res.status, 200);
    assert.equal(seen[0].url, '/api/paas/v4/chat/completions');
    db.providerModelsDb.deleteCustomProviderModel('codex', record.recordId);
});

test('a "#N" model is listed and used without the suffix; the exact id still works', async () => {
    seen.length = 0;
    const byName = await call('/v1/chat/completions', { apiKey: key, body: { model: 'gpt-sol', messages: [] } });
    const byId = await call('/v1/chat/completions', { apiKey: key, body: { model: 'gpt-sol#3', messages: [] } });
    assert.deepEqual([byName.status, byId.status], [200, 200]);
    assert.deepEqual(seen.map((request) => [request.body.model, request.headers.authorization]), [['gpt-sol-real', 'Bearer SOL-KEY-2'], ['gpt-sol-real', 'Bearer SOL-KEY-3']]);
    assert.equal((await call('/v1/chat/completions', { apiKey: key, body: { model: 'gpt-sol#9', messages: [] } })).status, 404);
});

test('a model is reachable only on the protocol of its provider, and only with a key set', async () => {
    assert.equal((await call('/v1/messages', { apiKey: key, body: { model: 'gpt-mine' } })).status, 404);
    assert.equal((await call('/v1/chat/completions', { apiKey: key, body: { model: 'claude-mine' } })).status, 404);
    assert.equal((await call('/v1/messages', { apiKey: key, body: { model: 'claude-no-key' } })).status, 404);
});

test('an upstream error reaches the client with its status and body', async () => {
    const res = await call('/v1/messages', { apiKey: key, body: { model: 'rate-limited', max_tokens: 5, messages: [] } });
    assert.equal(res.status, 429);
    assert.equal(await res.text(), '{"error":"slow down"}');
});

test('a group with an except-host item never reaches the records of that host', async () => {
    const production = await import(pathToFileURL(path.join(root, 'server', 'modules', 'production', 'production.db.js')).href);
    const port = upstream.address().port;
    db.providerModelsDb.createCustomProviderModel('codex', { id: 'gpt-partner#1', model: 'gpt-partner', config: { baseUrl: `${upstreamBase}/v1`, apiKey: 'P-BLOCKED' } });
    db.providerModelsDb.createCustomProviderModel('codex', { id: 'gpt-partner#2', model: 'gpt-partner', config: { baseUrl: `http://localhost:${port}/v1`, apiKey: 'P-LOCALHOST' } });
    const group = production.saveGroup(null, { name: 'Partner', items: [{ provider: 'codex', modelId: '*' }, { provider: 'except-host', modelId: '127.0.0.1' }], limits: { useBalance: false } });
    const partner = production.createUser({ username: 'partner', passwordHash: 'x', role: 'api', groupId: group.id });
    const partnerKey = db.apiKeysDb.createApiKey(partner.id, 'partner').apiKey;
    production.setProductionMode(true);
    try {
        seen.length = 0;
        for (let i = 0; i < 3; i += 1) assert.equal((await call('/v1/chat/completions', { apiKey: partnerKey, body: { model: 'gpt-partner', messages: [] } })).status, 200);
        assert.deepEqual(seen.map((request) => request.headers.authorization), Array(3).fill('Bearer P-LOCALHOST'));
        assert.equal((await call('/v1/chat/completions', { apiKey: partnerKey, body: { model: 'gpt-partner#1', messages: [] } })).status, 404);
        const listed = (await (await call('/v1/models', { apiKey: partnerKey })).json()).data.map((model) => model.id);
        assert.ok(listed.includes('gpt-partner'));
        seen.length = 0;
        assert.equal((await call('/v1/chat/completions', { apiKey: key, body: { model: 'gpt-partner#1', messages: [] } })).status, 200); // the admin still reaches it
        assert.equal(seen[0].headers.authorization, 'Bearer P-BLOCKED');
    }
    finally { production.setProductionMode(false); }
});

test('anti-abuse: a key used from more than 3 addresses in a day is frozen until the owner unfreezes it', async () => {
    const production = await import(pathToFileURL(path.join(root, 'server', 'modules', 'production', 'production.db.js')).href);
    const group = production.saveGroup(null, { name: 'Abuse', items: [{ provider: 'codex', modelId: '*' }], limits: { useBalance: false } });
    const user = production.createUser({ username: 'sharer', passwordHash: 'x', role: 'user', groupId: group.id });
    const sharedKey = db.apiKeysDb.createApiKey(user.id, 'shared').apiKey;
    const from = (ip) => call('/v1/models', { apiKey: sharedKey, headers: { 'x-forwarded-for': `6.6.6.6, ${ip}` } }); // only the last entry counts
    production.setProductionMode(true);
    try {
        for (const ip of ['1.1.1.1', '2.2.2.2', '3.3.3.3', '1.1.1.1']) assert.equal((await from(ip)).status, 200, ip);
        assert.equal((await from('4.4.4.4')).status, 403);
        assert.equal((await from('1.1.1.1')).status, 403); // frozen: even a known address is refused
        assert.deepEqual(production.listFrozen().map((row) => [row.userId, row.ips.length]), [[user.id, 4]]);
        production.unfreeze(user.id);
        assert.equal((await from('4.4.4.4')).status, 200);
        production.unfreeze(user.id);
        assert.equal((await from('2001:db8:1:2:aaaa::1')).status, 200); // one IPv6 network counts once
        assert.equal((await from('2001:db8:1:2:bbbb::2')).status, 200);
        assert.equal(production.isFrozen(user.id), false);
    }
    finally { production.setProductionMode(false); production.unfreeze(user.id); }
});

test('an upstream that only takes /responses still serves chat/completions clients, streamed or not, with tools', async () => {
    const got = [];
    const only = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (chunk) => { raw += chunk; });
        req.on('end', () => {
            const body = JSON.parse(raw);
            got.push([req.url, body]);
            if (req.url !== '/v1/responses') { res.writeHead(400, { 'content-type': 'application/json' }); return res.end('{"error":{"code":"chat_completions_disabled","message":"use /v1/responses"}}'); }
            if (body.stream) {
                res.writeHead(200, { 'content-type': 'text/event-stream' });
                const send = (event) => res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
                send({ type: 'response.created', response: { id: 'resp_1' } });
                send({ type: 'response.output_text.delta', delta: 'Hel' });
                send({ type: 'response.output_text.delta', delta: 'lo' });
                send({ type: 'response.output_item.added', item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup' } });
                send({ type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '{"q":' });
                send({ type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '1}' });
                send({ type: 'response.completed', response: { id: 'resp_1', usage: { input_tokens: 5, output_tokens: 7, total_tokens: 12 } } });
                return res.end();
            }
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ id: 'resp_2', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Hi there' }] }], usage: { input_tokens: 3, output_tokens: 2 } }));
        });
    });
    await new Promise((resolve) => only.listen(0, '127.0.0.1', resolve));
    const record = db.providerModelsDb.createCustomProviderModel('codex', { id: 'resp-only', model: 'resp-only', config: { baseUrl: `http://127.0.0.1:${only.address().port}/v1`, apiKey: 'R-KEY' } });
    const messages = [{ role: 'system', content: 'be brief' }, { role: 'user', content: [{ type: 'text', text: 'hi' }] }, { role: 'assistant', content: null, tool_calls: [{ id: 'c0', type: 'function', function: { name: 'lookup', arguments: '{}' } }] }, { role: 'tool', tool_call_id: 'c0', content: 'done' }];
    try {
        const plain = await (await call('/v1/chat/completions', { apiKey: key, body: { model: 'resp-only', messages, max_tokens: 50, tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }] } })).json();
        assert.deepEqual([plain.object, plain.choices[0].message.content, plain.choices[0].finish_reason, plain.usage.total_tokens], ['chat.completion', 'Hi there', 'stop', 5]);
        const [, sent] = got.at(-1);
        assert.deepEqual([sent.instructions, sent.max_output_tokens, sent.input.map((item) => item.type ?? item.role), sent.tools[0].name], ['be brief', 50, ['user', 'function_call', 'function_call_output'], 'lookup']);
        assert.deepEqual(got.map(([url]) => url), ['/v1/chat/completions', '/v1/responses']); // refused once, then remembered
        const stream = await (await call('/v1/chat/completions', { apiKey: key, body: { model: 'resp-only', messages, stream: true, stream_options: { include_usage: true } } })).text();
        assert.deepEqual(got.map(([url]) => url), ['/v1/chat/completions', '/v1/responses', '/v1/responses']);
        const chunks = stream.split('\n\n').filter((line) => line.startsWith('data: ') && !line.includes('[DONE]')).map((line) => JSON.parse(line.slice(6)));
        assert.equal(chunks.map((chunk) => chunk.choices[0]?.delta?.content ?? '').join(''), 'Hello');
        const call0 = chunks.flatMap((chunk) => chunk.choices[0]?.delta?.tool_calls ?? []);
        assert.deepEqual([call0[0].id, call0[0].function.name, call0.map((part) => part.function.arguments).join('')], ['call_1', 'lookup', '{"q":1}']);
        assert.equal(chunks.find((chunk) => chunk.choices[0]?.finish_reason)?.choices[0].finish_reason, 'tool_calls');
        assert.equal(chunks.at(-1).usage.total_tokens, 12);
        assert.ok(stream.trim().endsWith('data: [DONE]'));
    }
    finally { only.close(); db.providerModelsDb.deleteCustomProviderModel('codex', record.recordId, ''); }
});

// ---- bring your key: bot-managed private records (production/byok.js) ------------------------------------------------
const byok = await import(pathToFileURL(path.join(root, 'server', 'modules', 'production', 'byok.js')).href);

test('byok: an endpoint must be https, carry no login and not point into a private network', async () => {
    for (const bad of ['http://example.com/v1', 'https://127.0.0.1/v1', 'https://10.1.2.3/v1', 'https://[::1]/v1', 'https://[::ffff:127.0.0.1]/v1', 'https://localhost/v1', 'https://user:pw@1.1.1.1/v1', 'nonsense']) {
        await assert.rejects(byok.checkEndpoint(bad), (error) => error.code === 'BAD_ENDPOINT', bad);
    }
    assert.equal((await byok.checkEndpoint('https://1.1.1.1/v1')).hostname, '1.1.1.1');
});

test('authenticity check: the probe can carry a system prompt and a long answer; a quarantined record is out of reach for everyone', async () => {
    const asked = [];
    const fake = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (chunk) => { raw += chunk; });
        req.on('end', () => {
            asked.push(JSON.parse(raw));
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ choices: [{ message: { content: '7, '.repeat(1000) } }], content: [{ text: 'claude says 7' }] }));
        });
    });
    await new Promise((resolve) => fake.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${fake.address().port}`;
    const production = await import(pathToFileURL(path.join(root, 'server', 'modules', 'production', 'production.db.js')).href);
    try {
        const long = await byok.probe({ provider: 'codex', baseUrl, apiKey: 'K-AUTH', upstreamId: 'm' }, 'give numbers', { system: 'be random', maxTokens: 4096, keep: 20_000 });
        assert.equal(long.text.length, 3000);
        assert.deepEqual([asked[0].max_tokens, asked[0].messages.map((m) => m.role)], [4096, ['system', 'user']]);
        await byok.probe({ provider: 'claude', baseUrl, apiKey: 'K-AUTH', upstreamId: 'm' }, 'hi', { system: 'be random' });
        assert.deepEqual([asked[1].system, asked[1].messages.map((m) => m.role)], ['be random', ['user']]);
    }
    finally { fake.close(); }

    const record = db.providerModelsDb.createCustomProviderModel('codex', { id: 'gpt-auth#1', model: 'gpt-auth', config: { baseUrl: `${upstreamBase}/v1`, apiKey: 'Q-KEY' } });
    const star = production.saveGroup(null, { name: 'Star', items: [{ provider: 'codex', modelId: '*' }], limits: { useBalance: false } });
    const user = production.createUser({ username: 'star-user', passwordHash: 'x', role: 'user', groupId: star.id });
    const starKey = db.apiKeysDb.createApiKey(user.id, 'k').apiKey;
    production.setProductionMode(true);
    try {
        const listed = async () => (await (await call('/v1/models', { apiKey: starKey })).json()).data.map((model) => model.id);
        assert.ok((await listed()).includes('gpt-auth'));
        const parked = byok.setQuarantine(record, true);
        assert.equal(parked.modelId, 'quarantine:gpt-auth#1');
        assert.equal((await listed()).some((id) => id.includes('gpt-auth')), false);
        for (const apiKey of [starKey, key]) assert.equal((await call('/v1/chat/completions', { apiKey, body: { model: 'quarantine:gpt-auth#1', messages: [] } })).status, 404);
        assert.equal(byok.setQuarantine(parked, false).modelId, 'gpt-auth#1');
        assert.ok((await listed()).includes('gpt-auth'));
    }
    finally { production.setProductionMode(false); db.providerModelsDb.deleteCustomProviderModel('codex', record.recordId, ''); }
});

test('byok: the probe tells a working key from a refused one and never returns the upstream error text', async () => {
    const fake = http.createServer((req, res) => {
        res.writeHead(req.headers.authorization === 'Bearer GOOD-KEY' ? 200 : 401, { 'content-type': 'application/json' });
        res.end(req.headers.authorization === 'Bearer GOOD-KEY' ? '{"choices":[{"message":{"content":"ok"}}]}' : '{"error":"bad key SECRET-ECHO"}');
    });
    await new Promise((resolve) => fake.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${fake.address().port}`;
    try {
        assert.deepEqual(await byok.probe({ provider: 'codex', baseUrl, apiKey: 'GOOD-KEY', upstreamId: 'm' }), { ok: true, status: 200, text: 'ok' });
        const bad = await byok.probe({ provider: 'codex', baseUrl, apiKey: 'BAD-KEY', upstreamId: 'm' });
        assert.deepEqual(bad, { ok: false, status: 401, text: '' });
        assert.equal((await byok.probe({ provider: 'codex', baseUrl: 'http://127.0.0.1:1', apiKey: 'x', upstreamId: 'm' })).ok, false);
    }
    finally { fake.closeAllConnections(); fake.close(); }
});

test('a record that refused what another record answered is skipped by the next requests (time to first token)', async () => {
    const hits = { dead: 0, live: 0 };
    const make = (name, status) => http.createServer((req, res) => { req.resume(); req.on('end', () => { hits[name] += 1; res.writeHead(status, { 'content-type': 'application/json' }); res.end(status === 200 ? '{"choices":[{"message":{"content":"ok"}}]}' : '{"error":{"message":"model unavailable"}}'); }); });
    const dead = make('dead', 400), live = make('live', 200);
    await Promise.all([dead, live].map((server) => new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))));
    const rec = (id, server) => db.providerModelsDb.createCustomProviderModel('codex', { id, model: 'skip-model', config: { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'S-KEY' } });
    const a = rec('skip-model#1', dead), b = rec('skip-model#2', live);
    try {
        for (let i = 0; i < 3; i += 1) assert.equal((await call('/v1/chat/completions', { apiKey: key, body: { model: 'skip-model', messages: [{ role: 'user', content: 'hi' }] } })).status, 200);
        assert.deepEqual(hits, { dead: 1, live: 3 });
    }
    finally { dead.close(); live.close(); db.providerModelsDb.deleteCustomProviderModel('codex', a.recordId, ''); db.providerModelsDb.deleteCustomProviderModel('codex', b.recordId, ''); }
});

test('an error inside a 200 answer never reaches a user: before any content the next record answers, later it is replaced by the plain message', async () => {
    const SECRET = 'gateway_concurrency_limit: account ACC-77 over limit';
    const sse = (res, events) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); for (const event of events) res.write(`data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`); res.end(); };
    const role = { choices: [{ delta: { role: 'assistant', content: '' } }] }, hello = { choices: [{ delta: { content: 'Hello' } }] };
    const make = (events) => http.createServer((req, res) => { req.resume(); req.on('end', () => sse(res, events)); });
    const failing = make([role, { type: 'error', code: 'x', message: SECRET }]), good = make([role, hello, '[DONE]']), late = make([hello, { error: { message: SECRET, code: 'x' } }]), quiet = make([role]);
    await Promise.all([failing, good, late, quiet].map((server) => new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))));
    const rec = (id, model, server) => db.providerModelsDb.createCustomProviderModel('codex', { id, model, config: { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'E-KEY' } });
    const production = await import(pathToFileURL(path.join(root, 'server', 'modules', 'production', 'production.db.js')).href);
    const group = production.saveGroup(null, { name: 'Errs', items: [{ provider: 'codex', modelId: '*' }], limits: { useBalance: false } });
    const userKey = db.apiKeysDb.createApiKey(production.createUser({ username: 'err-user', passwordHash: 'x', role: 'user', groupId: group.id }).id, 'k').apiKey;
    production.setProductionMode(true);
    const made = [rec('err-model#1', 'err-model', failing), rec('err-model#2', 'err-model', good), rec('late-model#1', 'late-model', late), rec('quiet-model#1', 'quiet-model', quiet), rec('quiet-model#2', 'quiet-model', good)];
    const ask = async (model) => (await call('/v1/chat/completions', { apiKey: userKey, body: { model, stream: true, messages: [{ role: 'user', content: 'hi' }] } })).text();
    try {
        const retried = await ask('err-model');
        assert.match(retried, /Hello/);
        assert.doesNotMatch(retried, /gateway_concurrency|ACC-77/);
        assert.match(await ask('quiet-model'), /Hello/); // a stream that ends after its preamble, with no content, is a dropped one: the next record answers
        const hidden = await ask('late-model');
        assert.match(hidden, /Hello/);
        assert.doesNotMatch(hidden, /gateway_concurrency|ACC-77/);
        assert.match(hidden, /Ошибка на стороне провайдера/);
        const logged = readFileSync(process.env.YABCCF_ERROR_LOG, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
        assert.ok(logged.some((entry) => entry.kind === 'stream-failed-before-content' && entry.record === 'err-model#1'));
        assert.ok(logged.some((entry) => entry.kind === 'stream-error-event' && /ACC-77/.test(entry.message) && entry.user !== 'admin'));
        assert.ok(!JSON.stringify(logged).includes(userKey));
    }
    finally { production.setProductionMode(false); [failing, good, late, quiet].forEach((server) => server.close()); made.forEach((record) => db.providerModelsDb.deleteCustomProviderModel('codex', record.recordId, '')); }
});

test('a group that holds the plain name reaches the records "name#1" and "name#2"', async () => {
    const up = http.createServer((req, res) => { req.resume(); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ id: 'x', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'Hello' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })); });
    await new Promise((resolve) => up.listen(0, '127.0.0.1', resolve));
    const production = await import(pathToFileURL(path.join(root, 'server', 'modules', 'production', 'production.db.js')).href);
    const group = production.saveGroup(null, { name: 'Plain', items: [{ provider: 'codex', modelId: 'plain-model' }], limits: { useBalance: false } });
    const userKey = db.apiKeysDb.createApiKey(production.createUser({ username: 'plain-user', passwordHash: 'x', role: 'user', groupId: group.id }).id, 'k').apiKey;
    production.setProductionMode(true);
    const made = ['plain-model#1', 'plain-model#2'].map((id) => db.providerModelsDb.createCustomProviderModel('codex', { id, model: id, config: { baseUrl: `http://127.0.0.1:${up.address().port}/v1`, apiKey: 'P-KEY' } }));
    try {
        const res = await call('/v1/chat/completions', { apiKey: userKey, body: { model: 'plain-model', messages: [{ role: 'user', content: 'hi' }] } });
        assert.equal(res.status, 200);
    }
    finally { production.setProductionMode(false); up.close(); made.forEach((record) => db.providerModelsDb.deleteCustomProviderModel('codex', record.recordId, '')); }
});

test('the speed of the last streamed answer of a model is kept (tokens per second and the wait for the first byte)', async () => {
    const slow = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'a' } }] })}\n\n`);
            setTimeout(() => { res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 100 } })}\n\ndata: [DONE]\n\n`); res.end(); }, 700);
        });
    });
    await new Promise((resolve) => slow.listen(0, '127.0.0.1', resolve));
    const record = db.providerModelsDb.createCustomProviderModel('codex', { id: 'speed-model#2', model: 'speed-model', config: { baseUrl: `http://127.0.0.1:${slow.address().port}/v1`, apiKey: 'V-KEY' } });
    try {
        await (await call('/v1/chat/completions', { apiKey: key, body: { model: 'speed-model', stream: true, messages: [{ role: 'user', content: 'hi' }] } })).text();
        const production = await import(pathToFileURL(path.join(root, 'server', 'modules', 'production', 'production.db.js')).href);
        const row = production.listSpeeds().find((entry) => entry.model === 'speed-model');
        assert.ok(row && row.tokens === 100 && row.tps > 50 && row.tps < 250 && row.ttftMs < 500, JSON.stringify(row));
    }
    finally { slow.close(); db.providerModelsDb.deleteCustomProviderModel('codex', record.recordId, ''); }
});

test('a stream whose closing event is longer than the log tail is not reported as cut; a stream that stops is', async () => {
    const make = (cut) => http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'Hi' })}\n\n`);
            if (cut) return setTimeout(() => res.end(), 20);
            res.end(`event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { instructions: 'x'.repeat(3000), usage: { input_tokens: 5, output_tokens: 2 } } })}\n\n`);
        });
    });
    const [whole, broken] = [make(false), make(true)];
    await Promise.all([whole, broken].map((server) => new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))));
    const rec = (id, model, server) => db.providerModelsDb.createCustomProviderModel('codex', { id, model, config: { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'T-KEY' } });
    const made = [rec('tail-whole#2', 'tail-whole', whole), rec('tail-cut#2', 'tail-cut', broken)];
    try {
        for (const model of ['tail-whole', 'tail-cut']) await (await call('/v1/responses', { apiKey: key, body: { model, stream: true, input: 'hi' } })).text();
        const logged = readFileSync(process.env.YABCCF_ERROR_LOG, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
        assert.ok(!logged.some((entry) => entry.kind === 'stream-incomplete' && entry.record === 'tail-whole#2'));
        assert.ok(logged.some((entry) => entry.kind === 'stream-incomplete' && entry.record === 'tail-cut#2'));
    }
    finally { [whole, broken].forEach((server) => server.close()); made.forEach((record) => db.providerModelsDb.deleteCustomProviderModel('codex', record.recordId, '')); }
});

test('byok: the probe falls back to /responses when the upstream has chat/completions switched off', async () => {
    const fake = http.createServer((req, res) => {
        res.writeHead(req.url.endsWith('/responses') ? 200 : 400, { 'content-type': 'application/json' });
        res.end(req.url.endsWith('/responses') ? '{"output":[{"type":"message","content":[{"type":"output_text","text":"5, 9"}]}]}' : '{"error":{"code":"chat_completions_disabled"}}');
    });
    await new Promise((resolve) => fake.listen(0, '127.0.0.1', resolve));
    try { assert.deepEqual(await byok.probe({ provider: 'codex', baseUrl: `http://127.0.0.1:${fake.address().port}`, apiKey: 'K', upstreamId: 'm' }), { ok: true, status: 200, text: '5, 9' }); }
    finally { fake.closeAllConnections(); fake.close(); }
});

test('byok: a private record is reached by admins only, goes live as "name:ABK#N" (asked for as "name:ABK", never as "name") and can be made private again', async () => {
    const production = await import(pathToFileURL(path.join(root, 'server', 'modules', 'production', 'production.db.js')).href);
    const config = { baseUrl: `${upstreamBase}/v1`, apiKey: 'BYOK-KEY', upstreamId: 'byok-real' };
    db.providerModelsDb.createCustomProviderModel('codex', { id: 'gpt-pool#1', model: 'gpt-pool', config: { ...config, apiKey: 'POOL-1' } });
    const record = byok.createPrivate('codex', 'gpt-pool', config);
    assert.match(record.modelId, /^byok-[0-9a-f]{8}$/);
    const group = production.saveGroup(null, { name: 'Pool users', items: [{ provider: 'codex', modelId: 'gpt-pool#1' }], limits: { useBalance: false } });
    const member = production.createUser({ username: 'poolmember', passwordHash: 'x', role: 'api', groupId: group.id });
    const memberKey = db.apiKeysDb.createApiKey(member.id, 'member').apiKey;
    production.setProductionMode(true);
    try {
        const authsFor = async (apiKey, model, times) => { seen.length = 0; for (let i = 0; i < times; i += 1) await call('/v1/chat/completions', { apiKey, body: { model, messages: [] } }); return seen.map((request) => request.headers.authorization); };
        assert.equal((await call('/v1/chat/completions', { apiKey: memberKey, body: { model: record.modelId, messages: [] } })).status, 404);
        assert.deepEqual(await authsFor(key, record.modelId, 1), ['Bearer BYOK-KEY']); // the admin's check
        assert.deepEqual(new Set(await authsFor(memberKey, 'gpt-pool', 4)), new Set(['Bearer POOL-1'])); // private: nobody else gets it
        const live = byok.setLive(byok.findRecord(record.recordId), true);
        assert.equal(live.modelId, 'gpt-pool:ABK#1');
        assert.deepEqual(new Set(await authsFor(memberKey, 'gpt-pool', 4)), new Set(['Bearer POOL-1'])); // the plain name never reaches it
        assert.deepEqual(new Set(await authsFor(memberKey, 'gpt-pool:ABK', 3)), new Set(['Bearer BYOK-KEY'])); // the member's group holds gpt-pool, so :ABK is open
        assert.ok((await (await call('/v1/models', { apiKey: memberKey })).json()).data.some((model) => model.id === 'gpt-pool:ABK'));
        assert.match(byok.setLive(byok.findRecord(record.recordId), false).modelId, /^byok-/);
        assert.deepEqual(new Set(await authsFor(memberKey, 'gpt-pool', 4)), new Set(['Bearer POOL-1']));
        byok.removeRecord(byok.findRecord(record.recordId));
        assert.equal(byok.findRecord(record.recordId), null);
    }
    finally { production.setProductionMode(false); }
});

test('a stream that has started and then thinks for a while is waited for; one that is silent from the start is given up', async () => {
    const role = { choices: [{ delta: { role: 'assistant', content: '' } }] }, hello = { choices: [{ delta: { content: 'Hello' } }] };
    const make = (afterRole, first) => http.createServer((req, res) => { req.resume(); req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/event-stream' }); res.flushHeaders();
        const send = (event) => res.write(`data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`);
        setTimeout(() => { if (first) send(role); setTimeout(() => { send(hello); send('[DONE]'); res.end(); }, afterRole); }, first ? 0 : afterRole);
    }); });
    const thinker = make(900, true), mute = make(900, false), spare = make(0, true);
    await Promise.all([thinker, mute, spare].map((server) => new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))));
    const rec = (id, model, server) => db.providerModelsDb.createCustomProviderModel('codex', { id, model, config: { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'T-KEY' } });
    const production = await import(pathToFileURL(path.join(root, 'server', 'modules', 'production', 'production.db.js')).href);
    const group = production.saveGroup(null, { name: 'Thinkers', items: [{ provider: 'codex', modelId: '*' }], limits: { useBalance: false } });
    const userKey = db.apiKeysDb.createApiKey(production.createUser({ username: 'think-user', passwordHash: 'x', role: 'user', groupId: group.id }).id, 'k').apiKey;
    production.setProductionMode(true);
    const made = [rec('think-model#1', 'think-model', thinker), rec('think-model#2', 'think-model', spare), rec('mute-model#1', 'mute-model', mute), rec('mute-model#2', 'mute-model', spare)];
    const ask = async (model) => (await call('/v1/chat/completions', { apiKey: userKey, body: { model, stream: true, messages: [{ role: 'user', content: 'hi' }] } })).text();
    try {
        const slow = await ask('think-model');
        assert.match(slow, /Hello/);
        const logged = () => readFileSync(process.env.YABCCF_ERROR_LOG, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
        assert.ok(!logged().some((entry) => entry.kind === 'stream-failed-before-content' && entry.record === 'think-model#1')); // the first record was not dropped for its silence
        for (let i = 0; i < 2; i++) assert.match(await ask('mute-model'), /Hello/); // the records take turns, so one of the two asks starts with the silent one
        assert.ok(logged().some((entry) => entry.kind === 'stream-failed-before-content' && entry.record === 'mute-model#1')); // no byte at all in 300 ms: the next record answers
    }
    finally { production.setProductionMode(false); [thinker, mute, spare].forEach((server) => server.close()); made.forEach((record) => db.providerModelsDb.deleteCustomProviderModel('codex', record.recordId, '')); }
});

test('a record that serves coding clients only is learned: that kind of client skips it afterwards, others still use it', async () => {
    let strict = 0, open = 0;
    const closed = http.createServer((req, res) => { req.resume(); req.on('end', () => { strict += 1; res.writeHead(403, { 'content-type': 'application/json' }); res.end('{"error":{"code":"client_not_allowed","message":"coding clients only"}}'); }); });
    const free = http.createServer((req, res) => { req.resume(); req.on('end', () => { open += 1; res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ id: 'x', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'Hello' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })); }); });
    await Promise.all([closed, free].map((server) => new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))));
    const rec = (id, model, server) => db.providerModelsDb.createCustomProviderModel('codex', { id, model, config: { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'C-KEY' } });
    const production = await import(pathToFileURL(path.join(root, 'server', 'modules', 'production', 'production.db.js')).href);
    const group = production.saveGroup(null, { name: 'Clients', items: [{ provider: 'codex', modelId: '*' }], limits: { useBalance: false } });
    const userKey = db.apiKeysDb.createApiKey(production.createUser({ username: 'client-user', passwordHash: 'x', role: 'user', groupId: group.id }).id, 'k').apiKey;
    production.setProductionMode(true);
    const made = [rec('club-model#1', 'club-model', closed), rec('club-model#2', 'club-model', free)];
    const ask = async (agent) => (await call('/v1/chat/completions', { apiKey: userKey, headers: { 'user-agent': agent }, body: { model: 'club-model', messages: [{ role: 'user', content: 'hi' }] } })).text();
    try {
        for (let i = 0; i < 4; i++) assert.match(await ask('my-script/1.0'), /Hello/);
        assert.ok(strict <= 1, `the strict site was asked ${strict} times`); // once, then learned
    }
    finally { production.setProductionMode(false); [closed, free].forEach((server) => server.close()); made.forEach((record) => db.providerModelsDb.deleteCustomProviderModel('codex', record.recordId, '')); }
});

test('a provider that fails now and then ("Upstream request failed") is asked again on the same record: before the first content, in a stream or as a 400', async () => {
    const hello = { choices: [{ delta: { content: 'Hello' } }] };
    const flaky = (failures, how) => { const server = http.createServer((req, res) => { req.resume(); req.on('end', () => {
        server.calls += 1;
        if (server.calls <= failures) {
            if (how === 'stream') { res.writeHead(200, { 'content-type': 'text/event-stream' }); return res.end(`event: response.failed\ndata: ${JSON.stringify({ type: 'response.failed', response: { status: 'failed', error: { code: 'upstream_error', message: 'Upstream request failed' } } })}\n\n`); }
            if (how === 'queue') { res.writeHead(429, { 'content-type': 'application/json' }); return res.end('{"error":{"code":"gateway_queue_full","message":"Too many pending requests, please retry later"}}'); }
            res.writeHead(400, { 'content-type': 'application/json' });
            return res.end('{"error":{"message":"Upstream request failed","type":"upstream_error"}}');
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(`data: ${JSON.stringify(hello)}\n\ndata: [DONE]\n\n`);
    }); }); server.calls = 0; return server; };
    const queued = flaky(2, 'queue');
    const twice = flaky(2, 'stream'), asJson = flaky(2, 'json'), always = flaky(99, 'stream'), alwaysJson = flaky(99, 'json'), capped = http.createServer((req, res) => { req.resume(); req.on('end', () => { res.writeHead(400, { 'content-type': 'application/json' }); res.end('{"error":{"code":"session_turn_limit_exceeded","message":"105 turns"}}'); }); });
    await Promise.all([queued, twice, asJson, always, alwaysJson, capped].map((server) => new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))));
    const rec = (id, model, server) => db.providerModelsDb.createCustomProviderModel('codex', { id, model, config: { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'F-KEY' } });
    const production = await import(pathToFileURL(path.join(root, 'server', 'modules', 'production', 'production.db.js')).href);
    const group = production.saveGroup(null, { name: 'Flaky', items: [{ provider: 'codex', modelId: '*' }], limits: { useBalance: false } });
    const userKey = db.apiKeysDb.createApiKey(production.createUser({ username: 'flaky-user', passwordHash: 'x', role: 'user', groupId: group.id }).id, 'k').apiKey;
    production.setProductionMode(true);
    const made = [rec('queue-model#1', 'queue-model', queued), rec('flaky-stream#1', 'flaky-stream', twice), rec('flaky-json#1', 'flaky-json', asJson), rec('dead-stream#1', 'dead-stream', always), rec('dead-json#1', 'dead-json', alwaysJson), rec('capped-model#1', 'capped-model', capped)];
    const ask = (model, stream = true) => call('/v1/chat/completions', { apiKey: userKey, body: { model, stream, messages: [{ role: 'user', content: 'hi' }] } });
    try {
        assert.match(await (await ask('flaky-stream')).text(), /Hello/); // the only record failed twice: the third try answered
        assert.equal(twice.calls, 3);
        assert.match(await (await ask('queue-model')).text(), /Hello/); // a provider whose queue is full (429) is waited for, its key is not cooled down
        assert.equal(queued.calls, 3);
        const viaJson = await ask('flaky-json');
        assert.match(await viaJson.text(), /Hello/);
        assert.equal(asJson.calls, 3);
        const dead = await ask('dead-stream'); // never answers: 1 + 6 tries, then the plain message (inside the stream), never the upstream's words
        const deadText = await dead.text();
        assert.equal(always.calls, 7);
        assert.match(deadText, /Ошибка на стороне провайдера/);
        assert.doesNotMatch(deadText, /Upstream request failed/);
        const deadJson = await ask('dead-json');
        assert.equal(alwaysJson.calls, 7);
        assert.equal(deadJson.status, 502); // retryable for the client, not a 400 it would take as its own mistake
        const cap = await ask('capped-model');
        assert.equal(cap.status, 400);
        assert.match((await cap.json()).error.message, /\/compact/);
    }
    finally { production.setProductionMode(false); [queued, twice, asJson, always, alwaysJson, capped].forEach((server) => server.close()); made.forEach((record) => db.providerModelsDb.deleteCustomProviderModel('codex', record.recordId, '')); }
});
