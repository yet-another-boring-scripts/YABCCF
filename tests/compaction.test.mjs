// Chat compaction helpers: model choice, context size, transcript text, chunking, and the injected summary.
//   node --test tests/compaction.test.mjs            (CLOUDCLI_APP=<path to @cloudcli-ai/cloudcli> if not the global install)
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { APP } from './helpers/app.mjs';
const here = path.dirname(fileURLToPath(import.meta.url));
// The service imports the Claude SDK, which lives in the app's node_modules: run a copy next to a link to them.
const dir = await mkdtemp(path.join(os.tmpdir(), 'compaction-'));
await copyFile(path.join(here, '..', 'overlay', 'dist-server', 'server', 'modules', 'providers', 'services', 'compaction.service.js'), path.join(dir, 'compaction.service.js'));
await symlink(path.join(APP, 'node_modules'), path.join(dir, 'node_modules'));
const svc = await import(path.join(dir, 'compaction.service.js'));
test.after(() => rm(dir, { recursive: true, force: true }));

test('auto and unknown choices use the lightest Claude 5 model', () => {
    assert.equal(svc.resolveCompactionModel('auto'), 'claude-haiku-5-5');
    assert.equal(svc.resolveCompactionModel(undefined), 'claude-haiku-5-5');
    assert.equal(svc.resolveCompactionModel('gpt-9'), 'claude-haiku-5-5');
    assert.equal(svc.resolveCompactionModel('claude-opus-5-5'), 'claude-opus-5-5');
});

test('a custom record of the server can write the summary: its endpoint and key, asked as /v1/messages', async () => {
    await writeFile(path.join(dir, 'provider-models.service.js'), `export const providerModelsService = {
        getCustomModelRuntimeEnv: (p, id) => (p === 'codex' && id === 'nemo' ? { OPENAI_BASE_URL: 'https://gw.example/v1', OPENAI_API_KEY: 'k1' } : null),
        getUpstreamModelId: (p, id) => id + ':up',
    };`);
    assert.equal(await svc.customCompactionTarget('claude-haiku-5-5'), null, 'built-in models are not custom');
    assert.equal(await svc.customCompactionTarget('no-such-model'), null);
    assert.deepEqual(await svc.customCompactionTarget('nemo'), { model: 'nemo:up', env: { ANTHROPIC_BASE_URL: 'https://gw.example', ANTHROPIC_API_KEY: 'k1', ANTHROPIC_AUTH_TOKEN: null } });
});

test('context size is the usage of the last assistant request, skipping a cut first line', () => {
    const jsonl = [
        'ended in the middle of a json line"usage":{"input_tokens":1}',
        JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 5 } } }),
        JSON.stringify({ type: 'user', message: { content: 'hi' } }),
        JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 3, cache_read_input_tokens: 400, cache_creation_input_tokens: 7 } } }),
        JSON.stringify({ type: 'user', message: { content: 'next' } }),
    ].join('\n');
    assert.equal(svc.contextTokensFromTranscript(jsonl), 410);
    assert.equal(svc.contextTokensFromTranscript('{"type":"user"}'), 0);
});

test('transcript text keeps the words of both sides and cuts long tool output', () => {
    const jsonl = [
        JSON.stringify({ type: 'summary', summary: 'not a message' }),
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'fix the login' } }),
        JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [
            { type: 'text', text: 'Looking at auth.js' },
            { type: 'tool_use', name: 'Read', input: { file_path: 'auth.js' } },
        ] } }),
        JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'x'.repeat(2000) }] } }),
    ].join('\n');
    const text = svc.transcriptToText(jsonl);
    assert.match(text, /^user: fix the login$/m);
    assert.match(text, /^assistant: Looking at auth\.js$/m);
    assert.match(text, /^assistant used Read: \{"file_path":"auth\.js"\}$/m);
    assert.ok(text.includes(`tool result: ${'x'.repeat(500)}\n`) || text.endsWith(`tool result: ${'x'.repeat(500)}`));
    assert.ok(!text.includes('not a message'));
});

test('long text is split into chunks that cover it all', () => {
    assert.deepEqual(svc.splitChunks('abcdefghijklmnopqrstuvwxy', 10), ['abcdefghij', 'klmnopqrst', 'uvwxy']);
    assert.equal(svc.splitChunks('', 10).length, 0);
});

test('the summary goes in front of the new message, with the project map after it', () => {
    const out = svc.withCompactedContext('1. fix login (open)', 'claude-haiku-5-5', 'continue please', '[PROJECT MAP]\nsrc/');
    assert.ok(out.includes('<summary>\n1. fix login (open)\n</summary>\n\n[PROJECT MAP]\nsrc/\n\ncontinue please'));
    assert.ok(out.endsWith('continue please'));
    assert.ok(out.includes('claude-haiku-5-5'));
    assert.ok(!svc.withCompactedContext('s', 'm', 'p').includes('PROJECT MAP'));
});

test('pinned facts keep the changed and read files, errors and the first and latest user requests', () => {
    const user = (text) => JSON.stringify({ type: 'user', message: { role: 'user', content: text } });
    const use = (name, input) => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name, input }] } });
    const lines = [
        user('<command-name>/clear</command-name>'),
        user('first task: fix login'),
        use('Read', { file_path: 'src/auth.js' }),
        use('Edit', { file_path: 'src/auth.js' }),
        JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', is_error: true, content: 'Error: token expired\nat line 3' }] } }),
    ];
    for (let i = 1; i <= 25; i++) lines.push(user(`request ${i}`));
    const facts = svc.pinnedFactsFromTranscript(lines.join('\n'), '/work/app');
    assert.match(facts, /^- Workspace: \/work\/app$/m);
    assert.match(facts, /^- Changed files \(1\): src\/auth\.js$/m);
    assert.match(facts, /^- Key files read: src\/auth\.js$/m);
    assert.match(facts, /^  \* Error: token expired$/m);
    assert.match(facts, /^  \* "first task: fix login"$/m);
    assert.match(facts, /^  \* "request 25"$/m);
    assert.ok(!facts.includes('request 1"'));
    assert.ok(!facts.includes('<command-name>'));
});

test('the project map lists two levels and skips dependencies and hidden folders', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pmap-'));
    try {
        await mkdir(path.join(root, 'src', 'deep', 'deeper'), { recursive: true });
        await mkdir(path.join(root, 'node_modules', 'pkg'), { recursive: true });
        await mkdir(path.join(root, '.git'));
        await writeFile(path.join(root, 'src', 'a.js'), '');
        await writeFile(path.join(root, 'src', 'deep', 'b.js'), '');
        await writeFile(path.join(root, 'src', 'deep', 'deeper', 'c.js'), '');
        const map = svc.projectMap(root);
        assert.match(map, /^src\/$/m);
        assert.match(map, /^  a\.js$/m);
        assert.match(map, /^  deep\/$/m);
        assert.ok(!map.includes('b.js'));
        assert.ok(!map.includes('node_modules'));
        assert.ok(!map.includes('.git'));
        assert.ok(!map.includes('c.js'));
        assert.equal(svc.projectMap(path.join(root, 'missing')), '');
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});
