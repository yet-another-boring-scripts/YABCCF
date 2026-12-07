// Telegram webhook receiver: Telegram POSTs every update to a public https address (the host's Caddy forwards a secret path to
// this port) instead of the bot asking for them with long polling. keys-bot.mjs falls back to polling when WEBHOOK_URL is not set
// or the address does not answer.

const BODY_LIMIT = 1_000_000;
const SECRET_HEADER = 'x-telegram-bot-api-secret-token';

/** { url, secret, port } from WEBHOOK_URL / WEBHOOK_SECRET / WEBHOOK_PORT, or null when no webhook is wanted. */
export function webhookFromEnv(env = process.env) {
    if (!env.WEBHOOK_URL) return null;
    if (!/^https:\/\/\S+$/.test(env.WEBHOOK_URL)) throw new Error('WEBHOOK_URL must be an https address');
    if (!/^[A-Za-z0-9_-]{16,256}$/.test(env.WEBHOOK_SECRET ?? '')) throw new Error('WEBHOOK_SECRET must be 16-256 characters of A-Z a-z 0-9 _ -');
    const port = env.WEBHOOK_PORT ? Number(env.WEBHOOK_PORT) : 8788;
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('WEBHOOK_PORT must be a port number');
    return { url: env.WEBHOOK_URL, secret: env.WEBHOOK_SECRET, port };
}

/** An http request listener: POST + the secret header + one JSON update; answers 200 at once and passes the update to `onUpdate`. */
export function webhookListener({ secret, onUpdate }) {
    return (req, res) => {
        const end = (code) => res.writeHead(code).end();
        if (req.method !== 'POST') return end(405);
        if (req.headers[SECRET_HEADER] !== secret) return end(403);
        const chunks = [];
        let size = 0;
        req.on('data', (chunk) => {
            size += chunk.length;
            if (size > BODY_LIMIT) { end(413); req.destroy(); }
            else chunks.push(chunk);
        });
        req.on('end', () => {
            if (res.writableEnded) return;
            let update;
            try { update = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return end(400); }
            if (!Number.isInteger(update?.update_id)) return end(400);
            end(200);
            onUpdate(update);
        });
    };
}
