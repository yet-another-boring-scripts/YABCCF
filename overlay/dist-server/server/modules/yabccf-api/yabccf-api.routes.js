import express from 'express';
import { apiKeysDb, providerModelsDb } from '../database/index.js';
import { allowanceFor, isAdmin, isProductionMode, modelAllowed } from '../production/production.db.js';

// YABCCF's own API for other programs. A key from Settings → API keys (ck_...) opens it, and each request is sent to a
// custom model with its own endpoint and key: Anthropic-compatible models on /v1/messages, OpenAI-compatible ones on
// /v1/chat/completions. Subscription logins are never used here, and the upstream key never leaves the server.
const router = express.Router();
const ANTHROPIC_VERSION = '2023-06-01';

const apiError = (res, status, type, message) => res.status(status).json({ type: 'error', error: { type, message } });

const clientKey = (req) => {
    const header = req.get('x-api-key');
    if (header) return header.trim();
    const auth = req.get('authorization') || '';
    return auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
};

router.use((req, res, next) => {
    const key = clientKey(req);
    const user = key.startsWith('ck_') ? apiKeysDb.validateApiKey(key) : undefined;
    if (!user) return apiError(res, 401, 'authentication_error', 'Invalid API key.');
    // Production Server mode: a user's key reaches only the models of their group (admins: all). Off: only admins' keys work.
    req.allowance = null;
    if (!isAdmin(user.id)) {
        if (!isProductionMode()) return apiError(res, 403, 'permission_error', 'Production mode is off.');
        req.allowance = allowanceFor(user.id);
    }
    next();
});

const usable = (record) => Boolean(record?.config?.baseUrl && record.config.apiKey);

// "gpt-6.1-sol#2" is a second account for the model "gpt-6.1-sol": clients see and ask for the name without "#N".
const publicId = (modelId) => modelId.replace(/#\d+$/, '');
const reachable = (record, provider, allowance) => usable(record) && modelAllowed(allowance, provider, record.modelId);
// The exact id wins; otherwise the first reachable model whose public name matches.
const findModel = (provider, name, allowance) => {
    const exact = providerModelsDb.findCustomProviderModelByModelId(provider, name);
    if (reachable(exact, provider, allowance)) return exact;
    return providerModelsDb.listCustomProviderModels(provider).find((record) => publicId(record.modelId) === name && reachable(record, provider, allowance));
};

// Accepts the base URL with or without its /v1 suffix.
const upstreamUrl = (baseUrl, endpoint) => {
    const root = baseUrl.replace(/\/+$/, '');
    return `${/\/v1$/.test(root) ? root : `${root}/v1`}/${endpoint}`;
};

const ANTHROPIC = {
    provider: 'claude',
    endpoint: 'messages',
    headers: (config, req) => ({
        'content-type': 'application/json',
        'anthropic-version': req.get('anthropic-version') || ANTHROPIC_VERSION,
        ...(req.get('anthropic-beta') ? { 'anthropic-beta': req.get('anthropic-beta') } : {}),
        ...(config.authType === 'api_key' ? { 'x-api-key': config.apiKey } : { authorization: `Bearer ${config.apiKey}` }),
    }),
};

const OPENAI = {
    provider: 'codex',
    endpoint: 'chat/completions',
    headers: (config) => ({ 'content-type': 'application/json', authorization: `Bearer ${config.apiKey}` }),
};

// Streams the upstream answer back as it arrives, status and content type included.
const relay = async (req, res, url, headers, body) => {
    const controller = new AbortController();
    res.on('close', () => controller.abort());
    let upstream;
    try {
        upstream = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: controller.signal });
    }
    catch (error) {
        if (controller.signal.aborted) return;
        return apiError(res, 502, 'api_error', `The model endpoint did not answer: ${error.message}`);
    }
    res.status(upstream.status);
    res.setHeader('content-type', upstream.headers.get('content-type') || 'application/json');
    for await (const chunk of upstream.body ?? []) {
        if (controller.signal.aborted) break;
        res.write(chunk);
    }
    res.end();
};

const handle = (protocol) => (req, res) => {
    const model = typeof req.body?.model === 'string' ? req.body.model : '';
    const record = findModel(protocol.provider, model, req.allowance);
    if (!record) {
        return apiError(res, 404, 'not_found_error', `No model "${model}" with an endpoint and key in YABCCF.`);
    }
    const body = { ...req.body, model: record.config.upstreamId || record.modelId };
    return relay(req, res, upstreamUrl(record.config.baseUrl, protocol.endpoint), protocol.headers(record.config, req), body);
};

router.get('/models', (req, res) => {
    const data = [
        ...providerModelsDb.listCustomProviderModels(ANTHROPIC.provider).map((record) => ({ record, provider: ANTHROPIC.provider })),
        ...providerModelsDb.listCustomProviderModels(OPENAI.provider).map((record) => ({ record, provider: OPENAI.provider })),
    ].filter(({ record, provider }) => reachable(record, provider, req.allowance))
        .map(({ record }) => ({ type: 'model', id: publicId(record.modelId), display_name: record.model, object: 'model', created: 0, owned_by: 'yabccf' }))
        .filter((model, index, all) => all.findIndex((other) => other.id === model.id) === index);
    res.json({ object: 'list', data, has_more: false, first_id: data[0]?.id ?? null, last_id: data.at(-1)?.id ?? null });
});

router.post('/messages', express.json({ limit: '50mb' }), handle(ANTHROPIC));
router.post('/chat/completions', express.json({ limit: '50mb' }), handle(OPENAI));

export default router;
