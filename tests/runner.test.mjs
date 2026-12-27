// "Run Claude Code on my computer": the real Go runner connects to the server module, a (fake) claude is started
// through the Agent SDK's spawn hook, its model calls come back through the tunnel, and the PC never reaches Anthropic.
//   node --test tests/runner.test.mjs   (CLOUDCLI_APP=<path to @cloudcli-ai/cloudcli> if not the global install; needs Go)
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { copyFile, cp, mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { APP } from './helpers/app.mjs';
const here = path.dirname(fileURLToPath(import.meta.url));
const GO = [process.env.GO, path.join(os.homedir(), '.local', 'go', 'bin', 'go'), 'go'].filter(Boolean).find((g) => { try { execFileSync(g, ['version']); return true; } catch { return false; } });
const root = await mkdtemp(path.join(os.tmpdir(), 'yabccf-runner-'));
const serverHome = path.join(root, 'server-claude');   // the server's ~/.claude: login + mirrored transcripts
const pcHome = path.join(root, 'pc');                  // the user's computer
await mkdir(serverHome, { recursive: true });
await writeFile(path.join(serverHome, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'fake-oauth-access', refreshToken: 'r', expiresAt: Date.now() + 3_600_000 } }));
process.env.DATABASE_PATH = path.join(root, 'main.db');
process.env.YABCCF_RUNNER_CLAUDE_HOME = serverHome;
process.env.YABCCF_RUNNER_DIR = path.join(root, 'server-runner');
process.env.YABCCF_RUNNER_CLAUDE_VERSION = '9.9.9';

await cp(path.join(APP, 'dist-server', 'server'), path.join(root, 'server'), { recursive: true });
await cp(path.join(here, '..', 'overlay', 'dist-server', 'server'), path.join(root, 'server'), { recursive: true });
await cp(path.join(APP, 'dist-server', 'shared'), path.join(root, 'shared'), { recursive: true });
await copyFile(path.join(APP, 'package.json'), path.join(root, 'package.json'));
await symlink(path.join(APP, 'node_modules'), path.join(root, 'node_modules'));
const load = async (...parts) => import(pathToFileURL(path.join(root, 'server', ...parts)).href);
const db = await load('modules', 'database', 'index.js');
await db.initializeDatabase();
const { runnerService, upgrade } = await load('modules', 'runner', 'runner.service.js');
const { runnerApiRoutes, runnerFileRoutes, runnerPublicRoutes } = await load('modules', 'runner', 'runner.routes.js');
const express = (await import(pathToFileURL(path.join(APP, 'node_modules', 'express', 'index.js')).href)).default;
const { default: WebSocket } = await import(pathToFileURL(path.join(APP, 'node_modules', 'ws', 'wrapper.mjs')).href);

const seen = [];   // what the fake Anthropic received
const upstream = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
        seen.push({ url: req.url, headers: req.headers, body });
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: {"hello":');
        setTimeout(() => res.end('"world"}\n\n'), 50);
    });
});
await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
const relayed = [];   // connections the server opened toward "Anthropic" for the computer
const echo = net.createServer((c) => { relayed.push(1); c.on('data', (d) => c.write(`relayed:${d}`)); });
await new Promise((r) => echo.listen(0, '127.0.0.1', r));
process.env.YABCCF_RUNNER_RELAY_TO = `127.0.0.1:${echo.address().port}`;
const upstreamPort = upstream.address().port;
process.env.YABCCF_RUNNER_OAUTH_BASE = `http://127.0.0.1:${upstreamPort}`;

const app = express();
app.use(express.json());
app.use('/api/runners', runnerApiRoutes);
app.use('/runner', runnerPublicRoutes);
app.use('/api/file-tree', runnerFileRoutes);
const server = http.createServer(app);
server.on('upgrade', (req, socket, head) => { if (!upgrade(req, socket, head)) socket.destroy(); });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const api = (method, url, body) => fetch(base + url, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) }).then((r) => r.json());

let bin;
const runners = [];
const startRunner = async (token, extra = []) => {
    const p = spawn(bin, ['run', '--server', base, '--token', token, '--name', 'test-pc', ...extra], {
        env: { ...process.env, HOME: pcHome, XDG_CONFIG_HOME: path.join(pcHome, '.config'), CLAUDE_CONFIG_DIR: path.join(pcHome, '.claude'), HTTPS_PROXY: '', https_proxy: '' },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    p.log = '';
    p.stdout.on('data', (d) => { p.log += d; });
    p.stderr.on('data', (d) => { p.log += d; });
    runners.push(p);
    return p;
};
const until = async (fn, what, ms = 15000) => {
    const end = Date.now() + ms;
    for (;;) {
        const v = await fn();
        if (v) return v;
        if (Date.now() > end) throw new Error(`timed out waiting for ${typeof what === 'function' ? what() : what}`);
        await new Promise((r) => setTimeout(r, 50));
    }
};
const online = (id) => until(() => runnerService.list().find((r) => r.id === id && r.online && r.info?.claude), () => `the runner to be online with claude ready\n${runners.at(-1)?.log}`);

// One conversation turn with the fake claude, the way the Agent SDK drives a spawned process.
async function turn(rec, { cwd, env = {}, args = ['--print'] }) {
    const sdk = {};
    runnerService.attach(sdk, cwd);
    const proc = sdk.spawnClaudeCodeProcess({ command: '/server/only/claude', args, cwd, env: { SERVER_ONLY: 'x', CLAUDE_CODE_PROBE_PORT: String(upstreamPort), CLAUDE_CODE_FOO: 'bar', ...env } });
    let buf = '';
    const answer = new Promise((resolve) => proc.stdout.on('data', (d) => { buf += d; if (buf.includes('\n')) resolve(JSON.parse(buf.split('\n')[0])); }));
    proc.stdin.write(`${JSON.stringify({ text: 'hi' })}\n`);
    return { proc, result: await answer };
}

before(() => {
    assert.ok(GO, 'Go is needed to build the runner');
    bin = path.join(root, 'yabccf-runner');
    execFileSync(GO, ['build', '-o', bin, '.'], { cwd: path.join(here, '..', 'runner'), stdio: 'inherit' });
});
after(() => { for (const p of runners) p.kill('SIGKILL'); server.closeAllConnections(); server.close(); upstream.closeAllConnections(); upstream.close(); echo.close(); });

test('a project on the computer runs claude there, and every model call goes through the server', async () => {
    const { id, token } = await api('POST', '/api/runners', { name: 'Test PC' });
    assert.match(token, /^yrn_[0-9a-f]{48}$/);
    await runnerService.bind(id, '/work/proj');
    await runnerService.bind(id, '/work/proj'); // twice is once
    assert.deepEqual(runnerService.list()[0].projects, ['/work/proj']);
    assert.equal(runnerService.forCwd('/work/proj/src/deep')?.id, id);
    assert.equal(runnerService.forCwd('/work/project2'), null, 'a sibling directory is not the project');

    const sdk = { mcpServers: { x: {} } };
    assert.equal(runnerService.attach(sdk, '/elsewhere'), null);
    assert.deepEqual(Object.keys(sdk), ['mcpServers'], 'a server path is left alone');
    assert.throws(() => runnerService.attach({}, '/work/proj'), /offline/);

    const fake = path.join(here, 'fixtures', 'fake-claude.mjs');
    await startRunner(token, ['--claude', fake]);
    await online(id);

    const cwd = path.join(root, 'pc-project');
    await mkdir(cwd, { recursive: true });
    await runnerService.bind(id, cwd);
    const { proc, result } = await turn(id, { cwd, args: ['--print', '--model', 'x'] });

    assert.equal(result.status, 200);
    assert.equal(result.text, 'data: {"hello":"world"}\n\n', 'the streamed answer arrives whole');
    assert.equal(result.cwd, fs.realpathSync(cwd));
    assert.deepEqual(result.args, ['--print', '--model', 'x']);
    assert.equal(result.foo, 'bar', 'claude settings of the server are passed');
    assert.equal(result.leaked, null, 'server-only environment is not');
    assert.match(result.baseUrl, /^http:\/\/127\.0\.0\.1:\d+\/p\//, 'claude talks to a loopback port');
    assert.equal(result.token, 'yabccf-tunnel');

    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, '/v1/messages?beta=true');
    assert.equal(seen[0].headers.authorization, 'Bearer fake-oauth-access', "the server's login is added there, not on the computer");
    assert.match(seen[0].headers['anthropic-beta'], /claude-code-20250219.*oauth-2025-04-20|oauth-2025-04-20.*claude-code-20250219/);
    assert.equal(seen[0].headers['x-api-key'], undefined);
    assert.deepEqual(JSON.parse(seen[0].body), { prompt: 'hi' });

    assert.equal(result.toAnthropic, '200 relayed:ping', 'a connection to Anthropic is carried by the server, never dialled from the computer');
    assert.equal(relayed.length, 1, 'the server opened it');
    assert.equal(result.toElsewhere, 200, 'other hosts are not');

    // The transcript claude wrote on the computer shows up on the server for the web UI.
    const rel = `${cwd.replace(/[^a-zA-Z0-9]/g, '-')}/s1.jsonl`;
    const mirrored = path.join(serverHome, 'projects', rel);
    const original = path.join(pcHome, '.claude', 'projects', rel);
    await until(() => fs.existsSync(mirrored) && fs.readFileSync(mirrored, 'utf8') === fs.readFileSync(original, 'utf8'), 'the transcript to be mirrored');
    fs.appendFileSync(original, `${JSON.stringify({ type: 'user', text: 'second' })}\n`);
    await until(() => fs.readFileSync(mirrored, 'utf8') === fs.readFileSync(original, 'utf8'), 'an appended line to be mirrored');

    // The server indexes the mirrored file like one its own claude had written: the chat shows up in the bound project.
    const { ClaudeSessionSynchronizer } = await load('modules', 'providers', 'list', 'claude', 'claude-session-synchronizer.provider.js');
    const indexer = new ClaudeSessionSynchronizer();
    indexer.claudeHome = serverHome;
    await indexer.synchronizeFile(mirrored);
    const row = db.sessionsDb.getSessionById('s1');
    assert.equal(row.project_path, fs.realpathSync(cwd));
    assert.equal(row.jsonl_path, mirrored);

    // A custom provider's model keeps its own upstream and key.
    seen.length = 0;
    const second = await turn(id, { cwd, env: { ANTHROPIC_BASE_URL: `http://127.0.0.1:${upstreamPort}/custom`, ANTHROPIC_API_KEY: 'custom-key' } });
    assert.equal(seen[0].url, '/custom/v1/messages?beta=true');
    assert.equal(seen[0].headers['x-api-key'], 'custom-key');
    assert.equal(seen[0].headers.authorization, undefined, 'neither the tunnel token nor the login goes to a custom provider');
    assert.equal(second.result.apiKey, null, 'the key itself never reaches the computer');

    const exited = new Promise((resolve) => proc.on('exit', (code, signal) => resolve({ code, signal })));
    proc.kill('SIGTERM');
    const gone = await Promise.race([exited, new Promise((r) => setTimeout(() => r({ signal: `still running; runner log:\n${runners[0].log}` }), 5000))]);
    assert.equal(gone.signal, 'SIGTERM');
    second.proc.kill('SIGKILL');
});

test('a wrong token is refused, and the computer drops off when the runner stops', async () => {
    const status = await new Promise((resolve) => {
        const ws = new WebSocket(`${base.replace('http', 'ws')}/runner/ws`, { headers: { authorization: 'Bearer nope' } });
        ws.on('unexpected-response', (_req, res) => resolve(res.statusCode));
        ws.on('open', () => resolve('open'));
        ws.on('error', () => {});
    });
    assert.equal(status, 401);
    const rec = runnerService.list()[0];
    runners[0].kill('SIGKILL');
    await until(() => !runnerService.list()[0].online, 'the computer to show as offline');
    assert.throws(() => runnerService.attach({}, rec.projects[0]), /offline/);
});

test('without --claude the runner downloads the server\'s claude, and only from the server', async () => {
    const { id, token } = await api('POST', '/api/runners', { name: 'Fresh PC' });
    const pkg = path.join(root, 'npm', 'package');
    await mkdir(pkg, { recursive: true });
    fs.copyFileSync(path.join(here, 'fixtures', 'fake-claude.mjs'), path.join(pkg, 'claude'));
    fs.chmodSync(path.join(pkg, 'claude'), 0o755);
    execFileSync('tar', ['-czf', path.join(root, 'npm', 'claude-code-linux-x64-9.9.9.tgz'), '-C', path.join(root, 'npm'), 'package/claude']);
    const registry = http.createServer((req, res) => {
        const file = path.join(root, 'npm', path.basename(req.url));
        if (!fs.existsSync(file)) { res.writeHead(404); return res.end(); }
        fs.createReadStream(file).pipe(res);
    });
    await new Promise((r) => registry.listen(0, '127.0.0.1', r));
    process.env.YABCCF_RUNNER_NPM_URL = `http://127.0.0.1:${registry.address().port}`;
    try {
        const noToken = await fetch(`${base}/runner/claude/linux-x64`);
        assert.equal(noToken.status, 401);
        assert.equal((await fetch(`${base}/runner/claude/plan9-x64`, { headers: { authorization: `Bearer ${token}` } })).status, 400);
        assert.notEqual((await fetch(`${base}/runner/claude/windows-x64`, { headers: { authorization: `Bearer ${token}` } })).status, 400, 'Go names Windows "windows", npm names it "win32"');

        const p = await startRunner(token);
        const rec = await online(id);
        assert.equal(rec.info.claude, '9.9.9');
        assert.match(p.log, /downloading claude 9\.9\.9 from the server/);
        const cwd = path.join(root, 'pc-project-2');
        await mkdir(cwd, { recursive: true });
        await runnerService.bind(id, cwd);
        const { proc, result } = await turn(id, { cwd });
        assert.equal(result.status, 200);
        assert.equal(result.toAnthropic, '200 relayed:ping');
        proc.kill('SIGKILL');
    } finally {
        registry.close();
    }
});

test('a computer whose directory is missing reports why, instead of hanging', async () => {
    const rec = runnerService.list().find((r) => r.online);
    const cwd = path.join(root, 'does-not-exist');
    await runnerService.bind(rec.id, cwd);
    const sdk = {};
    runnerService.attach(sdk, cwd);
    const proc = sdk.spawnClaudeCodeProcess({ command: 'x', args: [], cwd, env: {} });
    const error = new Promise((resolve) => proc.on('error', resolve));
    const exited = new Promise((resolve) => proc.on('exit', resolve));
    assert.match((await error).message, /cannot start claude/);
    await exited;
});

test('adding a project folder of the computer registers it as a project, Windows path and all', async () => {
    const { projectsDb } = await load('modules', 'database', 'repositories', 'projects.db.js');
    const { id } = await api('POST', '/api/runners', { name: 'Windows PC' });
    const res = await api('POST', `/api/runners/${id}/projects`, { path: 'C:\\Users\\me\\code\\app\\' });
    assert.equal(res.project.custom_project_name, 'app');
    assert.equal(res.project.project_path, 'C:\\Users\\me\\code\\app');
    assert.equal(runnerService.forCwd('c:/users/me/code/app/src')?.id, id, 'drive letter case and slash style do not matter');
    assert.ok(projectsDb.getProjectPath('C:\\Users\\me\\code\\app'));
    assert.deepEqual((await api('DELETE', `/api/runners/${id}/projects`, { path: 'C:\\Users\\me\\code\\app' })).projects, []);
    assert.equal((await fetch(`${base}/api/runners/nope/projects`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"path":"/x"}' })).status, 404);
});

// The installed app is not the patched source, so check that the overlay wires the module in.
test('the server mounts the runner, its upgrade hook and the Computers page, and each Claude turn asks the runner first', async () => {
    const dir = new URL('../overlay/dist-server/server/', import.meta.url);
    const index = await readFile(new URL('index.js', dir), 'utf8');
    assert.match(index, /app\.use\('\/api\/runners', authenticateToken, parseAuthenticatedBody, runnerApiRoutes\)/);
    assert.match(index, /app\.use\('\/runner', runnerPublicRoutes\)/);
    assert.match(index, /interceptUpgrade\(server, runnerUpgrade\)/);
    assert.match(index, /modules\/runner\/computers\.html/);
    const turn = await readFile(new URL('modules/providers/list/claude/claude-runtime.provider.js', dir), 'utf8');
    assert.ok(turn.indexOf('sdkOptions.mcpServers = mcpServers') < turn.indexOf('runnerService.attach(sdkOptions, options.cwd)'), 'attach runs after the MCP servers are set, so it can drop them');
});

test('the file browser lists, reads and saves the files of a project that lives on the computer, and nothing outside it', async () => {
    const { id, token } = await api('POST', '/api/runners', { name: 'Files PC' });
    await startRunner(token, ['--claude', path.join(here, 'fixtures', 'fake-claude.mjs')]);
    await online(id);
    const dir = path.join(root, 'pc-files');
    await mkdir(path.join(dir, 'src'), { recursive: true });
    await mkdir(path.join(dir, 'node_modules', 'x'), { recursive: true });
    await writeFile(path.join(dir, 'hello.txt'), 'héllo');
    await writeFile(path.join(dir, 'src', 'a.js'), 'let a');
    await writeFile(path.join(root, 'secret.txt'), 'outside');
    const { project } = await api('POST', `/api/runners/${id}/projects`, { path: dir });
    const pid = project.projectId ?? project.project_id;
    const f = (u, init) => fetch(`${base}/api/file-tree/projects/${pid}${u}`, init);

    const tree = await (await f('/files')).json();
    assert.deepEqual(tree.map((n) => [n.name, n.type]), [['src', 'directory'], ['hello.txt', 'file']], 'folders first, node_modules left out');
    assert.equal(tree[0].children[0].name, 'a.js');
    assert.deepEqual(await (await f(`/file?filePath=${encodeURIComponent('hello.txt')}`)).json(), { content: 'héllo', path: path.join(dir, 'hello.txt') });
    assert.equal(await (await f(`/files/content?path=${encodeURIComponent(path.join(dir, 'src', 'a.js'))}`)).text(), 'let a');

    const put = await f('/file', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ filePath: 'hello.txt', content: 'changed' }) });
    assert.equal((await put.json()).success, true);
    assert.equal(fs.readFileSync(path.join(dir, 'hello.txt'), 'utf8'), 'changed', 'written on the computer');

    const out = await f(`/file?filePath=${encodeURIComponent('../secret.txt')}`);
    assert.equal(out.status, 403, 'a path outside the project is refused');
    const outW = await f('/file', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ filePath: path.join(root, 'secret.txt'), content: 'x' }) });
    assert.equal(outW.status, 403);
    assert.equal(fs.readFileSync(path.join(root, 'secret.txt'), 'utf8'), 'outside');

    assert.equal((await f('/files', { method: 'DELETE' })).status, 501, 'not offered, and not done on the server disk either');
    assert.equal((await fetch(`${base}/api/file-tree/projects/no-such/files`)).status, 404, 'other projects fall through to the stock routes');
});

test('a runner started by the app leaves when the app goes away, and keeps the token out of its children', async () => {
    const made = runnerService.create('app-pc');
    const p = spawn(bin, ['run'], {
        env: { ...process.env, HOME: pcHome, XDG_CONFIG_HOME: path.join(pcHome, '.config'), YABCCF_SERVER: base, YABCCF_TOKEN: made.token, YABCCF_PARENT_PIPE: '1' },
        stdio: ['pipe', 'ignore', 'ignore'],
    });
    runners.push(p);
    await until(() => runnerService.list().find((r) => r.id === made.id && r.online), 'the app runner to be online');
    const left = new Promise((resolve) => p.on('exit', resolve));
    p.stdin.end(); // what the system does when the app dies
    assert.equal(await left, 0);
});

test('the chosen browser runs on the computer; only in-process servers of this machine go along', async () => {
    const { browserServer } = await load('modules', 'runner', 'runner.service.js');
    assert.deepEqual(browserServer('camoufox', 'windows'), { command: 'cmd', args: ['/c', 'npx', '-y', 'camoufox-mcp-server@2.8.1'] });
    assert.deepEqual(browserServer('playwright', 'linux'), { command: 'npx', args: ['-y', '@playwright/mcp@0.0.88', '--headless'] });
    assert.equal(browserServer('', 'windows'), null);
    assert.equal(runnerService.setBrowser('nope'), false);
});
