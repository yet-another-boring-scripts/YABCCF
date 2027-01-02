import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { closeConnection, initializeDatabase } from '../../../modules/database/index.js';
import { computerServer, endTurn, useComputer, userSpoke } from '../../../modules/runner/computer-control.service.js';
import { runnerService } from '../../../modules/runner/runner.service.js';

test('remote control: opt-in, one chat at a time, released with the turn, taken away by ESC', async () => {
    const previous = process.env.DATABASE_PATH;
    const dir = await mkdtemp(path.join(os.tmpdir(), 'computer-control-'));
    closeConnection();
    process.env.DATABASE_PATH = path.join(dir, 'auth.db');
    await initializeDatabase();
    const { id } = runnerService.create('Desk');
    const sent = [];
    const conn = { info: { os: 'windows', control: true }, fs: new Map() };
    conn.ws = { readyState: 1, send: (raw) => {
        const m = JSON.parse(raw);
        sent.push(m);
        const data = m.act.action === 'release' ? {} : { image: 'aGk=', width: 1280, height: 720 };
        queueMicrotask(() => conn.fs.get(m.rid)?.({ data }));
    } };
    runnerService._conns.set(id, conn);
    try {
        assert.equal(computerServer('a'), null, 'off until the user allows it');
        await assert.rejects(useComputer('a', { action: 'screenshot' }), /No computer allows/);
        runnerService.setControl(id, true);
        assert.equal(computerServer('a').name, 'computer');
        computerServer('b');

        assert.equal((await useComputer('a', { action: 'screenshot' })).width, 1280);
        assert.deepEqual([sent[0].t, sent[0].act], ['cu', { action: 'screenshot' }]);
        await assert.rejects(useComputer('b', { action: 'screenshot' }), /Another chat/);
        endTurn('a');
        assert.equal(sent.at(-1).act.action, 'release', 'the banner goes with the turn');
        await useComputer('b', { computer: 'desk', action: 'screenshot' });

        runnerService.bus.emit('esc', id);
        const before = sent.length;
        await assert.rejects(useComputer('b', { action: 'screenshot' }), /pressed ESC/);
        await assert.rejects(useComputer('a', { action: 'screenshot' }), /pressed ESC/);
        assert.equal(sent.length, before, 'nothing reaches the computer');
        userSpoke('a');
        await useComputer('a', { action: 'screenshot' });

        runnerService.setControl(id, false);
        await assert.rejects(useComputer('a', { action: 'screenshot' }), /No computer allows/);
    }
    finally {
        runnerService._conns.delete(id);
        closeConnection();
        if (previous === undefined) delete process.env.DATABASE_PATH;
        else process.env.DATABASE_PATH = previous;
        await rm(dir, { recursive: true, force: true });
    }
});
