// YABCCF API: ck_ keys from Settings, custom models on /v1/messages and /v1/chat/completions, upstream keys kept on the server.
//   node --test tests/yabccf-api.test.mjs   (CLOUDCLI_APP=<path to @cloudcli-ai/cloudcli> if not the global install)
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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
await copyFile(path.join(overlay, 'providers', 'services', 'key-list.js'), path.join(root, 'server', 'modules', 'providers', 'services', 'key-list.js'));
await cp(path.join(overlay, 'production'), path.join(root, 'server', 'modules', 'production'), { recursive: true });
await symlink(path.join(APP, 'node_modules'), path.join(root, 'node_modules'));

const db = await import(pathToFileURL(path.join(root, 'server', 'modules', 'database', 'index.js')).href);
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
