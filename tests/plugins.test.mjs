// The UI plugins that ship with YABCCF: each server says it is ready and answers from the files under HOME.
//   node --test tests/plugins.test.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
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

test('a background command of a chat is listed and stopped without the chat', async (t) => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'plugins-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    // A stand-in for the claude CLI (its name and flag) that runs one command the way Claude Code does.
    const inner = "source /nowhere/shell-snapshots/s.sh 2>/dev/null || true && eval 'sleep 317' < /dev/null && true";
    const chat = spawn('/bin/bash', ['-c', '/bin/bash -c "$1"; sleep 5', 'x', inner, '--output-format'], { argv0: 'claude', stdio: 'ignore' });
    t.after(() => chat.kill());
    await withPlugin('yabccf-background', home, async (call) => {
        await new Promise((r) => setTimeout(r, 300));
        const task = (await call('GET', '/tasks')).body.find((x) => x.command === 'sleep 317');
        assert.ok(task, 'the command is listed with the shell wrapping removed');
        assert.equal((await call('POST', '/stop', { pid: chat.pid })).status, 400);
        const left = (await call('POST', '/stop', { pid: task.pid })).body;
        assert.equal(left.some((x) => x.pid === task.pid), false);
        assert.equal(chat.exitCode, null, 'the chat keeps running');
    });
});

test('only repositories with something not in git are reported, and a listening port names its process', async (t) => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'plugins-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const root = path.join(home, 'work');
    for (const name of ['clean', 'dirty']) {
        const dir = path.join(root, name);
        mkdirSync(dir, { recursive: true });
        const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { stdio: 'ignore' });
        git('init', '-q', '-b', 'main');
        git('commit', '-q', '--allow-empty', '-m', 'first');
    }
    writeFileSync(path.join(root, 'dirty', 'new.txt'), 'x');
    mkdirSync(path.join(home, '.cloudcli'));
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    const db = new DatabaseSync(path.join(home, '.cloudcli', 'auth.db'));
    db.exec('CREATE TABLE projects (project_path TEXT, isArchived INTEGER)');
    db.prepare('INSERT INTO projects VALUES (?, 0)').run(root);
    db.close();
    await withPlugin('yabccf-git', home, async (call) => {
        const { scanned, dirty } = (await call('GET', '/report')).body;
        assert.equal(scanned, 2);
        assert.deepEqual(dirty.map((r) => [path.basename(r.dir), r.changed, r.branch]), [['dirty', 1, 'main']]);
    });

    const server = net.createServer().listen(0, '127.0.0.1');
    t.after(() => server.close());
    await new Promise((r) => server.once('listening', r));
    await withPlugin('yabccf-ports', home, async (call) => {
        const mine = (await call('GET', '/ports')).body.find((p) => p.port === server.address().port);
        assert.equal(mine.local, true);
        assert.equal(mine.pid, process.pid);
    });
});
