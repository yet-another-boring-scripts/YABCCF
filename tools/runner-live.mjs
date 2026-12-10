// Manual check with the REAL claude and the real Anthropic API: one tiny turn through the runner tunnel.
//   CLOUDCLI_APP=<app> node tools/runner-live.mjs [path-to-claude]
// Uses the server login in ~/.claude (read only, never refreshed here), a throwaway HOME for the "computer".
import { execFileSync, spawn } from 'node:child_process';
import { copyFile, cp, mkdir, mkdtemp, symlink } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const APP = process.env.CLOUDCLI_APP || path.join(execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim(), '@cloudcli-ai', 'cloudcli');
const here = path.dirname(fileURLToPath(import.meta.url));
const claude = process.argv[2] || execFileSync('which', ['claude'], { encoding: 'utf8' }).trim();
const go = [path.join(os.homedir(), '.local', 'go', 'bin', 'go'), 'go'].find((g) => { try { execFileSync(g, ['version']); return true; } catch { return false; } });
const root = await mkdtemp(path.join(os.tmpdir(), 'runner-live-'));
const serverHome = path.join(root, 'server-claude');
await mkdir(serverHome, { recursive: true });
await symlink(path.join(os.homedir(), '.claude', '.credentials.json'), path.join(serverHome, '.credentials.json'));
process.env.DATABASE_PATH = path.join(root, 'main.db');
process.env.YABCCF_RUNNER_CLAUDE_HOME = serverHome;
process.env.YABCCF_RUNNER_CLAUDE_VERSION = '0.0.0';
await cp(path.join(APP, 'dist-server', 'server'), path.join(root, 'server'), { recursive: true });
await cp(path.join(here, '..', 'overlay', 'dist-server', 'server'), path.join(root, 'server'), { recursive: true });
await cp(path.join(APP, 'dist-server', 'shared'), path.join(root, 'shared'), { recursive: true });
await copyFile(path.join(APP, 'package.json'), path.join(root, 'package.json'));
await symlink(path.join(APP, 'node_modules'), path.join(root, 'node_modules'));
const load = (...p) => import(pathToFileURL(path.join(root, 'server', ...p)).href);
await (await load('modules', 'database', 'index.js')).initializeDatabase();
const { runnerService, upgrade } = await load('modules', 'runner', 'runner.service.js');
const server = http.createServer((_q, r) => r.end('ok'));
server.on('upgrade', (q, s, h) => { if (!upgrade(q, s, h)) s.destroy(); });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const bin = path.join(root, 'yabccf-runner');
execFileSync(go, ['build', '-o', bin, '.'], { cwd: path.join(here, '..', 'runner'), stdio: 'inherit' });

const pc = path.join(root, 'pc');
const project = path.join(pc, 'project');
await mkdir(project, { recursive: true });
const { id, token } = runnerService.create('live-test');
runnerService.bind(id, project);
// RUNNER_STRACE=<file> records every connect() of the runner and everything it starts (to prove nothing reaches Anthropic).
const wrap = process.env.RUNNER_STRACE ? ['strace', '-f', '-e', 'trace=connect', '-o', process.env.RUNNER_STRACE] : [];
const runner = spawn(wrap[0] || bin, [...wrap.slice(1), ...(wrap.length ? [bin] : []), 'run', '--server', `http://127.0.0.1:${server.address().port}`, '--token', token, '--claude', claude], {
    env: { ...process.env, HOME: pc, XDG_CONFIG_HOME: path.join(pc, '.config'), CLAUDE_CONFIG_DIR: path.join(pc, '.claude'), ANTHROPIC_API_KEY: '', CLAUDE_CODE_OAUTH_TOKEN: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
});
let log = '';
runner.stdout.on('data', (d) => { log += d; });
runner.stderr.on('data', (d) => { log += d; });
for (let i = 0; i < 100 && !runnerService.list()[0]?.info?.claude; i++) await new Promise((r) => setTimeout(r, 100));

const { query } = await import(pathToFileURL(path.join(APP, 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'sdk.mjs')).href);
const sdk = { cwd: project, pathToClaudeCodeExecutable: '/not/used/on/the/server', permissionMode: 'default', maxTurns: 1, env: { ...process.env } };
runnerService.attach(sdk, project);
let answer = '';
try {
    for await (const m of query({ prompt: 'Reply with the single word PONG and nothing else.', options: sdk })) {
        if (m.type === 'assistant') answer += m.message.content.filter((c) => c.type === 'text').map((c) => c.text).join('');
        if (m.type === 'result') console.log('result:', m.subtype, 'is_error:', m.is_error, 'turns:', m.num_turns);
    }
} catch (e) { console.log('query failed:', e.message); }
console.log('answer:', JSON.stringify(answer));
await new Promise((r) => setTimeout(r, 1500));
console.log('--- runner log ---\n' + log);
runner.kill('SIGKILL');
server.closeAllConnections();
server.close();
process.exit(answer.includes('PONG') ? 0 : 1);
