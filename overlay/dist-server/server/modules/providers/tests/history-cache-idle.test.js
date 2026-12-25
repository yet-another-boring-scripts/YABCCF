import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createSessionHistoryCache } from '../../../modules/providers/services/session-history-cache.service.js';

const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

test('a transcript nobody reads is dropped from memory, even an oversized one', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'history-cache-'));
    const transcriptPath = path.join(dir, 't.jsonl');
    await writeFile(transcriptPath, 'x'.repeat(100));
    let loads = 0;
    const cache = createSessionHistoryCache(10, 4, 60);
    const read = () => cache.getFullHistory({ sessionId: 's', transcriptPath, loadFull: async () => ({ n: ++loads }) });
    try {
        assert.equal((await read()).n, 1);
        assert.equal((await read()).n, 1, 'kept while it is being read');
        await wait(200);
        assert.equal((await read()).n, 2, 'parsed again after the idle drop');
    }
    finally {
        await rm(dir, { recursive: true, force: true });
    }
});
