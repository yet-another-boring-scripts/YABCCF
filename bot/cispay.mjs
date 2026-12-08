// cisPay Merchant API (https://api.cispay.app, docs: https://cispay.app/developers): a payment page for cards and SBP in roubles.
// The shop id and the secret key come from the cisPay cabinet; amounts are in kopecks. Results come to a webhook signed with
// HMAC-SHA256(raw body, secret key) in X-Signature; the bot never trusts the webhook alone and asks the status once more.
import { createHmac, timingSafeEqual } from 'node:crypto';

/** { shopId, apiKey, sandbox } from CISPAY_SHOP_ID / CISPAY_API_KEY (/ CISPAY_SANDBOX=1), or null when not set. */
export function cispayFromEnv(env = process.env) {
    if (!env.CISPAY_SHOP_ID || !env.CISPAY_API_KEY) return null;
    return { shopId: env.CISPAY_SHOP_ID, apiKey: env.CISPAY_API_KEY, sandbox: env.CISPAY_SANDBOX === '1' };
}

export function createCispay({ shopId, apiKey, base = 'https://api.cispay.app' }, fetchImpl = fetch) {
    const call = async (method, route, body) => {
        const res = await fetchImpl(`${base}${route}`, { method, headers: { 'x-shop-id': shopId, 'x-api-key': apiKey, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15_000) });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw Object.assign(new Error(`cisPay ${route}: ${data.detail?.message ?? data.detail ?? data.message ?? res.status}`), { status: res.status });
        return data;
    };
    return {
        /** A payment page for `amountKop` kopecks; the buyer picks card or SBP there. Returns { id, payment_url, ... }. */
        create: ({ orderId, amountKop, customerId, description, payload, successUrl, failUrl }) => call('POST', '/payments', {
            amount: amountKop, currency: 'RUB', order_id: orderId, customer_id: customerId, description, payload,
            ...(successUrl ? { redirect_success_url: successUrl } : {}), ...(failUrl ? { redirect_fail_url: failUrl } : {}),
        }),
        status: ({ orderId }) => call('GET', `/payments/status?order_id=${encodeURIComponent(orderId)}`),
        /** Is `signature` the HMAC of the raw webhook body made with our secret key? */
        verify(raw, signature) {
            const expected = createHmac('sha256', apiKey).update(raw).digest('hex');
            const given = String(signature ?? '');
            return given.length === expected.length && timingSafeEqual(Buffer.from(given), Buffer.from(expected));
        },
    };
}
