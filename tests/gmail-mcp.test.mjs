// The Gmail MCP server (mcp/gmail.mjs) over stdio against a fake Google.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const SERVER = fileURLToPath(new URL('../mcp/gmail.mjs', import.meta.url));
const b64 = (bytes) => Buffer.from(bytes).toString('base64url');
const CP1251 = Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]); // "Привет"
const MESSAGE = {
    id: 'm1', threadId: 't1', labelIds: ['INBOX', 'UNREAD'], snippet: 'hi',
    payload: {
        headers: [{ name: 'From', value: '=?UTF-8?B?0JDQvdGP?= <anna@example.com>' }, { name: 'Subject', value: 'Plan' }, { name: 'Message-ID', value: '<x@mail>' }],
        parts: [
            { mimeType: 'text/html', headers: [{ name: 'Content-Type', value: 'text/html; charset="windows-1251"' }], body: { data: b64(Buffer.concat([Buffer.from('<style>a{}</style><p>'), CP1251, Buffer.from(' &amp; <a href="https://example.com/x">link</a></p>')])) } },
            { mimeType: 'application/x-sh', filename: '../../.evil.sh', body: { attachmentId: 'att1', size: 2 } },
        ],
    },
};

test('Gmail MCP: sign in, search, read, save, send, modify', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'gmail-mcp-'));
    const seen = [];
    const google = http.createServer((req, res) => {
        let body = '';
        req.on('data', (d) => { body += d; });
        req.on('end', () => {
            const url = new URL(req.url, 'http://x');
            seen.push({ method: req.method, path: url.pathname, body, auth: req.headers.authorization });
            const answer = url.pathname === '/token' ? { access_token: 'at', refresh_token: 'rt', expires_in: 3600 }
                : url.pathname === '/profile' ? { emailAddress: 'me@example.com' }
                    : url.pathname === '/messages' ? { messages: [{ id: 'm1' }] }
                        : url.pathname === '/messages/m1' ? MESSAGE
                            : url.pathname === '/messages/m1/attachments/att1' ? { data: b64('ok') }
                                : url.pathname === '/messages/send' ? { id: 's1' }
                                    : url.pathname === '/drafts' ? { id: 'd1' } : null;
            if (url.pathname === '/messages/batchModify') return res.writeHead(204).end();
            res.writeHead(answer ? 200 : 404, { 'content-type': 'application/json' });
            res.end(JSON.stringify(answer || { error: { message: 'no such thing' } }));
        });
    });
    await new Promise((r) => google.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${google.address().port}`;
    await writeFile(path.join(dir, 'client.json'), JSON.stringify({ installed: { client_id: 'cid', client_secret: 'sec' } }));
    const children = [];
    const start = () => {
        const child = spawn(process.execPath, [SERVER], { cwd: dir, env: { ...process.env, YABCCF_GMAIL_DIR: dir, YABCCF_GMAIL_API: base, YABCCF_GMAIL_TOKEN_URL: `${base}/token` }, stdio: ['pipe', 'pipe', 'inherit'] });
        children.push(child);
        const waiting = new Map();
        const client = { answer: 'accept', questions: [] };
        readline.createInterface({ input: child.stdout }).on('line', (line) => {
            const m = JSON.parse(line);
            if (m.method !== 'elicitation/create') return waiting.get(m.id)?.(m);
            client.questions.push(m.params.message);
            child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { action: client.answer, content: {} } })}\n`);
        });
        let next = 0;
        const rpc = (method, params) => new Promise((resolve) => { next += 1; waiting.set(next, resolve); child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: next, method, params })}\n`); });
        const call = async (name, args = {}) => { const { result } = await rpc('tools/call', { name, arguments: args }); return { text: result.content[0].text, error: !!result.isError }; };
        return { rpc, call, client };
    };
    try {
        const first = start();
        assert.equal((await first.rpc('tools/list')).result.tools.length, 8);
        assert.match((await first.call('gmail_search')).text, /Not signed in/);
        const link = new URL(/https:\/\/accounts\.google\.com\S+/.exec((await first.call('gmail_login')).text)[0]);
        assert.equal(link.searchParams.get('code_challenge_method'), 'S256');
        assert.match(link.searchParams.get('scope'), /gmail\.modify$/);

        // The address comes back with the next message, possibly to a new process.
        const mail = start();
        await mail.rpc('initialize', { capabilities: { elicitation: {} } });
        assert.ok((await mail.call('gmail_login_finish', { url: 'http://127.0.0.1:53682/?code=c&state=forged' })).error);
        assert.match((await mail.call('gmail_login_finish', { url: `http://127.0.0.1:53682/?code=c&state=${link.searchParams.get('state')}` })).text, /me@example\.com/);
        assert.match(seen.find((s) => s.path === '/token').body, /code_verifier=/);

        assert.match((await mail.call('gmail_search', { query: 'is:unread' })).text, /m1 .*Аня <anna@example\.com> \| Plan \| unread/);
        const read = (await mail.call('gmail_read', { message_id: 'm1' })).text;
        assert.match(read, /Привет & link \(https:\/\/example\.com\/x\)/);
        assert.doesNotMatch(read, /a\{\}/);
        assert.ok((await mail.call('gmail_read', { message_id: '../profile' })).error);

        for (let i = 0; i < 2; i += 1) assert.match((await mail.call('gmail_attachment', { message_id: 'm1', filename: '../../.evil.sh' })).text, /Saved to/);
        assert.deepEqual((await readdir(path.join(dir, 'gmail-attachments'))).sort(), ['1-_evil.sh', '_evil.sh']);
        assert.equal(await readFile(path.join(dir, 'gmail-attachments', '_evil.sh'), 'utf8'), 'ok');

        const sent = () => JSON.parse(seen.findLast((s) => s.path === '/messages/send').body);
        const raw = () => Buffer.from(sent().raw, 'base64url').toString();
        await mail.call('gmail_send', { to: 'Боб <bob@example.com>', subject: 'Отчёт', body: 'Готово' });
        assert.match(raw(), /^To: =\?UTF-8\?B\?[^?]+\?= <bob@example\.com>\r\nSubject: =\?UTF-8\?B\?/);
        assert.equal(Buffer.from(raw().split('\r\n\r\n')[1], 'base64').toString(), 'Готово');
        await mail.call('gmail_send', { reply_to_id: 'm1', body: 'yes' });
        assert.equal(sent().threadId, 't1');
        assert.match(raw(), /To: anna@example\.com\r\nSubject: Re: Plan\r\nIn-Reply-To: <x@mail>/);
        mail.client.answer = 'decline';
        let before = seen.length;
        assert.match((await mail.call('gmail_send', { to: 'a@b.c', bcc: 'hidden@x.y', body: 'b' })).text, /did not confirm/);
        assert.match(mail.client.questions.at(-1), /To: a@b\.c\nBcc: hidden@x\.y/);
        assert.equal(seen.filter((s) => s.path === '/messages/send').length, 2, 'declined mail is not sent');
        const mute = start(); // a client that cannot ask
        await mute.rpc('initialize', { capabilities: {} });
        assert.match((await mute.call('gmail_send', { to: 'a@b.c', body: 'b' })).text, /Not sent.*draft d1/);
        assert.equal(seen.filter((s) => s.path === '/messages/send').length, 2);

        before = seen.length;
        assert.ok((await mail.call('gmail_send', { to: 'a@b.c', subject: 'x\r\nBcc: evil@x.y', body: 'b' })).error);
        assert.ok((await mail.call('gmail_send', { to: 'not an address', body: 'b' })).error);
        assert.equal(seen.length, before, 'nothing is sent when a header is refused');

        assert.match((await mail.call('gmail_modify', { message_ids: ['m1'], action: 'archive' })).text, /archive: 1/);
        assert.deepEqual(JSON.parse(seen.at(-1).body), { ids: ['m1'], addLabelIds: [], removeLabelIds: ['INBOX'] });
    }
    finally {
        for (const child of children) child.kill();
        google.close();
        await rm(dir, { recursive: true, force: true });
    }
});
