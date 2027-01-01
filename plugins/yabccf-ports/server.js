import fs from 'node:fs';
import http from 'node:http';

const read = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };
const pids = () => fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d)).map(Number);

// Rows of /proc/net/tcp{,6} in the listening state: the address is hex, little-endian per 32-bit word.
export function listening(text) {
    return text.split('\n').slice(1).flatMap((line) => {
        const f = line.trim().split(/\s+/);
        if (f[3] !== '0A') return [];
        const [address, port] = f[1].split(':');
        const local = address === '0100007F' || address === '00000000000000000000000001000000' || address === '0000000000000000FFFF00000100007F';
        return [{ port: parseInt(port, 16), inode: f[9], local }];
    });
}

function owners() {
    const out = new Map();
    for (const pid of pids()) {
        let fds = [];
        try { fds = fs.readdirSync(`/proc/${pid}/fd`); } catch { continue; } // another user's process
        for (const fd of fds) {
            let link = '';
            try { link = fs.readlinkSync(`/proc/${pid}/fd/${fd}`); } catch { continue; }
            if (link.startsWith('socket:[')) out.set(link.slice(8, -1), pid);
        }
    }
    return out;
}

function ports() {
    const by = owners();
    const seen = new Map();
    for (const row of [...listening(read('/proc/net/tcp')), ...listening(read('/proc/net/tcp6'))]) {
        const known = seen.get(row.port);
        const pid = by.get(row.inode);
        const command = pid ? read(`/proc/${pid}/cmdline`).split('\0').join(' ').trim().slice(0, 160) : '';
        seen.set(row.port, { port: row.port, local: row.local && (known?.local ?? true), pid: pid ?? known?.pid ?? null, command: command || known?.command || '' });
    }
    return [...seen.values()].sort((a, b) => a.port - b.port);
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

serve({ "GET /ports": ports });
