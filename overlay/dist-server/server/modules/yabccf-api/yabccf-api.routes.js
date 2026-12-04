import express from 'express';
import { apiKeysDb, providerModelsDb } from '../database/index.js';
import { addUsage, allowanceFor, isAdmin, isProductionMode, limitsFor, modelAllowed, poolUsageToday, usageToday } from '../production/production.db.js';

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
    req.limited = null; // {userId, ...group limits} for a user whose group has limits; admins are never limited
    if (!isAdmin(user.id)) {
        if (!isProductionMode()) return apiError(res, 403, 'permission_error', 'Production mode is off.');
        req.allowance = allowanceFor(user.id);
        req.userId = user.id;
        req.limited = limitsFor(user.id);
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

// ---- limits and usage of non-admin keys (the limits belong to the key owner's group) ----------------------------------
// shortcut: usage is added when an answer ends, so parallel requests can overshoot a cap by their own size; the per-minute limit bounds that.
const recent = new Map(); // userId -> request times of the last minute
const tooMany = (userId, perMinute) => {
    const now = Date.now();
    const times = (recent.get(userId) ?? []).filter((time) => now - time < 60_000);
    const over = times.length >= perMinute;
    if (!over) times.push(now);
    recent.set(userId, times);
    return over;
};
const secondsToUtcMidnight = () => 86400 - Math.floor((Date.now() / 1000) % 86400); // epoch days are UTC days

/** [seconds to wait, message] when the key is over a limit, else null. */
function refusalFor(req) {
    const limits = req.limited;
    if (!limits) return null;
    if (limits.dailyTokens && usageToday(req.userId).tokens >= limits.dailyTokens) return [secondsToUtcMidnight(), 'Daily token limit reached. It resets at 00:00 UTC.'];
    if (limits.poolTokens && poolUsageToday(limits.groupId) >= limits.poolTokens) return [secondsToUtcMidnight(), 'The shared daily pool of this group is used up. It resets at 00:00 UTC.'];
    if (limits.perMinute && tooMany(req.userId, limits.perMinute)) return [60, `Too many requests: at most ${limits.perMinute} per minute.`];
    return null;
}

// Reads the token usage out of an answer, a whole JSON body or an event stream. Streams repeat cumulative counts, so the
// largest figure per field wins. No usage at all (some upstreams omit it): about 4 bytes per token of request plus answer.
const meterOf = (stream, requestBytes) => {
    const decoder = new TextDecoder();
    const seen = { input: 0, output: 0, total: 0 };
    let text = '';
    let bytes = 0;
    const take = (event) => {
        const usage = event?.usage ?? event?.message?.usage ?? event?.response?.usage;
        if (!usage || typeof usage !== 'object') return;
        seen.input = Math.max(seen.input, usage.input_tokens ?? usage.prompt_tokens ?? 0);
        seen.output = Math.max(seen.output, usage.output_tokens ?? usage.completion_tokens ?? 0);
        seen.total = Math.max(seen.total, usage.total_tokens ?? 0);
    };
    const line = (raw) => {
        if (!raw.startsWith('data:')) return;
        try { take(JSON.parse(raw.slice(5))); } catch { /* [DONE] and keep-alives are not JSON */ }
    };
    return {
        feed(chunk) {
            bytes += chunk.length;
            text += decoder.decode(chunk, { stream: true });
            if (stream) {
                const lines = text.split('\n');
                text = lines.pop();
                lines.forEach(line);
            }
            else if (text.length > 4_000_000) text = ''; // a huge body is estimated, not parsed
        },
        tokens() {
            if (stream) line(text.trim());
            else try { take(JSON.parse(text)); } catch { /* not JSON: estimated */ }
            return Math.max(seen.total, seen.input + seen.output) || Math.ceil((requestBytes + bytes) / 4);
        },
    };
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
    const type = upstream.headers.get('content-type') || 'application/json';
    res.setHeader('content-type', type);
    const meter = req.userId !== undefined && upstream.ok ? meterOf(type.includes('text/event-stream'), JSON.stringify(body).length) : null;
    for await (const chunk of upstream.body ?? []) {
        if (controller.signal.aborted) break;
        meter?.feed(chunk);
        res.write(chunk);
    }
    res.end();
    if (meter) addUsage(req.userId, meter.tokens()); // also when the client left early: the upstream still ran
};

const handle = (protocol) => (req, res) => {
    const model = typeof req.body?.model === 'string' ? req.body.model : '';
    const record = findModel(protocol.provider, model, req.allowance);
    if (!record) {
        return apiError(res, 404, 'not_found_error', `No model "${model}" with an endpoint and key in YABCCF.`);
    }
    const refusal = refusalFor(req);
    if (refusal) {
        res.setHeader('retry-after', String(refusal[0]));
        return apiError(res, 429, 'rate_limit_error', refusal[1]);
    }
    const body = { ...req.body, model: record.config.upstreamId || record.modelId };
    // An OpenAI stream carries no usage unless asked; a token cap needs it.
    if (protocol === OPENAI && body.stream === true && (req.limited?.dailyTokens || req.limited?.poolTokens)) body.stream_options = { ...body.stream_options, include_usage: true };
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
