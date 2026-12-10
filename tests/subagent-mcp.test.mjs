// The subagent MCP server: a background run returns at once, and subagent_result collects its answer later.
//   node --test tests/subagent-mcp.test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import readline from 'node:readline';
import test from 'node:test';

// The subagent MCP server is not part of this repository: set SUBAGENT_MCP_SERVER=<path to server.mjs> to run this test.
const SERVER = process.env.SUBAGENT_MCP_SERVER;

function startFakeAgentApi() {
    const server = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => setTimeout(() => {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ messages: ['answer from the subagent'] }));
        }, 1500));
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

test('a background run returns its id at once and subagent_result collects the answer', { skip: !SERVER && 'SUBAGENT_MCP_SERVER is not set' }, async () => {
    const api = await startFakeAgentApi();
    const child = spawn(process.execPath, [SERVER], {
        env: { ...process.env, CLOUDCLI_URL: `http://127.0.0.1:${api.address().port}`, CLOUDCLI_AGENT_KEY: 'test-key' },
        stdio: ['pipe', 'pipe', 'inherit'],
    });
    const replies = new Map();
    const waiters = new Map();
    readline.createInterface({ input: child.stdout }).on('line', (line) => {
        const msg = JSON.parse(line);
        replies.set(msg.id, msg);
        waiters.get(msg.id)?.(msg);
    });
    const call = (id, name, args) => new Promise((resolve) => {
        waiters.set(id, resolve);
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }) + '\n');
    });
    try {
        const started = Date.now();
        const run = await call(1, 'run_subagent', { provider: 'codex', message: 'hi', background: true });
        assert.ok(Date.now() - started < 1000, 'background start must not wait for the answer');
        const runId = /run (\d+)\./.exec(run.result.content[0].text)[1];

        const early = await call(2, 'subagent_result', { id: runId, seconds: 0 });
        assert.equal(early.result.content[0].text, 'still running');

        const done = await call(3, 'subagent_result', { id: runId, seconds: 30 });
        assert.equal(done.result.content[0].text, 'answer from the subagent');
        assert.equal(done.result.isError, false);

        const gone = await call(4, 'subagent_result', { id: runId, seconds: 0 });
        assert.equal(gone.result.isError, true);

        const blocking = await call(5, 'run_subagent', { provider: 'codex', message: 'hi' });
        assert.equal(blocking.result.content[0].text, 'answer from the subagent');
    }
    finally {
        child.kill();
        api.close();
    }
});
