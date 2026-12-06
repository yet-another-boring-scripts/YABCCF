// /api/admin: the admin panel's API. Sign in with POST /api/auth/login and send the token as `Authorization: Bearer <token>`.
// Every route except GET /status and PUT /mode needs Production Server mode to be on.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import express from 'express';
import { authenticateToken } from '../auth/auth.middleware.js';
import { splitKeys } from '../providers/services/key-list.js';
import { apiKeysDb, providerModelsDb } from '../database/index.js';
import { PROVIDERS, checkEndpoint, createPrivate, findRecord, probe, removeRecord, setLive, setQuarantine } from './byok.js';
import {
    MIN_PASSWORD, ProductionError, balanceOf, changeBalance, createUser, deleteGroup, deleteUser, getGroup, getUser, isAdmin, isProductionMode, limitsFor, listFrozen, listGroups, listSpeeds, listKeys, listUsers,
    extraUsageToday, poolUsageToday, requestsTotal, saveGroup, setPasswordHash, setProductionMode, unfreeze, updateUser, usageToday, usersInGroup,
} from './production.db.js';

const bcrypt = createRequire(import.meta.url)('bcrypt');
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
        res.json({ modelId: setLive(byokRecord(req), req.body.live).modelId });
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

    // What can be put in a group: the providers, and the custom models that /v1 can serve.
    router.get('/models', wrap(async (req, res) => {
        const { providerRegistry } = await import('../providers/provider.registry.js');
        const custom = ['claude', 'codex'].flatMap((provider) => providerModelsDb.listCustomProviderModels(provider)
            .map((record) => ({ provider, modelId: record.modelId, name: record.model, endpoint: Boolean(record.config?.baseUrl && record.config.apiKey) })));
        res.json({ providers: providerRegistry.listProviders().map((provider) => provider.id), customModels: custom });
    }));

    return router;
}
