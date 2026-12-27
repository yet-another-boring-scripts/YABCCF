// The UI plugins that ship with YABCCF: each server says it is ready and answers from the files under HOME.
//   node --test tests/plugins.test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const plugins = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'plugins');

async function withPlugin(name, home, body) {
    const child = spawn(process.execPath, [path.join(plugins, name, 'server.js')], { env: { PATH: process.env.PATH, HOME: home }, stdio: ['ignore', 'pipe', 'inherit'] });
    try {
        const line = await new Promise((resolve) => child.stdout.once('data', resolve));
        const base = `http://127.0.0.1:${JSON.parse(line).port}`;
        await body(async (method, url, data) => {
            const r = await fetch(base + url, { method, body: data && JSON.stringify(data) });
            return { status: r.status, body: await r.json() };
        });
    } finally {
        child.kill();
    }
}

test('the common room is read and written, the token report counts a reply once, only chats can be stopped', async (t) => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'plugins-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const project = path.join(home, '.claude', 'projects', '-p');
    mkdirSync(path.join(project, 'abc', 'subagents'), { recursive: true });
    const reply = (id) => JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), message: { id, usage: { input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 5 } } });
    writeFileSync(path.join(project, 'abc.jsonl'), `${reply('m1')}\n${reply('m1')}\n{"half`);
    writeFileSync(path.join(project, 'abc', 'subagents', 'agent-1.jsonl'), reply('m2'));

    await withPlugin('yabccf-room', home, async (call) => {
        assert.deepEqual((await call('GET', '/list')).body, []);
        assert.equal((await call('POST', '/post', { text: '  ' })).status, 400);
        assert.equal((await call('POST', '/post', { text: 'привет' })).body[0].text, 'привет');
    });
    await withPlugin('yabccf-tokens', home, async (call) => {
        const { chats, days } = (await call('GET', '/report')).body;
        assert.deepEqual(chats, [{ title: 'abc', replies: 2, fresh: 20, cached: 180, out: 10 }]);
        assert.equal(days.length, 1);
    });
    await withPlugin('yabccf-server', home, async (call) => {
        assert.ok((await call('GET', '/stats')).body.memory.total > 0);
        assert.equal((await call('POST', '/stop', { pid: process.pid })).status, 400);
    });
});
