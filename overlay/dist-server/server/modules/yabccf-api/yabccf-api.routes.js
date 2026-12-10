import express from 'express';
import { appendFileSync, renameSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apiKeysDb, providerModelsDb } from '../database/index.js';
import { coolDown, isCooling, keysToTry, splitKeys } from '../providers/services/key-list.js';
import { killKey, onUpstreamError } from './gateway-plugins.js';
import { chatToResponses, responsesToChat, streamResponsesToChat } from './chat-responses.js';
import { keyFailed, keyWorked, noteKeyUse } from '../production/donated.js';
import { addExtraUsage, addUsage, allowanceFor, balanceOf, extraUsageToday, isAdmin, isProductionMode, limitsFor, modelAllowed, noteIp, noteSpeed, poolUsageToday, spendBalance, usageToday } from '../production/production.db.js';

// YABCCF's own API for other programs. A key from Settings → API keys (ck_...) opens it, and each request is sent to a
// custom model with its own endpoint and key: Anthropic-compatible models on /v1/messages, OpenAI-compatible ones on
// /v1/chat/completions. Subscription logins are never used here, and the upstream key never leaves the server.
const router = express.Router();
const ANTHROPIC_VERSION = '2023-06-01';

const PROVIDER_ERROR = 'Ошибка на стороне провайдера, попробуйте позже';
// Everything a user's request ran into goes to one JSON-lines file (who, which model and record, what the provider said): never keys or prompts.
const ERROR_LOG = process.env.YABCCF_ERROR_LOG || path.join(os.homedir(), '.cloudcli', 'gateway-errors.jsonl');
const ERROR_LOG_MAX = 20_000_000; // shortcut: one rolled-over file (.1), the older half is dropped, when more history is needed ship it elsewhere
const keyTag = (key) => String(key ?? '').slice(-6) || undefined; // the admin panel matches an error to a key by its last six characters
const logError = (req, kind, detail = {}) => {
    try {
        const line = JSON.stringify({ t: new Date().toISOString(), kind, user: req?.userId ?? 'admin', ip: req ? clientIp(req) : undefined, path: req?.path, model: req?.body?.model, ...detail, message: detail.message === undefined ? undefined : String(detail.message).slice(0, 400) });
        try { if (statSync(ERROR_LOG).size > ERROR_LOG_MAX) renameSync(ERROR_LOG, `${ERROR_LOG}.1`); } catch { /* no file yet */ }
        appendFileSync(ERROR_LOG, `${line}\n`);
    }
    catch { /* logging must never break a request */ }
};
const apiError = (res, status, type, message) => { logError(res.req, 'response', { status, type, message }); return res.status(status).json({ type: 'error', error: { type, message } }); };

const clientKey = (req) => {
    const header = req.get('x-api-key');
    if (header) return header.trim();
    const auth = req.get('authorization') || '';
    return auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
};

// The server sits behind Caddy, which sets X-Forwarded-For to the real address; its last entry is the one nobody else can forge.
// IPv6 is cut to the /64 network (a phone rotates the rest); loopback (a user's own instance) is not counted.
const clientIp = (req) => {
    let ip = String(req.get('x-forwarded-for')?.split(',').pop().trim() || req.socket.remoteAddress || '').replace(/^::ffff:/i, '');
    if (ip === '127.0.0.1' || ip === '::1') return '';
    if (ip.includes(':')) {
        const [head, tail = ''] = ip.split('::');
        const groups = head.split(':').filter(Boolean);
        const rest = tail.split(':').filter(Boolean);
        ip = [...groups, ...Array(Math.max(0, 8 - groups.length - rest.length)).fill('0'), ...rest].slice(0, 4).join(':');
    }
    return ip;
};

router.use((req, res, next) => {
    const key = clientKey(req);
    const user = key.startsWith('ck_') ? apiKeysDb.validateApiKey(key) : undefined;
    if (!user) {
        // Says what to check (a cut-off paste, a key replaced by /newkey, a disabled account) without ever echoing the key.
        console.warn(`[yabccf-api] 401: ${key ? (key.startsWith('ck_') ? 'unknown or disabled ck_ key' : 'not a ck_ key') : 'no key'}`);
        return apiError(res, 401, 'authentication_error', key.startsWith('ck_')
            ? 'Invalid API key. It is not known (a cut-off paste?), was replaced by /newkey, or the account is disabled. Send /key to the keys bot to see the current one.'
            : 'Invalid API key. Keys start with "ck_": paste the whole key from the keys bot.');
    }
    // Production Server mode: a user's key reaches only the models of their group (admins: all). Off: only admins' keys work.
    req.allowance = null;
    req.limited = null; // {userId, ...group limits} for a user whose group has limits; admins are never limited
    if (!isAdmin(user.id)) {
        if (isProductionMode() && noteIp(user.id, clientIp(req))) return apiError(res, 403, 'permission_error', 'This key is frozen: it was used from too many different addresses. Contact the owner.');
        if (!isProductionMode()) return apiError(res, 403, 'permission_error', 'Production mode is off.');
        req.allowance = allowanceFor(user.id);
        req.userId = user.id;
        req.limited = limitsFor(user.id);
    }
    next();
});

const usable = (record) => Boolean(record?.config?.baseUrl && splitKeys(record.config.apiKey).length);

// "gpt-6.1-sol#2" is a second account for the model "gpt-6.1-sol": clients see and ask for the name without "#N".
const publicId = (modelId) => modelId.replace(/#\d+$/, '');
// A group that holds "name" or "name#2" also holds the records "name#1", "name#3"... (other providers of the same model).
const sibling = (item, record) => /#\d+$/.test(record.modelId) && publicId(item.modelId) === publicId(record.modelId);
// "name:ABK#N" is a record someone brought with their own key: it is open to whoever may use "name" (any of its records), and is asked for as "name:ABK".
const broughtFor = (record) => /^(.+):ABK#\d+$/.exec(record.modelId)?.[1] ?? null;
const covers = (allowance, provider, record) => modelAllowed(allowance, provider, record.modelId) || allowance.some((item) => item.provider === provider && sibling(item, record))
    || (broughtFor(record) !== null && allowance.some((item) => item.provider === provider && (item.modelId === '*' || publicId(item.modelId) === broughtFor(record))));
// A group item {provider: 'except-host', modelId: 'api.example.com'} keeps the group off every record that points at that host
// (a partner's key must not loop back to the partner).
const hostOf = (url) => { try { return new URL(url).hostname; } catch { return ''; } };
const hostBlocked = (record, allowance) => Boolean(allowance?.some((item) => item.provider === 'except-host' && item.modelId === hostOf(record.config?.baseUrl)));
// A model that someone brought with their own key stays private ("byok-…") until the owner has checked it: only admins reach it.
const reachable = (record, provider, allowance) => usable(record) && !record.modelId.startsWith('quarantine:') && covers(allowance, provider, record) && !hostBlocked(record, allowance) && (allowance === null || !record.modelId.startsWith('byok-'));
// The exact id wins; otherwise the first reachable model whose public name matches.
// One public name may stand on several records ("name#1", "name#2": other providers or accounts of the same model); a request then
// tries them in turn and falls over to the next when one fails. An exact id (also a plain "name" that exists) uses that record only.
const turns = new Map(); // public name -> how many times it was asked
const findModels = (provider, name, allowance) => {
    const exact = providerModelsDb.findCustomProviderModelByModelId(provider, name);
    if (reachable(exact, provider, allowance)) return [exact];
    const all = providerModelsDb.listCustomProviderModels(provider).filter((record) => publicId(record.modelId) === name && reachable(record, provider, allowance));
    const turn = turns.get(name) ?? 0;
    turns.set(name, turn + 1);
    return [...all.slice(turn % (all.length || 1)), ...all.slice(0, turn % (all.length || 1))];
};

// Some upstreams accept only known coding clients and look at who is asking. The client's own identity headers go through
// unchanged (nothing is invented here); the key and the content headers are always the server's.
const IDENTITY = /^(user-agent|originator|x-app|version|session[_-]id|openai-beta|x-client-request-id|x-claude-code-session-id|x-stainless-.+)$/i;
const identityOf = (req) => Object.fromEntries(Object.entries(req.headers).filter(([name]) => IDENTITY.test(name)));

// Accepts the base URL with or without its version suffix (/v1, or /v4 like z.ai).
const upstreamUrl = (baseUrl, endpoint) => {
    const root = baseUrl.replace(/\/+$/, '');
    return `${/\/v\d+$/.test(root) ? root : `${root}/v1`}/${endpoint}`;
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

// OpenAI Responses API (Codex CLI and most new clients); some upstreams have switched chat/completions off. Usage comes in response.usage.
const RESPONSES = { ...OPENAI, endpoint: 'responses' };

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

// Requests of one user that are running right now (a stream counts until its last byte). A group's `concurrent` plus the
// user's own extraConcurrent is how many may run at once: one for a plain agent, more when it starts sub-agents.
const running = new Map();
const allowedAtOnce = (limits) => (limits.concurrent ? limits.concurrent + limits.extraConcurrent : Infinity);
function hold(userId) {
    running.set(userId, (running.get(userId) ?? 0) + 1);
    let released = false;
    return () => {
        if (released) return;
        released = true;
        const left = running.get(userId) - 1;
        if (left > 0) running.set(userId, left);
        else running.delete(userId);
    };
}

/** [seconds to wait or null, message, error type] when the key is over a limit, else null. */
function refusalFor(req) {
    const limits = req.limited;
    if (!limits) return null;
    if (limits.useBalance && !req.quota && balanceOf(req.userId) <= 0) return [null, 'The token balance is empty. Top it up or upgrade the plan.', 'insufficient_quota'];
    if ((running.get(req.userId) ?? 0) >= allowedAtOnce(limits)) return [5, `Too many requests at once: this plan runs ${allowedAtOnce(limits)} at a time. Wait for one to finish.`, 'rate_limit_error'];
    if (req.quota && extraUsageToday(req.userId) >= req.quota) return [secondsToUtcMidnight(), 'The daily quota of this model is used up. It resets at 00:00 UTC.', 'rate_limit_error'];
    if (limits.dailyTokens && usageToday(req.userId).tokens >= limits.dailyTokens) return [secondsToUtcMidnight(), 'Daily token limit reached. It resets at 00:00 UTC.', 'rate_limit_error'];
    if (limits.poolTokens && poolUsageToday(limits.groupId) >= limits.poolTokens) return [secondsToUtcMidnight(), 'The shared daily pool of this group is used up. It resets at 00:00 UTC.', 'rate_limit_error'];
    if (limits.perMinute && tooMany(req.userId, limits.perMinute)) return [60, `Too many requests: at most ${limits.perMinute} per minute.`, 'rate_limit_error'];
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
        output() { return seen.output; },
        tokens() {
            if (stream) line(text.trim());
            else try { take(JSON.parse(text)); } catch { /* not JSON: estimated */ }
            return Math.max(seen.total, seen.input + seen.output) || Math.ceil((requestBytes + bytes) / 4);
        },
    };
};

// A key that the upstream refuses (out of quota, revoked, rate limited) is left alone for a while and the next key of the model is tried.
const HEADER_WAIT = 45_000; // a key or provider that has not answered at all by then is given up, unless it is the last one to try
const PEEK_WAIT = Number(process.env.YABCCF_PEEK_WAIT_MS) || 30_000; // silence at the start of a stream that is held until its first content (the env is for tests)
const THINK_WAIT = Number(process.env.YABCCF_THINK_WAIT_MS) || 240_000; // a stream that has started (even with an empty role chunk) may think this long before its first content: a reasoning model on a big context is silent for 1-2 minutes
const STREAM_HEADER_WAIT = 15_000; // a stream's headers come before the first token, so a silent provider is dropped sooner (time to first token)
const KEY_TRIES = 5; // one request tries at most this many keys, then the user gets the error
const KEY_REFUSED = { 401: 300_000, 402: 300_000, 403: 300_000, 429: 30_000 };
// A record whose endpoint fails (5xx, no answer) is out for everyone for 120 s: requests go to the other records of the model without
// waiting for it. After that one request is let through to check it; when that one works the record is back, when not it is out again.
const DOWN_FOR = 120_000;
const TRIAL_WAIT = 60_000; // a check that never reports back (the client left) frees the next one after this
const down = new Map(); // record id -> { until, trial }
const isOut = (record) => {
    const entry = down.get(record.recordId);
    return Boolean(entry) && (Date.now() < entry.until || (entry.trial > 0 && Date.now() - entry.trial < TRIAL_WAIT));
};
const checking = (record) => { const entry = down.get(record.recordId); if (entry && Date.now() >= entry.until) entry.trial = Date.now(); };
const chill = (record) => { if (!down.has(record.recordId) || Date.now() >= down.get(record.recordId).until) console.warn(`[yabccf-api] ${record.modelId} is out for ${DOWN_FOR / 1000} s`); down.set(record.recordId, { until: Date.now() + DOWN_FOR, trial: 0 }); };
// The record+key that answered a model last is tried first for the next requests, so a key that works is not swapped for one that is not known to: it stays
// while it keeps answering and goes the moment it refuses (the same request then moves on to the next key, the user sees nothing). It is forgotten after
// STICKY_IDLE without a request; a recovered first choice gets its turn when the key in use fails or is forgotten.
const STICKY_IDLE = 180_000;
const sticky = new Map(); // "provider:model" -> { recordId, key, at, ms }: ms = how long that key made the request wait for its first answer
const leadOf = (id) => {
    const entry = sticky.get(id);
    if (entry && Date.now() - entry.at > STICKY_IDLE) sticky.delete(id);
    return sticky.get(id) ?? null;
};
const same = (entry, record, key) => entry?.recordId === record.recordId && entry.key === key;
const stick = (id, record, key, ms) => { sticky.set(id, { recordId: record.recordId, key, at: Date.now(), ms }); };
const unstick = (id, record, key) => { if (same(sticky.get(id), record, key)) sticky.delete(id); };
// Records whose upstream has chat/completions switched off ("use /v1/responses"): found out from its refusal, then used through chat-responses.js.
const responsesOnly = new Set();
const CHAT_OFF = /chat[_\s/.-]*completions?[_\s-]*(disabled|not supported|unsupported)|\/v1\/responses|responses api|not.{0,20}(supported|found).{0,40}chat/i;
// Some sites serve coding clients only (403 client_not_allowed). That is learned per record and per kind of client (the user-agent's product name): such a client skips the record for 6 hours, other clients still use it.
const NOT_ALLOWED = /client_not_allowed|仅支持编程客户端/;
const closedTo = new Map();
const familyOf = (req) => String(req.get('user-agent') || 'none').split(/[\/\s]/)[0].toLowerCase();
const isClosed = (record, req) => (closedTo.get(`${record.recordId}|${familyOf(req)}`) ?? 0) > Date.now();
const rejected = (status) => status >= 400 && status < 500; // the request, endpoint or model was refused, not the key (the key statuses are handled before): only another provider is worth trying


// An upstream can fail inside a 200 answer too (a stream's "error" or "response.failed" event, say "gateway_concurrency_limit"): users must not see
// its text, and a failure before the first content is retried on the next key like any other refusal.
const GENERIC = { code: 'upstream_error', message: PROVIDER_ERROR };
const failure = (json) => json?.type === 'error' || json?.type === 'response.failed' || Boolean(json?.error && typeof json.error === 'object' && !json.choices && !json.output && !json.content);
const scrubJson = (json) => {
    if (json?.type === 'response.failed') return { ...json, response: { ...json.response, error: GENERIC } };
    if (json?.type === 'error') return { type: 'error', error: { type: 'overloaded_error', ...GENERIC }, ...GENERIC };
    return failure(json) ? { error: { type: 'overloaded_error', ...GENERIC } } : json;
};
const dataOf = (block) => block.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim());
const parsed = (block) => dataOf(block).map((text) => { try { return JSON.parse(text); } catch { return null; } });
// The providers' own "Upstream request failed" (a reseller's backend hiccup: it often fails in 0.2 s and answers on the next try) is asked again, up to RETRIES times per request,
// with a growing pause; a provider whose queue is full ("gateway_queue_full", an HTTP 429 that is not about our key) is given more time between the tries.
const RETRIES = Number(process.env.YABCCF_RETRIES) || 6;
const NAP = Number(process.env.YABCCF_RETRY_NAP_MS ?? 400);
const TRANSIENT = /upstream[_ ](request[_ ])?(error|failed)/i;
const QUEUE_FULL = /gateway_queue_full|too many pending requests/i;
const SESSION_CAP = /session_turn_limit_exceeded/;
const SESSION_CAP_TEXT = 'Провайдер ограничил длину этой сессии (около 100 ответов). Выполните /compact или начните новый чат и продолжайте.';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PREAMBLE = new Set(['response.created', 'response.in_progress', 'message_start', 'ping']);
const idle = (json) => PREAMBLE.has(json?.type) || (Array.isArray(json?.choices) && json.choices.every((choice) => !choice.finish_reason && !choice.delta?.content && !choice.delta?.tool_calls && !choice.delta?.reasoning_content && !choice.delta?.reasoning));
const scrubBlock = (block) => /error|failed/.test(block) && parsed(block).some(failure)
    ? block.split(/\r?\n/).map((line) => { if (!line.startsWith('data:')) return line; try { return `data: ${JSON.stringify(scrubJson(JSON.parse(line.slice(5))))}`; } catch { return line; } }).join('\n')
    : block;
const BLOCK_END = /\r?\n\r?\n/;
/** A stream with failures hidden: error events are replaced by the plain provider message. */
async function* scrubStream(body, onFailure) {
    const decoder = new TextDecoder();
    let text = '';
    for await (const chunk of body) {
        text += decoder.decode(chunk, { stream: true });
        const blocks = text.split(BLOCK_END);
        text = blocks.pop();
        if (blocks.length) yield Buffer.from(`${blocks.map((block) => { const out = scrubBlock(block); if (out !== block) onFailure?.(block); return out; }).join('\n\n')}\n\n`);
    }
    text += decoder.decode();
    if (text) { const out = scrubBlock(text); if (out !== text) onFailure?.(text); yield Buffer.from(out); }
}
/** Holds a stream until its first content or error: { failed, source }. A silent or failing start is "failed" (retry); source replays what was held. */
async function peekStream(body, wait) {
    const iterator = body[Symbol.asyncIterator]();
    let pending = null;
    const pull = () => { if (!pending) pending = iterator.next().finally(() => { pending = null; }); return pending; };
    const decoder = new TextDecoder();
    const held = [];
    let text = '', failed = false, ended = false, settled = false, stop;
    let timeout;
    const arm = (ms) => { clearTimeout(stop); timeout = new Promise((resolve) => { stop = setTimeout(() => resolve({ timeout: true }), ms); }); };
    arm(wait);
    try {
        while (!failed && !settled) {
            const step = await Promise.race([pull(), timeout]).catch(() => ({ done: true }));
            if (step.timeout) { failed = true; break; }
            if (step.done) { failed = ended = !settled; break; } // the stream ended before any content: a dropped one, not an empty answer
            held.push(step.value);
            if (held.length === 1) arm(THINK_WAIT); // it answered: from now on it is thinking, not silent
            text += decoder.decode(step.value, { stream: true });
            const blocks = text.split(BLOCK_END);
            text = blocks.pop();
            for (const block of blocks) {
                const events = parsed(block).filter(Boolean);
                if (/^event:\s*error/m.test(block) || events.some(failure)) failed = true;
                else if (events.some((json) => !idle(json))) settled = true;
            }
        }
    }
    finally { clearTimeout(stop); }
    async function* source() { yield* held; for (;;) { const step = await pull(); if (step.done) return; yield step.value; } }
    return { failed, ended, source: source(), cancel: () => iterator.return?.() };
}

// Streams the upstream answer back as it arrives, status and content type included. Users' keys never see what the upstream
// said about its own side (its name, quota, account): that goes to the server log and the user gets one plain message.
const relay = async (req, res, build, body, attempts, stickId, lead) => {
    const keys = attempts.slice(0, KEY_TRIES);
    const startedAt = Date.now();
    const controller = new AbortController();
    res.on('close', () => controller.abort());
    const hidden = req.userId !== undefined; // admins see the real errors
    let upstream;
    let translating = false; // the answer comes from /responses and goes back as a chat completion
    let served; // the record whose answer is relayed: its coefficient weighs the tokens
    let servedKey, tried = startedAt; // its key, and when that attempt began
    let errorText = '';
    const turnedDown = []; // records that refused what another record then answered: out for a while, so the next requests skip them
    const failedStreams = []; // {record, key} whose stream failed before any content: penalized only when the same one did not then answer
    let retried = 0, nap = 0;
    const again = (record, key, slow = false) => { if (retried >= RETRIES) return false; retried += 1; nap = Math.min(slow ? 6 * NAP * 4 : 5 * NAP, NAP * retried * (slow ? 4 : 1)); keys.push({ record, key }); return true; }; // the same record+key goes to the end of the queue
    const prefill = Math.min(120_000, JSON.stringify(body).length * 0.06); // measured: ~400k tokens (1.6 MB) took 81 s to the first token, 200k took 11 s
    for (const [index, { record, key }] of keys.entries()) {
        served = record;
        servedKey = key;
        tried = Date.now();
        const lose = () => unstick(stickId, record, key);
        const attempt = new AbortController();
        const giveUp = () => attempt.abort();
        controller.signal.addEventListener('abort', giveUp, { once: true });
        const wait = (body.stream === true ? STREAM_HEADER_WAIT : HEADER_WAIT) + prefill; // a long context takes long to read before the first token
        const patience = same(lead, record, key) ? Math.max(wait, Math.min(60_000, 2.5 * lead.ms)) : wait; // the key that served before is waited for as long as it made us wait then (slow models)
        const timer = index < keys.length - 1 ? setTimeout(giveUp, patience) : null;
        try {
            checking(record);
            const sent = build(record, key);
            translating = Boolean(sent.translate);
            upstream = await fetch(sent.url, { method: 'POST', headers: sent.headers, body: JSON.stringify(sent.body), signal: attempt.signal });
        }
        catch (error) {
            if (controller.signal.aborted) return;
            console.warn(`[yabccf-api] model endpoint did not answer: ${error.message}`);
            logError(req, 'upstream-unreachable', { record: record.modelId, key: keyTag(key), message: error.message });
            keyFailed(key, splitKeys(record.config.apiKey).filter((other) => other !== key));
            chill(record);
            coolDown(key, 30_000);
            lose();
            if (index < keys.length - 1) continue; // another key or provider of the model may answer
            return apiError(res, 502, hidden ? 'overloaded_error' : 'api_error', hidden ? PROVIDER_ERROR : `The model endpoint did not answer: ${error.message}`);
        }
        finally { clearTimeout(timer); }
        if (upstream.status >= 500) chill(record);
        else down.delete(record.recordId); // it answered: back in
        if (upstream.ok) keyWorked(key);
        else if (upstream.status === 401 || upstream.status === 402 || upstream.status === 403 || upstream.status >= 500) keyFailed(key, splitKeys(record.config.apiKey).filter((other) => other !== key));
        let refused = false;
        if (!upstream.ok) {
            errorText = await upstream.text().catch(() => '');
            logError(req, 'upstream', { record: record.modelId, key: keyTag(key), status: upstream.status, message: errorText }); // every refused attempt, not only the last one: the admin panel shows errors per key
            if (!translating && req.path === '/chat/completions' && rejected(upstream.status) && CHAT_OFF.test(errorText)) {
                responsesOnly.add(record.recordId); // remembered until the next restart; this key is tried again at once, the Responses way
                keys.splice(index + 1, 0, { record, key });
                refused = true;
                continue;
            }
            const notAllowed = upstream.status === 403 && NOT_ALLOWED.test(errorText);
            const queueFull = upstream.status === 429 && QUEUE_FULL.test(errorText);
            const transient = !notAllowed && (queueFull || (!KEY_REFUSED[upstream.status] && TRANSIENT.test(errorText))) && again(record, key, queueFull);
            const action = notAllowed || transient ? null : await onUpstreamError({ status: upstream.status, text: errorText, key, model: record.modelId });
            if (transient) refused = true; // the key is fine: the provider's own hiccup, the same key is asked again
            else if (notAllowed) { closedTo.set(`${record.recordId}|${familyOf(req)}`, Date.now() + 6 * 3600_000); refused = true; lose(); } // the key is fine: only this kind of client is not served here
            else if (action === 'kill') { killKey(record, key); coolDown(key, 3600_000); refused = true; lose(); }
            else if (action?.cooldown > 0) { coolDown(key, action.cooldown); refused = true; lose(); }
            else if (KEY_REFUSED[upstream.status]) { coolDown(key, KEY_REFUSED[upstream.status]); refused = true; lose(); }
            else if (upstream.status >= 500) { coolDown(key, 30_000); refused = true; lose(); }
            else if (rejected(upstream.status) && keys.slice(index + 1).some((next) => next.record !== record)) { refused = true; turnedDown.push(record); } // the key is fine, but another provider of the model may take what this one rejects
        }
        if (upstream.ok && hidden && (upstream.headers.get('content-type') || '').includes('text/event-stream')) {
            const peeked = await peekStream(upstream.body ?? [], PEEK_WAIT + prefill);
            if (peeked.failed) {
                console.warn(`[yabccf-api] ${record.modelId}: the stream failed before any content`);
                logError(req, 'stream-failed-before-content', { record: record.modelId, key: keyTag(key) });
                const last = index === keys.length - 1;
                if (again(record, key) || !last) { peeked.cancel(); failedStreams.push({ record, key }); refused = true; lose(); } // the next candidate, and this one once more after it
                else if (peeked.ended) { coolDown(key, 30_000); lose(); return apiError(res, 502, 'overloaded_error', PROVIDER_ERROR); } // dropped with nothing to show
                else { coolDown(key, 30_000); lose(); upstream = { ok: true, status: upstream.status, headers: upstream.headers, body: peeked.source }; } // nothing left to try: the user gets what came (a scrubbed error event)
            }
            else upstream = { ok: true, status: upstream.status, headers: upstream.headers, body: peeked.source };
        }
        if (!refused || index === keys.length - 1) break;
        if (nap) { await sleep(nap); nap = 0; }
    }
    for (const failed of failedStreams) if (!(served === failed.record && servedKey === failed.key)) { coolDown(failed.key, 30_000); turnedDown.push(failed.record); }
    if (upstream?.ok) { turnedDown.forEach(chill); stick(stickId, served, servedKey, Date.now() - tried); }
    if (hidden && !upstream.ok) {
        console.warn(`[yabccf-api] upstream ${upstream.status}: ${errorText.slice(0, 300)}`);
        // 401/402/403 are about the server's key, not the user's: a 502 keeps clients from blaming their own key.
        if (upstream.status === 429) res.setHeader('retry-after', upstream.headers.get('retry-after') || '30');
        // The provider side failed: such an answer must be retryable, or agents like opencode stop instead of trying again. Only a request the provider calls invalid (400/413/422) is passed on as it is.
        if (upstream.status === 429) return apiError(res, 429, 'rate_limit_error', PROVIDER_ERROR);
        if (SESSION_CAP.test(errorText)) return apiError(res, 400, 'api_error', SESSION_CAP_TEXT);
        if ([400, 413, 422].includes(upstream.status) && !TRANSIENT.test(errorText)) return apiError(res, upstream.status, 'api_error', PROVIDER_ERROR);
        return apiError(res, upstream.status < 500 ? 502 : upstream.status, 'overloaded_error', PROVIDER_ERROR);
    }
    res.status(upstream.status);
    const type = upstream.headers.get('content-type') || 'application/json';
    res.setHeader('content-type', type);
    if (!upstream.ok) return void res.end(errorText);
    let tail = ''; // the end of the stream: a stream that stops without its closing event was cut
    let firstAt = null; // when the first bytes of the answer arrived
    const CLOSING = /response\.(completed|incomplete|failed)|\[DONE\]|message_stop|"type":"error"|event: error/;
    let closed = false; // seen before the tail is cut: a closing event that carries the whole response is longer than the tail
    const watch = (chunk) => { firstAt ??= Date.now(); const seen = tail + Buffer.from(chunk).toString('latin1'); closed ||= CLOSING.test(seen); tail = seen.slice(-600); };
    const meter = upstream.ok ? meterOf(type.includes('text/event-stream'), JSON.stringify(body).length) : null;
    try {
        if (translating && type.includes('text/event-stream')) {
            const raw = (async function* feed() { for await (const chunk of upstream.body ?? []) { if (controller.signal.aborted) return; watch(chunk); meter?.feed(chunk); yield chunk; } })();
            for await (const line of streamResponsesToChat(raw, body.model, { usage: Boolean(body.stream_options?.include_usage), errorMessage: hidden ? PROVIDER_ERROR : undefined })) res.write(line);
        }
        else if (translating) {
            const text = await upstream.text();
            meter?.feed(Buffer.from(text));
            res.end(JSON.stringify(responsesToChat(JSON.parse(text), body.model)));
        }
        else if (hidden && !type.includes('text/event-stream')) {
            const chunks = [];
            for await (const chunk of upstream.body ?? []) { if (controller.signal.aborted) break; meter?.feed(chunk); chunks.push(Buffer.from(chunk)); }
            const text = Buffer.concat(chunks).toString('utf8');
            let out = text;
            try { const json = JSON.parse(text); if (failure(json)) { console.warn(`[yabccf-api] ${served.modelId}: an error inside a 200 answer: ${text.slice(0, 300)}`); res.status(502); logError(req, 'upstream-in-200', { record: served.modelId, key: keyTag(servedKey), message: text }); unstick(stickId, served, servedKey); out = JSON.stringify(scrubJson(json)); } } catch { /* not JSON: as it is */ }
            res.write(out);
        }
        else {
            for await (const chunk of hidden ? scrubStream(upstream.body ?? [], (block) => { logError(req, 'stream-error-event', { record: served.modelId, key: keyTag(servedKey), message: block }); unstick(stickId, served, servedKey); }) : upstream.body ?? []) {
                if (controller.signal.aborted) break;
                watch(chunk);
                meter?.feed(chunk);
                res.write(chunk);
            }
        }
    }
    catch (error) { if (!controller.signal.aborted) { logError(req, 'stream-cut', { record: served.modelId, key: keyTag(servedKey), message: error?.message, ms: Date.now() - startedAt }); unstick(stickId, served, servedKey); } /* the client left or the upstream cut the stream: what arrived is still billed below */ }
    if (type.includes('text/event-stream') && !controller.signal.aborted && !closed) logError(req, 'stream-incomplete', { record: served.modelId, key: keyTag(servedKey), ms: Date.now() - startedAt, message: tail.slice(-200) });
    res.end();
    if (meter && type.includes('text/event-stream') && !controller.signal.aborted) {
        meter.tokens(); // reads the usage the provider sent last
        const out = meter.output(), seconds = (Date.now() - (firstAt ?? Date.now())) / 1000;
        if (out >= 20 && seconds >= 0.5) noteSpeed(publicId(served.modelId), { tps: Math.round((out / seconds) * 10) / 10, ttftMs: (firstAt ?? startedAt) - startedAt, tokens: out });
    }
    if (meter) noteKeyUse(servedKey, meter.tokens()); // a key somebody handed in is paid by what passes through it
    if (meter && req.userId !== undefined) {
        const tokens = Math.round(meter.tokens() * (served.config.coefficient ?? 1)); // a record may count more (or less) than its real tokens against every limit; also when the client left early: the upstream still ran
        addUsage(req.userId, tokens);
        if (req.quota) addExtraUsage(req.userId, tokens);
        else if (req.limited?.useBalance) spendBalance(req.userId, tokens);
    }
};

// A group may carry a system prompt of its own (the Telegram bot uses it); it goes after what the client sent, so the client's
// own instructions stay first. Admins' keys are never touched.
function withPrompt(protocol, body, text) {
    if (protocol === ANTHROPIC) body.system = Array.isArray(body.system) ? [...body.system, { type: 'text', text }] : body.system ? `${body.system}\n\n${text}` : text;
    else if (protocol === RESPONSES) body.instructions = body.instructions ? `${body.instructions}\n\n${text}` : text;
    else if (Array.isArray(body.messages)) {
        const at = body.messages.findIndex((message) => message?.role !== 'system' && message?.role !== 'developer');
        body.messages = at < 0 ? [...body.messages, { role: 'system', content: text }] : [...body.messages.slice(0, at), { role: 'system', content: text }, ...body.messages.slice(at)];
    }
}

// Over its parallel limit a request waits for a free slot (agents start sub-agents in bursts) instead of failing at once; after QUEUE_WAIT the 429 comes.
const QUEUE_WAIT = () => Number(process.env.YABCCF_QUEUE_WAIT_MS ?? 45_000);
const serve = (protocol) => async (req, res) => {
    const model = typeof req.body?.model === 'string' ? req.body.model : '';
    const records = findModels(protocol.provider, model, req.allowance);
    if (!records.length) {
        return apiError(res, 404, 'not_found_error', `No model "${model}" with an endpoint and key in YABCCF.`);
    }
    // A model with its own daily quota in the group is paid from that quota, not from the balance.
    req.quota = req.allowance?.find((item) => item.provider === protocol.provider && records.some((record) => record.modelId === item.modelId || sibling(item, record)))?.dailyTokens ?? null;
    let gone = false;
    res.on('close', () => { gone = true; });
    for (let waited = 0; req.limited && waited < QUEUE_WAIT() && (running.get(req.userId) ?? 0) >= allowedAtOnce(req.limited) && !gone; waited += 200) await sleep(200);
    if (gone) return;
    const refusal = refusalFor(req);
    if (refusal) {
        if (refusal[0] !== null) res.setHeader('retry-after', String(refusal[0]));
        return apiError(res, 429, refusal[2], refusal[1]);
    }
    const body = { ...req.body };
    if (req.limited?.systemPrompt) withPrompt(protocol, body, req.limited.systemPrompt);
    // An OpenAI stream carries no usage unless asked; a token cap needs it.
    if (protocol === OPENAI && body.stream === true && (req.limited?.dailyTokens || req.limited?.poolTokens || req.limited?.useBalance || req.quota)) body.stream_options = { ...body.stream_options, include_usage: true };
    const release = req.limited ? hold(req.userId) : () => {};
    // The first key of every record, then the second of every record, and so on (each record's own order kept): a record that
    // cannot take this request (another endpoint, say) must not use up the tries before the next provider is reached.
    // The ones cooling down after a refusal go last.
    const live = records.filter((record) => !isOut(record) && !isClosed(record, req));
    const lists = (live.length ? live : records).map((record) => keysToTry(record.config.apiKey).map((key) => ({ record, key })));
    const attempts = Array.from({ length: Math.max(0, ...lists.map((list) => list.length)) }, (_, round) => lists.map((list) => list[round]).filter(Boolean)).flat();
    const ordered = [...attempts.filter(({ key }) => !isCooling(key)), ...attempts.filter(({ key }) => isCooling(key))];
    const build = (record, key) => {
        const model = record.config.upstreamId || record.modelId;
        const headers = { ...identityOf(req), ...protocol.headers({ ...record.config, apiKey: key }, req) };
        // An upstream that took only /responses before: a chat request is sent there in the Responses form and the answer is turned back (chat-responses.js).
        if (protocol === OPENAI && responsesOnly.has(record.recordId)) return { translate: true, url: upstreamUrl(record.config.baseUrl, 'responses'), headers, body: chatToResponses({ ...body, model }) };
        return { url: upstreamUrl(record.config.baseUrl, protocol.endpoint), headers, body: { ...body, model } };
    };
    // The key that answered this model last goes first (unless it is cooling down or its record is out).
    const stickId = `${protocol.provider}:${model}`;
    const lead = leadOf(stickId);
    const at = lead && !isCooling(lead.key) ? ordered.findIndex(({ record, key }) => same(lead, record, key)) : -1;
    const queue = at > 0 ? [ordered[at], ...ordered.slice(0, at), ...ordered.slice(at + 1)] : ordered;
    return relay(req, res, build, body, queue, stickId, lead).finally(release);
};

const handle = (protocol) => { const run = serve(protocol); return (req, res, next) => run(req, res).catch(next); };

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
router.post('/responses', express.json({ limit: '50mb' }), handle(RESPONSES));

export default router;
