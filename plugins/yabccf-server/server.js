import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const read = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };
const home = os.homedir();

function titles() {
    const out = new Map();
    try {
        const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
        const db = new DatabaseSync(path.join(home, '.cloudcli', 'auth.db'), { readOnly: true, timeout: 3000 }); // the server may be writing
        for (const r of db.prepare('SELECT provider_session_id AS id, custom_name AS name FROM sessions').all()) out.set(r.id, r.name);
        db.close();
    } catch { /* no titles, the folder is shown */ }
    return out;
}

function processes() {
    const all = new Map();
    for (const pid of fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d))) {
        const status = read(`/proc/${pid}/status`);
        const rss = Number(/VmRSS:\s+(\d+)/.exec(status)?.[1] || 0);
        if (rss) all.set(Number(pid), { pid: Number(pid), parent: Number(/PPid:\s+(\d+)/.exec(status)?.[1]), rss: rss * 1024, args: read(`/proc/${pid}/cmdline`).split('\0') });
    }
    return all;
}

// A chat is a claude CLI driven by the server (stream-json) with everything it started (MCP servers, shells).
export const isChat = (args) => /(^|\/)claude(\.exe)?$/.test(args[0] || '') && args.includes('--output-format');

function chats() {
    const all = processes();
    const names = titles();
    const total = (pid) => all.get(pid).rss + [...all.values()].filter((p) => p.parent === pid).reduce((sum, p) => sum + total(p.pid), 0);
    return [...all.values()].filter((p) => isChat(p.args)).map((p) => {
        const id = p.args.find((a) => a.startsWith('--resume='))?.slice('--resume='.length);
        let cwd = '';
        try { cwd = fs.readlinkSync(`/proc/${p.pid}/cwd`); } catch { /* gone or not ours */ }
        return { pid: p.pid, title: names.get(id) || 'новый чат', cwd, rss: total(p.pid) };
    }).sort((a, b) => b.rss - a.rss);
}

function stats() {
    const info = read('/proc/meminfo');
    const kb = (key) => Number(new RegExp(`${key}:\\s+(\\d+)`).exec(info)?.[1] || 0) * 1024;
    const disk = fs.statfsSync(home);
    return {
        memory: { total: kb('MemTotal'), free: kb('MemAvailable') },
        swap: { total: kb('SwapTotal'), free: kb('SwapFree') },
        disk: { total: disk.blocks * disk.bsize, free: disk.bavail * disk.bsize },
        load: os.loadavg()[0], cores: os.cpus().length,
        chats: chats(),
    };
}

// Only a process listed as a chat can be stopped, so a stale or forged pid does nothing.
function stop({ pid }) {
    if (!chats().some((c) => c.pid === pid)) throw new Error('такого чата уже нет');
    process.kill(pid, 'SIGTERM');
    return stats();
}

// Serves the plugin's RPC on a loopback port; the line with the port tells YABCCF it is ready.
function serve(routes) {
    http.createServer((req, res) => {
        let body = '';
        req.on('data', (d) => { body += d; if (body.length > 1e5) req.destroy(); });
        req.on('end', () => {
            const route = routes[`${req.method} ${req.url.split('?')[0]}`];
            const send = (code, value) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
            if (!route) return send(404, { error: 'not found' });
            try { send(200, route(body ? JSON.parse(body) : {})); } catch (e) { send(400, { error: e.message }); }
        });
    }).listen(0, '127.0.0.1', function () { console.log(JSON.stringify({ ready: true, port: this.address().port })); });
}

serve({ "GET /stats": stats, "POST /stop": stop });
