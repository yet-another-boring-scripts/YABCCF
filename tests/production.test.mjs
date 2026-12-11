// Production Server mode: admin API, model groups on /v1, the gateway to per-user instances (HTTP and WebSocket),
// the instance guard, and one real instance started from a copy of the app.
//   node --test tests/production.test.mjs   (CLOUDCLI_APP=<path to @cloudcli-ai/cloudcli> if not the global install)
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, cp, mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const APP = process.env.CLOUDCLI_APP || path.join(execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim(), '@cloudcli-ai', 'cloudcli');
const here = path.dirname(fileURLToPath(import.meta.url));
const root = await mkdtemp(path.join(os.tmpdir(), 'yabccf-prod-'));
process.env.DATABASE_PATH = path.join(root, 'main.db');
process.env.YABCCF_ERROR_LOG = path.join(root, 'gateway-errors.jsonl'); // not the real log of this machine
process.env.YABCCF_QUEUE_WAIT_MS = '0'; // these tests count the instant 429s; the queueing has its own test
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
const { coolDown, isCooling } = await load('modules', 'providers', 'services', 'key-list.js');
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
    const send = () => fetch(base + route, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    const res = await send().catch((error) => { if (error.cause?.code !== 'ECONNRESET') throw error; return send(); }); // a keep-alive socket the busy server already closed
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

test('providers panel: records grouped by endpoint, masked keys, errors per key, test / rest / add / delete', async () => {
    const fake = http.createServer((req, res) => { // GOOD-KEY works; any other key is refused with a text that echoes it
        const good = req.headers.authorization === 'Bearer GOOD-KEY';
        req.resume(); res.writeHead(good ? 200 : 401, { 'content-type': 'application/json' });
        res.end(good ? '{"choices":[{"message":{"content":"ok"}}]}' : `{"error":"invalid ${req.headers.authorization}"}`);
    });
    await new Promise((resolve) => fake.listen(0, '127.0.0.1', resolve));
    try {
        assert.equal((await admin('POST', '/providers', { baseUrl: 'http://example.com/v1', apiKeys: 'KEY-AAAAAAAA', models: [{ name: 'pv-model' }] })).status, 400); // https only
        assert.equal((await admin('POST', '/providers', { baseUrl: 'https://127.0.0.1/v1', apiKeys: 'KEY-AAAAAAAA', models: [{ name: 'pv-model' }] })).status, 400); // not a private network
        assert.equal((await admin('POST', '/providers', { baseUrl: 'https://93.184.216.34/v1', apiKeys: 'short', models: [{ name: 'pv-model' }] })).status, 400);
        const made = await admin('POST', '/providers', { baseUrl: 'https://93.184.216.34/v1', apiKeys: 'KEY-AAAAAAAA\nKEY-BBBBBBBB', models: [{ name: 'pv-model', upstreamId: 'Real Name', providers: ['codex', 'claude'] }] });
        assert.equal(made.status, 201);
        assert.deepEqual(made.json.created.map((r) => [r.provider, r.modelId]), [['codex', 'pv-model#1'], ['claude', 'pv-model#1']]);
        const codex = made.json.created[0].recordId;
        const at = `/providers/records/codex/${codex}`;

        const now = Date.now(), line = (ago, o) => JSON.stringify({ t: new Date(now - ago).toISOString(), kind: 'upstream', record: 'pv-model#1', ...o });
        fs.writeFileSync(process.env.YABCCF_ERROR_LOG, ['{"cut', line(60_000, { key: 'AAAAAA', status: 429, message: 'slow down' }), line(30_000, { key: 'AAAAAA', status: 503, message: 'busy' }),
            line(3 * 86_400_000, { key: 'BBBBBB', status: 500, message: 'old' }), line(1000, { key: 'BBBBBB', status: 200, kind: 'response' }), ''].join('\n'));
        const listed = await admin('GET', '/providers');
        assert.equal(listed.status, 200);
        assert.ok(!listed.text.includes('KEY-AAAAAAAA') && !listed.text.includes('KEY-BBBBBBBB')); // keys are masked in the list
        const host = listed.json.providers.find((p) => p.host === '93.184.216.34');
        assert.equal(host.records.length, 2);
        assert.equal(host.errors, 2);
        assert.deepEqual(host.byStatus, { 429: 1, 503: 1 });
        const rec = host.records.find((r) => r.provider === 'codex');
        assert.equal(rec.upstreamId, 'Real Name');
        assert.deepEqual(rec.keys.map((k) => k.errors), [2, 0]);
        assert.equal(rec.keys[0].last.status, 503);
        assert.deepEqual((await admin('GET', '/errors?record=' + encodeURIComponent('pv-model#1'))).json.errors.map((e) => e.status), [503, 429]); // newest first, the old one is out of the window
        assert.equal((await admin('GET', '/errors?host=93.184.216.34&hours=168')).json.errors.length, 3);
        assert.equal((await admin('GET', `${at}/key/1`)).json.key, 'KEY-BBBBBBBB');
        assert.equal((await admin('GET', `${at}/key/9`)).status, 404);

        assert.equal((await admin('POST', `${at}/keys`, { apiKeys: 'KEY-CCCCCCCC KEY-AAAAAAAA' })).status, 200); // a repeat is not added twice
        const after = db.providerModelsDb.getCustomProviderModel('codex', codex).config;
        assert.equal(after.apiKey, 'KEY-AAAAAAAA\nKEY-BBBBBBBB\nKEY-CCCCCCCC');
        assert.equal(after.upstreamId, 'Real Name'); // changing the keys keeps the name at the provider
        assert.equal((await admin('DELETE', `${at}/key/0`)).status, 200);
        assert.equal(db.providerModelsDb.getCustomProviderModel('codex', codex).config.apiKey, 'KEY-BBBBBBBB\nKEY-CCCCCCCC');
        assert.equal((await admin('DELETE', `${at}/key/0`)).status, 200);
        assert.equal((await admin('DELETE', `${at}/key/0`)).status, 400); // the last key stays

        // the test of a chosen key; a refusal comes back with its text but never with the key
        const live = db.providerModelsDb.createCustomProviderModel('codex', { id: 'pv-live#1', model: 'pv-live', config: { baseUrl: `http://127.0.0.1:${fake.address().port}/v1`, apiKey: 'GOOD-KEY\nBAD-KEY-1234', upstreamId: 'real' } });
        const probe = (index) => admin('POST', `/providers/records/codex/${live.recordId}/key/${index}/test`);
        const good = (await probe(0)).json;
        assert.deepEqual([good.ok, good.text], [true, 'ok']);
        const bad = (await probe(1)).json;
        assert.equal(bad.ok, false); assert.equal(bad.status, 401);
        assert.match(bad.message, /invalid Bearer \*\*\*/);
        assert.ok(!bad.message.includes('BAD-KEY-1234'));

        // a key that rests can be put back to work
        coolDown('GOOD-KEY', 3_600_000);
        const rests = () => admin('GET', '/providers').then((r) => r.json.providers.flatMap((p) => p.records).find((r2) => r2.modelId === 'pv-live#1').keys.map((k) => k.cooling));
        assert.deepEqual(await rests(), [true, false]);
        assert.equal((await admin('POST', `/providers/records/codex/${live.recordId}/key/0/resume`)).status, 200);
        assert.deepEqual(await rests(), [false, false]);
        assert.equal(isCooling('GOOD-KEY'), false);

        assert.equal((await call('GET', '/api/admin/providers', { headers: bearer(db.userDb.createUser('plain-pv', 'x')) })).status, 403);
        assert.equal((await admin('DELETE', `/providers/records/codex/${live.recordId}`)).status, 200);
        assert.equal(db.providerModelsDb.getCustomProviderModel('codex', live.recordId), null);
        for (const r of made.json.created) assert.equal((await admin('DELETE', `/providers/records/${r.provider}/${r.recordId}`)).status, 200);
    }
    finally { fake.closeAllConnections(); fake.close(); }
});

test('donated keys: only a provider of the pool, a working key joins all its records, what passes through it is counted', async () => {
    const hits = { 'OWN-KEY-1234': 0, 'GOOD-KEY-5678': 0 };
    let ownDown = false; // the first key of the record refuses, so the handed-in key has to answer
    const fake = http.createServer((req, res) => {
        const token = String(req.headers.authorization).replace('Bearer ', '');
        req.resume(); req.on('end', () => {
            if (!(token in hits) || (ownDown && token === 'OWN-KEY-1234')) { res.writeHead(401, { 'content-type': 'application/json' }); return res.end('{"error":"bad key"}'); }
            hits[token] += 1;
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end('{"id":"x","object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":4,"completion_tokens":6,"total_tokens":10}}');
        });
    });
    await new Promise((resolve) => fake.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://localhost:${fake.address().port}/v1`; // its own host name: the other tests' records are at 127.0.0.1
    const make = (id, model, extra = {}) => db.providerModelsDb.createCustomProviderModel('codex', { id, model, config: { baseUrl, apiKey: 'OWN-KEY-1234', upstreamId: 'real', ...extra } });
    const one = make('dn-model#1', 'dn-model'), two = make('dn-other#1', 'dn-other');
    const parked = db.providerModelsDb.createCustomProviderModel('codex', { id: 'quarantine:dn-parked#1', model: 'dn-parked', config: { baseUrl: 'http://10.9.9.9/v1', apiKey: 'X-KEY-12345' } });
    const host = 'localhost';
    try {
        const hosts = (await admin('GET', '/donate/hosts')).json.hosts;
        assert.ok(hosts.includes(host));
        assert.ok(!hosts.includes('10.9.9.9')); // quarantine is not a provider of the pool
        assert.equal((await admin('POST', '/donate', { host: '10.9.9.9', apiKey: 'GOOD-KEY-5678' })).status, 400);
        assert.equal((await admin('POST', '/donate', { host, apiKey: 'short' })).status, 400);
        assert.equal((await admin('POST', '/donate', { host, apiKey: 'OWN-KEY-1234' })).status, 409); // already in the pool
        const refused = await admin('POST', '/donate', { host, apiKey: 'WRONG-KEY-0000' });
        assert.deepEqual([refused.json.ok, refused.json.status], [false, 401]);
        assert.equal(db.providerModelsDb.getCustomProviderModel('codex', one.recordId).config.apiKey, 'OWN-KEY-1234');

        hits['GOOD-KEY-5678'] = 0; // the key is tried before it joins
        const taken = await admin('POST', '/donate', { host, apiKey: 'GOOD-KEY-5678' });
        assert.deepEqual([taken.status, taken.json.ok, taken.json.records], [200, true, 2]);
        for (const record of [one, two]) assert.equal(db.providerModelsDb.getCustomProviderModel('codex', record.recordId).config.apiKey, 'OWN-KEY-1234\nGOOD-KEY-5678');
        assert.equal((await admin('POST', '/donate', { host, apiKey: 'GOOD-KEY-5678' })).status, 409);
        assert.equal(db.providerModelsDb.getCustomProviderModel('codex', one.recordId).config.upstreamId, 'real');
        const row = () => admin('GET', '/donate/usage').then((r) => r.json.keys.find((k) => k.hash === taken.json.hash));
        assert.deepEqual([(await row()).tokens, (await row()).present], [0, true]);

        // real requests: the keys take turns, and every answer of the handed-in key adds its tokens to the ledger
        hits['GOOD-KEY-5678'] = 0; ownDown = true;
        const ck = db.apiKeysDb.createApiKey(owner.id, 'dn').apiKey;
        for (let i = 0; i < 4; i++) assert.equal((await call('POST', '/v1/chat/completions', { headers: { 'x-api-key': ck }, body: { model: 'dn-model', messages: [{ role: 'user', content: 'hi' }] } })).status, 200);
        assert.ok(hits['GOOD-KEY-5678'] >= 1);
        const used = await row();
        assert.deepEqual([used.requests, used.tokens], [hits['GOOD-KEY-5678'], hits['GOOD-KEY-5678'] * 10]);
        assert.ok(used.firstAt && used.lastAt);

        ownDown = false;
        assert.equal((await admin('POST', '/donate/probe', { hash: taken.json.hash })).json.ok, true);
        assert.equal((await admin('POST', '/donate/probe', { hash: 'f'.repeat(64) })).status, 404);
        for (const record of [one, two]) db.providerModelsDb.updateCustomProviderModel('codex', record.recordId, { id: record.modelId, model: record.model, config: { apiKey: 'OWN-KEY-1234' } });
        assert.equal((await row()).present, false); // taken out of the pool
    }
    finally {
        for (const record of [one, two, parked]) db.providerModelsDb.deleteCustomProviderModel('codex', record.recordId, '');
        fake.closeAllConnections(); fake.close();
    }
});

test('donated keys: a handed-in key leaves the pool after 7 failures in a row, unless the other keys of its record fail too', async () => {
    const { addDonated, keyFailed, keyWorked } = await load('modules', 'production', 'donated.js');
    const keysOf = (r) => db.providerModelsDb.getCustomProviderModel('codex', r.recordId).config.apiKey;
    const make = (id, apiKey) => db.providerModelsDb.createCustomProviderModel('codex', { id, model: id.replace(/#\d+$/, ''), config: { baseUrl: 'http://dr.invalid/v1', apiKey } });
    const lone = make('dr-a#1', 'OWN-DR-AAAA\nDON-DR-AAAA'), outage = make('dr-b#1', 'OWN-DR-BBBB\nDON-DR-BBBB'), plain = make('dr-c#1', 'OWN-DR-CCCC\nOWN-DR-DDDD');
    try {
        addDonated('DON-DR-AAAA', 'dr.invalid'); addDonated('DON-DR-BBBB', 'dr.invalid');
        for (let i = 0; i < 6; i++) assert.equal(keyFailed('DON-DR-AAAA', ['OWN-DR-AAAA']), false);
        keyWorked('DON-DR-AAAA'); // one answer in between: the count starts again
        for (let i = 0; i < 6; i++) assert.equal(keyFailed('DON-DR-AAAA', ['OWN-DR-AAAA']), false);
        assert.equal(keyFailed('DON-DR-AAAA', ['OWN-DR-AAAA']), true);
        assert.equal(keysOf(lone), 'OWN-DR-AAAA');

        keyFailed('OWN-DR-BBBB', ['DON-DR-BBBB']); // the other key is down at the same time: the provider is down
        for (let i = 0; i < 12; i++) assert.equal(keyFailed('DON-DR-BBBB', ['OWN-DR-BBBB']), false);
        assert.equal(keysOf(outage), 'OWN-DR-BBBB\nDON-DR-BBBB');

        for (let i = 0; i < 12; i++) assert.equal(keyFailed('OWN-DR-CCCC', ['OWN-DR-DDDD']), false); // not a handed-in key: never removed
        assert.equal(keysOf(plain), 'OWN-DR-CCCC\nOWN-DR-DDDD');
    }
    finally { for (const r of [lone, outage, plain]) db.providerModelsDb.deleteCustomProviderModel('codex', r.recordId, ''); }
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
const upstreamHeaders = []; // headers of each request, parallel to upstreamSeen
const brokenKeys = new Set(); // upstream keys that refuse from now on (a test switches them)
const upstream = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
        let body = {};
        try { body = JSON.parse(raw); } catch { /* no body */ }
        upstreamSeen.push(body);
        upstreamHeaders.push(req.headers);
        if (brokenKeys.has((req.headers.authorization || '').slice(7))) { res.writeHead(403, { 'content-type': 'application/json' }); return res.end('{"error":"upstream account xyz is out of quota"}'); }
        if ((req.headers.authorization || '').includes('DEAD')) { res.writeHead(403, { 'content-type': 'application/json' }); return res.end('{"error":"upstream account xyz is out of quota"}'); }
        if ((req.headers.authorization || '').includes('SICK')) { res.writeHead(503, { 'content-type': 'application/json' }); return res.end('{"error":"overloaded"}'); }
        if ((req.headers.authorization || '').includes('GONE')) { res.writeHead(410, { 'content-type': 'application/json' }); return res.end('{"error":"retired"}'); }
        if ((req.headers.authorization || '').includes('REJECT')) { res.writeHead(400, { 'content-type': 'application/json' }); return res.end('{"error":"this model does not take that"}'); }
        const tokens = Number(/^tokens:(\d+)$/.exec(body.messages?.[0]?.content ?? body.input ?? '')?.[1] ?? 0);
        const delay = Number(/^slow:(\d+)$/.exec(body.messages?.[0]?.content ?? '')?.[1] ?? 0); // "slow:300" answers after 300 ms
        if (req.url.endsWith('/responses')) {
            const used = { input_tokens: Math.max(0, tokens - 1), output_tokens: tokens ? 1 : 0, total_tokens: tokens };
            if (body.stream) { res.writeHead(200, { 'content-type': 'text/event-stream' }); return res.end(`event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { usage: used } })}\n\n`); }
            res.writeHead(200, { 'content-type': 'application/json' });
            return res.end(JSON.stringify({ object: 'response', usage: used, stream_options: body.stream_options ?? null }));
        }
        if (delay) return setTimeout(() => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); }, delay);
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
    assert.deepEqual(made.json.group.limits, { dailyTokens: 250, poolTokens: 400, perMinute: 50, concurrent: null, useBalance: false });
    const open = await admin('POST', '/groups', { name: 'Unmetered' });
    assert.deepEqual(open.json.group.limits, { dailyTokens: null, poolTokens: null, perMinute: null, concurrent: null, useBalance: false });
    const patched = await admin('PATCH', `/groups/${open.json.group.id}`, { limits: { perMinute: 7 } });
    assert.deepEqual(patched.json.group.limits, { dailyTokens: null, poolTokens: null, perMinute: 7, concurrent: null, useBalance: false });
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
    assert.deepEqual(usage.limits, { dailyTokens: 250, poolTokens: 400, perMinute: 50, concurrent: null, useBalance: false });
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

// ---- token balance and simultaneous requests ------------------------------------------------------------------------------
test('a group with useBalance spends the balance and stops at zero; the balance endpoint validates', async () => {
    const group = (await admin('POST', '/groups', { name: 'Balance', items: [{ provider: 'codex', modelId: 'gpt-a' }], limits: { useBalance: true } })).json.group;
    assert.equal(group.limits.useBalance, true);
    const cy = (await admin('POST', '/users', { username: 'cy-balance', password: 'cy-password-1', role: 'api', groupId: group.id })).json.user;
    const key = db.apiKeysDb.createApiKey(cy.id, 'v1').apiKey;
    const ask = (content = 'hi', extra = {}) => call('POST', '/v1/chat/completions', { headers: { 'x-api-key': key }, body: { model: 'gpt-a', messages: [{ role: 'user', content }], ...extra } });
    const balance = async () => (await admin('GET', `/users/${cy.id}/usage`)).json.balance;

    const empty = await ask();
    assert.equal(empty.status, 429); // nothing credited yet
    assert.equal(empty.json.error.type, 'insufficient_quota');
    assert.equal(empty.headers.get('retry-after'), null);

    assert.equal((await admin('POST', `/users/${cy.id}/balance`, { add: 150 })).json.balance, 150);
    assert.equal((await ask('tokens:100')).status, 200);
    assert.equal(await balance(), 50);
    assert.equal((await ask('tokens:100')).status, 200); // checked before the call, so the last answer may overdraw: it floors at zero
    assert.equal(await balance(), 0);
    assert.equal((await ask('tokens:100')).status, 429);

    upstreamSeen.length = 0;
    await admin('POST', `/users/${cy.id}/balance`, { set: 1000 });
    assert.equal((await ask('tokens:77', { stream: true })).status, 200);
    assert.deepEqual(upstreamSeen[0].stream_options, { include_usage: true }); // a balance needs the stream's usage too
    assert.equal(await balance(), 923);

    assert.equal((await admin('POST', `/users/${cy.id}/balance`, { add: -5000 })).json.balance, 0);
    assert.equal((await admin('POST', `/users/${cy.id}/balance`, { set: 5 })).json.balance, 5);
    for (const bad of [{}, { add: 1.5 }, { set: -1 }, { add: 1, set: 1 }, { add: '5' }, { add: 1e15 }]) {
        assert.equal((await admin('POST', `/users/${cy.id}/balance`, bad)).status, 400, JSON.stringify(bad));
    }
    assert.equal((await admin('POST', '/users/99999/balance', { add: 1 })).status, 404);
    assert.equal((await admin('GET', '/users')).json.users.find((user) => user.id === cy.id).balance, 5);

    // a group that does not spend the balance ignores it
    await admin('PATCH', `/groups/${group.id}`, { limits: { useBalance: false } });
    assert.equal((await ask('tokens:100')).status, 200);
    assert.equal(await balance(), 5);
    assert.equal((await admin('PATCH', `/groups/${group.id}`, { limits: { useBalance: 'yes' } })).status, 400);
});

test('a group runs a limited number of requests at once; extraConcurrent adds more; a left client frees its slot', async () => {
    const group = (await admin('POST', '/groups', { name: 'Solo', items: [{ provider: 'codex', modelId: 'gpt-a' }], limits: { concurrent: 1 } })).json.group;
    const dee = (await admin('POST', '/users', { username: 'dee-solo', password: 'dee-password-1', role: 'api', groupId: group.id })).json.user;
    const key = db.apiKeysDb.createApiKey(dee.id, 'v1').apiKey;
    const slow = (ms = 300) => call('POST', '/v1/chat/completions', { headers: { 'x-api-key': key }, body: { model: 'gpt-a', messages: [{ role: 'user', content: `slow:${ms}` }] } });
    const statuses = async (count) => (await Promise.all(Array.from({ length: count }, () => slow()))).map((res) => res.status).sort();

    assert.deepEqual(await statuses(2), [200, 429]);
    const refused = (await Promise.all([slow(), slow()])).find((res) => res.status === 429);
    assert.match(refused.json.error.message, /1 at a time/);
    assert.equal(refused.headers.get('retry-after'), '5');
    assert.equal((await slow(10)).status, 200); // the slot is free again

    assert.equal((await admin('PATCH', `/users/${dee.id}`, { extraConcurrent: 1 })).json.user.extraConcurrent, 1);
    assert.deepEqual(await statuses(3), [200, 200, 429]);
    for (const bad of [-1, 101, 1.5, '2']) assert.equal((await admin('PATCH', `/users/${dee.id}`, { extraConcurrent: bad })).status, 400, String(bad));
    await admin('PATCH', `/users/${dee.id}`, { extraConcurrent: 0 });

    const controller = new AbortController();
    const left = fetch(`${base}/v1/chat/completions`, { method: 'POST', signal: controller.signal, headers: { 'x-api-key': key, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'gpt-a', messages: [{ role: 'user', content: 'slow:2000' }] }) }).catch(() => null);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal((await slow(10)).status, 429); // still running
    controller.abort();
    await left;
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal((await slow(10)).status, 200); // gone: the slot is back

    // a limit that is not mentioned keeps its value
    assert.equal((await admin('PATCH', `/groups/${group.id}`, { limits: { perMinute: 9 } })).json.group.limits.concurrent, 1);
    assert.equal((await admin('PATCH', `/groups/${group.id}`, { limits: { concurrent: null } })).json.group.limits.concurrent, null);
});

test('a request over the parallel limit waits for a free slot instead of failing', async () => {
    const group = (await admin('POST', '/groups', { name: 'Queue', items: [{ provider: 'codex', modelId: 'gpt-a' }], limits: { concurrent: 1 } })).json.group;
    const eve = (await admin('POST', '/users', { username: 'eve-queue', password: 'eve-password-1', role: 'api', groupId: group.id })).json.user;
    const key = db.apiKeysDb.createApiKey(eve.id, 'v1').apiKey;
    const slow = (ms) => call('POST', '/v1/chat/completions', { headers: { 'x-api-key': key }, body: { model: 'gpt-a', messages: [{ role: 'user', content: `slow:${ms}` }] } });
    process.env.YABCCF_QUEUE_WAIT_MS = '3000';
    try {
        const started = Date.now();
        const both = await Promise.all([slow(400), slow(10)]);
        assert.deepEqual(both.map((res) => res.status), [200, 200]);
        assert.ok(Date.now() - started >= 380, 'the second one waited for the first'); // 400 ms + its own 10 ms
        process.env.YABCCF_QUEUE_WAIT_MS = '150';
        const tooLong = await Promise.all([slow(600), slow(10)]);
        assert.deepEqual(tooLong.map((res) => res.status).sort(), [200, 429]); // the wait is over before the slot frees
    }
    finally { process.env.YABCCF_QUEUE_WAIT_MS = '0'; }
});


// ---- the keys bot (bot/keys-bot.mjs) against the real admin API, login and /v1 -------------------------------------------
const { createBot, configFromEnv, TIERS } = await import(pathToFileURL(path.join(here, '..', 'bot', 'keys-bot.mjs')).href);
const { parseTokens } = await import(pathToFileURL(path.join(here, '..', 'bot', 'admin.mjs')).href);
let solReady = false; // created on first use: earlier tests list the models of codex and must not see it
const channelMembers = new Set();
const quiet = { info() {}, warn() {}, error() {} };

/** One bot with its own memory, a Telegram that records everything, and a clock the test moves. */
function world(extraEnv = {}, { failBalance = false, reserve = false } = {}) {
    if (!solReady) {
        db.providerModelsDb.createCustomProviderModel('codex', { id: 'sol-test#2', model: 'sol-test', config: { baseUrl: `${upstreamUrl}/v1`, apiKey: 'UP-SOL', upstreamId: 'sol-test' } });
        solReady = true;
    }
    const calls = [];
    const state = { clock: Date.now(), failBalance, uid: 0, github: {}, oauth: {}, oauthSeen: [], donate: { hosts: ['a.example', 'b.example'], accept: true, usage: [], alive: true, calls: [] }, byokCalls: [], byokReply: (method) => (method === 'POST' ? Response.json({ ok: true, status: 200, text: 'ok', recordId: 77 }, { status: 201 }) : Response.json({ ok: true })) };
    const config = {
        ...configFromEnv({
            TELEGRAM_BOT_TOKEN: 't', YABCCF_URL: base, YABCCF_ADMIN_USER: 'owner', YABCCF_ADMIN_PASS: 'owner-password', PUBLIC_API_URL: 'https://api.example.test/v1/',
            MODEL_ID: 'sol-test#2', OWNER_CLAIM_CODE: 'letmein', STATUS_EVERY_MS: '0', PRICE_STARS: '500', SLOT_PRICE_STARS: '100', RICH_MESSAGES: '0', ...extraEnv,
        }),
        stateDb: extraEnv.STATE_DB ?? ':memory:', cooldownMs: 0, broadcastDelayMs: 0,
    };
    const restarts = [];
    const tgOf = (name) => async (method, params) => {
        calls.push({ method, params, bot: name });
        if (state.deadBots?.has(name)) throw Object.assign(new Error(`telegram ${method}: Unauthorized`), { code: 401 });
        if (method === 'sendMessage' && state.blockedChats?.has(params.chat_id)) throw Object.assign(new Error('telegram sendMessage: Forbidden: bot was blocked by the user'), { code: 403 });
        if (method === 'getMe') return { username: 'KeysTestBot' };
        if (method === 'getChat' && state.profiles?.[params.chat_id]) return state.profiles[params.chat_id];
        if (method === 'getUserChatBoosts') return { boosts: state.boosts?.[params.user_id] ?? [] };
        if (method === 'getChatMember') {
            if (params.chat_id === '@broken') throw new Error('chat not found');
            return { status: channelMembers.has(params.user_id) ? 'member' : 'left' };
        }
        return {};
    };
    const tg = tgOf('main');
    const fetchImpl = async (url, init) => {
        if (String(url).includes('/api/admin/byok')) { // the server side of "bring your key" is tested in yabccf-api.test.mjs; here the bot talks to a stand-in
            state.byokCalls.push([init.method, String(url).split('/api/admin')[1], init.body ? JSON.parse(init.body) : null]);
            return state.byokReply(init.method, String(url));
        }
        if (String(url).includes('/api/admin/donate')) { // the server side of handed-in keys is tested above (donated keys); here the bot talks to a stand-in
            const route = String(url).split('/api/admin')[1];
            state.donate.calls.push([init.method, route, init.body ? JSON.parse(init.body) : null]);
            if (route === '/donate/hosts') return Response.json({ hosts: state.donate.hosts });
            if (route === '/donate/usage') return Response.json({ keys: state.donate.usage });
            if (route === '/donate/probe') return Response.json({ ok: state.donate.alive, status: state.donate.alive ? 200 : 401 });
            return Response.json(state.donate.accept ? { ok: true, records: 2 } : { ok: false, status: state.donate.status ?? 401 });
        }
        if (String(url) === 'https://github.com/login/oauth/access_token') { // OAuth: a code (state.oauth[code] = a profile) becomes a token that names the same profile
            const body = JSON.parse(init.body);
            state.oauthSeen.push(body);
            return Response.json(state.oauth[body.code] && body.client_secret === 'sec' ? { access_token: `tok-${body.code}` } : { error: 'bad_verification_code' });
        }
        if (String(url) === 'https://api.github.com/user') {
            const profile = state.oauth[String(init.headers.authorization).replace('Bearer tok-', '')];
            return profile ? Response.json(profile) : Response.json({ message: 'Bad credentials' }, { status: 401 });
        }
        if (String(url).startsWith('https://api.github.com/users/')) {
            const user = state.github[String(url).split('/users/')[1].toLowerCase()];
            return user ? Response.json(user) : Response.json({ message: 'Not Found' }, { status: 404 });
        }
        if (state.failBalance && String(url).endsWith('/balance')) return Response.json({ error: 'down' }, { status: 503 });
        return fetch(url, init).catch((error) => { if (error.cause?.code !== 'ECONNRESET') throw error; return fetch(url, init); }); // a keep-alive socket the busy server already closed
    };
    state.verdict = 'unreachable';
    const verifier = { hasReference: () => true, check: async () => ({ status: state.verdict, score: 50 }), run: async () => ({}), tick: () => {}, busy: () => false, back: async () => {} };
    state.cispayOrders = [];
    state.cispayStatus = {};
    const cispay = { create: async (order) => { state.cispayOrders.push(order); return { id: `cis-${order.orderId}`, payment_url: `https://pay.example/${order.orderId}` }; }, status: async ({ orderId }) => state.cispayStatus[orderId] ?? { status: 'PENDING' }, verify: (raw, signature) => signature === 'good' };
    const bot = createBot(config, { tg, tgReserve: reserve ? tgOf('reserve') : null, cispay: extraEnv.SITE_PRICE_RUB ? cispay : undefined, fetchImpl, now: () => state.clock, log: quiet, restart: () => restarts.push(1), verifier });
    const user = (id) => ({ id, username: `u${id}`, first_name: `N${id}` });
    const texts = (chat) => calls.filter((c) => c.method === 'sendMessage' && c.params.chat_id === chat).map((c) => c.params.text);
    return {
        bot, calls, state, config, restarts,
        say: async (from, text, extra = {}) => { state.uid += 1; await bot.handle({ update_id: state.uid, message: { message_id: state.uid, text, from: user(from), chat: { id: from, type: 'private' }, ...extra } }); return texts(from).at(-1); },
        press: async (from, data) => { state.uid += 1; await bot.handle({ update_id: state.uid, callback_query: { id: `cb${state.uid}`, from: user(from), data } }); return texts(from).at(-1); },
        raw: (update, via) => bot.handle({ update_id: ++state.uid, ...update }, via),
        sayVia: async (via, from, text) => { state.uid += 1; await bot.handle({ update_id: state.uid, message: { message_id: state.uid, text, from: user(from), chat: { id: from, type: 'private' } } }, via); },
        sent: (chat) => calls.filter((c) => c.method === 'sendMessage' && c.params.chat_id === chat).map((c) => [c.bot, c.params.text]),
        texts, last: (chat) => texts(chat).at(-1),
        buttons: (chat) => calls.filter((c) => c.method === 'sendMessage' && c.params.chat_id === chat).at(-1)?.params.reply_markup?.inline_keyboard.flat().map((b) => b.callback_data ?? b.url) ?? [],
        account: async (tgId) => (await admin('GET', '/users')).json.users.find((u) => u.username === `tg${tgId}`),
        usage: async (tgId) => (await admin('GET', `/users/${(await admin('GET', '/users')).json.users.find((u) => u.username === `tg${tgId}`).id}/usage`)).json,
        keyOf: (text) => /<code>(ck_[0-9a-f]{64})<\/code>/.exec(text ?? '')?.[1],
    };
}
const ask = (key, content = 'hi', model = 'sol-test') => call('POST', '/v1/chat/completions', { headers: { authorization: `Bearer ${key}` }, body: { model, messages: [{ role: 'user', content }] } });

test('bot: one group per tier, a trial key with 10M tokens, rotation, one request at a time', async () => {
    const w = world();
    await w.bot.prepare();
    const groups = (await admin('GET', '/groups')).json.groups.filter((g) => g.name.startsWith('Tier '));
    assert.deepEqual(groups.map((g) => [g.limits.concurrent, g.limits.useBalance]), [[1, true], [1, true], [1, true], [2, true], [5, false], [null, false], [5, false], [null, false]]); // the last two are the premium groups of tiers 5 and 6
    assert.ok(groups.every((g) => g.items.length === 1 && g.items[0].modelId === 'sol-test#2'));

    const help = await w.say(111, '/start');
    assert.match(help, /10 млн/);
    assert.match(help, /gpt-6\.1-sol|sol-test/);
    assert.doesNotMatch(help, /#2/); // the public name has no suffix
    assert.equal((await w.account(111)), undefined); // /start alone creates nothing on the server

    const first = await w.say(111, '/key');
    const key = w.keyOf(first);
    assert.ok(key, first);
    assert.match(first, /https:\/\/api\.example\.test\/v1\b/);
    const account = await w.account(111);
    assert.deepEqual([account.role, account.groupName, account.instance], ['api', 'Tier 1 Trial', 'none']);
    assert.equal((await w.usage(111)).balance, TIERS[1].grant);
    assert.equal((await ask(key, 'tokens:1000')).status, 200);
    assert.equal((await w.usage(111)).balance, TIERS[1].grant - 1000);

    assert.match(await w.say(111, '/key'), /уже выдан/);
    const key2 = w.keyOf(await w.say(111, '/newkey'));
    assert.notEqual(key2, key);
    assert.equal((await ask(key, 'hi')).status, 401);
    assert.equal((await w.usage(111)).balance, TIERS[1].grant - 1000); // a new key does not pay the trial twice

    const slow = () => ask(key2, 'slow:300');
    assert.deepEqual((await Promise.all([slow(), slow()])).map((res) => res.status).sort(), [200, 429]); // tiers 1-3 run one request at a time
    assert.equal((await call('GET', '/api/whoami', { headers: { 'x-api-key': key2 } })).status, 403); // a key never opens a workspace

    const me = await w.say(111, '/me');
    assert.match(me, /Тир 1 · Проба/);
    assert.match(me, /Запросов одновременно: 1/);
    assert.equal(await w.say(555, '/me'), 'Ключа ещё нет. Набери /key.');
});

test('bot: tier 2 after 3 days and the channels, then a daily check-in', async () => {
    const w = world({ REQUIRED_CHANNELS: '@news' });
    channelMembers.add(121); // the channels are required for everything, so a member is the only one who gets a key
    await w.bot.prepare();
    await w.say(121, '/key');
    assert.match(await w.say(121, '/checkin'), /Чекин: \+500\D000/); // tier 1 has a check-in too
    assert.equal((await w.usage(121)).balance, TIERS[1].grant + TIERS[1].checkin);
    let text = await w.press(121, 'up:2');
    assert.match(text, /осталось 3/);

    w.state.clock += 3 * 86_400_000;
    text = await w.press(121, 'up:2');
    assert.match(text, /Тир 2 · Участник: \+10 млн/);
    assert.deepEqual([(await w.account(121)).groupName, (await w.usage(121)).balance], ['Tier 2 Member', TIERS[1].grant + TIERS[1].checkin + TIERS[2].grant]);
    assert.match(await w.press(121, 'up:2'), /уже тир/);

    assert.match(await w.say(121, '/checkin'), /\+1 млн/);
    assert.equal((await w.usage(121)).balance, TIERS[1].grant + TIERS[1].checkin + TIERS[2].grant + TIERS[2].checkin);
    assert.match(await w.say(121, '/checkin'), /уже был/);
    w.state.clock += 86_400_000;
    assert.match(await w.say(121, '/checkin'), /\+1 млн/); // the next UTC day
    assert.equal((await w.usage(121)).balance, TIERS[1].grant + TIERS[1].checkin + TIERS[2].grant + 2 * TIERS[2].checkin);

    // a channel the bot cannot read is reported, never skipped
    const strict = world({ REQUIRED_CHANNELS: '@broken' });
    await strict.bot.prepare();
    await strict.say(122, '/key');
    strict.state.clock += 4 * 86_400_000;
    assert.match(await strict.press(122, 'up:2'), /не удалось проверить/);
    assert.equal((await strict.account(122)).groupName, 'Tier 1 Trial');
});

test('bot: tier 3 and 4 applications are decided only by the owner; tier 4 refills every week', async () => {
    const w = world();
    await w.bot.prepare();
    await w.say(131, '/key');
    assert.match(await w.say(131, '/apply'), /с тира 2/); // trial users cannot apply
    w.state.clock += 3 * 86_400_000;
    await w.press(131, 'up:2');
    assert.match(await w.say(131, '/apply'), /не настроен/); // nobody receives applications yet
    assert.equal(await w.say(900, '/owner wrong'), undefined);
    assert.match(await w.say(900, '/owner letmein'), /владелец/);
    assert.equal(await w.say(901, '/owner letmein'), undefined); // the code works once

    assert.match(await w.say(131, '/apply'), /Для чего/);
    assert.match(await w.say(131, 'x'.repeat(1001)), /до 1000/);
    await w.say(131, 'Пишу бота-переводчика');
    const request = w.last(900);
    assert.match(request, /Заявка №1 на тир <b>3 · Одобренный<\/b>/);
    assert.match(request, /id 131/);
    assert.match(request, /Пишу бота-переводчика/);
    assert.deepEqual(w.buttons(900), ['app:ok:1', 'app:no:1']);
    assert.match(await w.say(131, '/apply'), /на рассмотрении/);

    await w.press(131, 'app:ok:1'); // a stranger changes nothing
    assert.equal((await w.account(131)).groupName, 'Tier 2 Member');
    await w.press(900, 'app:ok:1');
    assert.deepEqual([(await w.account(131)).groupName, (await w.usage(131)).balance], ['Tier 3 Approved', TIERS[1].grant + TIERS[2].grant + TIERS[3].grant]);
    assert.match(w.last(131), /одобрена/);
    await w.press(900, 'app:ok:1'); // a second press does not pay again
    assert.equal((await w.usage(131)).balance, TIERS[1].grant + TIERS[2].grant + TIERS[3].grant);
    assert.match(await w.say(131, '/checkin'), /\+5 млн/);

    // a rejection waits a day, and /cancel drops a half-filled form
    await w.say(132, '/key');
    w.state.clock += 3 * 86_400_000;
    await w.press(132, 'up:2');
    await w.say(132, '/apply');
    await w.say(132, 'нужно');
    await w.press(900, 'app:no:2');
    assert.match(w.last(132), /отклонили/);
    assert.match(await w.say(132, '/apply'), /недавно/);
    w.state.clock += 86_400_000 + 1;
    assert.match(await w.say(132, '/apply'), /Для чего/);
    assert.equal(await w.say(132, '/cancel'), 'Отменено.');
    assert.equal(await w.say(132, 'просто текст'), 'Отменено.'); // no form is open any more: nothing happens

    // tier 4: three answers and a selfie, forwarded to the owner and not kept
    assert.match(await w.say(131, '/strict'), /Кто ты/);
    await w.say(131, 'Разработчик');
    await w.say(131, 'Большой агент');
    assert.match(await w.say(131, 'https://github.com/x'), /селфи/);
    assert.match(await w.say(131, 'вот фото'), /Пришли фото/);
    await w.say(131, '', { photo: [{ file_id: 'small' }, { file_id: 'big' }] });
    const photo = w.calls.find((c) => c.method === 'sendPhoto');
    assert.deepEqual([photo.params.chat_id, photo.params.photo], [900, 'big']);
    assert.deepEqual(w.buttons(900), ['app:ok:3', 'app:no:3']);
    const big = TIERS[4].weekly * 4; // earned or bought tokens: approval must not cut them down to the weekly amount
    await admin('POST', `/users/${(await w.account(131)).id}/balance`, { set: big });
    await w.press(900, 'app:ok:3');
    assert.deepEqual([(await w.account(131)).groupName, (await w.usage(131)).balance], ['Tier 4 Verified', big]);
    await admin('POST', `/users/${(await w.account(131)).id}/balance`, { set: TIERS[4].weekly }); // back to the plain case for the weekly refill below
    assert.equal((await w.usage(131)).limits.concurrent, 2);
    assert.match(await w.say(131, '/checkin'), /раз в неделю/);

    const key = w.keyOf(await w.say(131, '/newkey'));
    await ask(key, 'tokens:5000');
    assert.equal((await w.usage(131)).balance, TIERS[4].weekly - 5000);
    w.state.clock += 6 * 86_400_000;
    await w.bot.tick();
    assert.equal((await w.usage(131)).balance, TIERS[4].weekly - 5000); // not yet
    w.state.clock += 86_400_000;
    await w.bot.tick();
    assert.equal((await w.usage(131)).balance, TIERS[4].weekly);
    assert.match(w.last(131), /Недельное пополнение/);
    await w.bot.tick();
    assert.equal(w.texts(131).filter((t) => /Недельное/.test(t)).length, 1); // once per week
});

test('bot: Stars pay for unlimited and extra slots, nothing is applied twice, and time ends it', async () => {
    const w = world();
    await w.bot.prepare();
    const key = w.keyOf(await w.say(141, '/key'));
    assert.deepEqual(w.buttons(141).includes('menu:buy'), true);
    await w.say(141, '/buy');
    assert.deepEqual(w.buttons(141), ['buy:unlimited:stars', 'buy:slot:stars']); // no crypto token: only Stars

    await w.press(141, 'buy:unlimited:stars');
    const invoice = w.calls.find((c) => c.method === 'sendInvoice').params;
    assert.deepEqual([invoice.currency, invoice.prices[0].amount, invoice.payload], ['XTR', 500, 'pay:1']);
    const answers = () => w.calls.filter((c) => c.method === 'answerPreCheckoutQuery').map((c) => c.params.ok);
    await w.raw({ pre_checkout_query: { id: 'a', from: { id: 141 }, invoice_payload: 'pay:1', total_amount: 500, currency: 'XTR' } });
    await w.raw({ pre_checkout_query: { id: 'b', from: { id: 141 }, invoice_payload: 'pay:1', total_amount: 1, currency: 'XTR' } });
    await w.raw({ pre_checkout_query: { id: 'c', from: { id: 999 }, invoice_payload: 'pay:1', total_amount: 500, currency: 'XTR' } });
    await w.raw({ pre_checkout_query: { id: 'd', from: { id: 141 }, invoice_payload: 'pay:99', total_amount: 500, currency: 'XTR' } });
    assert.deepEqual(answers(), [true, false, false, false]);

    const paid = { from: { id: 141 }, chat: { id: 141, type: 'private' }, successful_payment: { invoice_payload: 'pay:1', total_amount: 500, currency: 'XTR', telegram_payment_charge_id: 'ch1' } };
    await w.raw({ message: paid });
    const day30 = 30 * 86_400_000;
    assert.equal((await w.account(141)).groupName, 'Tier 5 Paid');
    assert.match(w.last(141), /Оплата получена/);
    assert.equal(w.bot.store.one('SELECT paid_until FROM people WHERE tg_id = 141').paid_until, w.state.clock + day30);
    await w.raw({ message: paid }); // Telegram may repeat it
    assert.equal(w.bot.store.one('SELECT paid_until FROM people WHERE tg_id = 141').paid_until, w.state.clock + day30);

    const before = (await w.usage(141)).balance;
    assert.equal((await ask(key, 'tokens:700')).status, 200);
    assert.equal((await w.usage(141)).balance, before); // the paid group does not spend the balance
    const fiveAtOnce = await Promise.all(Array.from({ length: 6 }, () => ask(key, 'slow:300')));
    assert.deepEqual(fiveAtOnce.map((r) => r.status).sort(), [200, 200, 200, 200, 200, 429]);

    // a slot adds one more request at once
    await w.press(141, 'buy:slot:stars');
    await w.raw({ message: { from: { id: 141 }, chat: { id: 141, type: 'private' }, successful_payment: { invoice_payload: 'pay:2', total_amount: 100, currency: 'XTR', telegram_payment_charge_id: 'ch2' } } });
    assert.equal((await w.account(141)).extraConcurrent, 1);
    assert.equal((await Promise.all(Array.from({ length: 7 }, () => ask(key, 'slow:300')))).filter((r) => r.status === 200).length, 6);

    // a second purchase extends, not restarts
    await w.press(141, 'buy:unlimited:stars');
    await w.raw({ message: { from: { id: 141 }, chat: { id: 141, type: 'private' }, successful_payment: { invoice_payload: 'pay:3', total_amount: 500, currency: 'XTR', telegram_payment_charge_id: 'ch3' } } });
    assert.equal(w.bot.store.one('SELECT paid_until FROM people WHERE tg_id = 141').paid_until, w.state.clock + 2 * day30);

    // time runs out: back to the trial tier, no slot
    w.state.clock += 2 * day30 + 1000;
    await w.bot.tick();
    const account = await w.account(141);
    assert.deepEqual([account.groupName, account.extraConcurrent], ['Tier 1 Trial', 0]);
    assert.ok(w.texts(141).some((t) => /Безлимит закончился/.test(t)));
    assert.equal((await ask(key, 'hi')).status, 200); // the old balance is still there
});

test('bot: digital goods are sold for Stars only; a crypto token in the env opens nothing', async () => {
    const w = world({ CRYPTO_PAY_TOKEN: 'cp-token', PRICE_USDT: '4.5' });
    await w.bot.prepare();
    await w.say(151, '/key');
    await w.say(151, '/buy');
    assert.deepEqual(w.buttons(151), ['buy:unlimited:stars', 'buy:slot:stars']);
    await w.press(151, 'buy:unlimited:crypto');
    assert.equal(w.bot.store.one('SELECT COUNT(*) AS n FROM payments').n, 0);
});

test('bot: /privacy tells what is kept, /paysupport reaches the owner, /forget deletes a person after a confirmation', async () => {
    const w = world();
    await w.bot.prepare();
    await w.say(9500, '/owner letmein');
    await w.say(160, '/key');
    assert.match(await w.say(160, '/privacy'), /сторонним провайдерам/);
    assert.match(await w.say(160, '/paysupport'), /paysupport что случилось/);
    await w.say(160, '/paysupport платёж не дошёл');
    assert.ok(w.calls.some((c) => c.method === 'sendMessage' && c.params.chat_id === 9500 && /платёж не дошёл/.test(c.params.text)));
    await w.say(160, '/forget');
    assert.ok(w.bot.store.one('SELECT tg_id FROM people WHERE tg_id = 160'), 'nothing is deleted before the confirmation');
    await w.press(160, 'forget:no');
    assert.ok(w.bot.store.one('SELECT tg_id FROM people WHERE tg_id = 160'));
    await w.press(160, 'forget:yes');
    assert.equal(w.bot.store.one('SELECT tg_id FROM people WHERE tg_id = 160'), undefined);
});

test('bot: a person who blocked the bot is not written to again until they write first', async () => {
    const w = world();
    await w.bot.prepare();
    await w.say(9501, '/owner letmein');
    await w.say(162, '/key');
    w.state.blockedChats = new Set([9501]);
    const toOwner = () => w.calls.filter((c) => c.method === 'sendMessage' && c.params.chat_id === 9501).length;
    const before = toOwner();
    await w.say(162, '/paysupport первый вопрос');
    assert.equal(toOwner(), before + 1); // tried once, Telegram said "blocked"
    await w.say(162, '/paysupport второй вопрос');
    assert.equal(toOwner(), before + 1); // no second try
    w.state.blockedChats = new Set();
    await w.say(9501, '/me'); // they are back
    await w.say(162, '/paysupport третий вопрос');
    assert.equal(toOwner(), before + 3); // the answer to /me and the new question
});

test('bot: tokens decided while the server is unreachable are credited later; closed sign-ups; adopted and disabled accounts', async () => {
    const w = world({}, { failBalance: false });
    await w.bot.prepare();
    await w.say(161, '/key');
    w.state.failBalance = true;
    await w.bot.store.run("UPDATE people SET base_tier = 2 WHERE tg_id = 161");
    const reply = await w.say(161, '/checkin');
    assert.match(reply, /Что-то пошло не так/);
    assert.equal(w.bot.store.one('SELECT pending_add FROM people WHERE tg_id = 161').pending_add, TIERS[2].checkin);
    assert.equal((await w.usage(161)).balance, TIERS[1].grant);
    w.state.failBalance = false;
    await w.bot.tick();
    assert.equal((await w.usage(161)).balance, TIERS[1].grant + TIERS[2].checkin);
    assert.equal(w.bot.store.one('SELECT pending_add FROM people WHERE tg_id = 161').pending_add, 0);

    // MAX_PEOPLE
    const small = world({ MAX_PEOPLE: '1' });
    await small.bot.prepare();
    assert.ok(small.keyOf(await small.say(171, '/key')));
    assert.match(await small.say(172, '/key'), /Набор закрыт/);
    assert.equal(await small.account(172), undefined);

    // the account exists on the server but this bot has no memory of it: it is adopted, not duplicated
    const fresh = world();
    await fresh.bot.prepare();
    assert.ok(fresh.keyOf(await fresh.say(161, '/newkey')));
    assert.equal((await admin('GET', '/users')).json.users.filter((u) => u.username === 'tg161').length, 1);

    // an admin disabled the account
    const account = await w.account(171);
    await admin('PATCH', `/users/${account.id}`, { active: false });
    assert.match(await small.say(171, '/newkey'), /отключён/);
    // groups and channels are ignored
    assert.equal(await w.say(181, '/key', { chat: { id: -5, type: 'group' } }), undefined);
});

test('/v1/responses is relayed to the upstream /responses and paid from the balance, streamed or not', async () => {
    const group = (await admin('POST', '/groups', { name: 'Resp', items: [{ provider: 'codex', modelId: 'gpt-a' }], limits: { useBalance: true } })).json.group;
    const zed = (await admin('POST', '/users', { username: 'zed-resp', password: 'zed-password-1', role: 'api', groupId: group.id })).json.user;
    const key = db.apiKeysDb.createApiKey(zed.id, 'v1').apiKey;
    await admin('POST', `/users/${zed.id}/balance`, { set: 1000 });
    const post = (stream, content) => call('POST', '/v1/responses', { headers: { 'x-api-key': key }, body: { model: 'gpt-a', input: content, stream } });
    const plain = await post(false, 'tokens:100');
    assert.equal(plain.status, 200);
    assert.equal(plain.json.stream_options, null);
    assert.equal((await admin('GET', `/users/${zed.id}/usage`)).json.balance, 900);
    assert.equal((await post(true, 'tokens:100')).status, 200);
    assert.equal((await admin('GET', `/users/${zed.id}/usage`)).json.balance, 800); // the stream's response.completed carries the usage
});

test('the client\'s identity headers reach the upstream, its key and other headers do not', async () => {
    const key = db.apiKeysDb.createApiKey(db.userDb.getUserByUsername('zed-resp').id, 'v1').apiKey;
    await admin('POST', `/users/${db.userDb.getUserByUsername('zed-resp').id}/balance`, { set: 1000 });
    const sent = upstreamHeaders.length;
    await call('POST', '/v1/responses', { headers: { 'x-api-key': key, 'user-agent': 'codex_cli_rs/9.9', originator: 'codex_cli_rs', 'x-stainless-lang': 'js', cookie: 'secret=1', 'x-forwarded-for': '1.2.3.4' }, body: { model: 'gpt-a', input: 'tokens:1' } });
    const seen = upstreamHeaders[sent];
    assert.equal(seen['user-agent'], 'codex_cli_rs/9.9');
    assert.equal(seen.originator, 'codex_cli_rs');
    assert.equal(seen['x-stainless-lang'], 'js');
    assert.equal(seen.authorization, 'Bearer UP-G'); // the server's key, not the client's
    assert.equal(seen['x-api-key'], undefined);
    assert.equal(seen.cookie, undefined);
    assert.equal(seen['x-forwarded-for'], undefined);
});

test('a model with several keys keeps using the one that answers, skips a refused key, and hides the upstream\'s errors from users', async () => {
    const make = (id, apiKey) => db.providerModelsDb.createCustomProviderModel('codex', { id, model: id, config: { baseUrl: `${upstreamUrl}/v1`, apiKey } });
    make('gpt-two', 'UP-A1, UP-A2\nUP-A3');
    make('gpt-mixed', 'DEAD-1 UP-OK');
    make('gpt-dead', 'DEAD-9');
    const group = (await admin('POST', '/groups', { name: 'Multi', items: ['gpt-two', 'gpt-mixed', 'gpt-dead'].map((modelId) => ({ provider: 'codex', modelId })) })).json.group;
    const user = (await admin('POST', '/users', { username: 'multi', password: 'multi-password-1', role: 'api', groupId: group.id })).json.user;
    const userKey = db.apiKeysDb.createApiKey(user.id, 'v1').apiKey;
    const ask = (apiKey, model) => call('POST', '/v1/chat/completions', { headers: { 'x-api-key': apiKey }, body: { model, messages: [] } });
    const used = [];
    for (let i = 0; i < 3; i++) used.push((await ask(userKey, 'gpt-two')).json.auth);
    assert.equal(new Set(used).size, 1); // the key that answered stays in use
    // the refused key is tried once, then left alone while the other one works
    const before = upstreamHeaders.length;
    for (let i = 0; i < 3; i++) assert.equal((await ask(userKey, 'gpt-mixed')).json.auth, 'Bearer UP-OK');
    assert.equal(upstreamHeaders.slice(before).filter((h) => h.authorization.includes('DEAD')).length, 1);
    // all keys refused: a user gets one plain message and a 502, an admin the real answer
    const hidden = await ask(userKey, 'gpt-dead');
    assert.equal(hidden.status, 502);
    assert.equal(hidden.json.error.message, 'Ошибка на стороне провайдера, попробуйте позже');
    assert.equal(hidden.text.includes('quota'), false);
    const ownerKey = db.apiKeysDb.createApiKey(owner.id, 'v1').apiKey;
    // seven dead keys: five are tried, then the error
    db.providerModelsDb.createCustomProviderModel('codex', { id: 'gpt-seven', model: 'gpt-seven', config: { baseUrl: `${upstreamUrl}/v1`, apiKey: Array.from({ length: 7 }, (_, i) => `DEAD-S${i}`).join(',') } });
    await admin('PATCH', `/groups/${group.id}`, { items: ['gpt-two', 'gpt-mixed', 'gpt-dead', 'gpt-seven'].map((modelId) => ({ provider: 'codex', modelId })) });
    const tried = upstreamHeaders.length;
    assert.equal((await ask(userKey, 'gpt-seven')).status, 502);
    assert.equal(upstreamHeaders.length - tried, 5);
    const raw = await ask(ownerKey, 'gpt-dead');
    assert.equal(raw.status, 403);
    assert.match(raw.text, /out of quota/);
});

test('a key that answers stays in use, and a request moves to another key the moment it refuses without the user noticing', async () => {
    db.providerModelsDb.createCustomProviderModel('codex', { id: 'gpt-stay', model: 'gpt-stay', config: { baseUrl: `${upstreamUrl}/v1`, apiKey: 'UP-S1 UP-S2 UP-S3' } });
    const group = (await admin('POST', '/groups', { name: 'Stay', items: [{ provider: 'codex', modelId: 'gpt-stay' }] })).json.group;
    const user = (await admin('POST', '/users', { username: 'stay', password: 'stay-password-1', role: 'api', groupId: group.id })).json.user;
    const userKey = db.apiKeysDb.createApiKey(user.id, 'v1').apiKey;
    const ask = () => call('POST', '/v1/chat/completions', { headers: { 'x-api-key': userKey }, body: { model: 'gpt-stay', messages: [] } });
    const first = [];
    for (let i = 0; i < 4; i++) first.push((await ask()).json.auth);
    assert.equal(new Set(first).size, 1);
    brokenKeys.add(first[0].slice(7)); // the key that was serving starts to refuse
    const moved = await ask();
    assert.equal(moved.status, 200); // the same request went on to another key
    assert.notEqual(moved.json.auth, first[0]);
    const after = [];
    for (let i = 0; i < 3; i++) after.push((await ask()).json.auth);
    assert.deepEqual(after, [moved.json.auth, moved.json.auth, moved.json.auth]); // and stays there
});

// ---- the bot's admin panel ---------------------------------------------------------------------------------------------
test('parseTokens reads plain numbers and k / m / b / млн suffixes', () => {
    assert.deepEqual(['500', '5m', '2,5 млн', '1b', '3k', '1 млрд', 'abc', '', '-5', '1.5.2'].map(parseTokens), [500, 5e6, 2.5e6, 1e9, 3000, 1e9, null, null, null, null]);
});

test('admin panel: only admins get it; tokens, tier, unlimited, ban and delete work on the real server', async () => {
    const w = world();
    await w.bot.prepare();
    await w.say(900, '/owner letmein');
    await w.say(7111, '/key');
    assert.doesNotMatch(String(await w.say(7111, '/admin')), /Админ-панель/);
    await w.press(7111, 'adm:home');
    assert.ok(w.calls.some((c) => c.method === 'answerCallbackQuery' && /Только для админов/.test(c.params.text ?? '')));
    assert.match(await w.say(900, '/admin'), /Админ-панель/);
    assert.ok(w.buttons(900).includes('adm:users:all:0'));
    await w.press(900, 'adm:users:all:0');
    assert.ok(w.buttons(900).includes('adm:u:7111'));
    assert.match(await w.press(900, 'adm:u:7111'), /Баланс: <b>5 млн<\/b>/);

    await w.press(900, 'adm:bal:7111:add');
    await w.say(900, '5m');
    assert.equal((await w.usage(7111)).balance, 10e6);
    await w.press(900, 'adm:bal:7111:sub');
    await w.say(900, '2m');
    assert.equal((await w.usage(7111)).balance, 8e6);
    await w.press(900, 'adm:bal:7111:set');
    await w.say(900, 'много');
    assert.match(w.last(900), /нужно число/);
    await w.say(900, '1k'); // the same question is still open
    assert.equal((await w.usage(7111)).balance, 1000);

    await w.press(900, 'adm:tier:7111:3');
    assert.equal((await w.usage(7111)).balance, 1000 + TIERS[3].grant);
    assert.equal(w.bot.store.one('SELECT base_tier FROM people WHERE tg_id = 7111').base_tier, 3);
    await w.press(900, 'adm:paid:7111:30');
    assert.equal((await w.account(7111)).groupId, w.bot.groupIds[5]);
    await w.press(900, 'adm:paid:7111:off');
    assert.equal((await w.account(7111)).groupId, w.bot.groupIds[3]);
    await w.press(900, 'adm:slot:7111:1');
    assert.equal((await w.account(7111)).extraConcurrent, 1);

    await w.press(900, 'adm:ban:7111:1');
    assert.equal((await w.account(7111)).active, false);
    assert.match(await w.say(7111, '/me'), /Доступ закрыт/);
    await w.press(900, 'adm:ban:7111:0');
    assert.equal((await w.account(7111)).active, true);
    assert.match(await w.say(7111, '/me'), /Баланс/);

    await w.press(900, 'adm:rkey:7111');
    assert.equal((await admin('GET', `/users/${(await w.account(7111)).id}/api-keys`)).json.keys.filter((key) => key.name === 'bot').length, 0);
    await w.press(900, 'adm:delok:7111');
    assert.equal(await w.account(7111), undefined);
    assert.equal(w.bot.store.one('SELECT base_tier FROM people WHERE tg_id = 7111').base_tier, 0);
    assert.match(await w.press(900, 'adm:log'), /ban/);
});

test('admin panel: settings apply at once, survive a restart, and tier limits reach the server', async () => {
    const stateDb = path.join(os.tmpdir(), `keys-bot-${process.pid}-${Date.now()}.sqlite`);
    const w = world({ STATE_DB: stateDb });
    await w.bot.prepare();
    await w.say(900, '/owner letmein');
    await w.say(7121, '/start');
    await w.press(900, 'adm:set:price_unlimited_stars');
    await w.say(900, 'abc');
    assert.match(w.last(900), /нужно целое число/);
    await w.say(900, '777');
    assert.match(await w.say(7121, '/buy'), /Безлимит/);
    assert.ok(w.buttons(7121).includes('buy:unlimited:stars'));
    assert.match(w.calls.filter((c) => c.method === 'sendMessage' && c.params.chat_id === 7121).at(-1).params.reply_markup.inline_keyboard.flat().map((b) => b.text).join(' '), /777 ⭐/);


    await w.press(900, 'adm:set:t4_concurrent');
    await w.say(900, '3');
    assert.equal((await admin('GET', '/groups')).json.groups.find((g) => g.name === 'Tier 4 Verified').limits.concurrent, 3);
    await w.press(900, 'adm:set:channels');
    await w.say(900, '@alpha1, -1001234567890');
    assert.deepEqual(w.bot.admin.FIELDS.channels.read(), '@alpha1, -1001234567890');
    await w.press(900, 'adm:set:tier2_days');
    await w.say(900, '1');
    channelMembers.add(7121); channelMembers.add(7122);
    assert.match(await w.say(7121, '/tiers'), /Нужно: 1 дн\./);
    await w.press(900, 'adm:set:signups');
    assert.match(await w.say(7122, '/key'), /Набор закрыт/);
    assert.equal(await w.account(7122), undefined);
    await w.press(900, 'adm:set:signups');

    // a new bot on the same file starts with the panel's values, and puts the saved tier limit on the server again
    await admin('PATCH', `/groups/${w.bot.groupIds[4]}`, { limits: { concurrent: 2 } });
    const again = world({ STATE_DB: stateDb, PRICE_STARS: '500' });
    await again.bot.prepare();
    assert.ok(again.buttons(7121).length >= 0);
    await again.say(7121, '/buy');
    assert.match(again.calls.filter((c) => c.method === 'sendMessage' && c.params.chat_id === 7121).at(-1).params.reply_markup.inline_keyboard.flat().map((b) => b.text).join(' '), /777 ⭐/);
    assert.equal((await admin('GET', '/groups')).json.groups.find((g) => g.name === 'Tier 4 Verified').limits.concurrent, 3);
    await admin('PATCH', `/groups/${w.bot.groupIds[4]}`, { limits: { concurrent: 2 } });
    again.bot.store.close();
    w.bot.store.close();
});

test('admin panel: broadcast skips banned people, admins can be added, applications, restart and the log', async () => {
    const w = world();
    await w.bot.prepare();
    await w.say(900, '/owner letmein');
    for (const id of [7211, 7212, 7213]) await w.say(id, '/key');
    await w.press(900, 'adm:ban:7212:1');
    await w.press(900, 'adm:bcf:all');
    await w.say(900, 'Привет <b>всем</b>');
    await w.press(900, 'adm:bcgo');
    await w.bot.admin.idle();
    assert.ok(w.texts(7211).includes('Привет <b>всем</b>'));
    assert.ok(!w.texts(7212).includes('Привет <b>всем</b>'));
    assert.match(w.last(900), /доставлено 3/); // 7211, 7213 and the owner; the banned 7212 is skipped

    await w.press(900, 'adm:addadmin');
    await w.say(900, '7213');
    assert.match(await w.say(7213, '/admin'), /Админ-панель/);
    await w.press(7213, 'adm:admins');
    assert.doesNotMatch(String(w.last(7213)), /Админы/); // adding admins is the owner's
    await w.press(7213, 'adm:users:all:0');
    assert.ok(w.buttons(7213).includes('adm:u:7211'));

    w.state.clock += 3 * 86_400_000;
    await w.press(7211, 'up:2');
    await w.press(7211, 'apply:3');
    await w.say(7211, 'Нужен доступ для работы');
    const id = w.bot.store.one("SELECT id FROM applications WHERE status = 'pending'").id;
    assert.match(await w.press(7213, 'adm:apps'), new RegExp(`№${id}`));
    await w.press(7213, `app:ok:${id}`); // an admin decides, not only the owner
    assert.equal(w.bot.store.one('SELECT base_tier FROM people WHERE tg_id = 7211').base_tier, 3);

    assert.match(await w.press(900, 'adm:stats'), /Людей: 4/);
    assert.match(await w.press(900, 'adm:server'), /на связи/);
    await w.press(900, 'adm:restartok');
    assert.equal(w.restarts.length, 1);
    await w.press(7213, 'adm:restartok');
    assert.equal(w.restarts.length, 2); // an admin may restart too
    assert.match(await w.press(900, 'adm:log'), /broadcast/);
});

test('a group\'s system prompt is added after the client\'s own on all three protocols, never for admins, and is managed by the admin API', async () => {
    const items = [{ provider: 'claude', modelId: 'claude-a' }, { provider: 'codex', modelId: 'gpt-a' }];
    const made = await admin('POST', '/groups', { name: 'Prompted', items, systemPrompt: '  GROUP RULES  ' });
    assert.equal(made.json.group.systemPrompt, 'GROUP RULES');
    const group = made.json.group;
    const user = (await admin('POST', '/users', { username: 'prompty', password: 'prompty-password-1', role: 'api', groupId: group.id })).json.user;
    const key = db.apiKeysDb.createApiKey(user.id, 'v1').apiKey;
    const post = async (apiKey, route, body) => { const before = upstreamSeen.length; const res = await call('POST', route, { headers: { 'x-api-key': apiKey }, body }); assert.equal(res.status, 200); return upstreamSeen[before]; };

    assert.deepEqual((await post(key, '/v1/responses', { model: 'gpt-a', input: 'hi', instructions: 'CLIENT' })).instructions, 'CLIENT\n\nGROUP RULES');
    assert.equal((await post(key, '/v1/responses', { model: 'gpt-a', input: 'hi' })).instructions, 'GROUP RULES');
    assert.deepEqual((await post(key, '/v1/chat/completions', { model: 'gpt-a', messages: [{ role: 'system', content: 'CLIENT' }, { role: 'user', content: 'hi' }] })).messages.map((m) => [m.role, m.content]), [['system', 'CLIENT'], ['system', 'GROUP RULES'], ['user', 'hi']]);
    assert.deepEqual((await post(key, '/v1/chat/completions', { model: 'gpt-a', messages: [{ role: 'user', content: 'hi' }] })).messages.map((m) => m.role), ['system', 'user']);
    assert.equal((await post(key, '/v1/messages', { model: 'claude-a', max_tokens: 1, messages: [], system: 'CLIENT' })).system, 'CLIENT\n\nGROUP RULES');
    assert.deepEqual((await post(key, '/v1/messages', { model: 'claude-a', max_tokens: 1, messages: [], system: [{ type: 'text', text: 'CLIENT' }] })).system, [{ type: 'text', text: 'CLIENT' }, { type: 'text', text: 'GROUP RULES' }]);
    assert.equal((await post(key, '/v1/messages', { model: 'claude-a', max_tokens: 1, messages: [] })).system, 'GROUP RULES');

    const ownerKey = db.apiKeysDb.createApiKey(owner.id, 'v1').apiKey;
    assert.equal((await post(ownerKey, '/v1/responses', { model: 'gpt-a', input: 'hi', instructions: 'CLIENT' })).instructions, 'CLIENT'); // admins are untouched

    // a patch that does not mention it keeps it; null clears it; too long is refused
    assert.equal((await admin('PATCH', `/groups/${group.id}`, { limits: { perMinute: 100 } })).json.group.systemPrompt, 'GROUP RULES');
    assert.equal((await admin('PATCH', `/groups/${group.id}`, { systemPrompt: 'x'.repeat(8001) })).status, 400);
    assert.equal((await admin('PATCH', `/groups/${group.id}`, { systemPrompt: null })).json.group.systemPrompt, null);
    assert.equal((await post(key, '/v1/responses', { model: 'gpt-a', input: 'hi', instructions: 'CLIENT' })).instructions, 'CLIENT');
});

test('admin panel: the system prompt goes on every tier group, can be switched off, is restored at start, and stays out of the log', async () => {
    const stateDb = path.join(os.tmpdir(), `keys-bot-prompt-${process.pid}-${Date.now()}.sqlite`);
    const w = world({ STATE_DB: stateDb });
    await w.bot.prepare();
    await w.say(900, '/owner letmein');
    const tiers = async () => (await admin('GET', '/groups')).json.groups.filter((group) => /^Tier [1-5] /.test(group.name)); // tier 6 never gets the prompt; tier 5 has a premium group too
    const all = async (value) => (await tiers()).length === 6 && (await tiers()).every((group) => group.systemPrompt === value);
    assert.match(await w.press(900, 'adm:prompt'), /Промпта нет/);
    await w.press(900, 'adm:set:system_prompt');
    await w.say(900, 'SECRET PITCH\nline two');
    assert.ok(await all('SECRET PITCH\nline two'));
    assert.match(await w.press(900, 'adm:prompt'), /включён/);
    await w.press(900, 'adm:set:prompt_on');
    assert.ok(await all(null));
    await w.press(900, 'adm:set:prompt_on');
    assert.ok(await all('SECRET PITCH\nline two'));
    assert.ok(w.bot.store.all('SELECT detail FROM audit').every((row) => !row.detail.includes('SECRET')));

    for (const group of await tiers()) await admin('PATCH', `/groups/${group.id}`, { systemPrompt: null });
    const again = world({ STATE_DB: stateDb });
    await again.bot.prepare(); // the saved prompt is put back
    assert.ok(await all('SECRET PITCH\nline two'));

    await w.press(900, 'adm:promptdel');
    assert.ok(await all(null));
    again.bot.store.close();
    w.bot.store.close();
});

test('tier 6: only the owner hands it out, it never ends or is bought, and it needs no balance', async () => {
    const w = world();
    await w.bot.prepare();
    await w.say(900, '/owner letmein');
    await w.say(8001, '/key'); // a future admin
    await w.say(8002, '/key');
    await w.press(900, 'adm:addadmin');
    await w.say(900, '8001');
    assert.ok(w.bot.groupIds[6]);
    assert.doesNotMatch(await w.say(8002, '/tiers'), /Безлимитище/); // not on the public list
    await w.press(8001, 'adm:tier:8002:6'); // an admin may not
    assert.equal(w.bot.store.one('SELECT base_tier FROM people WHERE tg_id = 8002').base_tier, 1);
    await w.press(900, 'adm:tier:8002:6');
    assert.equal((await w.account(8002)).groupId, w.bot.groupIds[6]);
    assert.match(await w.say(8002, '/me'), /Тир 6 · Безлимитище\nТокены: без лимита\n[\s\S]*Запросов одновременно: без ограничений/);
    assert.doesNotMatch(await w.say(8002, '/me'), /1970/);
    // unlimited: the balance is not spent and an empty balance does not stop it
    const key = w.keyOf(await w.say(8002, '/newkey'));
    await w.press(900, 'adm:bal:8002:set');
    await w.say(900, '1');
    const post = () => call('POST', '/v1/chat/completions', { headers: { 'x-api-key': key }, body: { model: 'sol-test', messages: [{ role: 'user', content: 'tokens:500' }] } });
    assert.equal((await post()).status, 200);
    assert.equal((await post()).status, 200);
    const slow = () => call('POST', '/v1/chat/completions', { headers: { 'x-api-key': key }, body: { model: 'sol-test', messages: [{ role: 'user', content: 'slow:300' }] } });
    assert.deepEqual((await Promise.all([slow(), slow(), slow(), slow(), slow()])).map((res) => res.status), [200, 200, 200, 200, 200]); // no cap on parallel requests
    w.state.clock += 400 * 86_400_000; // paid time never matters here
    await w.bot.tick();
    assert.equal((await w.account(8002)).groupId, w.bot.groupIds[6]);
    assert.ok(!w.texts(8002).some((text) => /Безлимит закончился/.test(text)));
    await w.press(900, 'adm:tier:8002:3'); // the owner can take it back
    assert.equal((await w.account(8002)).groupId, w.bot.groupIds[3]);
});

test('referrals: both are paid after the wait, a request and the channels; once, with a cap, never for self, old users or a banned inviter', async () => {
    const w = world({ REQUIRED_CHANNELS: '@news', REF_ON: '1', REF_TIERS: 'none' }); // early tiers have a test of their own
    [9100, 9101, 9102, 9103].forEach((id) => channelMembers.add(id));
    await w.bot.prepare();
    await w.say(9000, '/owner letmein');
    await w.say(9100, '/key');
    assert.match(await w.say(9100, '/ref'), /https:\/\/t\.me\/KeysTestBot\?start=ref9100/);

    assert.doesNotMatch(await w.say(9102, '/start ref9102') ?? '', /пригласил друг/); // nobody invites themselves
    assert.match(await w.say(9101, '/start ref9100'), /Тебя пригласил друг[\s\S]*\+50 млн/);
    await w.say(9100, '/start ref9101'); // an old user cannot be re-linked
    assert.equal(w.bot.store.one('SELECT referrer FROM people WHERE tg_id = 9100').referrer, null);
    const key = w.keyOf(await w.say(9101, '/key'));
    const balance = async (id) => (await w.usage(id)).balance;
    const step = async (minutes = 11) => { w.state.clock += minutes * 60_000; await w.bot.tick(); };
    const status = (id) => w.bot.store.one('SELECT ref_status AS s FROM people WHERE tg_id = ?', id).s;

    await step(30); // not an hour yet
    assert.equal(status(9101), 'pending');
    await step(31); // an hour, but no request and not in the channel
    assert.equal(status(9101), 'pending');
    assert.equal((await ask(key)).status, 200);
    channelMembers.delete(9101); // leaves the channels: the key is switched off and nothing is paid
    await step();
    assert.equal(status(9101), 'pending'); // still not in the channel
    assert.equal((await ask(key)).status, 401);
    channelMembers.add(9101);
    const [inviterBefore, invitedBefore] = [await balance(9100), await balance(9101)];
    await step();
    assert.equal(status(9101), 'paid');
    assert.ok(w.bot.store.one('SELECT ref_paid_at AS at FROM people WHERE tg_id = 9101').at > 0); // the contest counts by this moment
    assert.deepEqual([await balance(9100) - inviterBefore, await balance(9101) - invitedBefore], [100_000_000, 50_000_000]);
    assert.match(w.last(9100), /\+100 млн/);
    await step();
    await step();
    assert.deepEqual([await balance(9100) - inviterBefore, await balance(9101) - invitedBefore], [100_000_000, 50_000_000]); // paid once

    // the cap: friends beyond it get their bonus, the inviter does not
    await w.press(9000, 'adm:ref');
    assert.match(w.last(9000), /Рефералка[\s\S]*100 млн[\s\S]*засчитано: 1/);
    await w.press(9000, 'adm:set:ref_max');
    await w.say(9000, '1');
    await w.say(9103, '/start ref9100');
    const key3 = w.keyOf(await w.say(9103, '/key'));
    channelMembers.add(9103);
    assert.equal((await ask(key3)).status, 200);
    const [afterCapInviter, afterCapInvited] = [await balance(9100), await balance(9103)];
    await step(61);
    assert.equal(status(9103), 'capped');
    assert.deepEqual([await balance(9100) - afterCapInviter, await balance(9103) - afterCapInvited], [0, 50_000_000]);

    // a banned inviter cancels it; a switched-off program starts nothing
    await w.say(9110, '/key');
    w.bot.store.run('UPDATE people SET banned = 1 WHERE tg_id = 9110');
    await w.say(9111, '/start ref9110');
    await w.say(9111, '/key');
    await step(61);
    assert.equal(status(9111), 'void');
    await w.press(9000, 'adm:set:ref_on');
    await w.say(9112, '/start ref9100');
    assert.equal(w.bot.store.one('SELECT referrer FROM people WHERE tg_id = 9112').referrer, null);
    assert.match(await w.say(9100, '/ref'), /выключена/);
});

test('referral contest: the owner starts it, /top shows the standings, the best inviters get the prizes once, a stop pays nothing', async () => {
    const w = world({ REF_ON: '1' });
    await w.bot.prepare();
    await w.say(9000, '/owner letmein');
    for (const id of [9201, 9202, 9203, 9211, 9212, 9213, 9214, 9215, 9216]) await w.say(id, '/key');
    const counted = (friend, inviter, at) => w.bot.store.run("UPDATE people SET referrer = ?, ref_status = 'paid', ref_paid_at = ? WHERE tg_id = ?", inviter, at, friend);
    const heard = w.texts(9201).length;
    await w.say(9201, '/contest');
    assert.equal(w.texts(9201).length, heard); // only for admins: no answer
    assert.match(await w.say(9201, '/top'), /рефконкурса нет/);
    assert.match(await w.say(9000, '/contest start 0 30d'), /Не понял/);
    assert.match(await w.say(9000, '/contest start 7 30d 7d 500m'), /запущен до/);
    assert.match(await w.say(9000, '/contest start 7 30d'), /уже идёт/);
    assert.match(await w.say(9201, '/ref'), /Идёт рефконкурс/);
    assert.match(await w.say(9201, '/top'), /Пока никого/);

    const start = w.state.clock;
    counted(9214, 9203, start - 1000); // counted before the contest: does not count
    counted(9211, 9201, start + 1000);
    counted(9212, 9201, start + 2000);
    counted(9213, 9202, start + 3000);
    counted(9216, 9203, start + 4000); // same number as 9202 but later
    counted(9215, 9203, start + 5000);
    w.bot.store.run('UPDATE people SET banned = 1 WHERE tg_id = 9215'); // a banned friend does not count
    const top = await w.say(9203, '/top');
    assert.match(top, /🥇 \S+ — 2\n🥈 \S+ — 1\n🥉 \S+ — 1/);
    assert.match(top, /Ты на 3 месте, друзей: 1/);
    assert.match(await w.say(9211, '/top'), /нет засчитанных друзей/);

    const before = (await w.usage(9203)).balance;
    w.state.clock += 8 * 86_400_000;
    await w.bot.tick();
    assert.match(w.last(9201), /занял 1 место[\s\S]*30 дн\. безлимита/);
    assert.match(w.last(9202), /занял 2 место[\s\S]*7 дн\. безлимита/);
    assert.match(w.last(9203), /занял 3 место[\s\S]*500 млн токенов/);
    assert.equal((await w.account(9201)).groupId, w.bot.groupIds[5]);
    assert.equal((await w.usage(9203)).balance - before, 500_000_000);
    assert.match(w.last(9000), /Рефконкурс завершён[\s\S]*1\. [\s\S]*2\. [\s\S]*3\. /);
    const sentBefore = w.sent.length;
    await w.bot.tick();
    assert.equal((await w.usage(9203)).balance - before, 500_000_000); // paid once
    assert.equal(w.sent.length, sentBefore);
    assert.match(await w.say(9201, '/top'), /Рефконкурс завершён[\s\S]*🥇/);

    // a new contest can be cancelled: nobody is paid
    assert.match(await w.say(9000, '/contest start 3 5d'), /запущен/);
    counted(9211, 9202, w.state.clock + 1000);
    assert.match(await w.say(9000, '/contest stop'), /отменён/);
    w.state.clock += 5 * 86_400_000;
    await w.bot.tick();
    assert.match(await w.say(9201, '/top'), /рефконкурса нет/);
    assert.ok(!w.texts(9202).some((text) => /занял 1 место/.test(text)));
});

test('github bonus: an account 12+ months old with the personal code in its bio gives 5M once; younger, copied or reused accounts get nothing', async () => {
    const w = world();
    await w.bot.prepare();
    const balance = async (id) => (await w.usage(id)).balance;
    const created = (days) => new Date(w.state.clock - days * 86_400_000).toISOString();
    for (const id of [9401, 9402]) await w.say(id, '/key');
    const code = /yabccf-[0-9a-f]{8}/.exec(await w.say(9401, '/github'))[0];
    const other = /yabccf-[0-9a-f]{8}/.exec(await w.say(9402, '/github'))[0];
    assert.notEqual(code, other); // the code is personal
    assert.match(await w.say(9401, '/github nobody'), /нет/);
    assert.match(await w.say(9401, '/github bad_login!'), /выглядит неверно/);

    w.state.github.veteran = { id: 7, login: 'Veteran', type: 'User', created_at: created(400), bio: null };
    const before = await balance(9401);
    assert.match(await w.say(9401, '/github veteran'), /нет кода/); // owning the profile is what counts
    w.state.github.veteran.bio = `hello ${other}`; // somebody else's code
    assert.match(await w.say(9401, '/github veteran'), /нет кода/);
    w.state.github.veteran.bio = `hello ${code}`;
    assert.match(await w.say(9401, '/github https://github.com/veteran'), /старше 12 месяцев: \+5 млн/);
    assert.equal(await balance(9401) - before, 5_000_000);
    assert.match(await w.say(9401, '/github veteran'), /уже получен/);
    assert.equal(await balance(9401) - before, 5_000_000);

    // the same GitHub account cannot pay a second Telegram account, even with both codes in the bio
    w.state.github.veteran.bio = `${code} ${other}`;
    assert.match(await w.say(9402, '/github veteran'), /уже получил бонус/);
    // and not after the first person deletes their data and comes back
    await w.say(9401, '/forget');
    await w.press(9401, 'forget:yes');
    await w.say(9401, '/key');
    assert.match(await w.say(9401, '/github veteran'), /уже получил бонус/);

    // younger than 12 months and an organization: nothing
    w.state.github.fresh = { id: 8, login: 'fresh', type: 'User', created_at: created(100), bio: other };
    const before2 = await balance(9402);
    assert.match(await w.say(9402, '/github fresh'), /меньше 12 месяцев[\s\S]*станет доступен/);
    w.state.github.corp = { id: 9, login: 'corp', type: 'Organization', created_at: created(900), bio: other };
    assert.match(await w.say(9402, '/github corp'), /не организация/);
    assert.equal(await balance(9402), before2);
    // 12 months and a day counts
    w.state.github.edge = { id: 10, login: 'edge', type: 'User', created_at: created(366), bio: other };
    assert.match(await w.say(9402, '/github edge'), /\+5 млн/);
});

test('a gateway plugin can kill a key for an error text: the key leaves the model and the next key answers', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-plugins-'));
    fs.writeFileSync(path.join(dir, 'dead.mjs'), "export default { onUpstreamError: ({ text }) => (/out of quota/.test(text) ? 'kill' : null) };");
    process.env.YABCCF_PLUGINS = dir;
    try {
        const record = db.providerModelsDb.createCustomProviderModel('codex', { id: 'gpt-kill', model: 'gpt-kill', config: { baseUrl: `${upstreamUrl}/v1`, apiKey: 'DEAD-K1 UP-K2', upstreamId: 'sol-test' } });
        const group = (await admin('POST', '/groups', { name: 'Kill', items: [{ provider: 'codex', modelId: 'gpt-kill' }] })).json.group;
        const user = (await admin('POST', '/users', { username: 'killer', password: 'killer-password-1', role: 'api', groupId: group.id })).json.user;
        const userKey = db.apiKeysDb.createApiKey(user.id, 'v1').apiKey;
        const ask = () => call('POST', '/v1/chat/completions', { headers: { 'x-api-key': userKey }, body: { model: 'gpt-kill', messages: [] } });
        const answers = [(await ask()).json.auth, (await ask()).json.auth];
        assert.deepEqual(answers, ['Bearer UP-K2', 'Bearer UP-K2']);
        const left = db.providerModelsDb.getCustomProviderModel('codex', record.recordId).config;
        assert.deepEqual([left.apiKey, left.upstreamId], ['UP-K2', 'sol-test']); // the dead key is gone, the rest stays
    }
    finally { delete process.env.YABCCF_PLUGINS; }
});

test('a model with its own daily quota in a group is not paid from the balance and stops at its quota', async () => {
    db.providerModelsDb.createCustomProviderModel('codex', { id: 'quota-m', model: 'quota-m', config: { baseUrl: `${upstreamUrl}/v1`, apiKey: 'UP-Q' } });
    const group = (await admin('POST', '/groups', { name: 'Quota', items: [{ provider: 'codex', modelId: 'sol-test#2' }, { provider: 'codex', modelId: 'quota-m', dailyTokens: 800 }], limits: { useBalance: true } })).json.group;
    assert.equal(group.items.find((item) => item.modelId === 'quota-m').dailyTokens, 800);
    assert.equal((await admin('POST', '/groups', { name: 'Bad', items: [{ provider: 'codex', modelId: 'quota-m', dailyTokens: 0 }] })).status, 400);
    const user = (await admin('POST', '/users', { username: 'quota-user', password: 'quota-password-1', role: 'api', groupId: group.id })).json.user;
    const key = db.apiKeysDb.createApiKey(user.id, 'v1').apiKey;
    await admin('POST', `/users/${user.id}/balance`, { set: 0 });
    const post = (model) => call('POST', '/v1/chat/completions', { headers: { 'x-api-key': key }, body: { model, messages: [{ role: 'user', content: 'tokens:500' }] } });
    assert.equal((await post('sol-test')).status, 429); // the paid model needs a balance
    assert.equal((await post('quota-m')).status, 200); // the quota model does not
    assert.equal((await post('quota-m')).status, 200);
    assert.equal((await post('quota-m')).status, 429); // 1000 tokens used, the quota is 800
    const usage = (await admin('GET', `/users/${user.id}/usage`)).json;
    assert.deepEqual([usage.balance, usage.extraTokens >= 800], [0, true]);
});

test('bot: extra models get each tier\'s quota, /me shows it, and /status scans through the gateway and limits refreshing', async () => {
    db.providerModelsDb.createCustomProviderModel('codex', { id: 'extra-a', model: 'extra-a', config: { baseUrl: `${upstreamUrl}/v1`, apiKey: 'UP-X' } });
    db.providerModelsDb.createCustomProviderModel('codex', { id: 'extra-f', model: 'extra-f', config: { baseUrl: `${upstreamUrl}/v1`, apiKey: 'UP-F' } });
    db.providerModelsDb.createCustomProviderModel('claude', { id: 'extra-a#2', model: 'extra-a#2', config: { baseUrl: upstreamUrl, apiKey: 'UP-C' } });
    const bare = { TELEGRAM_BOT_TOKEN: 't', YABCCF_URL: base, YABCCF_ADMIN_USER: 'owner', YABCCF_ADMIN_PASS: 'owner-password', PUBLIC_API_URL: 'https://api.example.test/v1/', MODEL_ID: 'sol-test#2' };
    assert.equal(configFromEnv(bare).frontierFrom, 1); // by default every model is open on every tier
    assert.equal(configFromEnv({ ...bare, FRONTIER_FROM: '4' }).frontierFrom, 4);
    const w = world({ EXTRA_MODELS: 'extra-a,extra-f', FRONTIER_MODELS: 'extra-f', FRONTIER_FROM: '4', CLAUDE_MODELS: 'extra-a#2', STATUS_EVERY_MS: '600000' });
    await w.bot.prepare();
    const groups = (await admin('GET', '/groups')).json.groups;
    const quota = (name) => groups.find((group) => group.name === name).items.find((item) => item.modelId === 'extra-a')?.dailyTokens ?? null;
    assert.deepEqual(['Tier 1 Trial', 'Tier 2 Member', 'Tier 3 Approved', 'Tier 4 Verified', 'Tier 5 Paid', 'Tier 6 Elite'].map(quota), [5_000_000, 30_000_000, 100_000_000, 300_000_000, null, null]);
    const anthropic = (name) => groups.find((group) => group.name === name).items.some((item) => item.provider === 'claude' && item.modelId === 'extra-a#2');
    assert.deepEqual(['Tier 1 Trial', 'Tier 3 Approved', 'Tier 5 Paid', 'Tier 6 Elite'].map(anthropic), [true, true, true, true]); // the Anthropic-protocol record is in every tier
    const frontier = (name) => groups.find((group) => group.name === name).items.some((item) => item.modelId === 'extra-f');
    assert.deepEqual(['Tier 1 Trial', 'Tier 2 Member', 'Tier 3 Approved', 'Tier 4 Verified', 'Tier 5 Paid', 'Tier 6 Elite'].map(frontier), [false, false, false, true, true, true]); // frontier models start at tier 4
    assert.ok(groups.find((group) => group.name === 'Tier 5 Paid').items.some((item) => item.modelId === 'extra-a')); // unlimited tiers have the model without a quota
    await w.say(9200, '/key');
    assert.match(await w.say(9200, '/me'), /Доп\. модели: сегодня 0 из 5 млн/);

    const until = async (done) => { for (let i = 0; i < 100 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 50)); };
    const shown = () => w.texts(9200).findLast((text) => text.includes('Статус API'));
    await w.say(9200, '/status');
    await until(shown);
    assert.match(shown(), /🟢 <code>sol-test<\/code>[\s\S]*🟢 <code>extra-a<\/code>/);
    assert.match(shown(), /Работает \d+ из \d+/);
    assert.match(shown(), /<code>sol-test<\/code> · \d+ мс/);
    const count = w.texts(9200).length;
    assert.match(await w.press(9200, 'st:go'), /через 60 сек/); // too soon: the last result is shown again
    assert.equal(w.texts(9200).length, count + 1);
    const first = JSON.parse(w.bot.store.kv.get('status')).at;
    w.state.clock += 20_000;
    assert.match(await w.press(9201, 'st:go'), /Статус API[\s\S]*через 40 сек/); // another person: the same cached status, no new scan
    assert.equal(JSON.parse(w.bot.store.kv.get('status')).at, first);
    w.state.clock += 6 * 60_000;
    await w.press(9200, 'st:go');
    await until(() => w.texts(9200).filter((text) => text.includes('Статус API')).length >= 3);
    assert.match(shown(), /только что/);
    w.state.clock += 11 * 60_000;
    await w.bot.tick(); // the background scan
    await until(() => JSON.parse(w.bot.store.kv.get('status')).at === w.state.clock);
    assert.equal(JSON.parse(w.bot.store.kv.get('status')).at, w.state.clock);
    // uptime: three scans at least 5 minutes apart answered, so 100% (fewer samples show no percentage); the site's button follows the one-scan-per-minute rule
    assert.equal(w.bot.site.status().rows.find((row) => row.model === 'sol-test').uptime, 100);
    assert.deepEqual(w.bot.site.checkStatus(), { scanning: false, wait: 60 });
    for (let i = 0; i < 2; i++) w.bot.store.run('INSERT INTO uptime (at, model, ok) VALUES (?, ?, 0)', w.state.clock - 3 * 86_400_000, 'sol-test'); // two failed scans three days ago still count: uptime is of all time
    w.state.clock += 61_000;
    assert.deepEqual(w.bot.site.checkStatus(), { scanning: true, wait: 0 });
    assert.equal(w.bot.site.status().scanning, true);
    await until(() => JSON.parse(w.bot.store.kv.get('status')).at === w.state.clock);
    assert.equal(w.bot.site.status().scanning, false);
    assert.equal(w.bot.site.status().rows.find((row) => row.model === 'sol-test').uptime, 60); // 3 answered of 5
    assert.equal(w.bot.store.one('SELECT COUNT(*) AS n FROM uptime WHERE model = ?', 'sol-test').n, 5); // 3 scans + 2 old ones; the check pressed a minute later is not counted again
    await w.say(9200, '/status');
    assert.match(shown(), /<code>sol-test<\/code> · \d+ мс · 60% · /);
});

test('a record with a coefficient counts its tokens times that coefficient against every limit', async () => {
    db.providerModelsDb.createCustomProviderModel('codex', { id: 'coef-heavy', model: 'coef-heavy', config: { baseUrl: `${upstreamUrl}/v1`, apiKey: 'UP-COEF', coefficient: 2.5 } });
    db.providerModelsDb.createCustomProviderModel('codex', { id: 'coef-bad', model: 'coef-bad', config: { baseUrl: `${upstreamUrl}/v1`, apiKey: 'UP-COEF', coefficient: 'x' } });
    const group = (await admin('POST', '/groups', { name: 'Coef', items: ['coef-heavy', 'coef-bad'].map((modelId) => ({ provider: 'codex', modelId })), limits: { dailyTokens: 1000 } })).json.group;
    const user = (await admin('POST', '/users', { username: 'coef', password: 'coef-password-1', role: 'api', groupId: group.id })).json.user;
    const key = db.apiKeysDb.createApiKey(user.id, 'v1').apiKey;
    const ask = (model, tokens) => call('POST', '/v1/chat/completions', { headers: { 'x-api-key': key }, body: { model, messages: [{ role: 'user', content: `tokens:${tokens}` }] } });
    assert.equal((await ask('coef-heavy', 100)).status, 200);
    assert.equal((await admin('GET', `/users/${user.id}/usage`)).json.tokens, 250);
    assert.equal((await ask('coef-bad', 100)).status, 200); // a nonsense coefficient is 1
    assert.equal((await admin('GET', `/users/${user.id}/usage`)).json.tokens, 350);
});

test('bot: /status puts the models of one family together, Claude from smaller to bigger', async () => {
    const w = world({ EXTRA_MODELS: 'claude-opus-5-5#1,deepseek-v4.1-flash,claude-haiku-5-5,deepseek-v4-pro#2,claude-sonnet-5-5#1,claude-opus-5-5#2,kimi-k3', STATUS_EVERY_MS: '600000' });
    await w.bot.prepare();
    await w.say(9300, '/status');
    const until = async (done) => { for (let i = 0; i < 100 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 50)); };
    const shown = () => w.texts(9300).findLast((text) => text.includes('Статус API'));
    await until(shown);
    const order = [...shown().matchAll(/<code>([^<]+)<\/code>/g)].map((match) => match[1]);
    assert.deepEqual(order, ['sol-test', 'claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5', 'deepseek-v4-pro', 'deepseek-v4.1-flash', 'kimi-k3']);
    assert.match(shown(), /claude-opus-5-5<\/code>[^\n]*\n\n🔴 <code>deepseek-v4-pro/); // a blank line between families
});

test('a failing record is out for 120 s for everyone; the record that answered stays in use, and when it refuses the failing one is checked', async () => {
    const make = (id, apiKey) => db.providerModelsDb.createCustomProviderModel('codex', { id, model: id, config: { baseUrl: `${upstreamUrl}/v1`, apiKey, upstreamId: 'warm-up' } });
    make('warm#1', 'SICK-1 SICK-2');
    make('warm#2', 'UP-W');
    const group = (await admin('POST', '/groups', { name: 'Warm', items: [{ provider: 'codex', modelId: 'warm#1' }] })).json.group;
    const user = (await admin('POST', '/users', { username: 'warm', password: 'warm-password-1', role: 'api', groupId: group.id })).json.user;
    const key = db.apiKeysDb.createApiKey(user.id, 'v1').apiKey;
    const ask = () => call('POST', '/v1/chat/completions', { headers: { 'x-api-key': key }, body: { model: 'warm', messages: [{ role: 'user', content: 'hi' }] } });
    const sick = () => upstreamHeaders.filter((h) => (h.authorization ?? '').includes('SICK')).length;
    const before = sick();
    for (let i = 0; i < 4; i++) assert.equal((await ask()).status, 200);
    assert.equal(sick() - before, 1); // the first request found it down; the other three did not touch it
    const real = Date.now;
    Date.now = () => real() + 121_000;
    try {
        for (let i = 0; i < 3; i++) assert.equal((await ask()).status, 200);
        assert.equal(sick() - before, 1); // the record that answers stays first, the sick one is not bothered
        brokenKeys.add('UP-W'); // the record in use refuses: the request goes on to the other one, which is checked again now that its 120 s are over
        assert.equal((await ask()).status, 503); // nothing answers now: the last provider's status
        assert.ok(sick() - before >= 2);
    }
    finally { Date.now = real; brokenKeys.delete('UP-W'); }
});

test('one public model on several records (providers): the one that answers stays in use, a failing one is skipped, an exact "#N" id uses only its record', async () => {
    const make = (id, apiKey) => db.providerModelsDb.createCustomProviderModel('codex', { id, model: id, config: { baseUrl: `${upstreamUrl}/v1`, apiKey, upstreamId: 'multi-prov' } });
    make('multi-prov#1', 'UP-P1');
    make('multi-prov#2', 'UP-P2');
    make('multi-dead#1', 'DEAD-P1');
    make('multi-dead#2', 'UP-P3');
    make('multi-prov#3', 'UP-P4'); // not in the group's list: a sibling of a listed one is held too
    const group = (await admin('POST', '/groups', { name: 'Providers', items: ['multi-prov#1', 'multi-prov#2', 'multi-dead#1', 'multi-dead#2'].map((modelId) => ({ provider: 'codex', modelId })) })).json.group;
    const user = (await admin('POST', '/users', { username: 'providers', password: 'providers-password-1', role: 'api', groupId: group.id })).json.user;
    const key = db.apiKeysDb.createApiKey(user.id, 'v1').apiKey;
    const ask = (model) => call('POST', '/v1/chat/completions', { headers: { 'x-api-key': key }, body: { model, messages: [] } });
    const used = [];
    for (let i = 0; i < 6; i++) used.push((await ask('multi-prov')).json.auth);
    assert.equal(new Set(used).size, 1); // the provider that answered stays in use
    assert.ok(['Bearer UP-P1', 'Bearer UP-P2', 'Bearer UP-P4'].includes(used[0]));
    for (let i = 0; i < 4; i++) assert.equal((await ask('multi-dead')).json.auth, 'Bearer UP-P3'); // the dead one never reaches the user
    assert.equal((await ask('multi-prov#2')).json.auth, 'Bearer UP-P2');
    const models = (await call('GET', '/v1/models', { headers: { 'x-api-key': key } })).json.data.map((item) => item.id);
    assert.deepEqual(models.filter((id) => id.startsWith('multi-')).sort(), ['multi-dead', 'multi-prov']); // one entry per public name

    // A provider that rejects the request (400) hands it to the next provider; with no other provider the user gets the 400.
    const reject = (id, apiKey) => db.providerModelsDb.createCustomProviderModel('codex', { id, model: id, config: { baseUrl: `${upstreamUrl}/v1`, apiKey, upstreamId: 'multi-bad' } });
    reject('multi-bad#1', 'REJECT-1');
    reject('multi-bad#2', 'UP-B2');
    reject('multi-only#1', 'REJECT-2');
    const all = (await admin('PATCH', `/groups/${group.id}`, { items: ['multi-prov#1', 'multi-bad#1', 'multi-bad#2', 'multi-only#1'].map((modelId) => ({ provider: 'codex', modelId })) })).status;
    assert.equal(all, 200);
    for (let i = 0; i < 4; i++) assert.equal((await ask('multi-bad')).json.auth, 'Bearer UP-B2'); // whichever record comes first
    assert.equal((await ask('multi-only')).status, 400);
    // Any other 4xx moves on too, and a record with many keys does not use up the tries before the next provider is reached.
    reject('multi-gone#1', 'GONE-1 GONE-2 GONE-3 GONE-4 GONE-5 GONE-6');
    reject('multi-gone#2', 'UP-G2');
    await admin('PATCH', `/groups/${group.id}`, { items: ['multi-gone#1'].map((modelId) => ({ provider: 'codex', modelId })) });
    for (let i = 0; i < 3; i++) assert.equal((await ask('multi-gone')).json.auth, 'Bearer UP-G2');
});

test('bot: the required channels hold always: no bot without them, and the key is switched off when they are left', async () => {
    const w = world({ REQUIRED_CHANNELS: '@news' });
    await w.bot.prepare();
    assert.match(await w.say(9300, '/key'), /подпишись[\s\S]*@news/);
    assert.equal(await w.account(9300), undefined); // no key for someone who is not in the channel
    assert.match(await w.say(9300, '/me'), /подпишись/);
    assert.match(await w.press(9300, 'sub:ok'), /подпишись/); // pressing the button without joining changes nothing
    channelMembers.add(9300);
    assert.match(await w.press(9300, 'sub:ok'), /Подписка есть/);
    const key = w.keyOf(await w.say(9300, '/key'));
    const ask = () => call('POST', '/v1/chat/completions', { headers: { 'x-api-key': key }, body: { model: 'sol-test', messages: [{ role: 'user', content: 'hi' }] } });
    assert.equal((await ask()).status, 200);
    await w.bot.tick(); // checked now, the next check is due in 5 minutes
    channelMembers.delete(9300);
    w.state.clock += 4 * 60_000;
    await w.bot.tick();
    assert.equal((await ask()).status, 200); // not due yet: everybody is checked every 5 minutes
    w.state.clock += 2 * 60_000;
    const before2 = (await w.usage(9300)).balance;
    await w.bot.tick();
    assert.equal((await ask()).status, 401); // left: the key stops
    assert.match(w.last(9300), /Ключ отключён и 30% токенов списано/);
    assert.equal((await w.usage(9300)).balance, Math.floor(before2 * 0.7)); // and 30% of the tokens go
    channelMembers.add(9300);
    w.state.clock += 11 * 60_000;
    await w.bot.tick();
    assert.equal((await ask()).status, 200);
    assert.match(w.last(9300), /ключ снова работает/);
});

test('bot: bring your key: temporary tier 4, tier 5 after the automatic check, off while the key fails, back when it works', async () => {
    const w = world({ EXTRA_MODELS: 'sol-test#3', BYOK_CHECK_MINUTES: '10' });
    await w.bot.prepare();
    await w.say(900, '/owner letmein');
    await w.say(501, '/key');
    const group = async () => (await w.account(501)).groupName;
    const settled = async (done = async () => false) => { for (let i = 0; i < 100 && !(await done()); i += 1) await new Promise((resolve) => setTimeout(resolve, 10)); };
    const reply = (probe) => { w.state.byokReply = (method, url) => (method === 'POST' && !/probe/.test(url) ? Response.json({ ok: true, status: 200, text: 'ok', recordId: 77 }, { status: 201 }) : /probe/.test(url) ? Response.json(probe) : Response.json({ ok: true })); };
    reply({ ok: true, status: 200, text: 'I am Test' });

    assert.match(await w.say(501, '/byok'), /Bring Your Key/);
    assert.deepEqual(w.buttons(501), ['byok:add']);
    assert.match(await w.press(501, 'byok:add'), /Шаг 1/);
    assert.match(await w.say(501, 'http://plain.example.com/v1'), /https/); // the address must be https
    assert.match(await w.say(501, 'https://api.partner.example/v1'), /Шаг 2/);
    assert.deepEqual(w.buttons(501), ['byok:m:0', 'byok:other']); // one public name with a "#N" record: sol-test
    assert.match(await w.press(501, 'byok:m:0'), /Шаг 3/);
    assert.match(await w.press(501, 'byok:same'), /Шаг 4/);
    await w.say(501, 'sk-partner-secret-key');
    assert.ok(w.calls.some((c) => c.method === 'deleteMessage'), 'the message with the key is deleted');
    const created = w.state.byokCalls.find(([method, url]) => method === 'POST' && url === '/byok');
    assert.deepEqual([created[2].name, created[2].baseUrl, created[2].upstreamId, created[2].apiKey], ['sol-test', 'https://api.partner.example/v1', 'sol-test', 'sk-partner-secret-key']);
    assert.equal(JSON.stringify(w.calls.filter((c) => c.method === 'sendMessage')).includes('sk-partner-secret-key'), false);
    assert.deepEqual([await group(), (await w.usage(501)).balance], ['Tier 4 Verified', TIERS[4].weekly]); // temporary tier 4 with its tokens
    assert.equal(w.texts(900).some((text) => /Ключ №1/.test(text)), false); // the owner is not bothered: the check is automatic

    await w.say(502, '/key');
    assert.match(await w.say(502, '/byok'), /Ключей пока нет/);
    await w.press(502, 'byok:add');
    await w.say(502, 'https://api.other.example/v1');
    await w.press(502, 'byok:m:0');
    await w.press(502, 'byok:same');
    assert.match(await w.say(502, 'sk-partner-secret-key'), /уже подключён/); // the same key twice

    await w.bot.tick(); // the first check could not reach the model: still the temporary tier 4
    await settled();
    assert.equal(await group(), 'Tier 4 Verified');
    w.state.verdict = 'ok';
    await w.bot.tick();
    await settled(() => group().then((name) => name === 'Tier 5 Paid'));
    assert.equal(await group(), 'Tier 5 Paid');
    assert.ok(w.state.byokCalls.some(([method, url, body]) => method === 'PATCH' && url === '/byok/77' && body.live === true));
    assert.match(w.last(501), /тир 5/);

    reply({ ok: false, status: 500 });
    for (let i = 0; i < 2; i += 1) { w.state.clock += 11 * 60_000; await w.bot.tick(); }
    assert.equal(await group(), 'Tier 5 Paid'); // two failures are not enough
    w.state.clock += 11 * 60_000;
    await w.bot.tick();
    assert.equal(await group(), 'Tier 1 Trial'); // the third switches tier 5 off, and the key leaves the pool
    assert.ok(w.state.byokCalls.some(([method, url, body]) => method === 'PATCH' && body.live === false));
    assert.match(w.last(501), /Тир 5 отключён/);

    reply({ ok: true, status: 200, text: 'ok' });
    w.state.clock += 11 * 60_000;
    await w.bot.tick();
    assert.equal(await group(), 'Tier 5 Paid'); // it works again
    assert.match(w.last(501), /снова работает/);

    reply({ ok: false, status: 401 });
    w.state.clock += 11 * 60_000;
    await w.bot.tick();
    assert.equal(await group(), 'Tier 1 Trial'); // a refused key is off at once

    await w.press(501, 'byok:rm:1');
    assert.ok(w.state.byokCalls.some(([method, url]) => method === 'DELETE' && url === '/byok/77'));
    assert.match(await w.say(501, '/byok'), /Ключей пока нет/);
});

test('bot: bring your key: a key that fails the first check is not kept, a fake is rejected by the automatic check', async () => {
    const w = world({ EXTRA_MODELS: 'sol-test#3' });
    await w.bot.prepare();
    await w.say(900, '/owner letmein');
    await w.say(511, '/key');
    const add = async (key) => { await w.press(511, 'byok:add'); await w.say(511, 'https://api.partner.example/v1'); await w.press(511, 'byok:m:0'); await w.press(511, 'byok:same'); return w.say(511, key); };
    w.state.byokReply = () => Response.json({ ok: false, status: 401 });
    assert.match(await add('sk-bad-key-12345'), /не принял ключ/);
    assert.equal((await w.account(511)).groupName, 'Tier 1 Trial');
    w.state.byokReply = (method, url) => (method === 'POST' && !/probe/.test(url) ? Response.json({ ok: true, status: 200, text: 'ok', recordId: 78 }, { status: 201 }) : Response.json({ ok: true }));
    await add('sk-fake-key-12345');
    assert.equal((await w.account(511)).groupName, 'Tier 4 Verified');
    w.state.verdict = 'fail';
    await w.bot.tick();
    for (let i = 0; i < 100 && (await w.account(511)).groupName !== 'Tier 1 Trial'; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal((await w.account(511)).groupName, 'Tier 1 Trial');
    assert.match(w.last(511), /не прошёл проверку/);
    assert.ok(w.state.byokCalls.some(([method, url]) => method === 'DELETE' && url === '/byok/78'));
});

test('anti-abuse: a key used from 4 addresses is frozen, the person and the owner are told once, the owner unfreezes', async () => {
    const w = world();
    await w.bot.prepare();
    await w.say(900, '/owner letmein');
    await w.say(8801, '/key');
    const account = await w.account(8801);
    const sharedKey = db.apiKeysDb.createApiKey(account.id, 'shared').apiKey;
    const from = (ip) => call('GET', '/v1/models', { headers: { 'x-api-key': sharedKey, 'x-forwarded-for': ip } });
    for (const ip of ['1.1.1.1', '2.2.2.2', '3.3.3.3']) assert.equal((await from(ip)).status, 200);
    assert.equal((await from('4.4.4.4')).status, 403);
    await w.bot.tick();
    await w.bot.tick(); // told once per freeze
    assert.equal(w.texts(8801).filter((text) => /заморожен/.test(text)).length, 1);
    assert.equal(w.texts(900).filter((text) => /Заморожен ключ/.test(text)).length, 1);
    assert.deepEqual(w.buttons(900), ['frz:8801']);
    await w.press(900, 'frz:8801');
    assert.match(w.last(8801), /разморожен/);
    assert.equal((await from('4.4.4.4')).status, 200);
});

test('the Telegram client waits out "retry after" and flags the status code of a failure', async () => {
    const { telegram } = await import(pathToFileURL(path.join(here, '..', 'bot', 'keys-bot.mjs')).href);
    const answers = [{ ok: false, error_code: 429, description: 'Too Many Requests: retry after 7', parameters: { retry_after: 7 } }, { ok: true, result: 1 }, { ok: false, error_code: 401, description: 'Unauthorized' }];
    const waits = [];
    const call = telegram('T', async () => ({ json: async () => answers.shift() }), async (ms) => { waits.push(ms); });
    await assert.rejects(call('getMe'), (error) => error.code === 429);
    assert.equal(await call('getMe'), 1);
    assert.ok(waits.length === 1 && waits[0] > 7000 && waits[0] <= 8100, `waited ${waits}`);
    await assert.rejects(call('getMe'), (error) => error.code === 401);
});

test('bot: the menu offers the invite button only while the referral program is on', async () => {
    const off = world({ REF_ON: '0' });
    await off.bot.prepare();
    await off.say(170, '/start');
    assert.ok(off.buttons(170).includes('menu:privacy') && !off.buttons(170).includes('menu:ref'));
    const on = world();
    await on.bot.prepare();
    await on.say(171, '/start');
    assert.ok(on.buttons(171).includes('menu:ref') && !on.buttons(171).includes('menu:privacy'));
});

test('bot: the "/" menu lists every command; admins see two more', async () => {
    const w = world();
    await w.say(9600, '/owner letmein');
    await w.bot.prepare();
    const sets = w.calls.filter((c) => c.method === 'setMyCommands');
    const names = (call) => call.params.commands.map((c) => c.command);
    const general = sets.find((c) => !c.params.scope);
    assert.deepEqual(['start', 'key', 'me', 'buy', 'privacy', 'forget'].filter((n) => !names(general).includes(n)), []);
    assert.ok(general.params.commands.every((c) => /^[a-z]{1,32}$/.test(c.command) && c.description.length >= 3 && c.description.length <= 256));
    assert.ok(!names(general).includes('admin'));
    assert.ok(sets.some((c) => c.params.scope?.chat_id === 9600 && names(c).includes('admin') && names(c).includes('verify')));
});

test('bot: "Free tokens" lists every way with its reward and a button for each', async () => {
    const w = world({ REF_ON: '0' });
    await w.bot.prepare();
    await w.say(9710, '/key'); // a trial tier has the check-in
    assert.ok(w.buttons(9710).includes('menu:free'));
    const text = await w.press(9710, 'menu:free');
    assert.match(text, /Бесплатные токены/);
    const data = w.buttons(9710);
    assert.ok(['menu:checkin', 'menu:reg', 'menu:boost', 'menu:byok', 'menu:tiers', 'nav:home'].every((b) => data.includes(b)));
    assert.ok(!data.includes('menu:ref')); // the invite way is hidden while the program is off
    assert.match(await w.press(9710, 'menu:reg'), /Зарегистрируй аккаунт за бонус/);
});

test('bot: /menu opens sections in place, a button runs the command, the bottom button is pinned once', async () => {
    const w = world({ REF_ON: '0' });
    await w.say(9700, '/owner letmein');
    await w.bot.prepare();
    await w.say(9701, '/start');
    const pins = () => w.calls.filter((c) => c.method === 'sendMessage' && c.params.chat_id === 9701 && c.params.reply_markup?.keyboard);
    assert.equal(pins().length, 1);
    assert.equal(pins()[0].params.reply_markup.keyboard[0][0].text, '📋 Меню');

    // the pinned button is a plain text: it opens the menu, and does not pin a second time
    await w.say(9701, '📋 Меню');
    assert.equal(pins().length, 1);
    assert.deepEqual(w.buttons(9701).filter((b) => b.startsWith('nav:')), ['nav:keys', 'nav:tiers', 'nav:bonus', 'nav:info']);
    assert.ok(!w.buttons(9701).includes('go:admin'));

    // a section edits the message it was pressed on; the invite buttons are hidden while the program is off
    w.calls.length = 0;
    w.state.uid += 1;
    await w.bot.handle({ update_id: w.state.uid, callback_query: { id: 'n1', from: { id: 9701, username: 'u9701', first_name: 'N' }, data: 'nav:bonus', message: { message_id: 77, chat: { id: 9701 } } } });
    const edit = w.calls.find((c) => c.method === 'editMessageText');
    assert.equal(edit.params.message_id, 77);
    const data = edit.params.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
    assert.ok(data.includes('go:byok') && data.includes('go:reg') && data.includes('nav:home'));
    assert.ok(!data.includes('go:ref') && !data.includes('go:top'));

    // a section button runs the command; a name outside the sections (an admin command) does not
    assert.match(await w.press(9701, 'go:me'), /Ключа ещё нет/);
    const before = w.calls.length;
    await w.press(9701, 'go:verify');
    assert.equal(w.calls.slice(before).filter((c) => c.method === 'sendMessage').length, 0);

    // the owner gets the admin button
    await w.say(9700, '/menu');
    assert.ok(w.buttons(9700).includes('go:admin'));
});

test('bot: English for a person whose Telegram is not Russian; /lang switches both ways, also before the subscription gate', async () => {
    const w = world({ REQUIRED_CHANNELS: '@news' });
    await w.bot.prepare();
    const from = (id, language_code) => ({ id, username: `u${id}`, first_name: `N${id}`, ...(language_code ? { language_code } : {}) });
    const hello = async (id, language_code, text = '/start') => { await w.raw({ message: { message_id: w.state.uid, text, from: from(id, language_code), chat: { id, type: 'private' } } }); return w.last(id); };

    // a stranger with an English app is asked for the channels in English; the language buttons answer before the gate
    assert.match(await hello(8200, 'en-GB'), /To use the bot and the key, subscribe/);
    assert.deepEqual(w.buttons(8200).filter((b) => b === 'sub:ok'), ['sub:ok']);
    assert.match(await hello(8200, 'en-GB', '/lang'), /Choose a language/);
    assert.deepEqual(w.buttons(8200), ['lang:ru', 'lang:en']);

    // a Russian, an Ukrainian and a person with no language code stay on Russian
    for (const [id, code] of [[8201, 'ru'], [8202, 'uk'], [8203, undefined]]) assert.match(await hello(id, code), /Чтобы пользоваться ботом и ключом, подпишись/);

    channelMembers.add(8200); channelMembers.add(8201);
    assert.equal(await w.press(8200, 'sub:ok'), '✅ Subscribed, you can use the bot now.'); // the button clears the five-minute memory of the gate
    assert.equal(await w.press(8201, 'sub:ok'), '✅ Подписка есть, можно пользоваться.');
    const english = await hello(8200, 'en-GB');
    assert.match(english, /Free and paid API keys/);
    assert.match(english, /1 · Trial: 5M tokens at once and 500,000 a day for a check-in/);
    assert.doesNotMatch(english, /[А-Яа-яЁё]/);
    assert.ok(w.buttons(8200).includes('menu:lang') && w.buttons(8200).includes('menu:key'));
    const menuTexts = w.calls.filter((c) => c.method === 'sendMessage' && c.params.chat_id === 8200).at(-1).params.reply_markup.inline_keyboard.flat().map((b) => b.text);
    assert.ok(menuTexts.includes('🔑 My key') && menuTexts.includes('📊 Balance'));

    const key = await hello(8200, 'en-GB', '/key');
    assert.match(key, /Your key \(shown once, save it\)/);
    assert.match(await hello(8200, 'en-GB', '/me'), /Balance: <b>5M<\/b> tokens/);
    assert.match(await hello(8200, 'en-GB', '/checkin'), /Check-in: \+500,000 tokens/);
    assert.match(await hello(8200, 'en-GB', '/checkin'), /already checked in today/);
    assert.match(await hello(8200, 'en-GB', '/privacy'), /What the bot stores/);
    assert.match(await hello(8200, 'en-GB', '/byok'), /connect your own key/);
    assert.match(await hello(8200, 'en-GB', '/buy'), /Payment only through ⭐ Telegram Stars/);
    assert.match(await hello(8200, 'en-GB', '/apply'), /Applications are accepted from tier 2/);
    assert.match(await hello(8200, 'en-GB', '/ref'), /Invite a friend/);
    assert.doesNotMatch(w.last(8200), /[А-Яа-яЁё]/);

    // the choice is kept and is stronger than the app language: back to Russian, then English again
    assert.equal(await w.press(8200, 'lang:ru'), 'Язык: русский.');
    const sets = w.calls.filter((c) => c.method === 'setMyCommands' && c.params.scope?.chat_id === 8200);
    assert.equal(sets.at(-1).params.commands.find((c) => c.command === 'key').description, 'Получить ключ API');
    assert.match(await hello(8200, 'en-GB', '/me'), /Баланс: <b>5,5 млн<\/b> токенов/);
    assert.equal(await w.press(8200, 'lang:en'), 'Language: English.');
    assert.equal(w.calls.filter((c) => c.method === 'setMyCommands' && c.params.scope?.chat_id === 8200).at(-1).params.commands.find((c) => c.command === 'key').description, 'Get an API key');
    assert.match(await w.press(8200, 'menu:lang'), /Choose a language/);

    // Russian stays Russian: the 8201 person picks English by the button, the Russian default is unchanged for everyone else
    assert.match(await hello(8201, 'ru', '/me'), /Ключа ещё нет/);
    assert.equal(await w.press(8201, 'lang:en'), 'Language: English.');
    assert.match(await hello(8201, 'ru', '/me'), /No key yet/);

    // /forget removes the language too: the next visit is detected anew
    assert.match(await hello(8200, 'en-GB', '/forget'), /This deletes your key/);
    assert.match(await w.press(8200, 'forget:yes'), /Done: your data was deleted/);
    assert.equal(w.bot.store.kv.get('lang:8200'), null);
});

test('bot: the English application form, a rejection and the payment texts', async () => {
    const w = world();
    await w.bot.prepare();
    await w.say(9700, '/owner letmein');
    const en = { language_code: 'en' };
    const as = async (id, text, extra = {}) => { await w.raw({ message: { message_id: w.state.uid, text, from: { id, username: `u${id}`, first_name: `N${id}`, ...en }, chat: { id, type: 'private' }, ...extra } }); return w.last(id); };
    await as(8300, '/key');
    w.bot.store.run('UPDATE people SET base_tier = 2 WHERE tg_id = ?', 8300);
    assert.match(await as(8300, '/apply'), /Application for tier 3 · Approved\. Cancel: \/cancel\n\nWhat do you need access for/);
    assert.match(await as(8300, 'to build a bot'), /Application #\d+ was sent to the owner/);
    assert.match(await as(8300, '/apply'), /still under review/);
    assert.match(w.last(9700), /Заявка №\d+ на тир/); // the owner reads Russian
    const id = Number(/№(\d+)/.exec(w.last(9700))[1]);
    await w.raw({ callback_query: { id: 'x1', from: { id: 9700, username: 'owner' }, data: `app:no:${id}` } });
    assert.match(w.last(8300), /Your application #\d+ for tier 3 · Approved was rejected\. You can apply again in a day\./);
    assert.match(await as(8300, '/apply'), /rejected recently/);
    assert.match(await as(8300, '/buy'), /<b>Unlimited \(tier 5\)<\/b> for 30 days: no token limit/);
    assert.deepEqual(w.buttons(8300), ['buy:unlimited:stars', 'buy:slot:stars']);
    await w.raw({ callback_query: { id: 'x2', from: { id: 8300, ...en }, data: 'buy:unlimited:stars' } });
    const invoice = w.calls.filter((c) => c.method === 'sendInvoice').at(-1).params;
    assert.match(invoice.title, /^Unlimited \(tier 5\), \d+ days$/);
    assert.match(invoice.description, /no token limit/);
});

test('bot: reserve bot answers its own people, shows a link to the main bot and takes over when the main token is rejected', async () => {
    const w = world({}, { reserve: true });
    w.state.deadBots = new Set();
    await w.bot.prepare();
    await w.say(9900, '/owner letmein');
    // an old user (no record) is answered by the reserve; the start text and the menu point to the main bot
    await w.sayVia('reserve', 9901, '/start');
    const [bot, text] = w.sent(9901).at(-1);
    assert.equal(bot, 'reserve');
    assert.match(text, /Этот бот резервный<\/b>, на случай сноса предыдущего бота.*по кнопке ниже.*@KeysTestBot/s);
    assert.ok(w.buttons(9901).includes('https://t.me/KeysTestBot'));
    // the same person comes to the main bot: from now on the main answers, with no banner
    await w.sayVia('main', 9901, '/start');
    assert.equal(w.sent(9901).at(-1)[0], 'main');
    assert.doesNotMatch(w.sent(9901).at(-1)[1], /резервный/);
    // the main token is rejected: the main's person is answered by the reserve (if they have a chat there), the owner is told once
    await w.sayVia('reserve', 9902, '/start');
    await w.sayVia('main', 9902, '/start');
    w.state.deadBots.add('main');
    await w.bot.health();
    const before = w.calls.length;
    await w.sayVia('main', 9902, '/me').catch(() => {});
    assert.equal(w.sent(9902).at(-1)[0], 'reserve');
    assert.match(w.sent(9902).at(-1)[1], /Ключа ещё нет/);
    assert.equal(w.calls.slice(before).filter((c) => c.bot === 'main' && c.method === 'sendMessage').length, 0); // not retried on a dead bot within 10 minutes
    assert.equal(w.sent(9900).filter(([, t]) => /не отвечает \(401\)/.test(t)).length, 1);
    // the main comes back
    w.state.deadBots.delete('main');
    w.state.clock += 11 * 60_000;
    await w.bot.health();
    assert.match(w.sent(9900).at(-1)[1], /снова отвечает/);
    await w.sayVia('main', 9902, '/start');
    assert.equal(w.sent(9902).at(-1)[0], 'main');
});

test('bot: rich messages go out with sendRichMessage, a refusal falls back to the plain message, the key has a copy button', async () => {
    const w = world({ RICH_MESSAGES: '1' });
    await w.bot.prepare();
    const rich = (chat) => w.calls.filter((c) => c.method === 'sendRichMessage' && c.params.chat_id === chat);
    await w.say(9950, '/start');
    assert.equal(rich(9950).length, 1);
    assert.equal(w.calls.filter((c) => c.method === 'sendMessage' && c.params.chat_id === 9950 && !c.params.reply_markup.keyboard).length, 0); // only the pinned menu button is plain
    assert.match(rich(9950)[0].params.rich_message.html, /^<p>.*<b>.*<\/b>/s);
    assert.ok(rich(9950)[0].params.reply_markup.inline_keyboard.length > 3);
    await w.say(9950, '/key');
    const copy = rich(9950).at(-1).params.reply_markup.inline_keyboard[0][0];
    assert.match(copy.copy_text.text, /^ck_[0-9a-f]{64}$/);
    // the status is a table
    await w.say(9950, '/status');
    for (let i = 0; i < 100 && !rich(9950).some((c) => c.params.rich_message.html.includes('<table')); i++) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.match(rich(9950).at(-1).params.rich_message.html, /<h2>📡 Статус API<\/h2>.*<table[^>]*>.*<code>sol-test<\/code>/s);
});

test('bot: when Telegram refuses a rich message the plain one is sent', async () => {
    const w = world({ RICH_MESSAGES: '1' });
    await w.bot.prepare();
    w.state.refuse = true;
    const original = w.calls.push.bind(w.calls);
    w.calls.push = (call) => { if (call.method === 'sendRichMessage' && w.state.refuse) throw Object.assign(new Error('telegram sendRichMessage: Bad Request'), { code: 400 }); return original(call); };
    assert.match(await w.say(9951, '/start'), /Бесплатные и платные/);
    assert.equal(w.calls.filter((c) => c.method === 'sendRichMessage').length, 0);
});

test('bot: a boost gives tier 4 or 5 while the name mark stands; the daily promo needs the mark in the name and the bio', async () => {
    const w = world({ BOOST_CHATS: '@boosted', PERK_NAME_MARK: 'Mark', PERK_BIO_MARK: '@PromoBot' });
    await w.bot.prepare();
    const live = () => Math.floor(w.state.clock / 1000) + 86_400;
    w.state.profiles = { 9960: { first_name: 'Ann Mark', bio: 'I use @PromoBot' }, 9961: { first_name: 'Bob', bio: '' }, 9962: { first_name: 'Cid Mark', bio: '' } };
    w.state.boosts = { 9960: [{ expiration_date: live() }], 9961: [{ expiration_date: live() }] };
    await w.say(9960, '/key');
    await w.say(9961, '/key');
    await w.say(9962, '/key');
    // no mark in the name: the boost gives nothing
    assert.match(await w.say(9961, '/boost'), /в имени нет «Mark»/);
    // one boost = tier 4 with the weekly balance
    assert.match(await w.say(9960, '/boost'), /бустов 1, тир <b>4 · Проверенный/);
    assert.equal((await w.usage(9960)).balance, TIERS[4].weekly);
    assert.equal((await w.account(9960)).groupName, 'Tier 4 Verified');
    // three boosts = tier 5, unlimited
    w.state.boosts[9960] = [1, 2, 3].map(() => ({ expiration_date: live() }));
    w.state.clock += 4 * 3600_000;
    await w.bot.tick();
    assert.equal((await w.account(9960)).groupName, 'Tier 5 Paid');
    assert.match(await w.say(9960, '/me'), /Токены: без лимита/);
    // the boosts expire: back to tier 1, told once
    w.state.boosts[9960] = [];
    w.state.clock += 4 * 3600_000;
    await w.bot.tick();
    assert.equal((await w.account(9960)).groupName, 'Tier 1 Trial');
    assert.match(w.last(9960), /тир за буст снят/);
    // the promo
    assert.match(await w.say(9961, '/promo'), /В имени нет/);
    assert.match(await w.say(9962, '/promo'), /В описании профиля нет «@PromoBot»/);
    const before = (await w.usage(9960)).balance;
    const won = Number(/\+(\d+) млн/.exec(await w.say(9960, '/promo'))[1]) * 1e6; // a roll from 1 to 30 million
    assert.ok(won >= 1e6 && won <= 30e6);
    assert.equal((await w.usage(9960)).balance, before + won);
    assert.match(await w.say(9960, '/promo'), /уже получена/);
    w.state.clock += 24 * 3600_000;
    assert.match(await w.say(9960, '/promo'), /\+([1-9]|[12]\d|30) млн/); // a roll from 1 to 30 million
});

test('bot: /terms and the data part of /privacy', async () => {
    const w = world();
    await w.bot.prepare();
    assert.match(await w.say(9970, '/terms'), /Условия использования[\s\S]*за Telegram Stars[\s\S]*\/paysupport/);
    assert.match(await w.say(9970, '/privacy'), /Как обрабатываются данные[\s\S]*\/forget/);
    assert.match(await w.say(9970, '/start'), /\/terms/);
});

const { siteListener } = await import(pathToFileURL(path.join(here, '..', 'bot', 'site.mjs')).href);

test('bot: the website finds a person by the key, makes a cisPay order and gives the product when the signed webhook is confirmed', async () => {
    const w = world({ SITE_PRICE_RUB: '650', SITE_URL: 'https://site.example/pay' });
    await w.bot.prepare();
    const key = w.keyOf(await w.say(9980, '/key'));
    const { site } = w.bot;
    assert.equal(await site.account('ck_' + '0'.repeat(64)), null);
    assert.equal(await site.account('nonsense'), null);
    const account = await site.account(key);
    assert.deepEqual([account.tier, account.unlimited, account.balance, account.pricing.packRub, account.pricing.owned, account.pricing.pay], [1, false, TIERS[1].grant, 650, 0, true]);
    // a key from before the bot kept hashes is found through the account list and proved once on the gateway
    w.bot.store.run('UPDATE people SET key_hash = NULL WHERE tg_id = ?', 9980);
    assert.equal((await site.account(key)).tier, 1);
    assert.ok(w.bot.store.one('SELECT key_hash FROM people WHERE tg_id = 9980').key_hash);
    // /newkey makes the old key useless for the site
    const key2 = w.keyOf(await w.say(9980, '/newkey'));
    assert.equal(await site.account(key), null);
    assert.ok(await site.account(key2));

    const made = await site.order(key2, 'unlimited');
    assert.equal(made.url, `https://pay.example/${made.order}`);
    assert.deepEqual([w.state.cispayOrders[0].amountKop, w.state.cispayOrders[0].customerId], [65_000, 'tg9980']);
    assert.equal(site.orderStatus(made.order), 'pending');
    const event = (extra = {}) => JSON.stringify({ id: 'cis-1', order_id: made.order, status: 'PAID', amount: 65_000, currency: 'RUB', is_sandbox: false, ...extra });
    const settled = async () => { for (let i = 0; i < 100 && site.orderStatus(made.order) === 'pending'; i++) await new Promise((resolve) => setTimeout(resolve, 20)); };
    assert.equal(site.webhook(event(), 'bad'), false); // a wrong signature
    // cisPay says something else than the webhook: nothing is given
    w.state.cispayStatus[made.order] = { status: 'PENDING', amount: 65_000 };
    assert.equal(site.webhook(event(), 'good'), true);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(site.orderStatus(made.order), 'pending');
    w.state.cispayStatus[made.order] = { id: 'cis-1', status: 'PAID', amount: 65_000 };
    assert.equal(site.webhook(event({ is_sandbox: true }), 'good'), true); // sandbox payments are ignored
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(site.orderStatus(made.order), 'pending');
    assert.equal(site.webhook(event(), 'good'), true);
    await settled();
    assert.equal(site.orderStatus(made.order), 'paid');
    assert.equal((await w.account(9980)).groupName, 'Tier 5 Paid');
    assert.match(w.last(9980), /Оплата получена/);
    site.webhook(event(), 'good'); // a repeat changes nothing
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(w.bot.store.all("SELECT * FROM payments WHERE status = 'paid'").length, 1);
    // a failed payment is closed
    const failed = await site.order(key2, 'slot');
    site.webhook(JSON.stringify({ order_id: failed.order, status: 'EXPIRED' }), 'good');
    for (let i = 0; i < 100 && site.orderStatus(failed.order) === 'pending'; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(site.orderStatus(failed.order), 'cancelled');
    await assert.rejects(site.order(key2, 'nothing'), /Не тот товар/);
    await assert.rejects(site.order('ck_' + '1'.repeat(64), 'unlimited'), /не найден/);
});

test('site: pages, API and the security headers over real HTTP', async () => {
    const w = world({ SITE_PRICE_RUB: '650', SITE_URL: 'https://site.example/pay' });
    await w.bot.prepare();
    const key = w.keyOf(await w.say(9981, '/key'));
    const server = (await import('node:http')).createServer(siteListener(w.bot.site));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}`;
    try {
        const home = await fetch(`${url}/`);
        assert.equal(home.status, 200);
        assert.match(home.headers.get('content-security-policy'), /script-src 'self'/);
        assert.match(await home.text(), /<script src="app\.js">/);
        assert.match(await (await fetch(`${url}/terms.html`)).text(), /Условия использования/);
        assert.match(await (await fetch(`${url}/privacy.html`)).text(), /Как обрабатываются данные/);
        assert.equal((await fetch(`${url}/nope`)).status, 404);
        const catalog = await (await fetch(`${url}/api/info`)).json();
        assert.deepEqual([catalog.pricing.packRub, catalog.pricing.firstSlot, catalog.pricing.slotMax], [650, 100, 30]); // the public page shows the prices before login, but not the whole ladder of slot prices
        assert.ok(!JSON.stringify(catalog).includes('ladder') && !JSON.stringify(catalog.pricing).includes('75'));
        assert.match(catalog.url, /^https?:\/\//);
        assert.ok(catalog.model && catalog.days > 0);
        const post = (route, body) => fetch(`${url}${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
        assert.equal((await post('/api/account', { key: 'x' })).status, 401);
        const ok = await (await post('/api/account', { key })).json();
        assert.equal(ok.tier, 1);
        assert.equal((await post('/api/order', { key, product: 'unlimited' })).status, 200);
        assert.equal((await fetch(`${url}/hook`, { method: 'POST', body: '{}' })).status, 403);
        assert.equal((await (await fetch(`${url}/api/order-status?o=yb999999`)).json()).status, null);
    }
    finally { server.close(); }
});

test('site: English by the browser language or by choice, with English errors and documents', async () => {
    const w = world({ SITE_URL: 'https://site.example/pay' });
    await w.bot.prepare();
    const server = (await import('node:http')).createServer(siteListener(w.bot.site));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}`;
    const page = (route, headers = {}) => fetch(`${url}${route}`, { headers }).then((res) => res.text());
    try {
        assert.match(await page('/', { 'accept-language': 'en-US,en;q=0.9' }), /<html lang="en">[\s\S]*One API for language models/);
        assert.match(await page('/', { 'accept-language': 'ru-RU,ru;q=0.9,en;q=0.8' }), /<html lang="ru">[\s\S]*Один API/);
        assert.match(await page('/'), /<html lang="ru">/); // fetch sends "*", curl nothing: Russian, as before
        const chosen = await fetch(`${url}/?lang=en`, { headers: { 'accept-language': 'ru' } });
        assert.match(chosen.headers.get('set-cookie'), /^lang=en;/);
        assert.match(await chosen.text(), /<html lang="en">/);
        assert.match(await page('/', { cookie: 'lang=en', 'accept-language': 'ru' }), /<html lang="en">/); // the cookie beats the browser
        assert.match(await page('/terms.html?lang=en'), /Terms of use/);
        assert.match(await page('/privacy.html', { cookie: 'lang=en' }), /What the bot stores/);
        const english = (await page('/', { cookie: 'lang=en' })).replace(/<(style|script)[\s\S]*?<\/\1>/g, '').replace('title="Переключить на русский"', '');
        assert.ok(!/[А-Яа-яЁё]/.test(english), 'no Russian text is left in the English page');
        const post = (route, body, headers = {}) => fetch(`${url}${route}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
        assert.match((await (await post('/api/account', { key: 'x' }, { 'accept-language': 'en' })).json()).error, /Key not found/);
        assert.match((await (await post('/api/account', { key: 'x' })).json()).error, /Ключ не найден/);
        assert.match(await page('/app.js'), /documentElement\.lang==='en'/);
        const info = await (await fetch(`${url}/api/info`)).json();
        assert.ok(info.tiers.every((tier) => tier.nameEn)); // the page shows the English tier names
    }
    finally { server.close(); }
    const { english } = await import(pathToFileURL(path.join(here, '..', 'bot', 'site-text.mjs')).href);
    assert.equal(english('Всего можно 30 дополнительных запросов, у тебя уже 5'), 'At most 30 extra parallel requests are possible, you already have 5');
    assert.equal(english('GitHub octocat привязан: +5 000 000 токенов'), 'GitHub octocat is linked: +5 000 000 tokens');
    assert.equal(english('Новая фраза, которой ещё нет в словаре'), 'Новая фраза, которой ещё нет в словаре'); // unknown text is left alone
});

/** The site on a real port, plus the whole GitHub trip: /auth/github -> GitHub -> callback (state must match the cookie) -> a ticket the page turns into a key or a notice. */
async function oauthSite(w) {
    const server = (await import('node:http')).createServer(siteListener(w.bot.site));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}`;
    let n = 0;
    const hit = (route, init = {}) => fetch(`${url}${route}`, { ...init, headers: { ...init.headers, 'x-forwarded-for': `10.1.${n >> 8}.${++n & 255}` } }); // each call from its own address: the site caps calls per address
    const api = async (route, body) => { const res = await hit(route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: res.status, ...(await res.json()) }; };
    // the whole trip: /auth/github -> GitHub -> callback (state must match the cookie) -> a ticket the page turns into a key
    const login = async (code, { state, query = '' } = {}) => {
        const start = await hit(`/auth/github${query}`, { redirect: 'manual' });
        assert.equal(start.status, 302);
        const target = new URL(start.headers.get('location'));
        assert.deepEqual([target.origin + target.pathname, target.searchParams.get('client_id'), target.searchParams.get('redirect_uri')], ['https://github.com/login/oauth/authorize', 'cid', 'https://site.example/auth/github/callback']);
        const cookies = start.headers.getSetCookie();
        assert.match(cookies[0], /^gh_state=[0-9a-f]{32}; HttpOnly; SameSite=Lax; Path=\/; Max-Age=600; Secure$/);
        const back = await hit(`/auth/github/callback?code=${code}&state=${state ?? target.searchParams.get('state')}`, { redirect: 'manual', headers: { cookie: cookies.map((c) => c.split(';')[0]).join('; ') } });
        assert.equal(back.status, 302);
        const sid = /^sid=([0-9a-f]{48}); HttpOnly; SameSite=Lax; Path=\/; Max-Age=2592000; Secure$/.exec(back.headers.getSetCookie().find((c) => c.startsWith('sid=')) ?? '')?.[1];
        const ticket = /^\.\.\/\.\.\/#gh=([0-9a-f]{32})$/.exec(back.headers.get('location'))[1];
        const first = await api('/api/github-ticket', { t: ticket });
        assert.equal((await api('/api/github-ticket', { t: ticket })).status, 400); // a ticket works once
        return { ...first, sid };
    };
        const withCookie = async (route, sid) => { const res = await hit(route, { method: 'POST', headers: { 'content-type': 'application/json', cookie: `sid=${sid}` }, body: '{}' }); return { status: res.status, cookies: res.headers.getSetCookie(), ...(await res.json()) }; };
    return { url, api, login, withCookie, server };
}

test('site: sign in with GitHub (OAuth): state cookie, one-time ticket, a cookie login for a returning account', async () => {
    const w = world({ GITHUB_CLIENT_ID: 'cid', GITHUB_CLIENT_SECRET: 'sec', SITE_URL: 'https://site.example' });
    await w.bot.prepare();
    w.bot.store.kv.set('webid', 500); // the server's accounts outlive a world: keep these names apart from the other web test
    const created = (days) => new Date(w.state.clock - days * 86_400_000).toISOString();
    w.state.oauth = {
        c1: { id: 31, login: 'Veteran', type: 'User', created_at: created(500) },
        young: { id: 32, login: 'young', type: 'User', created_at: created(30) },
        corp: { id: 33, login: 'corp', type: 'Organization', created_at: created(900) },
        tg: { id: 34, login: 'tguser', type: 'User', created_at: created(500) },
    };
    const { url, api, login, withCookie, server } = await oauthSite(w);
    try {
        assert.equal((await (await fetch(`${url}/api/info`)).json()).github, true);
        const first = await login('c1');
        assert.match(first.key, /^ck_[0-9a-f]{64}$/);
        assert.equal(first.again, undefined);
        assert.deepEqual(w.state.oauthSeen[0], { client_id: 'cid', client_secret: 'sec', code: 'c1', redirect_uri: 'https://site.example/auth/github/callback' });
        assert.equal((await ask(first.key, 'tokens:1000')).status, 200);
        assert.equal((await w.bot.site.account(first.key)).balance, TIERS[1].grant - 1000);
        // the same GitHub account again: a login (a cookie), the key and the balance stay
        const again = await login('c1');
        assert.equal(again.key, undefined);
        assert.notEqual(again.sid, first.sid);
        assert.equal((await ask(first.key, 'hi')).status, 200);
        const mine = await w.bot.site.account({ sid: again.sid });
        assert.deepEqual([mine.github, mine.web], ['Veteran', true]);
        assert.equal(await w.bot.site.account({ sid: 'f'.repeat(48) }), null);
        assert.equal(w.bot.store.one('SELECT COUNT(*) AS n FROM people WHERE tg_id < 0').n, 1); // still one web account
        // refusals reach the page as an error, with no account made
        assert.match((await login('young')).error, /меньше 12 месяцев/);
        assert.match((await login('corp')).error, /не организация/);
        assert.match((await login('nope')).error, /не подтвердил/);
        w.bot.store.kv.set(`github:${(await import('node:crypto')).createHash('sha256').update('34').digest('hex').slice(0, 32)}`, 9001); // that GitHub account took the Telegram bonus
        assert.match((await login('tg')).error, /уже получил/);
        assert.equal(w.bot.store.one('SELECT COUNT(*) AS n FROM people WHERE tg_id < 0').n, 1);
        // a callback without our cookie (or with another state) is refused before GitHub is asked
        const seen = w.state.oauthSeen.length;
        const stray = await fetch(`${url}/auth/github/callback?code=c1&state=${'0'.repeat(32)}`, { redirect: 'manual' });
        const ticket = /#gh=([0-9a-f]{32})/.exec(stray.headers.get('location'))[1];
        assert.match((await api('/api/github-ticket', { t: ticket })).error, /не получился/);
        assert.equal(w.state.oauthSeen.length, seen);
        assert.equal((await api('/api/github-ticket', { t: 'x' })).status, 400);
        // the cookie is the login: /api/account works with it alone, /api/logout ends it
        assert.equal((await withCookie('/api/account', again.sid)).github, 'Veteran');
        assert.match((await withCookie('/api/logout', again.sid)).cookies[0], /^sid=; Max-Age=0/);
        assert.equal((await withCookie('/api/account', again.sid)).status, 401);
        assert.equal((await withCookie('/api/account', first.sid)).status, 200); // another login of the same account is untouched
        // with OAuth on, the bio-code way is closed
        await assert.rejects(w.bot.site.signup('1.2.3', '0', 'octo', 'a'.repeat(32)), /Вход только через GitHub/);
    }
    finally { server.close(); }
});

test('site and bot are one account: a Telegram person and a GitHub login link both ways, merge, shared check-in, invitations on the site', async () => {
    const w = world({ GITHUB_CLIENT_ID: 'cid', GITHUB_CLIENT_SECRET: 'sec', SITE_URL: 'https://site.example', REF_TIERS: 'none' });
    await w.bot.prepare();
    w.bot.store.kv.set('webid', 700); // the server's accounts outlive a world: keep these names apart from the other web tests
    const old = new Date(w.state.clock - 500 * 86_400_000).toISOString();
    for (const [code, id, name] of [['a', 41, 'alpha'], ['b', 42, 'beta'], ['c', 43, 'gamma'], ['d', 44, 'delta'], ['e', 45, 'epsilon']]) w.state.oauth[code] = { id, login: name, type: 'User', created_at: old };
    const { api, login, server } = await oauthSite(w);
    const { site, store } = w.bot;
    const balanceOf = async (auth) => (await site.account(auth)).balance;
    try {
        // 1) a site account joins a Telegram person who has a key: the balances add up, the site key dies, the login stays
        const alpha = await login('a');
        const tgKey = w.keyOf(await w.say(9701, '/key'));
        assert.equal((await ask(alpha.key)).status, 200);
        const [webHad, tgHad] = [await balanceOf({ sid: alpha.sid }), await balanceOf(tgKey)];
        const link = await site.telegramLink({ sid: alpha.sid });
        assert.match(link.url, /^https:\/\/t\.me\/KeysTestBot\?start=link_[0-9a-f]{8}$/);
        assert.match(await w.say(9701, '/link 00000000'), /не подошёл/);
        assert.match(await w.say(9701, `/link ${link.code}`), /один аккаунт[\s\S]*Ключ с сайта больше не работает/);
        assert.match(await w.say(9701, `/link ${link.code}`), /не подошёл/); // the code works once
        assert.equal((await ask(alpha.key)).status, 401);
        assert.equal((await ask(tgKey)).status, 200);
        const joined = await site.account({ sid: alpha.sid }); // the same cookie now opens the Telegram person
        assert.deepEqual([joined.web, joined.github, joined.balance], [false, 'alpha', await balanceOf(tgKey)]);
        assert.ok(Math.abs(joined.balance - (tgHad + webHad)) < 5000); // a few tokens went to the requests above
        assert.equal(store.one('SELECT COUNT(*) AS n FROM people WHERE tg_id < 0').n, 0);
        assert.equal(store.one('SELECT tg_id FROM people WHERE github_id = 41').tg_id, 9701);
        // one check-in for both doors
        assert.equal((await site.checkin({ sid: alpha.sid })).tokens, 500_000);
        assert.match(await w.say(9701, '/checkin'), /уже был/);
        await assert.rejects(site.checkin(tgKey), /уже был/);
        // the same GitHub again: a cookie login of that person, no new account
        assert.equal((await login('a')).key, undefined);
        assert.equal(store.one('SELECT COUNT(*) AS n FROM people WHERE github_id = 41').n, 1);

        // 2) a Telegram person without a key: the site account becomes theirs, the key stays
        const beta = await login('b');
        await w.say(9702, '/start');
        const betaLink = await site.telegramLink({ sid: beta.sid });
        assert.match(await w.say(9702, `/start link_${betaLink.code}`), /один аккаунт[\s\S]*Ключ остался прежним/);
        assert.equal((await ask(beta.key)).status, 200);
        assert.equal(store.one('SELECT account_id FROM people WHERE tg_id = 9702').account_id, store.one('SELECT account_id FROM people WHERE github_id = 42').account_id);
        assert.match(await w.say(9702, '/checkin'), /\+500\D000/); // from the bot first this time
        await assert.rejects(site.checkin({ sid: beta.sid }), /уже был/);
        await assert.rejects(site.telegramLink({ sid: beta.sid }), /уже привязан/);

        // 3) a Telegram person attaches a GitHub from the bot: a bonus once, then the same GitHub opens the site
        const before = await balanceOf(w.keyOf(await w.say(9703, '/key')));
        const token = /auth\/github\?link=([0-9a-f]{32})/.exec(await w.say(9703, '/github'))[1];
        const gamma = await login('c', { query: `?link=${token}` });
        assert.match(gamma.notice, /gamma привязан: \+5 млн/);
        assert.equal(store.one('SELECT github_login FROM people WHERE tg_id = 9703').github_login, 'gamma');
        assert.equal(await balanceOf({ sid: gamma.sid }) - before, 5_000_000);
        assert.match((await login('c', { query: `?link=${token}` })).error, /устарела/); // a link works once
        assert.match(await w.say(9703, '/github'), /уже привязан/);
        assert.equal((await site.account({ sid: (await login('c')).sid })).web, false);
        await assert.rejects(site.githubLinkToken({ sid: gamma.sid }), /уже привязан/);
        // a GitHub of another Telegram person cannot be attached
        await w.say(9704, '/key');
        const stolen = /link=([0-9a-f]{32})/.exec(await w.say(9704, '/github'))[1];
        assert.match((await login('c', { query: `?link=${stolen}` })).error, /другому Telegram/);

        // 4) a Telegram person attaches a GitHub that has a site account: the site account joins them
        const delta = await login('d');
        const deltaHad = await balanceOf({ sid: delta.sid });
        const mine = await balanceOf(w.keyOf(await w.say(9705, '/key')));
        const merge = /link=([0-9a-f]{32})/.exec(await w.say(9705, '/github'))[1];
        assert.match((await login('d', { query: `?link=${merge}` })).notice, /объединён/);
        assert.equal((await ask(delta.key)).status, 401);
        assert.equal(store.one('SELECT tg_id FROM people WHERE github_id = 44').tg_id, 9705);
        assert.ok((await site.account({ sid: delta.sid })).balance > mine + deltaHad - 5000);

        // 5) a visitor who came through an invitation link: tied to the inviter, the reward after the usual conditions
        const inviterKey = w.keyOf(await w.say(9706, '/key'));
        const epsilon = await login('e', { query: '?ref=9706' });
        assert.deepEqual({ ...store.one("SELECT referrer, ref_status AS s FROM people WHERE github_id = 45") }, { referrer: 9706, s: 'pending' });
        const ref = (await site.account(inviterKey)).ref;
        assert.deepEqual([ref.site, ref.telegram, ref.invited, ref.pending, ref.counted], ['https://site.example/?ref=9706', 'https://t.me/KeysTestBot?start=ref9706', 1, 1, 0]);
        assert.equal((await ask(epsilon.key)).status, 200);
        const [inviterBefore, friendBefore] = [await balanceOf(inviterKey), await balanceOf({ sid: epsilon.sid })];
        w.state.clock += 61 * 60_000;
        await w.bot.tick();
        assert.equal(store.one('SELECT ref_status AS s FROM people WHERE github_id = 45').s, 'paid');
        assert.deepEqual([await balanceOf(inviterKey) - inviterBefore, await balanceOf({ sid: epsilon.sid }) - friendBefore], [100_000_000, 50_000_000]);
        assert.deepEqual((({ pending, counted }) => [pending, counted])((await site.account(inviterKey)).ref), [0, 1]);
        // an unknown inviter or a made-up value ties nobody
        w.state.oauth.f = { id: 46, login: 'phi', type: 'User', created_at: old };
        await login('f', { query: '?ref=123456789' });
        assert.equal(store.one('SELECT referrer FROM people WHERE github_id = 46').referrer, null);
    }
    finally { server.close(); }
});

test('site: a web account (proof of work, no Telegram), check-in, a new key, status and tiers', async () => {
    const w = world({ SITE_PRICE_RUB: '550', SITE_URL: 'https://site.example/pay', POW_BITS: '16' });
    await w.bot.prepare();
    const { site } = w.bot;
    const session = 'a'.repeat(32);
    const { createHash } = await import('node:crypto');
    const solve = ({ c, bits }) => { for (let nonce = 0; ; nonce++) { const hash = createHash('sha256').update(`${c}:${nonce}`).digest(); let zeros = 0; for (const byte of hash) { if (byte === 0) { zeros += 8; continue; } zeros += Math.clz32(byte) - 24; break; } if (zeros >= bits) return { c, nonce: String(nonce) }; } };
    const task = site.challenge();
    await assert.rejects(site.signup(task.c, '0', 'octo', session), /не пройдена|устарела/); // a wrong answer
    await assert.rejects(site.signup('1.2.3', '0', 'octo', session), /устарела/);
    const sign = (login, who = session) => { const answer = solve(site.challenge()); return site.signup(answer.c, answer.nonce, login, who); };
    const created = (days) => new Date(w.state.clock - days * 86_400_000).toISOString();
    // a key needs a GitHub account: real, personal, 12+ months old, with the browser's code in its bio, one key per account
    await assert.rejects(sign('nobody'), /нет/);
    await assert.rejects(site.signup(task.c, '0', 'bad_login!', session), /неверно/); // the cheap checks come before the proof of work
    await assert.rejects(site.signup(task.c, '0', 'octo', 'zz'), /неверно/);
    w.state.github.newbie = { id: 21, login: 'newbie', type: 'User', created_at: created(100), bio: null };
    await assert.rejects(sign('newbie'), /меньше 12 месяцев/);
    w.state.github.corp = { id: 22, login: 'corp', type: 'Organization', created_at: created(900), bio: null };
    await assert.rejects(sign('corp'), /не организация/);
    w.state.github.octo = { id: 20, login: 'Octo', type: 'User', created_at: created(500), bio: null };
    const asked = await sign('octo');
    assert.match(asked.code, /^yabccf-[0-9a-f]{8}$/);
    assert.equal(asked.key, undefined);
    assert.equal(w.bot.store.one('SELECT COUNT(*) AS n FROM people WHERE tg_id < 0').n, 0);
    const other = (await sign('octo', 'b'.repeat(32))).code;
    assert.notEqual(other, asked.code); // the code is bound to the browser that asked for it
    w.state.github.octo.bio = `hi ${asked.code}`;
    assert.equal((await sign('octo', 'b'.repeat(32))).key, undefined); // a code seen in the bio opens nothing for another browser
    const answer = solve(site.challenge());
    const { key } = await site.signup(answer.c, answer.nonce, '@Octo', session);
    assert.match(key, /^ck_[0-9a-f]{64}$/);
    await assert.rejects(site.signup(answer.c, answer.nonce, 'octo', session), /устарела/); // the same task twice
    await assert.rejects(sign('octo'), /уже получил/); // one GitHub account, one key
    await w.say(9501, '/key');
    w.state.github.octo.bio = (await w.say(9501, '/github')).match(/yabccf-[0-9a-f]{8}/)[0];
    assert.match(await w.say(9501, '/github octo'), /уже получил/); // ...and no Telegram bonus for it either
    assert.equal(w.bot.store.one('SELECT github_login FROM people WHERE tg_id < 0').github_login, 'Octo');
    const account = await site.account(key);
    assert.deepEqual([account.tier, account.web, account.balance, account.checkin.available, account.connect.url], [1, true, TIERS[1].grant, true, 'https://api.example.test/v1']);
    assert.equal((await ask(key, 'tokens:1000')).status, 200); // the key really works on the gateway
    const person = w.bot.store.one('SELECT * FROM people WHERE tg_id < 0');
    assert.equal(person.account_id !== null && person.tg_id, -1);
    // check-in once a day
    assert.deepEqual(await site.checkin(key), { tokens: TIERS[1].checkin });
    await assert.rejects(site.checkin(key), /уже был/);
    assert.equal((await site.account(key)).checkin.available, false);
    assert.equal((await w.usage(-1)).balance, TIERS[1].grant - 1000 + TIERS[1].checkin);
    // a new key replaces the old one
    const rotated = (await site.rotate(key)).key;
    assert.notEqual(rotated, key);
    assert.equal((await ask(key, 'hi')).status, 401);
    assert.equal((await ask(rotated, 'hi')).status, 200);
    assert.equal(await site.account(key), null);
    // the tick and notifications do not trip over an account without Telegram
    await w.bot.tick();
    assert.deepEqual(site.tiers().map((tier) => tier.tier), [1, 2, 3, 4, 5]);
    assert.equal(site.status(), null);
});

test('bot: the price constructor: tokens by volume (5 billion is unlimited), slots cheaper one by one up to 30; the total is asked for, the ladder stays on the server', async () => {
    const w = world({ SITE_URL: 'https://site.example/pay', SITE_PRICE_RUB: '200' });
    await w.bot.prepare();
    await w.say(900, '/owner letmein');
    const key = w.keyOf(await w.say(7710, '/key'));
    const { site } = w.bot;
    assert.deepEqual([site.quote({ tokens: 1e9 }).rub, site.quote({ slots: 3, owned: 0 }).rub, site.quote({ slots: 2, owned: 29 }).rub, site.quote({ tokens: 1.1e9 }).rub], [40, 225, null, null]);
    const paid = async (order) => {
        const amountKop = w.state.cispayOrders.find((made) => made.orderId === order.order).amountKop;
        w.state.cispayStatus[order.order] = { id: `cis-${order.order}`, status: 'PAID', amount: amountKop };
        assert.equal(site.webhook(JSON.stringify({ id: 'x', order_id: order.order, status: 'PAID', amount: amountKop, currency: 'RUB', is_sandbox: false }), 'good'), true);
        for (let i = 0; i < 100 && site.orderStatus(order.order) === 'pending'; i++) await new Promise((resolve) => setTimeout(resolve, 20));
        assert.equal(site.orderStatus(order.order), 'paid');
    };
    const lastKop = () => w.state.cispayOrders.at(-1).amountKop;
    const slots = () => w.bot.store.one('SELECT COUNT(*) AS n FROM slots WHERE tg_id = 7710').n;

    // tokens: 1 billion is 40 roubles and goes to the balance, no tier change
    const before = (await w.usage(7710)).balance;
    const pack = await site.order(key, 'tokens', 1000);
    assert.equal(lastKop(), 4000);
    await paid(pack);
    assert.equal((await w.usage(7710)).balance - before, 1_000_000_000);
    assert.equal((await w.account(7710)).groupName, TIERS[1].group);
    for (const qty of [1250, 6000, 0, 'x']) await assert.rejects(site.order(key, 'tokens', qty), /нет/);

    // slots: the price depends on how many are already owned
    const three = await site.order(key, 'slot', 3);
    assert.equal(lastKop(), 22_500);
    await paid(three);
    assert.deepEqual([slots(), (await site.account(key)).pricing.owned, (await w.account(7710)).extraConcurrent], [3, 3, 3]);
    const two = await site.order(key, 'slot', 2);
    assert.equal(lastKop(), 8500); // the 4th and the 5th: 45 + 40
    await paid(two);
    await assert.rejects(site.order(key, 'slot', 26), /Всего можно 30/);
    // two unpaid orders paid together never go over 30: the surplus is not given and the owner is told
    const big = await site.order(key, 'slot', 25);
    const extra = await site.order(key, 'slot', 1);
    await paid(big);
    await paid(extra);
    assert.equal(slots(), 30);
    assert.match(w.last(900), /лимит 30: выдано 0/);

    // the old names an old page still sends: unlimited is the 5 billion pack
    const unlimited = await site.order(key, 'unlimited');
    assert.equal(lastKop(), 20_000);
    await paid(unlimited);
    assert.equal((await w.account(7710)).groupName, 'Tier 5 Paid');
    assert.equal(w.bot.store.one("SELECT product FROM payments WHERE status = 'paid' ORDER BY id DESC LIMIT 1").product, 'tokens:5000');
});

test('bot: the prices are on the page and in the account even when cisPay is not connected; the order waits for it', async () => {
    const w = world({ SITE_URL: 'https://site.example/pay' }); // no SITE_PRICE_RUB, no cisPay
    await w.bot.prepare();
    const key = w.keyOf(await w.say(7711, '/key'));
    const { site } = w.bot;
    assert.equal(site.enabled(), false);
    const { pricing } = site.catalog();
    assert.deepEqual([pricing.pay, pricing.packRub, pricing.perBillion, pricing.unlimitedBillions, pricing.firstSlot, pricing.slotMax], [false, 200, 40, 5, 100, 30]);
    assert.ok(!('ladder' in pricing));
    assert.equal((await site.account(key)).pricing.pay, false);
    await assert.rejects(site.order(key, 'tokens', 5000), /скоро появится/);
});

test('bot: premium models only for a paid subscription (bought or given with the button), not for a tier given by hand; its end closes them', async () => {
    const w = world({ PREMIUM_MODELS: 'premium/claude-opus-5-5,premium/gpt-9', PREMIUM_DAILY_TOKENS: '1000000' });
    await w.bot.prepare();
    await w.say(900, '/owner letmein');
    const group = async (name) => (await admin('GET', '/groups')).json.groups.find((item) => item.name === name);
    const premiumOf = async (name) => (await group(name)).items.filter((item) => item.modelId.startsWith('premium/')).map((item) => [item.provider, item.modelId, item.dailyTokens]);
    const named = async (id) => (await w.account(id)).groupName;
    assert.deepEqual(await premiumOf('Tier 5 Paid Premium'), [['claude', 'premium/claude-opus-5-5', 1_000_000], [w.config.provider, 'premium/gpt-9', 1_000_000]]);
    for (const tier of ['Tier 1 Trial', 'Tier 5 Paid', 'Tier 6 Elite']) if (await group(tier)) assert.deepEqual(await premiumOf(tier), []); // the plain groups have none

    await w.say(7720, '/key');
    await w.press(900, 'adm:tier:7720:5'); // tier 5 by hand: unlimited, but not paid
    assert.equal(await named(7720), 'Tier 5 Paid');
    await w.press(900, 'adm:paid:7720:30'); // the paid subscription from the owner
    assert.equal(await named(7720), 'Tier 5 Paid Premium');
    await w.press(900, 'adm:paid:7720:off');
    assert.equal(await named(7720), 'Tier 5 Paid'); // tier 5 stays, premium goes
    await w.press(900, 'adm:paid:7720:7');
    assert.equal(await named(7720), 'Tier 5 Paid Premium');

    await w.say(7721, '/key');
    assert.equal(await named(7721), TIERS[1].group);
    await w.press(900, 'adm:paid:7721:7');
    assert.equal(await named(7721), 'Tier 5 Paid Premium');
    assert.match(await w.say(7721, '/newkey'), /premium\/claude-opus-5-5/); // the message with the key names the premium models of a paid person
    w.state.clock += 8 * 86_400_000;
    await w.bot.tick();
    assert.equal(await named(7721), TIERS[1].group); // the week is over: back to tier 1, no premium
    assert.equal(await named(7720), 'Tier 5 Paid'); // the tier given by hand stays, the premium models close
    assert.match(w.last(7720), /премиум-модели закрыты/);

    await w.press(900, 'adm:paid:7721:30');
    await w.press(900, 'adm:set:premium_daily');
    await w.say(900, '0'); // 0 = no cap
    assert.deepEqual((await premiumOf('Tier 5 Paid Premium')).map((row) => row[2]), [undefined, undefined]);
    await w.press(900, 'adm:set:premium_models');
    await w.say(900, '-');
    assert.deepEqual(await premiumOf('Tier 5 Paid Premium'), []);
    await w.bot.tick();
    assert.equal(await named(7721), 'Tier 5 Paid'); // no premium models: the next tick puts the paid person in the plain tier 5 group
    // a tier handed out for a month (kv grant:<id>) is not a paid subscription and ends by itself
    await w.say(7722, '/key');
    w.bot.store.run('UPDATE people SET base_tier = 5 WHERE tg_id = 7722');
    w.bot.store.kv.set('grant:7722', JSON.stringify({ tier: 5, back: 1, until: w.state.clock + 30 * 86_400_000 }));
    await w.bot.tick();
    assert.equal(await named(7722), 'Tier 5 Paid');
    w.state.clock += 31 * 86_400_000;
    await w.bot.tick();
    assert.equal(await named(7722), TIERS[1].group);
    assert.equal(w.bot.store.kv.get('grant:7722'), null);
    assert.match(w.last(7722), /Безлимит закончился/);
});

test('referrals: friends lift the inviter early to tier 2, 3 and 4 (1, 3 and 6 counted friends), never to 5; past that only tokens', async () => {
    const w = world({ REF_ON: '1' });
    await w.bot.prepare();
    await w.say(7730, '/key');
    assert.match(await w.say(7730, '/ref'), /1 → тир 2, 3 → тир 3, 6 → тир 4; выше тира 4 только токены/);
    const tier = () => w.bot.store.one('SELECT base_tier AS t FROM people WHERE tg_id = 7730').t;
    let next = 7731;
    const friends = async (count) => {
        const keys = [];
        for (let i = 0; i < count; i++, next++) { await w.say(next, `/start ref7730`); keys.push(w.keyOf(await w.say(next, '/key'))); }
        for (const key of keys) assert.equal((await ask(key)).status, 200);
        w.state.clock += 61 * 60_000;
        await w.bot.tick();
    };
    assert.equal(tier(), 1);
    await friends(1);
    assert.equal(tier(), 2);
    assert.match(w.last(7730), /Друзей засчитано: 1[\s\S]*2 ·/);
    await friends(1);
    assert.equal(tier(), 2);
    await friends(1);
    assert.equal(tier(), 3);
    await friends(3);
    assert.equal(tier(), 4);
    await friends(2);
    assert.equal(tier(), 4); // the seventh and eighth bring tokens, not a fifth tier
    assert.equal((await w.account(7730)).groupName, TIERS[4].group);
});

test('bot: "Ultra" is one order of unlimited + 5 more slots at 550 roubles', async () => {
    const w = world({ SITE_URL: 'https://site.example/pay', SITE_PRICE_RUB: '200' });
    await w.bot.prepare();
    await w.say(900, '/owner letmein');
    const key = w.keyOf(await w.say(7799, '/key'));
    const { site } = w.bot;
    const order = await site.order(key, 'ultra');
    const made = w.state.cispayOrders.find((item) => item.orderId === order.order);
    assert.equal(made.amountKop, 55_000);
    w.state.cispayStatus[order.order] = { id: `cis-${order.order}`, status: 'PAID', amount: made.amountKop };
    assert.equal(site.webhook(JSON.stringify({ id: 'x', order_id: order.order, status: 'PAID', amount: made.amountKop, currency: 'RUB', is_sandbox: false }), 'good'), true);
    for (let i = 0; i < 100 && site.orderStatus(order.order) === 'pending'; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(site.orderStatus(order.order), 'paid');
    assert.equal((await w.account(7799)).groupName, 'Tier 5 Paid');
    assert.equal(w.bot.store.one('SELECT COUNT(*) AS n FROM slots WHERE tg_id = 7799').n, 5);
    assert.equal((await site.catalog()).pricing.ultraRub, 550);
    assert.match(w.last(7799), /Ультра/);
});

test('bot: "register an account for a bonus": the key is checked, then paid at the first request, per day it works and by the share that passes', async () => {
    const w = world();
    await w.bot.prepare();
    const { createHash } = await import('node:crypto');
    const id = 8801, secret = 'sk-donated-key-0001', hash = createHash('sha256').update(secret).digest('hex');
    await w.say(id, '/key');
    const list = await w.say(id, '/reg');
    assert.match(list, /1\. <code>a\.example<\/code>[\s\S]*2\. <code>b\.example<\/code>/);
    assert.match(list, /1 млн токенов[\s\S]*500.000 токенов[\s\S]*75%/);
    w.bot.store.kv.set('donate:refs', JSON.stringify({ 'b.example': 'https://b.example/register?aff=7' })); // the owner's referral links: only those providers are shown
    const linked = await w.say(id, '/reg');
    assert.match(linked, /1\. <code>b\.example<\/code> · <a href="https:\/\/b\.example\/register\?aff=7">/);
    assert.doesNotMatch(linked, /a\.example/);

    assert.match(await w.say(id, '/reg 5 sk-whatever-0000'), /Нужно так/);

    // the buttons: a link to register and a "hand in" button per provider; the next plain message is the key (deleted, then checked like /reg N KEY)
    const regRows = w.calls.filter((c) => c.method === 'sendMessage' && c.params.chat_id === id && c.params.reply_markup?.inline_keyboard.flat().some((b) => b.callback_data === 'reg:0')).at(-1).params.reply_markup.inline_keyboard.flat();
    assert.ok(regRows.some((b) => b.url === 'https://b.example/register?aff=7') && regRows.some((b) => b.callback_data === 'menu:key'));
    assert.match(await w.press(id, 'reg:0'), /Пришли ключ от <code>b\.example<\/code>/);
    w.state.donate.accept = false;
    assert.match(await w.say(id, 'sk-by-button-0002'), /Провайдер не принял ключ/);
    const posts = () => w.state.donate.calls.filter(([method, route]) => method === 'POST' && route === '/donate').length;
    const before = posts();
    await w.say(id, 'just chatting'); // the wait is over after one message
    assert.equal(posts(), before);
    w.state.donate.accept = true;
    w.state.donate.accept = false;
    assert.match(await w.say(id, `/reg 1 ${secret}`), /Провайдер не принял ключ/);
    assert.equal(w.bot.store.one('SELECT COUNT(*) AS n FROM donations').n, 0);
    assert.ok(w.calls.some((c) => c.method === 'deleteMessage'), 'the message with the key is deleted');
    w.state.donate.accept = true;
    assert.match(await w.say(id, `/reg 1 ${secret}`), /Ключ принят/);
    assert.match(await w.say(id, `/reg 1 ${secret}`), /уже сдан/);
    assert.equal(w.state.donate.calls.filter(([method, route]) => method === 'POST' && route === '/donate').length, 3); // the button try, the refused /reg and the accepted one: the repeat never reaches the server

    const balance = async () => (await w.usage(id)).balance;
    const start = await balance();
    const used = (tokens) => { w.state.donate.usage = [{ hash, host: 'b.example', tokens, requests: 1, present: true }]; };
    used(0);
    await w.bot.tick();
    assert.equal(await balance(), start); // nothing passed yet: nothing is paid
    used(1000);
    await w.bot.tick();
    assert.equal(await balance(), start + 1_000_000 + 750); // the first request, and 75% of what passed
    assert.match(w.last(id), /первый запрос/);
    used(3000);
    await w.bot.tick();
    assert.equal(await balance(), start + 1_000_000 + 750 + 1500);
    await w.bot.tick();
    assert.equal(await balance(), start + 1_000_000 + 2250); // the same tokens are not paid twice

    used(60_000_000); // the share grows with what the key has carried: 75% up to 50M, 100% after
    await w.bot.tick();
    assert.equal(await balance(), start + 1_000_000 + 2250 + 47_497_750);
    w.state.clock += 3600_000; // an hour of a working key
    await w.bot.tick();
    assert.equal(await balance(), start + 1_000_000 + 2250 + 47_497_750 + 20_833);
    w.state.donate.alive = false; // the key stops answering: the hour is not paid
    w.state.clock += 3600_000;
    await w.bot.tick();
    assert.equal(await balance(), start + 1_000_000 + 2250 + 47_497_750 + 20_833);
    assert.match(await w.say(id, '/reg'), /⚠️/);
});

test('bot: z.ai keys: the owner hands them in, a key that does not work yet waits, the reward grows with the key count, pairs of live keys add requests, a stack lifts the tier', async () => {
    const w = world();
    await w.bot.prepare();
    const { createHash } = await import('node:crypto');
    const sha = (key) => createHash('sha256').update(key).digest('hex');
    const id = 8810, store = w.bot.store, rows = () => store.one("SELECT COUNT(*) AS n FROM donations WHERE host = 'api.z.ai'").n;
    await w.say(900, '/owner letmein');
    await w.say(id, '/key');
    w.state.donate.hosts.push('api.z.ai');
    const posts = () => w.state.donate.calls.filter(([method, route]) => method === 'POST' && route === '/donate').length;

    await w.say(8811, '/zkey @u8810 zk-0000-aaaaaaaa'); // not the owner: nothing happens
    assert.equal(posts(), 0);
    assert.match(await w.say(900, '/zkey nobody zk-0000-aaaaaaaa'), /Нужно так/);

    w.state.donate.accept = false;
    w.state.donate.status = 429; // z.ai: "no resource package" yet
    assert.match(await w.say(900, '/zkey @u8810 zk-0001-aaaaaaaa'), /пока не принимает[\s\S]*429/);
    assert.equal(rows(), 0);
    assert.match(await w.say(900, '/zkeys'), /Ждут[\s\S]*@u8810/);
    const tries = posts();
    await w.bot.tick();
    assert.equal(posts(), tries, 'asked again only after 10 minutes');
    w.state.clock += 11 * 60_000;
    w.state.donate.accept = true;
    await w.bot.tick();
    assert.equal(rows(), 1);
    assert.match(w.last(id), /z\.ai-ключ принят/);
    assert.match(w.last(900), /заработал и принят/);
    assert.equal(store.kv.get('donate:wait'), '[]');
    assert.match(await w.say(900, '/zkey @u8810 zk-0001-aaaaaaaa'), /уже сдан/);

    // keys 2..5 go in directly; the 5th key pays 30M at its first request, the 1st the usual 1M
    for (let n = 2; n <= 5; n += 1) store.run('INSERT INTO donations (tg_id, host, key_hash, created, checked) VALUES (?, ?, ?, ?, ?)', id, 'api.z.ai', sha(`zk-000${n}-aaaaaaaa`), w.state.clock, w.state.clock);
    const start = (await w.usage(id)).balance;
    w.state.donate.usage = ['zk-0001-aaaaaaaa', 'zk-0005-aaaaaaaa'].map((key) => ({ hash: sha(key), host: 'api.z.ai', tokens: 4000, requests: 1, present: true }));
    await w.bot.tick();
    assert.equal((await w.usage(id)).balance, start + 1_000_000 + 3000 + 30_000_000 + 3000);
    assert.equal(store.one('SELECT synced_slots FROM people WHERE tg_id = ?', id).synced_slots, 2); // 5 working keys: 2 more requests at once
    assert.equal((await w.account(id)).extraConcurrent, 2);
    assert.match(await w.say(id, '/me'), /за ключи 2/);

    for (let n = 6; n <= 20; n += 1) store.run('INSERT INTO donations (tg_id, host, key_hash, created, checked) VALUES (?, ?, ?, ?, ?)', id, 'api.z.ai', sha(`zk-${String(n).padStart(4, '0')}-aaaaaaaa`), w.state.clock, w.state.clock);
    await w.bot.tick();
    assert.equal(store.one('SELECT base_tier FROM people WHERE tg_id = ?', id).base_tier, 4);
    assert.equal(store.one('SELECT synced_slots FROM people WHERE tg_id = ?', id).synced_slots, 10);
    assert.match(w.texts(id).join('\n'), /20 живых z\.ai-ключей: тир 4/);
    assert.match(await w.say(900, '/zkeys'), /@u8810: ключей 20, живых 20[\s\S]*тир 4/);

    w.state.donate.alive = false; // the keys stop working: the extra requests go with them
    w.state.clock += 3600_000;
    await w.bot.tick();
    await w.bot.tick();
    assert.equal(store.one('SELECT synced_slots FROM people WHERE tg_id = ?', id).synced_slots, 0);
    assert.match(await w.say(900, '/zkeys'), /ключей 20, живых 0/);
});

test('bot: a model not in the list needs the place it came from; nothing is granted until the owner allows it, then the provider is whitelisted', async () => {
    const w = world();
    await w.bot.prepare();
    await w.say(900, '/owner letmein');
    await w.say(601, '/key');
    w.state.byokReply = (method, url) => (method === 'POST' ? Response.json({ ok: true, status: 200, text: 'ok', recordId: 88 }, { status: 201 }) : Response.json({ ok: true, modelId: 'brand-new#1' }));
    await w.press(601, 'byok:add');
    await w.say(601, 'https://api.newhost.example/v1');
    assert.match(await w.press(601, 'byok:other'), /Откуда ты взял[\s\S]*Без этого модель не принимается/);
    assert.match(await w.say(601, 'no link, just trust me'), /Нужна ссылка/); // the source is required
    assert.match(await w.say(601, 'https://newhost.example/register'), /Как эта модель называется/);
    assert.match(await w.say(601, 'sol-test'), /Имя:/); // a name that is already in our list is picked with its button
    await w.say(601, 'brand-new');
    await w.say(601, 'sk-brand-new-key-1');
    const created = w.state.byokCalls.find(([method, url]) => method === 'POST' && url === '/byok');
    assert.deepEqual([created[2].name, created[2].upstreamId, created[2].baseUrl], ['brand-new', 'brand-new', 'https://api.newhost.example/v1']);
    const row = () => w.bot.store.one('SELECT * FROM byok WHERE tg_id = 601');
    assert.deepEqual([row().custom, row().source, row().verified], [1, 'https://newhost.example/register', 0]);
    assert.match(w.last(900), /Модель не из списка[\s\S]*brand-new[\s\S]*newhost\.example\/register/);
    assert.deepEqual(w.buttons(900), [`byok:ok:${row().id}`, `byok:no:${row().id}`, `byok:ask:${row().id}`]);
    assert.notEqual((await w.account(601)).groupName, 'Tier 4 Verified'); // no temporary tier for a model nobody has allowed

    await w.raw({ callback_query: { id: 'cbx', from: { id: 900, username: 'u900', first_name: 'N900' }, data: `byok:ok:${row().id}` } });
    assert.equal(row().verified, 1);
    const patch = w.state.byokCalls.find(([method]) => method === 'PATCH');
    assert.deepEqual([patch[1], patch[2]], ['/byok/88', { live: true, public: true }]); // plain name, not ":ABK"
    assert.deepEqual(JSON.parse(w.bot.store.kv.get('donate:refs')), { 'api.newhost.example': 'https://newhost.example/register' }); // where others register for the bonus
    assert.match(w.last(601), /разрешена/);
});
