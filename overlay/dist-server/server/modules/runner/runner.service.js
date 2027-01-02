// "Run Claude Code on my computer". A small program (the runner) on the user's PC dials this server and keeps one
// WebSocket open. For a chat in a project bound to that PC the server starts the real `claude` CLI THERE, through the
// Agent SDK's spawnClaudeCodeProcess hook, and tunnels its stdin/stdout over the socket. The CLI's model calls go to a
// loopback port of the runner, which tunnels them back here ("req" frames); this server forwards them to Anthropic (or
// to the custom provider of the chosen model) with the account's credentials. So the PC talks to this server only and
// never to Anthropic, and no Claude credential is ever stored on it. Session transcripts are mirrored back so the
// web UI shows history. Protocol: docs/runner.md.
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { WebSocketServer } from 'ws';
import { appConfigDb } from '../database/index.js';

const KEY = 'runners:v1';
const CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e'; // Claude Code's public OAuth client
const REFRESH_URL = 'https://platform.claude.com/v1/oauth/token';
const OAUTH_BETA = 'oauth-2025-04-20';
const claudeHome = () => process.env.YABCCF_RUNNER_CLAUDE_HOME || path.join(os.homedir(), '.claude');
const TRANSCRIPT = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+){1,4}\.jsonl$/;
// What of the server's CLI environment makes sense on another machine: behaviour switches, not paths or sockets.
const ENV_KEEP = /^(CLAUDE_CODE_(?!EXECPATH|MESSAGING|CHILD|SESSION|ENTRYPOINT$)|CLAUDE_AGENT_SDK_|MCP_|ENABLE_|DISABLE_|DO_NOT_TRACK$|BASH_|MAX_|API_TIMEOUT_MS$|ANTHROPIC_(MODEL|SMALL_FAST_MODEL|DEFAULT_[A-Z]+_MODEL)$)/;
const HOP = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'keep-alive', 'proxy-connection', 'upgrade', 'x-api-key', 'authorization']);

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const load = () => { try { return JSON.parse(appConfigDb.get(KEY)) || []; } catch { return []; } };
const save = (list) => appConfigDb.set(KEY, JSON.stringify(list));
export const normPath = (p) => {
    const s = String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
    return /^[a-z]:/i.test(s) ? s.toLowerCase() : s;
};
const frame = (conn, m) => { if (conn.ws.readyState === 1) conn.ws.send(JSON.stringify(m)); };
const b64 = (b) => Buffer.from(b).toString('base64');

const conns = new Map(); // runner id -> live connection
const bus = new EventEmitter();

/** Where a CLI's model calls end up: Anthropic with the server's login, or the custom provider the chosen model uses. */
export function upstreamFor(env = {}) {
    const base = (env.ANTHROPIC_BASE_URL || process.env.YABCCF_RUNNER_OAUTH_BASE || 'https://api.anthropic.com').replace(/\/+$/, '');
    if (env.ANTHROPIC_API_KEY) return { base, auth: 'key', secret: env.ANTHROPIC_API_KEY };
    if (env.ANTHROPIC_AUTH_TOKEN) return { base, auth: 'bearer', secret: env.ANTHROPIC_AUTH_TOKEN };
    return { base, auth: env.ANTHROPIC_BASE_URL ? 'none' : 'oauth' };
}

let refreshing = null;
/** The server's Claude login. An expired access token is renewed here, once at a time, and written back for the server's own CLI. */
export async function oauthToken() {
    const file = path.join(claudeHome(), '.credentials.json');
    const all = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    const o = all.claudeAiOauth;
    if (!o?.accessToken) throw new Error('Claude is not signed in on this server');
    if (!o.expiresAt || o.expiresAt - Date.now() > 120_000 || !o.refreshToken) return o.accessToken;
    refreshing ||= (async () => {
        const res = await fetch(REFRESH_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: o.refreshToken, client_id: CLIENT_ID }) });
        if (!res.ok) throw new Error(`Claude login refresh failed (${res.status})`);
        const t = await res.json();
        o.accessToken = t.access_token;
        if (t.refresh_token) o.refreshToken = t.refresh_token;
        o.expiresAt = Date.now() + t.expires_in * 1000;
        const tmp = `${file}.${process.pid}.tmp`;
        await fs.promises.writeFile(tmp, JSON.stringify(all), { mode: 0o600 });
        await fs.promises.rename(tmp, file);
        return o.accessToken;
    })().finally(() => { refreshing = null; });
    try { return await refreshing; } catch (error) { if (o.expiresAt > Date.now()) return o.accessToken; throw error; }
}

/** Forwards one tunnelled model call and streams the answer back. */
async function forward(conn, m) {
    const rid = m.rid;
    const end = (status, message) => {
        frame(conn, { t: 'res', rid, status, headers: { 'content-type': 'application/json' } });
        frame(conn, { t: 'chunk', rid, d: b64(JSON.stringify({ type: 'error', error: { type: 'api_error', message } })) });
        frame(conn, { t: 'end', rid });
    };
    const proc = conn.procs.get(m.proc);
    if (!proc) return end(502, 'no such process on this runner');
    try {
        const up = proc.upstream;
        const headers = {};
        for (const [k, v] of Object.entries(m.headers || {})) if (!HOP.has(k.toLowerCase())) headers[k.toLowerCase()] = v;
        if (up.auth === 'key') headers['x-api-key'] = up.secret;
        else if (up.auth === 'bearer') headers.authorization = `Bearer ${up.secret}`;
        else if (up.auth === 'oauth') {
            headers.authorization = `Bearer ${await (conn.token || oauthToken)()}`;
            const beta = new Set(String(headers['anthropic-beta'] || '').split(',').map((s) => s.trim()).filter(Boolean));
            beta.add(OAUTH_BETA);
            headers['anthropic-beta'] = [...beta].join(',');
        }
        const body = Buffer.from(m.body || '', 'base64');
        headers['content-length'] = String(body.length);
        const url = new URL(up.base + m.path);
        const req = (url.protocol === 'http:' ? http : https).request(url, { method: m.method, headers }, (res) => {
            frame(conn, { t: 'res', rid, status: res.statusCode, headers: res.headers });
            res.on('data', (d) => frame(conn, { t: 'chunk', rid, d: b64(d) }));
            res.on('end', () => { conn.reqs.delete(rid); frame(conn, { t: 'end', rid }); });
            res.on('error', () => frame(conn, { t: 'end', rid, err: 'upstream stream error' }));
        });
        req.setTimeout(600_000, () => req.destroy(new Error('upstream timeout')));
        req.on('error', (e) => { conn.reqs.delete(rid); end(502, `upstream: ${e.message}`); });
        conn.reqs.set(rid, req);
        req.end(body);
    } catch (e) {
        end(502, e.message);
    }
}

/** Anthropic's own hosts are never dialled from the PC: its CONNECT for them is relayed here and this server opens the socket. */
const RELAY_HOSTS = /(^|\.)(anthropic\.com|claude\.ai|claude\.com|statsig\.com|statsigapi\.net|sentry\.io|datadoghq\.com)$/i;
function relay(conn, m) {
    const rid = m.rid;
    const [host, port] = String(m.host || '').split(':');
    if (!RELAY_HOSTS.test(host || '') || port !== '443') return frame(conn, { t: 'res', rid, status: 403 });
    const [th, tp] = (process.env.YABCCF_RUNNER_RELAY_TO || `${host}:443`).split(':'); // the override is for tests
    const sock = net.connect({ host: th, port: Number(tp), timeout: 30_000 });
    conn.reqs.set(rid, sock);
    sock.once('connect', () => { sock.setTimeout(0); frame(conn, { t: 'res', rid, status: 200, headers: {} }); });
    sock.on('data', (d) => frame(conn, { t: 'chunk', rid, d: b64(d) }));
    sock.on('close', () => { if (conn.reqs.delete(rid)) frame(conn, { t: 'end', rid }); });
    sock.on('timeout', () => sock.destroy());
    sock.on('error', () => { if (!sock.connecting) return; frame(conn, { t: 'res', rid, status: 502 }); });
}

/** One file-browser operation on the computer ("fs" frame, answered by "fsr"). */
function fsCall(conn, params) {
    return new Promise((resolve, reject) => {
        const rid = crypto.randomUUID();
        const finish = (m) => {
            clearTimeout(timer);
            conn.fs.delete(rid);
            if (m.error) reject(Object.assign(new Error(m.error), { status: m.status || 500 }));
            else resolve(m.data);
        };
        const timer = setTimeout(() => finish({ status: 504, error: 'the computer did not answer' }), 30_000);
        conn.fs.set(rid, finish);
        frame(conn, { t: 'fs', rid, ...params });
    });
}

/** Append-only: a chunk is accepted only at the byte the server already holds, else the runner is told where to resume. */
function mirror(conn, m) {
    if (!TRANSCRIPT.test(m.rel || '') || m.rel.split('/').includes('..')) return;
    const file = path.join(claudeHome(), 'projects', m.rel);
    const size = fs.existsSync(file) ? fs.statSync(file).size : 0;
    if (m.off !== size && !m.reset) return frame(conn, { t: 'tr-at', rel: m.rel, size });
    const data = Buffer.from(m.d || '', 'base64');
    if (!data.length && !m.reset) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const fd = fs.openSync(file, m.reset || !size ? 'w+' : 'r+');
    try { fs.writeSync(fd, data, 0, data.length, m.reset ? 0 : size); } finally { fs.closeSync(fd); }
    bus.emit('transcript', { runner: conn.id, rel: m.rel, file });
}

function onMessage(conn, raw) {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (m.t === 'hello') { conn.info = { name: m.name, os: m.os, arch: m.arch, version: m.version, claude: m.claude || null, home: m.home, sep: m.sep, control: !!m.control }; bus.emit('online', conn.id); return; }
    if (m.t === 'cu-esc') return void bus.emit('esc', conn.id);
    if (m.t === 'req') return void forward(conn, m);
    if (m.t === 'fsr') { conn.fs.get(m.rid)?.(m); return; }
    if (m.t === 'cn') return void relay(conn, m);
    if (m.t === 'cd') return void conn.reqs.get(m.rid)?.write?.(Buffer.from(m.d || '', 'base64'));
    if (m.t === 'cx') { conn.reqs.get(m.rid)?.end?.(); return; }
    if (m.t === 'abort') { conn.reqs.get(m.rid)?.destroy(); conn.reqs.delete(m.rid); return; }
    if (m.t === 'tr') return void mirror(conn, m);
    const proc = conn.procs.get(m.id);
    if (!proc) return;
    if (m.t === 'out') proc.stdout.write(Buffer.from(m.d, 'base64'));
    else if (m.t === 'err') proc.stderr = (proc.stderr + Buffer.from(m.d, 'base64').toString()).slice(-4000);
    else if (m.t === 'exit') proc.finish(m.code ?? null, m.sig || null, m.err);
}

class RunnerProcess extends EventEmitter {
    constructor(conn, id, upstream) {
        super();
        this.id = id;
        this.conn = conn;
        this.upstream = upstream;
        this.killed = false;
        this.exitCode = null;
        this.signalCode = null;
        this.stderr = '';
        this.stdout = new PassThrough();
        this.stdin = new Writable({
            write: (chunk, _e, cb) => { frame(conn, { t: 'in', id, d: b64(chunk) }); cb(); },
            final: (cb) => { frame(conn, { t: 'inend', id }); cb(); },
        });
    }
    kill(signal = 'SIGTERM') { this.killed = true; frame(this.conn, { t: 'kill', id: this.id, sig: signal }); return true; }
    finish(code, signal, err) {
        if (this.done) return;
        this.done = true;
        this.conn.procs.delete(this.id);
        this.exitCode = code;
        this.signalCode = signal;
        if (err && this.listenerCount('error')) this.emit('error', new Error(err)); // an 'error' nobody listens for would crash the server
        else if (err) this.stderr += err;
        this.stdout.end();
        this.stdin.destroy();
        this.emit('exit', code, signal);
    }
}

/** An SDK `spawnClaudeCodeProcess` that starts the CLI on the runner's machine. */
export function spawner(conn) {
    return (opts) => {
        if (conn.ws.readyState !== 1) throw new Error(`Computer "${conn.info?.name || conn.id}" is offline`);
        const id = crypto.randomUUID();
        const proc = new RunnerProcess(conn, id, upstreamFor(opts.env));
        conn.procs.set(id, proc);
        const env = {};
        for (const [k, v] of Object.entries(opts.env || {})) if (ENV_KEEP.test(k) && v !== undefined) env[k] = String(v);
        frame(conn, { t: 'spawn', id, args: opts.args, cwd: opts.cwd, env });
        opts.signal?.addEventListener('abort', () => proc.kill('SIGTERM'), { once: true });
        return proc;
    };
}

function authorize(req) {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
    if (!m) return null;
    const h = sha(m[1]);
    return load().find((r) => r.tokenHash === h) || null;
}

const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });

/** For interceptUpgrade: true = handled. */
export function upgrade(req, socket, head) {
    if (new URL(req.url, 'http://x').pathname !== '/runner/ws') return false;
    const rec = authorize(req);
    if (!rec) { socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); return true; }
    wss.handleUpgrade(req, socket, head, (ws) => {
        const old = conns.get(rec.id);
        if (old) old.ws.close(4000, 'replaced');
        const conn = { id: rec.id, ws, info: null, procs: new Map(), reqs: new Map(), fs: new Map(), since: Date.now() };
        conns.set(rec.id, conn);
        let alive = true;
        ws.on('pong', () => { alive = true; });
        // A long upload counts too: the pong of a computer busy sending megabytes waits behind them.
        socket.on('data', () => { alive = true; });
        const beat = setInterval(() => { if (!alive) return ws.terminate(); alive = false; try { ws.ping(); } catch { ws.terminate(); } }, 20_000);
        ws.on('message', (raw) => onMessage(conn, raw.toString()));
        ws.on('close', () => {
            clearInterval(beat);
            if (conns.get(rec.id) === conn) conns.delete(rec.id);
            for (const p of [...conn.procs.values()]) p.finish(null, 'SIGHUP', 'the computer disconnected');
            for (const r of conn.reqs.values()) r.destroy();
            for (const done of [...conn.fs.values()]) done({ status: 503, error: 'the computer disconnected' });
            const all = load(); const me = all.find((r) => r.id === rec.id);
            if (me) { me.lastSeen = Date.now(); save(all); }
            bus.emit('offline', rec.id);
        });
    });
    return true;
}

// Browser MCP servers that start on the computer itself (Node.js 22+ there). Versions are pinned: npx runs them unattended.
const ENGINE_KEY = 'runner_browser';
export const BROWSERS = {
    playwright: (os) => ['@playwright/mcp@0.0.88', ...(os === 'windows' ? ['--browser', 'msedge'] : os === 'linux' ? ['--headless'] : [])],
    camoufox: () => ['camoufox-mcp-server@2.8.1'],
};
export function browserServer(engine, os) {
    const args = BROWSERS[engine]?.(os);
    if (!args) return null;
    const npx = ['npx', '-y', ...args];
    // Claude Code cannot start npx directly on Windows.
    return os === 'windows' ? { command: 'cmd', args: ['/c', ...npx] } : { command: npx[0], args: npx.slice(1) };
}

export const runnerService = {
    bus,
    list() {
        return load().map(({ tokenHash, ...r }) => ({ ...r, online: conns.has(r.id), info: conns.get(r.id)?.info || null }));
    },
    create(name) {
        const token = `yrn_${crypto.randomBytes(24).toString('hex')}`;
        const rec = { id: crypto.randomUUID().slice(0, 8), name: String(name || 'My computer').slice(0, 60), tokenHash: sha(token), created: Date.now(), lastSeen: null, projects: [] };
        save([...load(), rec]);
        return { id: rec.id, name: rec.name, token };
    },
    remove(id) {
        conns.get(id)?.ws.close(4001, 'removed');
        save(load().filter((r) => r.id !== id));
    },
    bind(id, dir) {
        const all = load(); const r = all.find((x) => x.id === id);
        if (!r) return null;
        if (!r.projects.some((p) => normPath(p) === normPath(dir))) r.projects.push(String(dir));
        save(all);
        return r.projects;
    },
    unbind(id, dir) {
        const all = load(); const r = all.find((x) => x.id === id);
        if (!r) return null;
        r.projects = r.projects.filter((p) => normPath(p) !== normPath(dir));
        save(all);
        return r.projects;
    },
    /** Remote control is off until the user allows it for that computer. */
    setControl(id, on) {
        const all = load(); const r = all.find((x) => x.id === id);
        if (!r) return false;
        r.control = !!on;
        save(all);
        return true;
    },
    /** One remote-control step on the computer, answered like a file operation. */
    control(id, act) {
        const conn = conns.get(id);
        if (!conn) return Promise.reject(new Error('the computer is offline'));
        return fsCall(conn, { t: 'cu', act });
    },
    browser() { return appConfigDb.get(ENGINE_KEY) || ''; },
    setBrowser(engine) {
        if (engine && !BROWSERS[engine]) return false;
        appConfigDb.set(ENGINE_KEY, engine || '');
        return true;
    },
    /** The runner that owns this project directory (a bound directory or anything below it), or null. */
    forCwd(cwd) {
        const c = normPath(cwd);
        if (!c) return null;
        const r = load().find((x) => x.projects.some((p) => { const n = normPath(p); return c === n || c.startsWith(`${n}/`); }));
        return r || null;
    },
    /** Points a Claude query at the runner that owns `cwd`. Returns the runner record, or null when `cwd` is a server path. */
    attach(sdkOptions, cwd) {
        const rec = this.forCwd(cwd);
        if (!rec) return null;
        const conn = conns.get(rec.id);
        if (!conn) throw new Error(`Computer "${rec.name}" is offline. Start the YABCCF runner on it and try again.`);
        sdkOptions.spawnClaudeCodeProcess = spawner(conn);
        // Servers configured on this server cannot start on another machine (the PC's own .claude/.mcp.json is read
        // there); those living in this process (sdk) still answer, and the chosen browser starts on the PC.
        const servers = Object.entries(sdkOptions.mcpServers || {}).filter(([, server]) => server.type === 'sdk');
        const browser = browserServer(this.browser(), conn.info?.os);
        if (browser) servers.push(['browser', browser]);
        sdkOptions.mcpServers = servers.length ? Object.fromEntries(servers) : undefined;
        return rec;
    },
    verify(token) { const h = sha(token); return load().some((r) => r.tokenHash === h); },
    isRemote(root) { return !!(root && this.forCwd(root)); },
    /** null when `root` is not on one of the user's computers; else the answer of that computer for op tree|read|write. */
    fs(root, params) {
        const rec = root ? this.forCwd(root) : null;
        if (!rec) return null;
        const conn = conns.get(rec.id);
        if (!conn) return Promise.reject(Object.assign(new Error(`Computer "${rec.name}" is offline.`), { status: 503 }));
        return fsCall(conn, { root, ...params });
    },
    _conns: conns,
};
