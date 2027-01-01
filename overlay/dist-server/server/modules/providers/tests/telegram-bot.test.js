import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { appConfigDb, closeConnection, initializeDatabase, sessionDraftsDb, sessionsDb, userDb } from '../../../modules/database/index.js';
import { providerRuntimeService } from '../../../modules/providers/services/provider-runtime.service.js';
import { chunkText, fmtDur, replyTimes, telegramService } from '../../../modules/providers/services/telegram.service.js';
import { chatRunRegistry, connectedClients } from '../../../modules/websocket/index.js';

const CHAT = 4242;
const TOKEN = '123456:TESTTESTTESTTESTTESTTESTTEST';
const SESSION = 'telegram-session';

/** Runs `body` with an isolated database and a fake Telegram API that records what the bot sends. */
async function withBot(body) {
    const previousPath = process.env.DATABASE_PATH;
    const previousFetch = globalThis.fetch;
    const directory = await mkdtemp(path.join(tmpdir(), 'telegram-bot-'));
    closeConnection();
    process.env.DATABASE_PATH = path.join(directory, 'auth.db');
    await initializeDatabase();
    const sent = [];
    globalThis.fetch = async (url, init) => {
        const method = String(url).split('/').pop();
        const payload = init?.body ? JSON.parse(init.body) : {};
        sent.push({ method, payload });
        return { ok: true, json: async () => ({ ok: true, result: method === 'getMe' ? { username: 'testbot', first_name: 'Test' } : {} }) };
    };
    try {
        userDb.createUser('owner', 'hash');
        sessionsDb.createAppSession(SESSION, 'claude', directory, 'Моя задача');
        await body({ sent, directory });
    }
    finally {
        globalThis.fetch = previousFetch;
        chatRunRegistry.clearAll();
        connectedClients.clear();
        closeConnection();
        if (previousPath === undefined)
            delete process.env.DATABASE_PATH;
        else
            process.env.DATABASE_PATH = previousPath;
        await rm(directory, { recursive: true, force: true });
    }
}

const bind = () => {
    const cfg = JSON.parse(appConfigDb.get('telegram_config:v1') || '{}');
    appConfigDb.set('telegram_config:v1', JSON.stringify({ ...cfg, enabled: true, botToken: TOKEN, chatId: CHAT }));
};
const say = (text, chatId = CHAT, type = 'private') => telegramService.handleUpdate({ update_id: 1, message: { text, chat: { id: chatId, type }, from: { id: chatId } } });
const press = (data, chatId = CHAT) => telegramService.handleUpdate({ update_id: 2, callback_query: { id: 'cq', data, message: { chat: { id: chatId }, message_id: 7, text: 'x' } } });
const messages = (sent) => sent.filter((call) => call.method === 'sendMessage' || call.method === 'editMessageText').map((call) => call.payload.text);

test('replyTimes: only the answer that ended a turn gets the time', () => {
    const at = (s) => new Date(Date.UTC(2026, 10, 29, 12, 0, s)).toISOString();
    const text = (role, s, content) => ({ kind: 'text', role, timestamp: at(s), content });
    const tool = (s) => ({ kind: 'tool_use', timestamp: at(s) });
    const first = text('assistant', 3, 'сначала посмотрю');
    const final = text('assistant', 20, 'готово');
    const orphan = text('assistant', 40, 'без итогового текста');
    const times = replyTimes([text('user', 0, 'вопрос'), first, tool(5), final, text('user', 30, 'ещё'), orphan, tool(45)]);
    assert.equal(times.get(final), 20_000);
    assert.equal(times.has(first), false);
    assert.equal(times.has(orphan), false);
});

test('fmtDur and chunkText', () => {
    assert.equal(fmtDur(400), '<1с');
    assert.equal(fmtDur(12_000), '12с');
    assert.equal(fmtDur(134_000), '2м 14с');
    assert.equal(fmtDur(3_900_000), '1ч 5м');
    const parts = chunkText(`${'a'.repeat(30)}\n${'b'.repeat(30)}`, 40);
    assert.deepEqual(parts, ['a'.repeat(30), 'b'.repeat(30)]);
});

test('a stranger is ignored, and /start without a valid code does not bind', async () => {
    await withBot(async ({ sent }) => {
        bind();
        await say('/chats', 999);
        await say('привет', 999);
        assert.equal(sent.length, 0);
        appConfigDb.set('telegram_config:v1', JSON.stringify({ enabled: true, botToken: TOKEN, chatId: null }));
        await say('/start', 999);
        await say('/start wrongcode', 999);
        assert.match(messages(sent)[0], /не привязан/);
        assert.equal(JSON.parse(appConfigDb.get('telegram_config:v1')).chatId, null);
    });
});

test('pairing binds the private chat once, with the right code', async () => {
    await withBot(async ({ sent }) => {
        appConfigDb.set('telegram_config:v1', JSON.stringify({ enabled: true, botToken: TOKEN, chatId: null }));
        const pairing = await telegramService.createPairing();
        assert.equal(pairing.link, `https://t.me/testbot?start=${pairing.code}`);
        await say(`/start ${pairing.code}`, CHAT, 'group');
        assert.equal(JSON.parse(appConfigDb.get('telegram_config:v1')).chatId, null);
        await say(`/start ${pairing.code}`);
        const cfg = JSON.parse(appConfigDb.get('telegram_config:v1'));
        assert.equal(cfg.chatId, CHAT);
        assert.equal(cfg.pairCode, null);
        assert.match(messages(sent).at(-1), /YABCCF подключён/);
        await say(`/start ${pairing.code}`, 555);
        assert.match(messages(sent).at(-1), /уже привязан/);
    });
});

test('the chat list shows chats and opening one makes it current', async () => {
    await withBot(async ({ sent }) => {
        bind();
        await say('/chats');
        const list = sent.at(-1).payload;
        assert.match(list.text, /Чаты 1–1 из 1/);
        assert.equal(list.reply_markup.inline_keyboard[0][0].callback_data, `c:o:${SESSION}`);
        await press(`c:o:${SESSION}`);
        assert.equal(JSON.parse(appConfigDb.get('telegram_config:v1')).activeSessionId, SESSION);
        assert.match(sent.at(-1).payload.text, /«Моя задача»/);
        assert.equal(sent.at(-1).method, 'editMessageText');
        assert.equal(telegramService.getPublicConfig().activeSessionTitle, 'Моя задача');
        assert.equal(JSON.stringify(telegramService.getPublicConfig()).includes(TOKEN), false);
    });
});

test('plain text goes into the current chat as a turn', async () => {
    await withBot(async ({ sent }) => {
        bind();
        const runs = [];
        const originalRun = providerRuntimeService.run;
        providerRuntimeService.run = async (provider, command, options) => { runs.push({ provider, command, sessionId: options.sessionId }); };
        try {
            await press(`c:o:${SESSION}`);
            await say('сделай X');
        }
        finally {
            providerRuntimeService.run = originalRun;
        }
        assert.deepEqual(runs, [{ provider: 'claude', command: 'сделай X', sessionId: SESSION }]);
        assert.ok(messages(sent).some((text) => /Отправлено в «Моя задача»/.test(text)));
        // The bot does not wait for the turn to end before returning, so the report can arrive a moment later.
        for (let i = 0; i < 100 && !messages(sent).at(-1).startsWith('✅ Готово'); i++)
            await new Promise((resolve) => setTimeout(resolve, 20));
        assert.ok(messages(sent).at(-1).startsWith('✅ Готово'));
    });
});

test('a busy chat gets the message queued, and /stop aborts its run', async () => {
    await withBot(async ({ sent }) => {
        bind();
        await press(`c:o:${SESSION}`);
        const run = chatRunRegistry.startRun({ appSessionId: SESSION, provider: 'claude', providerSessionId: null, connection: null, userId: 1 });
        assert.ok(run);
        const aborted = [];
        const originalAbort = providerRuntimeService.abort;
        providerRuntimeService.abort = async (provider, sessionId) => { aborted.push([provider, sessionId]); return true; };
        try {
            await say('и ещё Y');
            const queued = sessionDraftsDb.listQueuedMessages(SESSION);
            assert.equal(queued.length, 1);
            assert.equal(queued[0].queuedMessage.content, 'и ещё Y');
            assert.match(messages(sent).at(-1), /в очереди/);
            await say('/stop');
        }
        finally {
            providerRuntimeService.abort = originalAbort;
        }
        assert.deepEqual(aborted, [['claude', SESSION]]);
        assert.match(messages(sent).at(-1), /остановлен/);
    });
});

test('the token never leaves the server in the public config', async () => {
    await withBot(async () => {
        bind();
        const config = telegramService.getPublicConfig();
        assert.equal(config.botTokenMasked, '123456:••••••••');
        await assert.rejects(telegramService.updateConfig({ botToken: 'not a token' }), /выглядит неверно/);
    });
});

test('the button keyboard: sent on /start, announced once, and a button acts as its command', async () => {
    await withBot(async ({ sent }) => {
        appConfigDb.set('telegram_config:v1', JSON.stringify({ enabled: true, botToken: TOKEN, chatId: null }));
        const pairing = await telegramService.createPairing();
        await say(`/start ${pairing.code}`);
        const greeting = sent.at(-1).payload;
        assert.equal(greeting.reply_markup.is_persistent, true);
        assert.equal(greeting.reply_markup.keyboard.flat().length, 9);
        assert.equal(JSON.parse(appConfigDb.get('telegram_config:v1')).menuVersion, 1);
        // Bound after the keyboard existed: nothing to announce.
        const before = sent.length;
        await telegramService.announceMenu();
        assert.equal(sent.length, before);
        // A chat bound by an older version gets it exactly once.
        appConfigDb.set('telegram_config:v1', JSON.stringify({ enabled: true, botToken: TOKEN, chatId: CHAT, menuVersion: 0 }));
        await telegramService.announceMenu();
        await telegramService.announceMenu();
        assert.equal(sent.length, before + 1);
        assert.match(sent.at(-1).payload.text, /Бот обновлён/);
        assert.ok(sent.at(-1).payload.reply_markup.keyboard);
        // A button is the same as typing its command, and does not go to the chat as text.
        await say('💬 Чаты');
        assert.match(sent.at(-1).payload.text, /Чаты 1–1 из 1/);
        await say('📌 Текущий');
        assert.match(sent.at(-1).payload.text, /Чаты|чат/);
        assert.equal(sessionDraftsDb.listQueuedMessages(SESSION).length, 0);
        await say('/menu');
        // The menu is a rich dashboard with the main buttons under it; a rich message cannot be edited, so a button press replaces it.
        assert.equal(sent.at(-1).method, 'sendRichMessage');
        assert.match(sent.at(-1).payload.rich_message.html, /<h3>🏠 Меню<\/h3><table.*Текущий чат.*Отвечают сейчас/s);
        const data = sent.at(-1).payload.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
        assert.ok(['c:l:0', 'c:n', 'm:status', 'm:pc'].every((d) => data.includes(d)));
    });
});
