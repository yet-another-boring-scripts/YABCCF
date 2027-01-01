import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.join(os.homedir(), '.claude', 'projects');
const DAYS = 7;
const cache = new Map(); // file -> { stamp, rows }

// One row per model reply: a reply is written as several lines that repeat the same usage.
// Transcripts reach hundreds of MB, so they are read in pieces and only the numbers are kept.
function rowsOf(file) {
    const rows = new Map();
    const take = (line) => {
        if (line.indexOf('"usage"') < 0) return;
        try {
            const e = JSON.parse(line.toString('utf8'));
            const u = e.type === 'assistant' && e.message?.usage;
            if (u) rows.set(e.message.id || e.uuid, { day: String(e.timestamp).slice(0, 10), fresh: (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0), cached: u.cache_read_input_tokens || 0, out: u.output_tokens || 0 });
        } catch { /* a line still being written */ }
    };
    const fd = fs.openSync(file, 'r');
    const chunk = Buffer.alloc(1 << 20);
    let rest = Buffer.alloc(0);
    try {
        for (let n; (n = fs.readSync(fd, chunk)) > 0;) {
            const buf = rest.length ? Buffer.concat([rest, chunk.subarray(0, n)]) : chunk.subarray(0, n);
            let start = 0;
            for (let end; (end = buf.indexOf(10, start)) >= 0; start = end + 1) take(buf.subarray(start, end));
            rest = Buffer.from(buf.subarray(start));
        }
        take(rest);
    } finally {
        fs.closeSync(fd);
    }
    return [...rows.values()];
}

function files(dir) {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? files(path.join(dir, d.name)) : d.name.endsWith('.jsonl') ? [path.join(dir, d.name)] : []));
}

function titles() {
    const out = new Map();
    try {
        const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
        const db = new DatabaseSync(path.join(os.homedir(), '.cloudcli', 'auth.db'), { readOnly: true, timeout: 3000 }); // the server may be writing
        for (const r of db.prepare('SELECT provider_session_id AS id, custom_name AS name FROM sessions').all()) out.set(r.id, r.name);
        db.close();
    } catch { /* ids are shown instead */ }
    return out;
}

function report() {
    const since = Date.now() - DAYS * 86400_000;
    const first = new Date(since).toISOString().slice(0, 10);
    const names = titles();
    const days = {};
    const chats = new Map();
    for (const file of fs.existsSync(ROOT) ? files(ROOT) : []) {
        const s = fs.statSync(file);
        if (s.mtimeMs < since) continue;
        const stamp = `${s.mtimeMs}:${s.size}`;
        if (cache.get(file)?.stamp !== stamp) cache.set(file, { stamp, rows: rowsOf(file) });
        // A subagent's file lies under its chat's folder and counts for that chat.
        const parts = path.relative(ROOT, file).split(path.sep);
        const id = parts.length > 2 ? parts[1] : parts[1].replace('.jsonl', '');
        for (const r of cache.get(file).rows.filter((row) => row.day >= first)) {
            const day = (days[r.day] ||= { day: r.day, replies: 0, fresh: 0, cached: 0, out: 0 });
            const chat = chats.get(id) || chats.set(id, { title: names.get(id) || id.slice(0, 8), replies: 0, fresh: 0, cached: 0, out: 0 }).get(id);
            for (const sum of [day, chat]) { sum.replies += 1; sum.fresh += r.fresh; sum.cached += r.cached; sum.out += r.out; }
        }
    }
    // What a reply costs against a subscription is unknown; API prices weigh cache reads at a tenth and output at five.
    const weight = (c) => c.fresh + c.cached / 10 + c.out * 5;
    return { days: Object.values(days).sort((a, b) => b.day.localeCompare(a.day)), chats: [...chats.values()].sort((a, b) => weight(b) - weight(a)).slice(0, 10) };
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

serve({ "GET /report": report });
