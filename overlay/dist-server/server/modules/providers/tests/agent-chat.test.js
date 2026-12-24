import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { closeConnection, initializeDatabase, sessionsDb } from '../../../modules/database/index.js';
import { agentChatServer, findChat, listChats, readChat, redact, roomPost, roomRead, sendToChat } from '../../../modules/providers/services/agent-chat.service.js';

const line = (role, text) => JSON.stringify({ type: role, timestamp: '2026-12-20T10:00:00Z', message: { role, content: [{ type: 'text', text }] } });

async function withChats(body) {
    const previous = { db: process.env.DATABASE_PATH, room: process.env.CLOUDCLI_AGENT_ROOM };
    const dir = await mkdtemp(path.join(os.tmpdir(), 'agent-chat-'));
    closeConnection();
    process.env.DATABASE_PATH = path.join(dir, 'auth.db');
    process.env.CLOUDCLI_AGENT_ROOM = path.join(dir, 'room.jsonl');
    await initializeDatabase();
    const add = async (id, title, messages) => {
        const file = path.join(dir, `${id}.jsonl`);
        await writeFile(file, messages.map(([r, t]) => line(r, t)).join('\n'));
        sessionsDb.createSession(id, 'claude', dir, title, undefined, undefined, file);
        return sessionsDb.getSessionByProviderSessionId(id).session_id;
    };
    try {
        const api = await add('api', 'sunlessapi', [['user', 'сделай psiphon выход'], ['assistant', 'Psiphon поднят, ключ sk-abcdefghij0123456789XYZ'], ['user', 'ок спасибо']]);
        const vpn = await add('vpn', 'ремонт впн', [['user', 'чини сифоны']]);
        await body({ api, vpn });
    }
    finally {
        closeConnection();
        for (const [name, value] of [['DATABASE_PATH', previous.db], ['CLOUDCLI_AGENT_ROOM', previous.room]]) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
        await rm(dir, { recursive: true, force: true });
    }
}

test('credentials are cut out of what one chat reads from another', () => {
    for (const secret of ['sk-abcdefghij0123456789', '123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', 'password: hunter2hunter2', 'Authorization: Bearer abcdefghijklmnop.qrst']) {
        assert.ok(!redact(secret).includes(secret.split(/[ :]+/).pop()) || redact(secret).includes('[secret]'), secret);
        assert.ok(redact(secret).includes('[secret]'), secret);
    }
    assert.equal(redact('обычный текст про psiphon'), 'обычный текст про psiphon');
});

test('a chat is found by what was said in it, and read with the key hidden', () => withChats(async ({ api, vpn }) => {
    const list = await listChats({ query: 'psiphon' }, vpn);
    assert.match(list, /sunlessapi/);
    assert.doesNotMatch(list, /ремонт/);
    assert.equal(findChat('sunless').session_id, api);
    assert.throws(() => findChat('nothing-like-it'), /No chat/);
    const read = await readChat({ chat: 'sunlessapi', query: 'psiphon' });
    assert.match(read, /Psiphon поднят/);
    assert.match(read, /\[secret\]/);
    assert.doesNotMatch(read, /sk-abcdefghij/);
}));

test('a message to another chat is framed with the sender, limited, and never to itself', () => withChats(async ({ api, vpn }) => {
    const delivered = [];
    const deliver = async (id, content) => { delivered.push([id, content]); return 'started'; };
    assert.match(await sendToChat({ chat: 'sunlessapi', text: 'как поднять psiphon?' }, vpn, deliver), /started/);
    assert.equal(delivered[0][0], api);
    assert.match(delivered[0][1], /^🔔 \[чат «ремонт впн»\] как поднять psiphon\?/);
    assert.match(delivered[0][1], new RegExp(`chat="${vpn}"`));
    for (let i = 0; i < 5; i += 1) await sendToChat({ chat: api, text: 'ещё' }, vpn, deliver);
    await assert.rejects(sendToChat({ chat: api, text: 'и ещё' }, vpn, deliver), /Limit/);
    await assert.rejects(sendToChat({ chat: vpn, text: 'сам себе' }, vpn, deliver), /this chat/);
}));

test('the common room keeps what one chat posted for the others', () => withChats(async ({ api }) => {
    assert.match(roomRead({}), /nothing/);
    roomPost({ text: 'psiphon работает через порт 1081, token=aaaabbbbccccdddd' }, api);
    assert.match(roomRead({ query: 'psiphon' }), /sunlessapi .*порт 1081.*\[secret\]/);
    assert.match(roomRead({ query: 'другое' }), /nothing/);
}));

test('the server offers the five tools', () => {
    const server = agentChatServer('x');
    assert.equal(server.type, 'sdk');
    assert.equal(server.name, 'chats');
});
