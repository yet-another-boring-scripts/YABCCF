// /api/admin: the admin panel's API. Sign in with POST /api/auth/login and send the token as `Authorization: Bearer <token>`.
// Every route except GET /status and PUT /mode needs Production Server mode to be on.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { authenticateToken } from '../auth/auth.middleware.js';
import { coolDown, isCooling, splitKeys } from '../providers/services/key-list.js';
import { apiKeysDb, providerModelsDb } from '../database/index.js';
import { addDonated, hashKey, listDonated } from './donated.js';
import { PROVIDERS, QUARANTINE, PRIVATE_PREFIX, checkEndpoint, createPrivate, findRecord, poolId, probe, removeRecord, setLive, setQuarantine } from './byok.js';
import {
    MIN_PASSWORD, ProductionError, balanceOf, changeBalance, createUser, deleteGroup, deleteUser, getGroup, getUser, isAdmin, isProductionMode, limitsFor, listFrozen, listGroups, listSpeeds, listKeys, listUsers,
    extraUsageToday, poolUsageToday, requestsTotal, saveGroup, setPasswordHash, setProductionMode, unfreeze, updateUser, usageToday, usersInGroup,
} from './production.db.js';

const bcrypt = createRequire(import.meta.url)('bcrypt');
const ERROR_LOG = process.env.YABCCF_ERROR_LOG || path.join(os.homedir(), '.cloudcli', 'gateway-errors.jsonl');
/** The gateway's error log of the last `hours` hours (the tail of the file: the newest lines are last). */
function recentErrors(hours = 24, maxBytes = 6_000_000) {
    let text = '';
    try {
        const fd = fs.openSync(ERROR_LOG, 'r');
        const size = fs.fstatSync(fd).size, length = Math.min(size, maxBytes), buffer = Buffer.alloc(length);
        fs.readSync(fd, buffer, 0, length, size - length);
        fs.closeSync(fd);
        text = buffer.toString('utf8');
    }
    catch { return []; }
    const since = Date.now() - hours * 3600_000;
    return text.split('\n').slice(1).map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter((entry) => entry && entry.kind !== 'response' && Date.parse(entry.t) >= since);
}
const maskKey = (key) => (key.length > 14 ? `${key.slice(0, 6)}…${key.slice(-4)}` : `…${key.slice(-3)}`);
const id = (value) => (/^\d+$/.test(String(value)) ? Number(value) : NaN);

export function createAdminRouter({ instances }) {
    const router = express.Router();
    const wrap = (handler) => async (req, res) => {
        try {
            await handler(req, res);
        }
        catch (error) {
            if (error instanceof ProductionError) return res.status(error.status).json({ error: error.message, code: error.code });
            console.error('[admin]', error);
            return res.status(500).json({ error: 'Internal error', code: 'INTERNAL' });
        }
    };
    const must = (condition, status, message, code) => { if (!condition) throw new ProductionError(status, message, code); };
    const userOr404 = (req) => {
        const userId = id(req.params.id);
        const user = Number.isInteger(userId) ? getUser(userId) : undefined;
        must(user, 404, 'No such user', 'NOT_FOUND');
        return user;
    };
    const resync = (userIds) => {
        for (const userId of userIds) instances.sync(userId).catch((error) => console.error('[admin] instance sync failed for user', userId, error.message));
    };
    const withInstance = (user) => ({ ...user, instance: user.role === 'admin' ? 'main' : user.role === 'api' ? 'none' : (instances.isRunning(user.id) ? 'running' : 'stopped') });

    router.use(authenticateToken);
    router.use((req, res, next) => (isAdmin(req.user.id) ? next() : res.status(403).json({ error: 'Admin only', code: 'ADMIN_ONLY' })));
    router.use(express.json({ limit: '100kb' }));

    router.get('/status', wrap((req, res) => {
        res.json({ enabled: isProductionMode(), user: { id: req.user.id, username: req.user.username }, users: listUsers().length });
    }));

    router.put('/mode', wrap((req, res) => {
        must(typeof req.body?.enabled === 'boolean', 400, '"enabled" must be true or false');
        setProductionMode(req.body.enabled);
        if (!req.body.enabled) instances.stopAll(); // nobody but the admin may work while the mode is off
        res.json({ enabled: isProductionMode() });
    }));

    router.use((req, res, next) => (isProductionMode() ? next() : res.status(404).json({ error: 'Production mode is off', code: 'PRODUCTION_MODE_OFF' })));

    router.get('/users', wrap((req, res) => res.json({ users: listUsers().map(withInstance) })));

    router.get('/users/:id', wrap((req, res) => res.json({ user: withInstance(userOr404(req)) })));

    router.post('/users', wrap(async (req, res) => {
        const { username, password, role, groupId } = req.body ?? {};
        must(typeof password === 'string' && password.length >= MIN_PASSWORD && password.length <= 200, 400, `Password: at least ${MIN_PASSWORD} characters`);
        const user = createUser({ username, passwordHash: await bcrypt.hash(password, 12), role: role ?? 'user', groupId: groupId ?? null });
        res.status(201).json({ user: withInstance(user) });
    }));

    router.patch('/users/:id', wrap((req, res) => {
        const before = userOr404(req);
        const { role, groupId, active, extraConcurrent } = req.body ?? {};
        const user = updateUser(before.id, { role, groupId, active, extraConcurrent });
        if (!user.active || user.role !== 'user') instances.stop(user.id);
        else if (user.groupId !== before.groupId) resync([user.id]);
        res.json({ user: withInstance(user) });
    }));

    router.get('/frozen', wrap((req, res) => res.json({ frozen: listFrozen() })));

    router.delete('/frozen/:id', wrap((req, res) => {
        unfreeze(userOr404(req).id);
        res.json({ ok: true });
    }));

    router.post('/users/:id/password', wrap(async (req, res) => {
        const user = userOr404(req);
        const { password } = req.body ?? {};
        must(typeof password === 'string' && password.length >= MIN_PASSWORD && password.length <= 200, 400, `Password: at least ${MIN_PASSWORD} characters`);
        setPasswordHash(user.id, await bcrypt.hash(password, 12));
        res.json({ ok: true });
    }));

    // Chats and projects stay on disk unless ?purge=true is given.
    router.delete('/users/:id', wrap((req, res) => {
        const user = userOr404(req);
        instances.stop(user.id);
        deleteUser(user.id, req.user.id);
        if (req.query.purge === 'true') fs.rmSync(instances.paths(user.id).root, { recursive: true, force: true });
        res.json({ ok: true, purged: req.query.purge === 'true' });
    }));

    router.post('/users/:id/instance/stop', wrap((req, res) => {
        const user = userOr404(req);
        res.json({ stopped: instances.stop(user.id) });
    }));

    router.get('/users/:id/api-keys', wrap((req, res) => res.json({ keys: listKeys(userOr404(req).id) })));

    router.post('/users/:id/api-keys', wrap((req, res) => {
        const user = userOr404(req);
        const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
        must(name && name.length <= 64, 400, 'Key name: 1-64 characters');
        const { id: keyId, apiKey } = apiKeysDb.createApiKey(user.id, name);
        res.status(201).json({ key: { id: keyId, name, key: apiKey }, note: 'This is the only time the full key is shown.' });
    }));

    router.delete('/users/:id/api-keys/:keyId', wrap((req, res) => {
        const user = userOr404(req);
        must(apiKeysDb.deleteApiKey(user.id, id(req.params.keyId)), 404, 'No such key', 'NOT_FOUND');
        res.json({ ok: true });
    }));

    // What the user has used today (UTC day) against the limits of their group.
    router.get('/users/:id/usage', wrap((req, res) => {
        const user = userOr404(req);
        const limits = limitsFor(user.id);
        res.json({ day: new Date().toISOString().slice(0, 10), ...usageToday(user.id), limits: limits && { dailyTokens: limits.dailyTokens, poolTokens: limits.poolTokens, perMinute: limits.perMinute, concurrent: limits.concurrent, useBalance: limits.useBalance },
            extraConcurrent: user.extraConcurrent, balance: balanceOf(user.id), totalRequests: requestsTotal(user.id), extraTokens: extraUsageToday(user.id), poolTokens: limits ? poolUsageToday(limits.groupId) : null });
    }));

    // The token balance that groups with useBalance spend: {add: n} adds (negative takes away), {set: n} replaces.
    router.post('/users/:id/balance', wrap((req, res) => {
        const user = userOr404(req);
        const { add, set } = req.body ?? {};
        res.json({ balance: changeBalance(user.id, { add, set }) });
    }));

    router.get('/groups', wrap((req, res) => res.json({ groups: listGroups() })));

    router.post('/groups', wrap((req, res) => res.status(201).json({ group: saveGroup(null, { name: req.body?.name, items: req.body?.items ?? [], limits: req.body?.limits, systemPrompt: req.body?.systemPrompt }) })));

    router.patch('/groups/:id', wrap((req, res) => {
        const groupId = id(req.params.id);
        const before = Number.isInteger(groupId) ? getGroup(groupId) : undefined;
        must(before, 404, 'No such group', 'NOT_FOUND');
        const group = saveGroup(groupId, { name: req.body?.name ?? before.name, items: req.body?.items, limits: req.body?.limits, systemPrompt: req.body?.systemPrompt });
        resync(usersInGroup(groupId));
        res.json({ group });
    }));

    router.delete('/groups/:id', wrap((req, res) => {
        const groupId = id(req.params.id);
        must(Number.isInteger(groupId), 404, 'No such group', 'NOT_FOUND');
        const members = usersInGroup(groupId);
        deleteGroup(groupId);
        resync(members);
        res.json({ ok: true });
    }));

    // "Bring your key" (the keys bot): a person's own endpoint + key as a private custom model, checked, then put in the pool or removed.
    const byokRecord = (req) => {
        const record = Number.isInteger(id(req.params.recordId)) ? findRecord(id(req.params.recordId)) : null;
        must(record && PROVIDERS.includes(record.provider), 404, 'No such record', 'NOT_FOUND');
        return record;
    };
    router.post('/byok', wrap(async (req, res) => {
        const { provider, name, baseUrl, apiKey, upstreamId, authType } = req.body ?? {};
        must(PROVIDERS.includes(provider), 400, 'provider must be "codex" or "claude"', 'BAD_REQUEST');
        must(typeof name === 'string' && /^[\w.-]{1,100}$/.test(name), 400, 'name: the public model name', 'BAD_REQUEST');
        must(typeof apiKey === 'string' && /^\S{8,500}$/.test(apiKey), 400, 'apiKey: 8-500 characters without spaces', 'BAD_REQUEST');
        must(typeof upstreamId === 'string' && /^\S{1,200}$/.test(upstreamId), 400, 'upstreamId: the model name at the endpoint', 'BAD_REQUEST');
        const url = await checkEndpoint(baseUrl);
        const config = { baseUrl: url.href, apiKey, upstreamId, ...(provider === 'claude' ? { authType: authType === 'auth_token' ? 'auth_token' : 'api_key' } : {}) };
        const result = await probe({ provider, ...config });
        if (!result.ok) return res.json(result);
        res.status(201).json({ ...result, recordId: createPrivate(provider, name, config).recordId });
    }));
    router.post('/byok/:recordId/probe', wrap(async (req, res) => {
        const record = byokRecord(req);
        res.json(await probe({ provider: record.provider, ...record.config }, typeof req.body?.prompt === 'string' ? req.body.prompt.slice(0, 500) : undefined));
    }));
    router.patch('/byok/:recordId', wrap((req, res) => {
        must(typeof req.body?.live === 'boolean', 400, 'live must be true or false', 'BAD_REQUEST');
        res.json({ modelId: setLive(byokRecord(req), req.body.live, req.body.public === true).modelId });
    }));
    router.delete('/byok/:recordId', wrap((req, res) => {
        removeRecord(byokRecord(req));
        res.json({ ok: true });
    }));

    // Authenticity check of the pool (the bot runs it daily): the records without their keys, one real request through a record, and quarantine.
    const poolRecord = (req) => {
        const record = PROVIDERS.includes(req.params.provider) ? providerModelsDb.getCustomProviderModel(req.params.provider, req.params.recordId) : null;
        must(record, 404, 'No such record', 'NOT_FOUND');
        return record;
    };
    router.get('/records', wrap((req, res) => res.json({ records: PROVIDERS.flatMap((provider) => providerModelsDb.listCustomProviderModels(provider).map((record) => ({
        provider, recordId: record.recordId, modelId: record.modelId, name: record.model, upstreamId: record.config?.upstreamId ?? null, host: (() => { try { return new URL(record.config?.baseUrl).hostname; } catch { return ''; } })(), usable: Boolean(record.config?.baseUrl && record.config?.apiKey),
    }))) })));
    router.get('/speeds', wrap((req, res) => res.json({ speeds: listSpeeds() })));
    router.post('/records/:provider/:recordId/ask', wrap(async (req, res) => {
        const record = poolRecord(req);
        const { system, prompt } = req.body ?? {};
        must(typeof prompt === 'string' && prompt.length > 0 && prompt.length < 4000 && (system === undefined || (typeof system === 'string' && system.length < 4000)), 400, 'prompt: a string under 4000 characters', 'BAD_REQUEST');
        const key = splitKeys(record.config?.apiKey)[0]; // one record can hold several keys; the first one stands for it
        must(record.config?.baseUrl && key, 400, 'The record has no endpoint or key', 'BAD_REQUEST');
        res.json(await probe({ provider: record.provider, ...record.config, apiKey: key, upstreamId: record.config.upstreamId || record.modelId }, prompt, { system, maxTokens: Number.isInteger(req.body?.maxTokens) && req.body.maxTokens >= 1 && req.body.maxTokens <= 4096 ? req.body.maxTokens : 4096, keep: 20_000, timeout: req.body?.maxTokens <= 64 ? 60_000 : 150_000 }));
    }));
    router.patch('/records/:provider/:recordId', wrap((req, res) => {
        must(typeof req.body?.quarantine === 'boolean', 400, 'quarantine must be true or false', 'BAD_REQUEST');
        res.json({ modelId: setQuarantine(poolRecord(req), req.body.quarantine).modelId });
    }));

    // ---- Keys handed in by people: a key from an account made through the owner's referral link joins every record of its provider (endpoint host).
    // Only providers that are in the pool now count (quarantine and private records do not); the key must answer a real request first.
    const poolRecords = () => PROVIDERS.flatMap((provider) => providerModelsDb.listCustomProviderModels(provider))
        .filter((record) => record.config?.baseUrl && record.config?.apiKey && !/^(byok-|quarantine:)/.test(record.modelId) && !/:ABK(#\d+)?$/i.test(record.modelId));
    const hostOfRecord = (record) => { try { return new URL(record.config.baseUrl).hostname; } catch { return ''; } };
    const asked = (record, key) => probe({ provider: record.provider, ...record.config, apiKey: key, upstreamId: record.config.upstreamId || record.modelId });
    router.get('/donate/hosts', wrap((req, res) => res.json({ hosts: [...new Set(poolRecords().map(hostOfRecord))].filter(Boolean).sort() })));
    router.post('/donate', wrap(async (req, res) => {
        const key = typeof req.body?.apiKey === 'string' ? req.body.apiKey.trim() : '';
        must(/^\S{8,500}$/.test(key), 400, 'apiKey: 8-500 characters without spaces', 'BAD_REQUEST');
        const records = poolRecords().filter((record) => hostOfRecord(record) === req.body?.host);
        must(records.length > 0, 400, 'This provider is not accepted', 'BAD_HOST');
        must(!PROVIDERS.some((provider) => providerModelsDb.listCustomProviderModels(provider).some((record) => splitKeys(record.config?.apiKey).includes(key))), 409, 'The key is already in the pool', 'KEY_KNOWN');
        // two different models of the provider at most: one working answer is enough, and the bot waits while this runs
        let result = { ok: false, status: 0 };
        for (const record of [...new Map(records.map((r) => [r.config.upstreamId || r.modelId, r])).values()].slice(0, 2)) {
            result = await asked(record, key);
            if (result.ok) break;
        }
        if (!result.ok) return res.json({ ok: false, status: result.status, ...(result.error ? { error: result.error } : {}) });
        for (const record of records) providerModelsDb.updateCustomProviderModel(record.provider, record.recordId, { id: record.modelId, model: record.model, config: { ...record.config, apiKey: `${record.config.apiKey}\n${key}` } });
        addDonated(key, req.body.host);
        res.json({ ok: true, records: records.length, hash: hashKey(key) });
    }));
    // What passed through each handed-in key, and whether the key is still in the pool.
    router.get('/donate/usage', wrap((req, res) => {
        const present = new Set(poolRecords().flatMap((record) => splitKeys(record.config.apiKey)).map(hashKey));
        res.json({ keys: listDonated().map((row) => ({ ...row, present: present.has(row.hash) })) });
    }));
    // One real request with the key of this hash ("is it alive"); a key that left the pool answers 404.
    router.post('/donate/probe', wrap(async (req, res) => {
        for (const record of poolRecords()) {
            const key = splitKeys(record.config.apiKey).find((candidate) => hashKey(candidate) === req.body?.hash);
            if (key) return res.json(await asked(record, key));
        }
        res.status(404).json({ error: 'No such key', code: 'NOT_FOUND' });
    }));

    // ---- Providers: every record grouped by endpoint, its keys (masked), the state of each key and the errors the gateway logged for it.
    const hostOf = (record) => { try { return new URL(record.config?.baseUrl).hostname; } catch { return ''; } };
    const lastOf = (list) => { const e = list[list.length - 1]; return e ? { t: e.t, status: e.status ?? null, kind: e.kind, message: e.message ?? null } : null; };
    router.get('/providers', wrap((req, res) => {
        const hours = Math.min(168, Math.max(1, Number(req.query.hours) || 24));
        const errors = recentErrors(hours);
        const hosts = new Map();
        for (const provider of PROVIDERS) {
            for (const record of providerModelsDb.listCustomProviderModels(provider)) {
                const host = hostOf(record) || '(no endpoint)';
                const mine = errors.filter((entry) => entry.record === record.modelId);
                const keys = splitKeys(record.config?.apiKey).map((key, index) => {
                    const tag = key.slice(-6), own = mine.filter((entry) => entry.key === tag);
                    return { index, masked: maskKey(key), cooling: isCooling(key), errors: own.length, last: lastOf(own) };
                });
                const entry = hosts.get(host) ?? { host, baseUrl: record.config?.baseUrl ?? null, records: [], errors: 0, ids: new Set() };
                entry.ids.add(record.modelId);
                entry.records.push({ provider, recordId: record.recordId, modelId: record.modelId, name: record.model, upstreamId: record.config?.upstreamId ?? null,
                    quarantined: record.modelId.startsWith(QUARANTINE), private: record.modelId.startsWith(PRIVATE_PREFIX), keys, errors: mine.length, last: lastOf(mine) });
                hosts.set(host, entry);
            }
        }
        const providers = [...hosts.values()].map(({ ids, ...entry }) => {
            const all = errors.filter((e) => ids.has(e.record));
            const byStatus = {};
            for (const e of all) byStatus[e.status ?? e.kind] = (byStatus[e.status ?? e.kind] ?? 0) + 1;
            return { ...entry, errors: all.length, byStatus, last: lastOf(all), keyCount: new Set(entry.records.flatMap((r) => r.keys.map((k) => k.masked))).size };
        }).sort((a, b) => b.errors - a.errors);
        res.json({ hours, providers });
    }));
    const keyOf = (req, index) => {
        const record = poolRecord(req);
        const key = splitKeys(record.config?.apiKey)[Number(index)];
        must(key, 404, 'No such key', 'NOT_FOUND');
        return { record, key };
    };
    router.get('/providers/records/:provider/:recordId/key/:index', wrap((req, res) => res.json({ key: keyOf(req, req.params.index).key }))); // the whole key, on request only
    router.post('/providers/records/:provider/:recordId/key/:index/test', wrap(async (req, res) => {
        const { record, key } = keyOf(req, req.params.index);
        must(record.config?.baseUrl, 400, 'The record has no endpoint', 'BAD_REQUEST');
        res.json(await probe({ provider: record.provider, ...record.config, apiKey: key, upstreamId: record.config.upstreamId || record.modelId }, 'Reply with the single word: ok', { detail: true, timeout: 60_000 }));
    }));
    router.post('/providers/records/:provider/:recordId/key/:index/resume', wrap((req, res) => {
        coolDown(keyOf(req, req.params.index).key, 0); // a key that was put aside for a while goes back to work now
        res.json({ ok: true });
    }));
    router.delete('/providers/records/:provider/:recordId/key/:index', wrap((req, res) => {
        const { record, key } = keyOf(req, req.params.index);
        const rest = splitKeys(record.config.apiKey).filter((other) => other !== key);
        must(rest.length > 0, 400, 'The last key stays: delete the record instead', 'BAD_REQUEST');
        providerModelsDb.updateCustomProviderModel(record.provider, record.recordId, { id: record.modelId, model: record.model, config: { ...record.config, apiKey: rest.join('\n') } });
        res.json({ ok: true });
    }));
    router.post('/providers/records/:provider/:recordId/keys', wrap((req, res) => {
        const record = poolRecord(req);
        const added = splitKeys(req.body?.apiKeys);
        must(added.length > 0 && added.every((key) => /^\S{8,500}$/.test(key)), 400, 'apiKeys: keys of 8-500 characters', 'BAD_REQUEST');
        providerModelsDb.updateCustomProviderModel(record.provider, record.recordId, { id: record.modelId, model: record.model, config: { ...record.config, apiKey: [...new Set([...splitKeys(record.config?.apiKey), ...added])].join('\n') } });
        res.json({ ok: true });
    }));
    router.delete('/providers/records/:provider/:recordId', wrap((req, res) => {
        removeRecord(poolRecord(req));
        res.json({ ok: true });
    }));
    // A whole provider at once: the endpoint, its keys and the models it serves; each model becomes a record "name#N" under every listed API (codex = Responses/Chat, claude = Messages).
    router.post('/providers', wrap(async (req, res) => {
        const { baseUrl, apiKeys, models } = req.body ?? {};
        const keys = splitKeys(apiKeys);
        must(keys.length > 0 && keys.every((key) => /^\S{8,500}$/.test(key)), 400, 'apiKeys: keys of 8-500 characters', 'BAD_REQUEST');
        must(Array.isArray(models) && models.length > 0 && models.length <= 60, 400, 'models: 1-60 entries', 'BAD_REQUEST');
        const url = await checkEndpoint(baseUrl);
        const created = [];
        for (const model of models) {
            must(typeof model?.name === 'string' && /^[\w.-]{1,100}$/.test(model.name), 400, 'models[].name: the public model name', 'BAD_REQUEST');
            must(model.upstreamId === undefined || (typeof model.upstreamId === 'string' && model.upstreamId.length > 0 && model.upstreamId.length <= 200), 400, 'models[].upstreamId: the name at the endpoint', 'BAD_REQUEST');
            const apis = (Array.isArray(model.providers) && model.providers.length ? model.providers : ['codex']);
            must(apis.every((api) => PROVIDERS.includes(api)), 400, 'models[].providers: codex and/or claude', 'BAD_REQUEST');
            for (const api of apis) {
                const modelId = poolId(api, model.name);
                const record = providerModelsDb.createCustomProviderModel(api, { id: modelId, model: model.name, config: { baseUrl: url.href, apiKey: keys.join('\n'), upstreamId: model.upstreamId || model.name, ...(api === 'claude' ? { authType: 'api_key' } : {}) } });
                created.push({ provider: api, modelId, recordId: record.recordId });
            }
        }
        res.status(201).json({ created });
    }));
    router.get('/errors', wrap((req, res) => {
        const hours = Math.min(168, Math.max(1, Number(req.query.hours) || 24));
        const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
        const record = typeof req.query.record === 'string' ? req.query.record : null;
        const host = typeof req.query.host === 'string' ? req.query.host : null;
        const ids = host ? new Set(PROVIDERS.flatMap((provider) => providerModelsDb.listCustomProviderModels(provider).filter((r) => hostOf(r) === host).map((r) => r.modelId))) : null;
        const list = recentErrors(hours).filter((e) => (!record || e.record === record) && (!ids || ids.has(e.record))).slice(-limit).reverse();
        res.json({ errors: list.map(({ ip, user, ...e }) => ({ ...e, user })) });
    }));

    // What can be put in a group: the providers, and the custom models that /v1 can serve.
    router.get('/models', wrap(async (req, res) => {
        const { providerRegistry } = await import('../providers/provider.registry.js');
        const custom = ['claude', 'codex'].flatMap((provider) => providerModelsDb.listCustomProviderModels(provider)
            .map((record) => ({ provider, modelId: record.modelId, name: record.model, endpoint: Boolean(record.config?.baseUrl && record.config.apiKey) })));
        res.json({ providers: providerRegistry.listProviders().map((provider) => provider.id), customModels: custom });
    }));

    return router;
}
