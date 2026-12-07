// The Telegram webhook receiver of the keys bot (bot/webhook.mjs).
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { webhookFromEnv, webhookListener } from '../bot/webhook.mjs';

const SECRET = 'a-secret-of-16-chars';

async function withServer(run) {
    const got = [];
    const server = createServer(webhookListener({ secret: SECRET, onUpdate: (update) => got.push(update) }));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const post = (body, headers = { 'x-telegram-bot-api-secret-token': SECRET }, method = 'POST') =>
        fetch(`http://127.0.0.1:${server.address().port}/`, { method, headers: { 'content-type': 'application/json', ...headers }, body: method === 'POST' ? body : undefined });
    try { await run({ post, got }); } finally { server.close(); }
}

test('webhook: an update with the secret is answered 200 and handed on; everything else is refused', async () => {
    await withServer(async ({ post, got }) => {
        assert.equal((await post('{"update_id":5,"message":{"text":"hi"}}')).status, 200);
        assert.deepEqual(got, [{ update_id: 5, message: { text: 'hi' } }]);
        assert.equal((await post('{"update_id":6}', {})).status, 403); // no secret
        assert.equal((await post('{"update_id":6}', { 'x-telegram-bot-api-secret-token': 'wrong' })).status, 403);
        assert.equal((await post('', undefined, 'GET')).status, 405); // only POST
        assert.equal((await post('not json')).status, 400);
        assert.equal((await post('{"message":{}}')).status, 400); // no update_id
        assert.equal((await post(`{"update_id":7,"pad":"${'x'.repeat(1_100_000)}"}`)).status, 413);
        assert.equal(got.length, 1);
    });
});

test('webhook: the address and the secret come from the environment, a wrong one stops the bot at start', () => {
    assert.equal(webhookFromEnv({}), null);
    assert.deepEqual(webhookFromEnv({ WEBHOOK_URL: 'https://x.example/p/', WEBHOOK_SECRET: SECRET }), { url: 'https://x.example/p/', secret: SECRET, port: 8788 });
    assert.equal(webhookFromEnv({ WEBHOOK_URL: 'https://x.example/', WEBHOOK_SECRET: SECRET, WEBHOOK_PORT: '9000' }).port, 9000);
    assert.throws(() => webhookFromEnv({ WEBHOOK_URL: 'http://x.example/', WEBHOOK_SECRET: SECRET }), /https/);
    assert.throws(() => webhookFromEnv({ WEBHOOK_URL: 'https://x.example/', WEBHOOK_SECRET: 'short' }), /WEBHOOK_SECRET/);
    assert.throws(() => webhookFromEnv({ WEBHOOK_URL: 'https://x.example/', WEBHOOK_SECRET: SECRET, WEBHOOK_PORT: '99999' }), /WEBHOOK_PORT/);
});
