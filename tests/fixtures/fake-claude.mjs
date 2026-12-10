#!/usr/bin/env node
// Stands in for the real `claude` on the runner's computer: one model call per input line, through ANTHROPIC_BASE_URL.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import readline from 'node:readline';

if (process.argv.includes('--version')) { console.log('9.9.9 (Fake Claude Code)'); process.exit(0); }
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const connectVia = (proxy, target, say) => new Promise((resolve) => {
    const u = new URL(proxy);
    const req = http.request({ host: u.hostname, port: u.port, method: 'CONNECT', path: target });
    req.on('connect', (res, socket) => {
        if (!say) { socket.destroy(); return resolve(res.statusCode); }
        socket.once('data', (d) => { socket.destroy(); resolve(`${res.statusCode} ${d}`); });
        socket.write(say);
    });
    req.on('response', (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', (e) => resolve(e.code));
    req.end();
});

readline.createInterface({ input: process.stdin }).on('line', async (line) => {
    const m = JSON.parse(line);
    const res = await fetch(`${process.env.ANTHROPIC_BASE_URL}/v1/messages?beta=true`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.ANTHROPIC_AUTH_TOKEN}`, 'anthropic-beta': 'claude-code-20250219' },
        body: JSON.stringify({ prompt: m.text }),
    });
    const text = await res.text();
    const dir = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', process.cwd().replace(/[^a-zA-Z0-9]/g, '-'));
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 's1.jsonl'), `${JSON.stringify({ type: 'user', sessionId: 's1', cwd: process.cwd(), timestamp: new Date().toISOString(), message: { role: 'user', content: m.text } })}\n`);
    out({
        type: 'result', status: res.status, text, cwd: process.cwd(), args: process.argv.slice(2),
        baseUrl: process.env.ANTHROPIC_BASE_URL, token: process.env.ANTHROPIC_AUTH_TOKEN, apiKey: process.env.ANTHROPIC_API_KEY || null,
        foo: process.env.CLAUDE_CODE_FOO || null, leaked: process.env.SERVER_ONLY || null,
        toAnthropic: await connectVia(process.env.HTTPS_PROXY, 'api.anthropic.com:443', 'ping'),
        toElsewhere: await connectVia(process.env.HTTPS_PROXY, `127.0.0.1:${process.env.CLAUDE_CODE_PROBE_PORT}`),
    });
}).on('close', () => process.exit(0));
