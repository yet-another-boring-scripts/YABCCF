// Crypto Pay API: invoices paid in @CryptoBot or @send (https://help.send.tg/en/articles/10279948-crypto-pay-api).
// Create the app in @CryptoBot (/pay) or @send to get the token. The bot polls getInvoices, so no webhook or open port is needed.
export function cryptoPay({ token, baseUrl = 'https://pay.crypt.bot/api', fetchImpl = fetch }) {
    async function call(method, params) {
        const res = await fetchImpl(`${baseUrl}/${method}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'crypto-pay-api-token': token },
            body: JSON.stringify(params),
            signal: AbortSignal.timeout(20_000),
        });
        const data = await res.json().catch(() => ({}));
        if (!data.ok) throw new Error(`crypto pay ${method}: ${data.error?.name || data.error || res.status}`);
        return data.result;
    }
    return {
        /** {id, url} of a new USDT invoice that lives for an hour. */
        async createInvoice({ amount, description, payload }) {
            const invoice = await call('createInvoice', { currency_type: 'crypto', asset: 'USDT', amount: String(amount), description, payload, expires_in: 3600, allow_comments: false, allow_anonymous: false });
            return { id: String(invoice.invoice_id), url: invoice.bot_invoice_url || invoice.pay_url };
        },
        /** Map of invoice id -> 'active' | 'paid' | 'expired'. */
        async statuses(ids) {
            if (!ids.length) return new Map();
            const result = await call('getInvoices', { invoice_ids: ids.join(',') });
            return new Map((result.items ?? result).map((invoice) => [String(invoice.invoice_id), invoice.status]));
        },
    };
}
