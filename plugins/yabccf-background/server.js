import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const read = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };
const pids = () => fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d)).map(Number);

// Claude Code runs every shell command as `bash -c "source <snapshot> && … eval '<command>' < /dev/null && …"`.
export function commandOf(script) {
    const found = /\beval '([\s\S]*)' < \/dev\/null/.exec(script);
    return (found ? found[1].replaceAll(`'"'"'`, "'") : script).trim();
}

function titles() {
    const out = new Map();
    try {
        const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
        const db = new DatabaseSync(path.join(os.homedir(), '.cloudcli', 'auth.db'), { readOnly: true, timeout: 3000 }); // the server may be writing
        for (const r of db.prepare('SELECT provider_session_id AS id, custom_name AS name FROM sessions').all()) out.set(r.id, r.name);
        db.close();
    } catch { /* the chat is shown without its title */ }
    return out;
}

function processes() {
    return new Map(pids().map((pid) => {
        const stat = read(`/proc/${pid}/stat`);
        // The name in parentheses may hold spaces: the numbered fields start after its closing one.
        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        return [pid, { pid, parent: Number(fields[1]), started: Number(fields[19]) / 100, args: read(`/proc/${pid}/cmdline`).split('\0') }];
    }));
}

const isChat = (args) => /(^|\/)claude(\.exe)?$/.test(args[0] || '') && args.includes('--output-format');

function tasks() {
    const all = processes();
    const names = titles();
    const uptime = Number(read('/proc/uptime').split(' ')[0]);
    return [...all.values()].flatMap((p) => {
        const chat = all.get(p.parent);
        const script = p.args.find((a) => a.includes('shell-snapshots/'));
        if (!chat || !isChat(chat.args) || !script) return [];
        const id = chat.args.find((a) => a.startsWith('--resume='))?.slice('--resume='.length);
        return [{ pid: p.pid, chat: names.get(id) || 'новый чат', command: commandOf(script).slice(0, 600), seconds: Math.max(0, Math.round(uptime - p.started)) }];
    }).sort((a, b) => b.seconds - a.seconds);
}

// Stops the command with everything it started. Only a listed command can be stopped; the chat itself is not touched.
function stop({ pid }) {
    if (!tasks().some((t) => t.pid === pid)) throw new Error('эта задача уже закончилась');
    const all = [...processes().values()];
    const tree = (root) => [root, ...all.filter((p) => p.parent === root).flatMap((p) => tree(p.pid))];
    for (const id of tree(pid)) { try { process.kill(id, 'SIGTERM'); } catch { /* already gone */ } }
    return tasks().filter((t) => t.pid !== pid);
}

// Serves the plugin's RPC on a loopback port; the line with the port tells YABCCF it is ready.
function serve(routes) {
    http.createServer((req, res) => {
        let body = '';
        req.on('data', (d) => { body += d; if (body.length > 1e5) req.destroy(); });
        req.on('end', async () => {
            const route = routes[`${req.method} ${req.url.split('?')[0]}`];
            const send = (code, value) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
            if (!route) return send(404, { error: 'not found' });
            try { send(200, await route(body ? JSON.parse(body) : {})); } catch (e) { send(400, { error: e.message }); }
        });
    }).listen(0, '127.0.0.1', function () { console.log(JSON.stringify({ ready: true, port: this.address().port })); });
}

serve({ "GET /tasks": tasks, "POST /stop": stop });
