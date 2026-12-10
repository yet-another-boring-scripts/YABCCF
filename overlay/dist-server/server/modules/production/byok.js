// "Bring your key": a person's own upstream (endpoint + key) becomes a custom model record that the keys bot manages through /api/admin/byok.
// Until the owner has checked the model, the record is private: its id is "byok-xxxxxxxx" and only admins' keys reach it (see `reachable` in the
// /v1 gateway). Once checked it is renamed to "<name>:ABK#N": it serves only requests for "<name>:ABK" (Allow Bring Key), never the plain name,
// because the person who owns the endpoint can read every prompt that reaches it.
import { randomBytes } from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import { providerModelsDb } from '../database/index.js';
import { ProductionError } from './production.db.js';
import { chatToResponses, responsesToChat } from '../yabccf-api/chat-responses.js';

export const PROVIDERS = ['codex', 'claude'];
export const PRIVATE_PREFIX = 'byok-';

const internal = new net.BlockList();
for (const [address, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4]]) internal.addSubnet(address, bits, 'ipv4');
for (const [address, bits] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]) internal.addSubnet(address, bits, 'ipv6');

const isInternal = (address) => {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
    return mapped ? internal.check(mapped[1], 'ipv4') : internal.check(address, net.isIPv6(address) ? 'ipv6' : 'ipv4');
};

/** The endpoint must be https, carry no credentials and resolve only to public addresses (the server must not be made to call its own network). */
// shortcut: the name is resolved here and again by the gateway, so DNS rebinding after this check is not covered; the periodic probe and the owner's check are the second line.
export async function checkEndpoint(raw) {
    let url;
    try { url = new URL(String(raw)); }
    catch { throw new ProductionError(400, 'The endpoint is not a valid URL', 'BAD_ENDPOINT'); }
    if (url.protocol !== 'https:' || url.username || url.password) throw new ProductionError(400, 'The endpoint must be https:// without a login in it', 'BAD_ENDPOINT');
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const found = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true }).catch(() => []);
    if (!found.length) throw new ProductionError(400, 'The endpoint host was not found', 'BAD_ENDPOINT');
    if (found.some(({ address }) => isInternal(address))) throw new ProductionError(400, 'The endpoint points into a private network', 'BAD_ENDPOINT');
    return url;
}

/** One tiny real request with the person's key. Never returns the upstream's error text (it may echo the key). */
export async function probe({ provider, baseUrl, apiKey, authType, upstreamId }, prompt = 'Reply with the single word: ok', { system, maxTokens = 64, keep = 500, timeout = 25_000, detail = false } = {}) {
    const claude = provider === 'claude';
    const root = baseUrl.replace(/\/+$/, '');
    const headers = claude
        ? { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', ...(authType === 'auth_token' ? { authorization: `Bearer ${apiKey}` } : { 'x-api-key': apiKey }) }
        : { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` };
    // redirect: a redirect could send the key (and the request) to another host
    const send = (limit) => fetch(`${/\/v\d+$/.test(root) ? root : `${root}/v1`}/${claude ? 'messages' : 'chat/completions'}`, {
        method: 'POST', headers, redirect: 'manual', signal: AbortSignal.timeout(timeout),
        body: JSON.stringify({ model: upstreamId, [limit]: maxTokens, ...(system && claude ? { system } : {}), messages: [...(system && !claude ? [{ role: 'system', content: system }] : []), { role: 'user', content: prompt }] }),
    });
    try {
        let res = await send('max_tokens');
        let raw = await res.text();
        if (res.status === 400 && !claude && /max_completion_tokens/.test(raw)) { res = await send('max_completion_tokens'); raw = await res.text(); }
        // upstreams with /chat/completions switched off only answer on /responses (the gateway does the same)
        if (!claude && !res.ok && /chat[_\s/.-]*completions?[_\s-]*(disabled|not supported|unsupported)|\/v1\/responses|responses api/i.test(raw)) {
            res = await fetch(`${/\/v\d+$/.test(root) ? root : `${root}/v1`}/responses`, {
                method: 'POST', headers, redirect: 'manual', signal: AbortSignal.timeout(timeout),
                body: JSON.stringify(chatToResponses({ model: upstreamId, max_tokens: maxTokens, messages: [...(system ? [{ role: 'system', content: system }] : []), { role: 'user', content: prompt }] })),
            });
            raw = await res.text();
            try { raw = JSON.stringify(responsesToChat(JSON.parse(raw), upstreamId)); } catch { /* not JSON: counted as a failure below */ }
        }
        let json = null;
        try { json = JSON.parse(raw); } catch { /* not JSON: counted as a failure below */ }
        const reply = claude ? json?.content : json?.choices;
        const ok = res.ok && Array.isArray(reply);
        const text = ok ? (claude ? reply.map((block) => block.text ?? '').join('') : reply[0]?.message?.content ?? '') : '';
        // a provider that serves coding clients only: it is up, but this request cannot tell more
        return { ok, status: res.status, text: String(text).slice(0, keep), ...(detail && !ok ? { message: raw.split(apiKey).join('***').slice(0, 400) } : {}), ...(res.status === 403 && /client_not_allowed/.test(raw) ? { codingOnly: true } : {}) };
    }
    catch (error) {
        return { ok: false, status: 0, error: error.name === 'TimeoutError' ? 'timeout' : 'network' };
    }
}

/** The record with this id, whichever provider it is under. */
export const findRecord = (recordId) => PROVIDERS.map((provider) => providerModelsDb.getCustomProviderModel(provider, recordId)).find(Boolean) ?? null;

export const ABK = ':ABK';
const poolNumber = (provider, name) => 1 + Math.max(0, ...providerModelsDb.listCustomProviderModels(provider)
    .map((record) => (record.modelId.startsWith(`${name}#`) ? Number(record.modelId.slice(name.length + 1)) : 0)).filter(Number.isInteger));

/** live = serves "name:ABK" (id "name:ABK#N"; pub: a model the owner allowed that is not in our list serves its plain name, "name#N"); not live = private again ("byok-xxxxxxxx"). */
export function setLive(record, live, pub = false) {
    const isPrivate = record.modelId.startsWith(PRIVATE_PREFIX);
    if (live === isPrivate) {
        const id = live ? (pub ? `${record.model}#${poolNumber(record.provider, record.model)}` : `${record.model}${ABK}#${poolNumber(record.provider, `${record.model}${ABK}`)}`) : `${PRIVATE_PREFIX}${randomBytes(4).toString('hex')}`;
        return providerModelsDb.updateCustomProviderModel(record.provider, record.recordId, { id, model: record.model });
    }
    return record;
}

/** The id of the next public record of a model: "name#N". */
export const poolId = (provider, name) => `${name}#${poolNumber(provider, name)}`;

export const createPrivate = (provider, name, config) => providerModelsDb.createCustomProviderModel(provider, { id: `${PRIVATE_PREFIX}${randomBytes(4).toString('hex')}`, model: name, config });
export const removeRecord = (record) => providerModelsDb.deleteCustomProviderModel(record.provider, record.recordId, '');

// A provider that failed the authenticity check is parked under "quarantine:<id>": no request name matches it and the gateway skips it (see `reachable`). Putting it back restores the id.
export const QUARANTINE = 'quarantine:';
export const setQuarantine = (record, on) => (on === record.modelId.startsWith(QUARANTINE)
    ? record
    : providerModelsDb.updateCustomProviderModel(record.provider, record.recordId, { id: on ? `${QUARANTINE}${record.modelId}` : record.modelId.slice(QUARANTINE.length), model: record.model }));
