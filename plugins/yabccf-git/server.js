import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const git = (dir, ...args) => new Promise((resolve) => execFile('git', ['-C', dir, ...args], { timeout: 10_000, maxBuffer: 4 << 20 }, (error, out) => resolve(error ? null : out)));

function projects() {
    try {
        const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
        const db = new DatabaseSync(path.join(os.homedir(), '.cloudcli', 'auth.db'), { readOnly: true, timeout: 3000 }); // the server may be writing
        const rows = db.prepare('SELECT project_path AS dir FROM projects WHERE isArchived = 0').all();
        db.close();
        return rows.map((r) => r.dir);
    } catch { return []; }
}

// A project folder, the repositories directly inside it, and the other worktrees of each.
async function repositories(roots) {
    const isRepo = (dir) => fs.existsSync(path.join(dir, '.git'));
    const found = new Set(roots.flatMap((root) => {
        let inside = [];
        try { inside = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => path.join(root, d.name)); } catch { /* not a folder of this machine */ }
        return [root, ...inside].filter(isRepo);
    }));
    for (const dir of [...found]) {
        for (const line of (await git(dir, 'worktree', 'list', '--porcelain'))?.split('\n') ?? []) {
            if (line.startsWith('worktree ') && fs.existsSync(line.slice(9))) found.add(line.slice(9));
        }
    }
    return [...found].sort();
}

async function state(dir) {
    const status = await git(dir, 'status', '--porcelain=v2', '--branch');
    if (status === null) return { dir, error: 'git status не ответил' };
    const lines = status.split('\n').filter(Boolean);
    const branch = lines.find((l) => l.startsWith('# branch.head '))?.slice(14) ?? '';
    const changed = lines.filter((l) => !l.startsWith('#')).length;
    // Commits of the current branch that no remote has.
    const unpushed = Number(await git(dir, 'rev-list', '--count', 'HEAD', '--not', '--remotes')) || 0;
    const remote = Boolean((await git(dir, 'remote'))?.trim());
    return { dir, branch, changed, unpushed, remote };
}

async function report() {
    const repos = await repositories(projects());
    const all = [];
    for (const dir of repos) all.push(await state(dir));
    return { scanned: repos.length, dirty: all.filter((r) => r.error || r.changed || (r.remote && r.unpushed)) };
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

serve({ "GET /report": report });
