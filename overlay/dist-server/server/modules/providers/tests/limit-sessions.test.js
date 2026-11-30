import assert from 'node:assert/strict';
import test from 'node:test';
import { emptyState, estimate, step } from '../services/limit-sessions.service.js';
const F1 = '2026-11-30T18:30:00.201108+00:00';
const W1 = '2026-12-01T12:00:00.201133+00:00';
const read = (five, week, f = F1, w = W1) => ({ five, week, fiveReset: f, weekReset: w });
test('learns the weekly cost of a full 5-hour session from the two percentages', () => {
    let s = emptyState();
    for (const [five, week] of [[10, 90], [40, 94], [70, 97], [80, 98]])
        s = step(s, read(five, week));
    // first reading is only a baseline: 5h grew 70 points, the week 8 points
    assert.equal(s.five, 70);
    assert.equal(s.week, 8);
    const e = estimate(s, 98);
    assert.ok(Math.abs(e.perSession - 100 * 8 / 70) < 1e-9);
    assert.ok(Math.abs(e.left - 2 / (800 / 70)) < 1e-9);
});
test('says nothing until 30 points of 5-hour use were seen', () => {
    let s = step(step(emptyState(), read(0, 50)), read(20, 53));
    assert.deepEqual(estimate(s, 53), { left: null, perSession: null, points: 20 });
});
test('a window rollover or a week reset adds nothing, and microsecond jitter in resetsAt does not count as one', () => {
    let s = step(emptyState(), read(60, 70));
    s = step(s, read(5, 71, '2026-11-30T23:30:00.5+00:00')); // new 5h window: baseline only
    assert.equal(s.five, 0);
    s = step(s, read(25, 74, '2026-11-30T23:30:00.9+00:00')); // same window, other microseconds
    assert.equal(s.five, 20);
    assert.equal(s.week, 3);
    s = step(s, read(30, 2, '2026-11-30T23:30:00.9+00:00', '2026-12-08T12:00:00+00:00')); // week reset
    assert.equal(s.five, 20);
});
test('no weekly room left means zero sessions, never negative', () => {
    const s = { five: 100, week: 12, last: null };
    assert.equal(estimate(s, 100).left, 0);
    assert.equal(estimate(s, 103).left, 0);
});
