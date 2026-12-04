// Production Server mode: admin API, model groups on /v1, the gateway to per-user instances (HTTP and WebSocket),
// the instance guard, and one real instance started from a copy of the app.
//   node --test tests/production.test.mjs   (CLOUDCLI_APP=<path to @cloudcli-ai/cloudcli> if not the global install)
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, cp, mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const APP = process.env.CLOUDCLI_APP || path.join(execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim(), '@cloudcli-ai', 'cloudcli');
const here = path.dirname(fileURLToPath(import.meta.url));
const root = await mkdtemp(path.join(os.tmpdir(), 'yabccf-prod-'));
process.env.DATABASE_PATH = path.join(root, 'main.db');
// A copy of the app's server with the whole overlay on top, using the app's node_modules.
await cp(path.join(APP, 'dist-server', 'server'), path.join(root, 'server'), { recursive: true });
await cp(path.join(here, '..', 'overlay', 'dist-server', 'server'), path.join(root, 'server'), { recursive: true });
await cp(path.join(APP, 'dist-server', 'shared'), path.join(root, 'shared'), { recursive: true });
await copyFile(path.join(APP, 'package.json'), path.join(root, 'package.json'));
await symlink(path.join(APP, 'node_modules'), path.join(root, 'node_modules'));

const load = async (...parts) => import(pathToFileURL(path.join(root, 'server', ...parts)).href);
const db = await load('modules', 'database', 'index.js');
await db.initializeDatabase();
const prod = await load('modules', 'production', 'production.db.js');
const { generateToken } = await load('modules', 'auth', 'auth.middleware.js');
const { authRoutes } = await load('modules', 'auth', 'index.js');
const { createAdminRouter } = await load('modules', 'production', 'admin.routes.js');
const { createGateway, interceptUpgrade, installInstanceGuard, loginGuard } = await load('modules', 'production', 'gateway.js');
const { createInstances } = await load('modules', 'production', 'instances.service.js');
const { default: v1 } = await load('modules', 'yabccf-api', 'yabccf-api.routes.js');
const express = (await import(pathToFileURL(path.join(APP, 'node_modules', 'express', 'index.js')).href)).default;
const { default: WebSocket, WebSocketServer } = await import(pathToFileURL(path.join(APP, 'node_modules', 'ws', 'wrapper.mjs')).href);
const bcrypt = (await import('node:module')).createRequire(path.join(root, 'server', 'x.js'))('bcrypt');

// The first account, as in a server that existed before this mode: it becomes the admin by itself.
const owner = db.userDb.createUser('owner', bcrypt.hashSync('owner-password', 4));
const bearer = (user) => ({ authorization: `Bearer ${generateToken(user)}` });

// ---- fake instance (a user's own server) and the main server -----------------------------------------------------
const instanceSeen = [];
const instance = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
        instanceSeen.push({ url: req.url, headers: req.headers, body: raw });
        res.writeHead(req.url.startsWith('/api/teapot') ? 418 : 200, { 'content-type': 'application/json', 'x-from': 'instance' });
        res.end(JSON.stringify({ from: 'instance', echo: raw }));
    });
});
const instanceWs = new WebSocketServer({ server: instance });
instanceWs.on('connection', (socket, request) => { instanceSeen.push({ ws: request.url, headers: request.headers }); socket.on('message', (data) => socket.send(`instance:${data}`)); });
await new Promise((resolve) => instance.listen(0, '127.0.0.1', resolve));
const instancePort = instance.address().port;
const ensured = [];
const fakeInstances = {
    ensure: async (userId) => { ensured.push(userId); return { port: instancePort, secret: 'SECRET-1' }; },
    sync: async () => {}, stop: () => false, stopAll: () => {}, isRunning: () => false, paths: (id) => ({ root: path.join(root, 'u', String(id)) }),
};
const gateway = createGateway({ instances: fakeInstances });
const app = express();
app.use('/api/auth', express.json(), loginGuard, authRoutes);
app.use('/api/admin', createAdminRouter({ instances: fakeInstances }));
app.use('/api', gateway.middleware);
app.get('/api/whoami', (req, res) => res.json({ from: 'main' }));
app.post('/api/agent', (req, res) => res.json({ from: 'main-agent' }));
app.get('/api/settings/api-keys', (req, res) => res.json({ from: 'main-keys' }));
app.use('/v1', v1);
const main = http.createServer(app);
const mainWs = new WebSocketServer({ server: main });
mainWs.on('connection', (socket) => socket.on('message', (data) => socket.send(`main:${data}`)));
interceptUpgrade(main, gateway.upgrade);
await new Promise((resolve) => main.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${main.address().port}`;

test.after(async () => {
    for (const server of [main, instance]) { server.closeAllConnections(); server.close(); }
    await rm(root, { recursive: true, force: true });
});

const call = async (method, route, { headers = {}, body } = {}) => {
    const res = await fetch(base + route, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: res.status, json, text, headers: res.headers };
};
const admin = (method, route, body) => call(method, `/api/admin${route}`, { headers: bearer(owner), body });

const wsOpen = (route, headers = {}) => new Promise((resolve) => {
    const socket = new WebSocket(`ws://127.0.0.1:${main.address().port}${route}`, { headers });
    socket.on('open', () => { socket.once('message', (data) => { socket.close(); resolve({ ok: true, reply: String(data) }); }); socket.send('hi'); });
    socket.on('error', () => resolve({ ok: false }));
    socket.on('unexpected-response', (req, res) => resolve({ ok: false, status: res.statusCode }));
});

test('before the mode is on: the only user is the admin, the rest of the admin API is closed', async () => {
    assert.equal((await call('GET', '/api/admin/status')).status, 401);
    const status = await admin('GET', '/status');
    assert.deepEqual([status.status, status.json.enabled, status.json.user.username], [200, false, 'owner']);
    assert.equal((await admin('GET', '/users')).status, 404);
    assert.equal((await admin('PUT', '/mode', { enabled: 'yes' })).status, 400);
    assert.deepEqual((await admin('PUT', '/mode', { enabled: true })).json, { enabled: true });
});

test('admin creates users; names, passwords and duplicates are checked', async () => {
    assert.equal((await admin('POST', '/users', { username: 'x', password: 'long-enough-1' })).status, 400);
    assert.equal((await admin('POST', '/users', { username: 'bad name!', password: 'long-enough-1' })).status, 400);
    assert.equal((await admin('POST', '/users', { username: 'alice', password: 'short' })).status, 400);
    const created = await admin('POST', '/users', { username: 'alice', password: 'alice-password' });
    assert.equal(created.status, 201);
    assert.equal(created.json.user.role, 'user');
    assert.equal(created.json.user.groupId, null);
    assert.equal(JSON.stringify(created.json).includes('password'), false);
    assert.equal((await admin('POST', '/users', { username: 'alice', password: 'alice-password' })).status, 409);
    assert.equal((await admin('POST', '/users', { username: 'bob', password: 'bob-password-1' })).status, 201);
    const list = (await admin('GET', '/users')).json.users;
    assert.deepEqual(list.map((user) => user.username), ['owner', 'alice', 'bob']);
});

test('a user signs in with the password the admin set, and a reset replaces it', async () => {
    const login = (username, password) => call('POST', '/api/auth/login', { body: { username, password } });
    assert.equal((await login('alice', 'alice-password')).status, 200);
    assert.equal((await login('alice', 'wrong-password')).status, 401);
    const alice = (await admin('GET', '/users')).json.users.find((user) => user.username === 'alice');
    assert.equal((await admin('POST', `/users/${alice.id}/password`, { password: 'new-password-1' })).status, 200);
    assert.equal((await login('alice', 'alice-password')).status, 401);
    assert.equal((await login('alice', 'new-password-1')).status, 200);
});

test('only an admin may use the admin API; the last admin cannot be removed', async () => {
    const alice = db.userDb.getUserByUsername('alice');
    assert.equal((await call('GET', '/api/admin/users', { headers: bearer(alice) })).status, 403);
    assert.equal((await admin('PATCH', `/users/${owner.id}`, { role: 'user' })).status, 409);
    assert.equal((await admin('PATCH', `/users/${owner.id}`, { active: false })).status, 409);
    assert.equal((await admin('DELETE', `/users/${owner.id}`)).status, 409);
    const second = (await admin('POST', '/users', { username: 'second', password: 'second-pass-1', role: 'admin' })).json.user;
    assert.equal((await admin('PATCH', `/users/${owner.id}`, { role: 'user' })).status, 200); // another admin exists now
    assert.equal((await call('PATCH', `/api/admin/users/${owner.id}`, { headers: bearer(second), body: { role: 'admin' } })).status, 200);
    assert.equal((await call('DELETE', `/api/admin/users/${second.id}`, { headers: bearer(second) })).status, 409); // not yourself
});

test('model groups: create, fill, assign, delete', async () => {
    assert.equal((await admin('POST', '/groups', { name: '' })).status, 400);
    assert.equal((await admin('POST', '/groups', { name: 'g', items: [{ provider: 'Bad Name', modelId: '*' }] })).status, 400);
    const claude = (await admin('POST', '/groups', { name: 'Claude', items: [{ provider: 'claude', modelId: 'claude-a' }] })).json.group;
    assert.equal((await admin('POST', '/groups', { name: 'Claude' })).status, 409);
    const gpt = (await admin('POST', '/groups', { name: 'GPT', items: [{ provider: 'codex', modelId: '*' }] })).json.group;
    assert.deepEqual(claude.items, [{ provider: 'claude', modelId: 'claude-a' }]);
    const alice = db.userDb.getUserByUsername('alice');
    const set = await admin('PATCH', `/users/${alice.id}`, { groupId: claude.id });
    assert.equal(set.json.user.groupName, 'Claude');
    assert.equal((await admin('PATCH', `/users/${alice.id}`, { groupId: 9999 })).status, 400);
    assert.equal((await admin('GET', '/groups')).json.groups.find((group) => group.id === claude.id).userCount, 1);
    const temp = (await admin('POST', '/groups', { name: 'Temp' })).json.group;
    const bob = db.userDb.getUserByUsername('bob');
    await admin('PATCH', `/users/${bob.id}`, { groupId: temp.id });
    assert.equal((await admin('DELETE', `/groups/${temp.id}`)).status, 200);
    assert.equal((await admin('GET', '/users')).json.users.find((user) => user.id === bob.id).groupId, null);
    await admin('PATCH', `/users/${bob.id}`, { groupId: gpt.id });
});

test('API keys of a user: the full key is shown once, then only a preview', async () => {
    const alice = db.userDb.getUserByUsername('alice');
    const made = await admin('POST', `/users/${alice.id}/api-keys`, { name: 'script' });
    assert.equal(made.status, 201);
    assert.match(made.json.key.key, /^ck_[0-9a-f]{64}$/);
    const listed = await admin('GET', `/users/${alice.id}/api-keys`);
    assert.equal(listed.text.includes(made.json.key.key), false);
    assert.equal(listed.json.keys[0].name, 'script');
    assert.equal((await admin('DELETE', `/users/${alice.id}/api-keys/${made.json.key.id}`)).status, 200);
    assert.equal((await admin('DELETE', `/users/${alice.id}/api-keys/${made.json.key.id}`)).status, 404);
});

// ---- /v1 by group ----------------------------------------------------------------------------------------------------
// Fake model endpoint. A prompt "tokens:N" is answered with N tokens of usage (a stream only when it was asked for).
const upstreamSeen = [];
const upstream = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
        let body = {};
        try { body = JSON.parse(raw); } catch { /* no body */ }
        upstreamSeen.push(body);
        const tokens = Number(/^tokens:(\d+)$/.exec(body.messages?.[0]?.content ?? '')?.[1] ?? 0);
        if (body.stream) {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.write('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n');
            if (body.stream_options?.include_usage && tokens) res.write(`data: {"choices":[],"usage":{"prompt_tokens":${tokens - 1},"completion_tokens":1,"total_tokens":${tokens}}}\n\n`);
            return res.end('data: [DONE]\n\n');
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, auth: req.headers.authorization || '', ...(tokens ? { usage: { total_tokens: tokens } } : {}) }));
    });
});
await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
test.after(() => { upstream.closeAllConnections(); upstream.close(); });
const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;
db.providerModelsDb.createCustomProviderModel('claude', { id: 'claude-a', model: 'Claude A', config: { baseUrl: upstreamUrl, apiKey: 'UP-A', authType: 'api_key' } });
db.providerModelsDb.createCustomProviderModel('claude', { id: 'claude-b', model: 'Claude B', config: { baseUrl: upstreamUrl, apiKey: 'UP-B', authType: 'api_key' } });
db.providerModelsDb.createCustomProviderModel('codex', { id: 'gpt-a', model: 'GPT A', config: { baseUrl: `${upstreamUrl}/v1`, apiKey: 'UP-G' } });

test('/v1 gives each key the models of its owner\'s group; admins see all', async () => {
    const key = (name) => db.apiKeysDb.createApiKey(db.userDb.getUserByUsername(name).id, 'v1').apiKey;
    const ids = async (apiKey) => (await call('GET', '/v1/models', { headers: { 'x-api-key': apiKey } })).json.data.map((model) => model.id).sort();
    assert.deepEqual(await ids(key('alice')), ['claude-a']);
    assert.deepEqual(await ids(key('bob')), ['gpt-a']);
    assert.deepEqual(await ids(key('owner')), ['claude-a', 'claude-b', 'gpt-a']);
    const aliceKey = key('alice');
    const ask = (route, model) => call('POST', route, { headers: { 'x-api-key': aliceKey }, body: { model, max_tokens: 1, messages: [] } });
    assert.equal((await ask('/v1/messages', 'claude-a')).status, 200);
    assert.equal((await ask('/v1/messages', 'claude-b')).status, 404); // not in her group, same answer as a model that does not exist
    assert.equal((await ask('/v1/chat/completions', 'gpt-a')).status, 404);
    // a user without a group has no models at all
    const carol = (await admin('POST', '/users', { username: 'carol', password: 'carol-pass-1' })).json.user;
    assert.deepEqual(await ids(key('carol')), []);
    assert.equal(carol.groupId, null);
});

test('a group that holds only "gpt-sol#2" sees it as "gpt-sol" and never reaches the original of that name', async () => {
    const make = (id, apiKey) => db.providerModelsDb.createCustomProviderModel('codex', { id, model: 'gpt-sol', config: { baseUrl: `${upstreamUrl}/v1`, apiKey, upstreamId: 'gpt-sol' } });
    make('gpt-sol', 'ORIGINAL-KEY');
    make('gpt-sol#2', 'FREE-KEY');
    const free = (await admin('POST', '/groups', { name: 'Free', items: [{ provider: 'codex', modelId: 'gpt-sol#2' }] })).json.group;
    const erin = (await admin('POST', '/users', { username: 'erin', password: 'erin-pass-1', groupId: free.id })).json.user;
    const erinKey = db.apiKeysDb.createApiKey(erin.id, 'v1').apiKey;
    const ownerKey = db.apiKeysDb.createApiKey(db.userDb.getUserByUsername('owner').id, 'v1').apiKey;
    const ask = (apiKey) => call('POST', '/v1/chat/completions', { headers: { 'x-api-key': apiKey }, body: { model: 'gpt-sol', messages: [] } });
    assert.deepEqual((await call('GET', '/v1/models', { headers: { 'x-api-key': erinKey } })).json.data.map((model) => model.id), ['gpt-sol']);
    assert.equal((await ask(erinKey)).json.auth, 'Bearer FREE-KEY');
    assert.equal((await ask(ownerKey)).json.auth, 'Bearer ORIGINAL-KEY'); // the admin has both: the exact id wins
    for (const id of ['gpt-sol', 'gpt-sol#2']) {
        const record = db.providerModelsDb.findCustomProviderModelByModelId('codex', id);
        db.providerModelsDb.deleteCustomProviderModel('codex', record.recordId, null);
    }
});

// ---- API-only users, group limits and usage -------------------------------------------------------------------------
test('an "api" user has no workspace: /api is refused and no instance is ever started', async () => {
    const made = await admin('POST', '/users', { username: 'kim', password: 'kim-password-1', role: 'api' });
    assert.equal(made.status, 201);
    assert.equal(made.json.user.instance, 'none');
    const kim = db.userDb.getUserByUsername('kim');
    const before = ensured.length;
    const refused = await call('GET', '/api/whoami', { headers: bearer(kim) });
    assert.deepEqual([refused.status, refused.json.code], [403, 'API_ONLY']);
    const byKey = await call('GET', '/api/whoami', { headers: { 'x-api-key': db.apiKeysDb.createApiKey(kim.id, 'k').apiKey } });
    assert.deepEqual([byKey.status, byKey.json.code], [403, 'API_ONLY']);
    assert.equal((await call('GET', '/api/settings/api-keys', { headers: bearer(kim) })).status, 403);
    assert.deepEqual((await wsOpen(`/ws?token=${generateToken(kim)}`)), { ok: false, status: 403 });
    assert.equal(ensured.length, before);
    assert.equal((await admin('POST', '/users', { username: 'x-bad', password: 'long-enough-1', role: 'root' })).status, 400);
});

test('group limits are validated and returned; usage starts at zero', async () => {
    assert.equal((await admin('POST', '/groups', { name: 'Bad', limits: { dailyTokens: 0 } })).status, 400);
    assert.equal((await admin('POST', '/groups', { name: 'Bad', limits: { perMinute: 1.5 } })).status, 400);
    assert.equal((await admin('POST', '/groups', { name: 'Bad', limits: [] })).status, 400);
    const made = await admin('POST', '/groups', { name: 'Metered', items: [{ provider: 'codex', modelId: 'gpt-a' }], limits: { dailyTokens: 250, poolTokens: 400, perMinute: 50 } });
    assert.deepEqual(made.json.group.limits, { dailyTokens: 250, poolTokens: 400, perMinute: 50 });
    const open = await admin('POST', '/groups', { name: 'Unmetered' });
    assert.deepEqual(open.json.group.limits, { dailyTokens: null, poolTokens: null, perMinute: null });
    const patched = await admin('PATCH', `/groups/${open.json.group.id}`, { limits: { perMinute: 7 } });
    assert.deepEqual(patched.json.group.limits, { dailyTokens: null, poolTokens: null, perMinute: 7 });
    assert.equal((await admin('PATCH', `/groups/${open.json.group.id}`, { name: 'Unmetered 2' })).json.group.limits.perMinute, 7); // limits stay when only the name changes
});

test('/v1 counts tokens per key, and stops a user at the daily cap and the group pool', async () => {
    const group = (await admin('GET', '/groups')).json.groups.find((g) => g.name === 'Metered');
    const user = async (name) => {
        const created = (await admin('POST', '/users', { username: name, password: `${name}-password`, role: 'api', groupId: group.id })).json.user;
        return { id: created.id, key: db.apiKeysDb.createApiKey(created.id, 'v1').apiKey };
    };
    const ask = (who, content) => call('POST', '/v1/chat/completions', { headers: { 'x-api-key': who.key }, body: { model: 'gpt-a', messages: [{ role: 'user', content }] } });
    const lea = await user('lea');
    const moe = await user('moe');
    for (let i = 0; i < 3; i++) assert.equal((await ask(lea, 'tokens:100')).status, 200); // 300 used: the check happens before the call, so the cap can be passed once
    const stopped = await ask(lea, 'tokens:100');
    assert.equal(stopped.status, 429);
    assert.equal(stopped.json.error.type, 'rate_limit_error');
    assert.match(stopped.json.error.message, /Daily token limit/);
    assert.ok(Number(stopped.headers.get('retry-after')) > 0);
    const usage = (await admin('GET', `/users/${lea.id}/usage`)).json;
    assert.deepEqual([usage.tokens, usage.requests, usage.poolTokens], [300, 3, 300]);
    assert.deepEqual(usage.limits, { dailyTokens: 250, poolTokens: 400, perMinute: 50 });
    assert.equal((await ask(moe, 'tokens:100')).status, 200); // the pool is at 400 now
    const pool = await ask(moe, 'tokens:100');
    assert.equal(pool.status, 429);
    assert.match(pool.json.error.message, /pool/);
    // the admin is never limited and never counted
    const ownerKey = db.apiKeysDb.createApiKey(db.userDb.getUserByUsername('owner').id, 'v1').apiKey;
    assert.equal((await call('POST', '/v1/chat/completions', { headers: { 'x-api-key': ownerKey }, body: { model: 'gpt-a', messages: [{ role: 'user', content: 'tokens:999' }] } })).status, 200);
    assert.equal((await admin('GET', `/users/${db.userDb.getUserByUsername('owner').id}/usage`)).json.tokens, 0);
});

test('a stream is counted from its usage event; the usage is asked for only when a token cap needs it', async () => {
    const capped = (await admin('POST', '/groups', { name: 'Streams', items: [{ provider: 'codex', modelId: 'gpt-a' }], limits: { dailyTokens: 100000 } })).json.group;
    const nia = (await admin('POST', '/users', { username: 'nia', password: 'nia-password-1', role: 'api', groupId: capped.id })).json.user;
    const key = db.apiKeysDb.createApiKey(nia.id, 'v1').apiKey;
    upstreamSeen.length = 0;
    const res = await call('POST', '/v1/chat/completions', { headers: { 'x-api-key': key }, body: { model: 'gpt-a', stream: true, messages: [{ role: 'user', content: 'tokens:77' }] } });
    assert.equal(res.status, 200);
    assert.match(res.text, /\[DONE\]/);
    assert.deepEqual(upstreamSeen[0].stream_options, { include_usage: true });
    assert.equal((await admin('GET', `/users/${nia.id}/usage`)).json.tokens, 77);
    // no limit on this key's group: the request is passed on untouched
    const free = (await admin('GET', '/groups')).json.groups.find((g) => g.name === 'Unmetered 2');
    await admin('PATCH', `/groups/${free.id}`, { items: [{ provider: 'codex', modelId: 'gpt-a' }] });
    const ola = (await admin('POST', '/users', { username: 'ola', password: 'ola-password-1', role: 'api', groupId: free.id })).json.user;
    upstreamSeen.length = 0;
    await call('POST', '/v1/chat/completions', { headers: { 'x-api-key': db.apiKeysDb.createApiKey(ola.id, 'v1').apiKey }, body: { model: 'gpt-a', stream: true, messages: [] } });
    assert.equal(upstreamSeen[0].stream_options, undefined);
});

test('an answer without usage is estimated from its size, an error answer is not counted, and per-minute stops a burst', async () => {
    const group = (await admin('POST', '/groups', { name: 'Burst', items: [{ provider: 'codex', modelId: 'gpt-a' }], limits: { dailyTokens: 100000, perMinute: 2 } })).json.group;
    const pat = (await admin('POST', '/users', { username: 'pat', password: 'pat-password-1', role: 'api', groupId: group.id })).json.user;
    const key = db.apiKeysDb.createApiKey(pat.id, 'v1').apiKey;
    const ask = (content, model = 'gpt-a') => call('POST', '/v1/chat/completions', { headers: { 'x-api-key': key }, body: { model, messages: [{ role: 'user', content }] } });
    assert.equal((await ask('x'.repeat(400))).status, 200);
    const estimated = (await admin('GET', `/users/${pat.id}/usage`)).json.tokens;
    assert.ok(estimated >= 100 && estimated <= 200, `estimated ${estimated}`);
    assert.equal((await ask('hi', 'no-such-model')).status, 404); // an unknown model never reaches the limits
    assert.equal((await ask('hi')).status, 200);
    const burst = await ask('hi');
    assert.equal(burst.status, 429);
    assert.match(burst.json.error.message, /per minute/);
    assert.equal(burst.headers.get('retry-after'), '60');
});

// ---- gateway --------------------------------------------------------------------------------------------------------
test('gateway: an admin stays on the main server, a user goes to their own instance', async () => {
    const alice = db.userDb.getUserByUsername('alice');
    assert.equal((await call('GET', '/api/whoami', { headers: bearer(db.userDb.getUserByUsername('owner')) })).json.from, 'main');
    ensured.length = 0; instanceSeen.length = 0;
    const answer = await call('POST', '/api/projects/x?token=LEAK&keep=1', { headers: { ...bearer(alice), 'x-api-key': 'ck_leak' }, body: { hello: 'world' } });
    assert.equal(answer.headers.get('x-from'), 'instance');
    assert.equal(JSON.parse(answer.json.echo).hello, 'world');
    assert.deepEqual(ensured, [alice.id]);
    const [seen] = instanceSeen;
    assert.equal(seen.url, '/api/projects/x?keep=1');
    assert.equal(seen.headers['x-yabccf-gateway'], 'SECRET-1');
    assert.equal(seen.headers.authorization, undefined);
    assert.equal(seen.headers['x-api-key'], undefined);
    assert.equal((await call('GET', '/api/teapot', { headers: bearer(alice) })).status, 418); // the instance's status is kept
});

test('gateway: no or bad credentials are left to the normal auth; a user\'s own v1 keys stay on the main server', async () => {
    assert.equal((await call('GET', '/api/whoami')).json.from, 'main');
    assert.equal((await call('GET', '/api/whoami', { headers: { authorization: 'Bearer nonsense' } })).json.from, 'main');
    const alice = db.userDb.getUserByUsername('alice');
    assert.equal((await call('GET', '/api/settings/api-keys', { headers: bearer(alice) })).json.from, 'main-keys');
});

test('gateway: a user\'s ck_ key on /api/agent is served by that user\'s instance', async () => {
    const aliceKey = db.apiKeysDb.createApiKey(db.userDb.getUserByUsername('alice').id, 'agent').apiKey;
    const answer = await call('POST', '/api/agent', { headers: { 'x-api-key': aliceKey }, body: { x: 1 } });
    assert.equal(answer.json.from, 'instance');
    const ownerKey = db.apiKeysDb.createApiKey(db.userDb.getUserByUsername('owner').id, 'agent').apiKey;
    assert.equal((await call('POST', '/api/agent', { headers: { 'x-api-key': ownerKey }, body: { x: 1 } })).json.from, 'main-agent');
});

test('gateway: WebSocket of a user is piped to their instance, an admin\'s stays on the main server', async () => {
    const alice = db.userDb.getUserByUsername('alice');
    instanceSeen.length = 0;
    const user = await wsOpen(`/ws?token=${generateToken(alice)}&x=1`);
    assert.deepEqual(user, { ok: true, reply: 'instance:hi' });
    assert.equal(instanceSeen[0].ws, '/ws?x=1'); // the token is not forwarded
    assert.equal(instanceSeen[0].headers['x-yabccf-gateway'], 'SECRET-1');
    assert.deepEqual(await wsOpen(`/ws?token=${generateToken(db.userDb.getUserByUsername('owner'))}`), { ok: true, reply: 'main:hi' });
});

test('mode off: users cannot sign in, use the API, or open a WebSocket; admin and their data are untouched', async () => {
    assert.deepEqual((await admin('PUT', '/mode', { enabled: false })).json, { enabled: false });
    const alice = db.userDb.getUserByUsername('alice');
    const login = await call('POST', '/api/auth/login', { body: { username: 'alice', password: 'new-password-1' } });
    assert.equal(login.status, 403);
    assert.equal(login.json.code, 'PRODUCTION_MODE_OFF');
    assert.equal((await call('GET', '/api/teapot', { headers: bearer(alice) })).status, 403);
    assert.equal((await wsOpen(`/ws?token=${generateToken(alice)}`)).ok, false);
    const aliceKey = db.apiKeysDb.createApiKey(alice.id, 'late').apiKey;
    assert.equal((await call('GET', '/v1/models', { headers: { 'x-api-key': aliceKey } })).status, 403);
    assert.equal((await call('POST', '/api/auth/login', { body: { username: 'owner', password: 'owner-password' } })).status, 200);
    assert.equal((await call('GET', '/v1/models', { headers: { 'x-api-key': db.apiKeysDb.createApiKey(db.userDb.getUserByUsername('owner').id, 'o').apiKey } })).status, 200);
    await admin('PUT', '/mode', { enabled: true });
});

test('a deactivated user is locked out; deleting a user removes their keys', async () => {
    const bob = db.userDb.getUserByUsername('bob');
    const bobKey = db.apiKeysDb.createApiKey(bob.id, 'k').apiKey;
    assert.equal((await admin('PATCH', `/users/${bob.id}`, { active: false })).json.user.active, false);
    assert.equal((await call('POST', '/api/auth/login', { body: { username: 'bob', password: 'bob-password-1' } })).status, 401);
    assert.equal((await call('GET', '/v1/models', { headers: { 'x-api-key': bobKey } })).status, 401);
    assert.equal((await admin('DELETE', `/users/${bob.id}`)).status, 200);
    assert.equal(db.apiKeysDb.validateApiKey(bobKey), undefined);
    assert.equal((await admin('GET', '/users')).json.users.some((user) => user.username === 'bob'), false);
});

test('an instance answers only requests that carry the gateway secret (HTTP and WebSocket)', async () => {
    process.env.YABCCF_GATEWAY_SECRET = 'S3';
    const guarded = express();
    const guard = installInstanceGuard(guarded);
    delete process.env.YABCCF_GATEWAY_SECRET;
    guarded.get('/health', (req, res) => res.json({ ok: true }));
    guarded.get('/api/x', (req, res) => res.json({ ok: true }));
    const server = http.createServer(guarded);
    const sockets = new WebSocketServer({ server });
    sockets.on('connection', (socket) => socket.send('welcome'));
    interceptUpgrade(server, guard);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    try {
        assert.equal((await fetch(`http://127.0.0.1:${port}/health`)).status, 200);
        assert.equal((await fetch(`http://127.0.0.1:${port}/api/x`)).status, 403);
        assert.equal((await fetch(`http://127.0.0.1:${port}/api/x`, { headers: { 'x-yabccf-gateway': 'wrong' } })).status, 403);
        assert.equal((await fetch(`http://127.0.0.1:${port}/api/x`, { headers: { 'x-yabccf-gateway': 'S3' } })).status, 200);
        const open = (headers) => new Promise((resolve) => {
            const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers });
            socket.on('message', (data) => { socket.close(); resolve(String(data)); });
            socket.on('error', () => resolve('refused'));
            socket.on('unexpected-response', () => resolve('refused'));
        });
        assert.equal(await open({}), 'refused');
        assert.equal(await open({ 'x-yabccf-gateway': 'S3' }), 'welcome');
    }
    finally {
        server.closeAllConnections();
        server.close();
    }
});

// ---- one real instance ----------------------------------------------------------------------------------------------
test('a real instance: own HOME and database, the group\'s models only, no provider keys, locked to the gateway', { timeout: 120_000 }, async () => {
    process.env.ANTHROPIC_API_KEY = 'MAIN-SECRET-KEY';
    const instances = createInstances({ baseDir: path.join(root, 'users'), mainUrl: () => 'http://127.0.0.1:9', startTimeoutMs: 90_000 });
    const dana = (await admin('POST', '/users', { username: 'dana', password: 'dana-password-1' })).json.user;
    const group = (await admin('POST', '/groups', { name: 'Only A', items: [{ provider: 'claude', modelId: 'claude-a' }] })).json.group;
    await admin('PATCH', `/users/${dana.id}`, { groupId: group.id });
    try {
        const { port, secret } = await instances.ensure(dana.id).catch(async (error) => {
            error.message += `\n--- instance log ---\n${await readFile(instances.paths(dana.id).log, 'utf8').catch(() => '(no log)')}`;
            throw error;
        });
        const url = `http://127.0.0.1:${port}`;
        assert.equal((await fetch(`${url}/health`)).status, 200);
        assert.equal((await fetch(`${url}/api/providers/claude/models`)).status, 403);
        const models = await (await fetch(`${url}/api/providers/claude/models`, { headers: { 'x-yabccf-gateway': secret } })).json();
        const options = (models.data ?? models).models?.OPTIONS ?? (models.data ?? models).OPTIONS;
        assert.deepEqual(options.map((option) => option.value), ['claude-a']);
        // the model row in the instance points back at this server's /v1 with the user's own key, not at the upstream
        const Sqlite = (await import('node:module')).createRequire(path.join(root, 'server', 'x.js'))('better-sqlite3');
        const own = new Sqlite(instances.paths(dana.id).db, { readonly: true });
        const config = JSON.parse(own.prepare("SELECT config_json FROM provider_models WHERE model_id = 'claude-a'").get().config_json);
        own.close();
        assert.equal(config.baseUrl, 'http://127.0.0.1:9');
        assert.match(config.apiKey, /^ck_/);
        assert.equal(db.apiKeysDb.validateApiKey(config.apiKey).id, dana.id);
        const environ = await readFile(`/proc/${await readFile(instances.paths(dana.id).pid, 'utf8')}/environ`, 'utf8');
        assert.equal(environ.includes('MAIN-SECRET-KEY'), false);
        assert.ok(environ.includes('VITE_IS_PLATFORM=true'));
        assert.ok(environ.includes(`HOME=${instances.paths(dana.id).home}`));
        // changing the group updates the running instance without a restart
        await admin('PATCH', `/groups/${group.id}`, { items: [{ provider: 'claude', modelId: 'claude-b' }] });
        await instances.sync(dana.id);
        const after = await (await fetch(`${url}/api/providers/claude/models`, { headers: { 'x-yabccf-gateway': secret } })).json();
        assert.deepEqual(((after.data ?? after).models?.OPTIONS ?? (after.data ?? after).OPTIONS).map((option) => option.value), ['claude-b']);
        assert.equal(instances.stop(dana.id), true);
        await new Promise((resolve) => setTimeout(resolve, 1500));
        await assert.rejects(fetch(`${url}/health`));
    }
    finally {
        instances.stopAll();
        delete process.env.ANTHROPIC_API_KEY;
    }
});

// ---- the real server, end to end ------------------------------------------------------------------------------------
test('the real server: /admin and /chat, first account becomes admin, a created user lands in their own instance', { timeout: 180_000 }, async () => {
    const { spawn } = await import('node:child_process');
    const { mkdir } = await import('node:fs/promises');
    const home = path.join(root, 'real-home');
    await mkdir(home, { recursive: true });
    const probe = http.createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const port = probe.address().port;
    await new Promise((resolve) => probe.close(resolve));
    const env = { PATH: process.env.PATH, HOME: home, DATABASE_PATH: path.join(home, '.cloudcli', 'auth.db'), WORKSPACES_ROOT: path.join(home, 'workspace'), HOST: '127.0.0.1', SERVER_PORT: String(port) };
    let log = '';
    const server = spawn(process.execPath, [path.join(root, 'server', 'index.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    server.stdout.on('data', (chunk) => { log += chunk; });
    server.stderr.on('data', (chunk) => { log += chunk; });
    const exited = new Promise((resolve) => server.once('exit', resolve));
    const url = `http://127.0.0.1:${port}`;
    const send = async (method, route, { token, body } = {}) => {
        const res = await fetch(url + route, { method, redirect: 'manual', headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
        const text = await res.text();
        let json; try { json = JSON.parse(text); } catch { json = undefined; }
        return { status: res.status, json, text, headers: res.headers };
    };
    try {
        for (let i = 0; i < 120; i += 1) {
            if (await fetch(`${url}/health`).then((res) => res.ok, () => false)) break;
            await new Promise((resolve) => setTimeout(resolve, 500));
        }
        assert.equal((await send('GET', '/health')).status, 200, log);
        const adminPage = await send('GET', '/admin');
        assert.equal(adminPage.status, 200);
        assert.match(adminPage.text, /YABCCF admin/);
        assert.equal(adminPage.headers.get('x-frame-options'), 'DENY');
        const chat = await send('GET', '/chat');
        assert.deepEqual([chat.status, chat.headers.get('location')], [302, '/']);
        assert.equal((await send('GET', '/api/admin/status')).status, 401);

        const registered = await send('POST', '/api/auth/register', { body: { username: 'boss', password: 'boss-password-1' } });
        assert.equal(registered.status, 200, registered.text);
        const boss = registered.json.token;
        assert.deepEqual((await send('GET', '/api/admin/status', { token: boss })).json.enabled, false);
        assert.equal((await send('POST', '/api/auth/register', { body: { username: 'intruder', password: 'intruder-pass-1' } })).status, 403); // registration stays closed
        assert.equal((await send('PUT', '/api/admin/mode', { token: boss, body: { enabled: true } })).status, 200);
        const erin = (await send('POST', '/api/admin/users', { token: boss, body: { username: 'erin', password: 'erin-password-1' } })).json.user;
        const erinToken = (await send('POST', '/api/auth/login', { body: { username: 'erin', password: 'erin-password-1' } })).json.token;
        assert.ok(erinToken);

        // erin's /api calls are answered by her own instance (it starts on the first request)
        const projects = await send('GET', '/api/projects', { token: erinToken });
        assert.equal(projects.status, 200, `${projects.text}\n${log}`);
        const own = path.join(home, '.cloudcli', 'users', String(erin.id), 'home', '.cloudcli', 'auth.db');
        assert.ok((await import('node:fs')).existsSync(own), 'the instance has its own database');
        assert.equal((await send('GET', '/api/admin/users', { token: erinToken })).status, 403);
        assert.equal((await send('GET', '/api/admin/users', { token: boss })).json.users.find((user) => user.username === 'erin').instance, 'running');

        const opened = (token) => new Promise((resolve) => {
            const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`);
            socket.on('open', () => { socket.close(); resolve('open'); });
            socket.on('error', () => resolve('refused'));
            socket.on('unexpected-response', () => resolve('refused'));
        });
        assert.equal(await opened(erinToken), 'open');
        assert.equal(await opened(boss), 'open');
        assert.equal(await opened('garbage'), 'refused');

        const instancePid = Number(await readFile(path.join(home, '.cloudcli', 'users', String(erin.id), 'instance.pid'), 'utf8'));
        server.kill('SIGTERM');
        await exited;
        await new Promise((resolve) => setTimeout(resolve, 1500));
        assert.throws(() => process.kill(instancePid, 0), /ESRCH/); // the instance does not outlive the server
    }
    finally {
        server.kill('SIGKILL');
    }
});

// ---- free keys bot (bot/free-keys-bot.mjs) against the real admin API, login and /v1 ---------------------------------------
test('the free-keys bot: one api account and key per Telegram user, rotation, usage, closed sign-ups, blocked accounts', async () => {
    const { createBot, configFromEnv } = await import(pathToFileURL(path.join(here, '..', 'bot', 'free-keys-bot.mjs')).href);
    db.providerModelsDb.createCustomProviderModel('codex', { id: 'sol-test#2', model: 'sol-test', config: { baseUrl: `${upstreamUrl}/v1`, apiKey: 'UP-SOL', upstreamId: 'sol-test' } });
    const config = {
        ...configFromEnv({ TELEGRAM_BOT_TOKEN: 't', YABCCF_URL: base, YABCCF_ADMIN_USER: 'owner', YABCCF_ADMIN_PASS: 'owner-password', PUBLIC_API_URL: 'https://api.example.test/v1/', FREE_MODEL_ID: 'sol-test#2', FREE_GROUP: 'Bot free', FREE_DAILY_TOKENS: '150', FREE_POOL_TOKENS: '1000', FREE_PER_MINUTE: '30', MAX_USERS: '2' }),
        cooldownMs: 0,
    };
    const sent = [];
    const quiet = { info() {}, warn() {}, error() {} };
    const bot = createBot(config, { send: async (chat, text, extra) => { sent.push({ chat, text, extra }); }, log: quiet });
    const say = async (from, text, type = 'private') => { sent.length = 0; await bot.handle({ update_id: 1, message: { text, from: { id: from }, chat: { id: from, type } } }); return sent[0]; };
    const v1 = (key, content, model = 'sol-test') => call('POST', '/v1/chat/completions', { headers: { authorization: `Bearer ${key}` }, body: { model, messages: [{ role: 'user', content }] } });

    const group = await bot.prepare();
    assert.deepEqual(group.limits, { dailyTokens: 150, poolTokens: 1000, perMinute: 30 });
    assert.deepEqual(group.items, [{ provider: 'codex', modelId: 'sol-test#2' }]);

    const help = await say(111, '/start');
    assert.match(help.text, /https:\/\/api\.example\.test\/v1\b/);
    assert.match(help.text, /sol-test/);
    assert.doesNotMatch(help.text, /#2/); // the public name has no suffix

    const first = await say(111, '/key');
    assert.equal(first.extra.parse_mode, 'HTML');
    const key = /<code>(ck_[0-9a-f]{64})<\/code>/.exec(first.text)[1];
    const account = (await admin('GET', '/users')).json.users.find((user) => user.username === 'tg111');
    assert.deepEqual([account.role, account.groupName, account.instance], ['api', 'Bot free', 'none']);
    assert.equal((await v1(key, 'tokens:100')).status, 200);
    assert.equal((await v1(key, 'tokens:10', 'sol-test#2')).status, 200); // the exact id works too

    const again = await say(111, '/key');
    assert.doesNotMatch(again.text, /ck_[0-9a-f]{64}/);
    assert.match(again.text, /уже выдан/);

    const rotated = await say(111, '/newkey');
    const key2 = /<code>(ck_[0-9a-f]{64})<\/code>/.exec(rotated.text)[1];
    assert.notEqual(key2, key);
    assert.equal((await v1(key, 'hi')).status, 401); // the old key is gone
    assert.equal((await v1(key2, 'tokens:50')).status, 200);

    const me = await say(111, '/me');
    assert.match(me.text, /использовано 160 токенов/); // 100 + 10 + 50
    assert.match(me.text, /осталось 0/);
    assert.equal((await v1(key2, 'hi')).status, 429);
    assert.match((await v1(key2, 'hi')).json.error.message, /Daily token limit/);

    assert.equal((await call('GET', '/api/whoami', { headers: { 'x-api-key': key2 } })).status, 403); // a free key never opens a workspace

    await say(222, '/key');
    assert.match((await say(333, '/key')).text, /закончились/); // MAX_USERS 2
    assert.equal((await admin('GET', '/users')).json.users.some((user) => user.username === 'tg333'), false);

    const blocked = (await admin('GET', '/users')).json.users.find((user) => user.username === 'tg222');
    await admin('PATCH', `/users/${blocked.id}`, { active: false });
    assert.match((await say(222, '/newkey')).text, /отключён/);

    assert.equal(await say(444, '/key', 'group'), undefined); // groups are ignored
    assert.equal(await say(111, 'hello'), undefined); // so is plain text
    assert.equal((await say(555, '/me')).text, 'Ключа ещё нет. Набери /key.');
});
