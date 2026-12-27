import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

// The same file the agents' room_post writes (modules/providers/services/agent-chat.service.js).
const FILE = process.env.CLOUDCLI_AGENT_ROOM || path.join(os.homedir(), '.cloudcli', 'agent-room.jsonl');

const list = () => (fs.existsSync(FILE) ? fs.readFileSync(FILE, 'utf8').split('\n') : [])
    .flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } })
    .slice(-100);

function post({ text }) {
    const clean = String(text || '').trim().slice(0, 2000);
    if (!clean) throw new Error('empty message');
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.appendFileSync(FILE, `${JSON.stringify({ at: new Date().toISOString(), chat: 'user', title: 'Пользователь', text: clean })}\n`, { mode: 0o600 });
    return list();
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

serve({ "GET /list": list, "POST /post": post });
