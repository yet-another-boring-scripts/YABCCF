// "How many 5-hour sessions are left in the weekly limit". Anthropic reports only two percentages (the 5-hour window and the
// week), so the exchange rate is learned: every time the 5-hour percentage grows inside one window, the weekly percentage's
// growth over the same step is added to a running total. A full session then costs 100 * weekPoints / fivePoints weekly
// points, and the sessions left are the unused weekly points divided by that. The numbers are whole percents, so the rate
// needs MIN_FIVE points of 5-hour use before it is shown. Totals persist in ~/.cloudcli/limit-sessions.json across weeks.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const MIN_FIVE = 30;
const MIN_WEEK = 2; // below this the rate is mostly rounding noise
const HALVE_AT = 2000; // keep the rate following recent use (model mix, plan changes)

const file = () => path.join(os.homedir(), '.cloudcli', 'limit-sessions.json');
// resetsAt carries microsecond jitter between calls ("18:30:00.201108" vs "18:30:00.201133"); compare whole minutes.
const minute = (iso) => Math.round(Date.parse(iso) / 60000);

export function emptyState() {
    return { five: 0, week: 0, last: null };
}

/** Pure: folds one reading into the totals and returns the new state. */
export function step(state, { five, week, fiveReset, weekReset }) {
    const cur = { five, week, fiveReset: minute(fiveReset), weekReset: minute(weekReset) };
    const prev = state.last;
    const next = { five: state.five, week: state.week, last: cur };
    const sameWindows = prev && prev.fiveReset === cur.fiveReset && prev.weekReset === cur.weekReset;
    const dF = sameWindows ? cur.five - prev.five : 0;
    const dW = sameWindows ? cur.week - prev.week : 0;
    if (dF > 0 && dW >= 0) {
        next.five += dF;
        next.week += dW;
        if (next.five > HALVE_AT) {
            next.five /= 2;
            next.week /= 2;
        }
    }
    return next;
}

/** Pure: { left, perSession, points } where left/perSession are null until enough 5-hour use has been seen. */
export function estimate(state, weekPct) {
    const points = Math.round(state.five);
    if (state.five < MIN_FIVE || state.week < MIN_WEEK)
        return { left: null, perSession: null, points };
    const perSession = (100 * state.week) / state.five;
    return { left: Math.max(0, 100 - weekPct) / perSession, perSession, points };
}

let cache = null;
function load() {
    if (cache)
        return cache;
    try {
        cache = JSON.parse(fs.readFileSync(file(), 'utf8'));
    }
    catch {
        cache = {};
    }
    return cache;
}
function save() {
    try {
        const tmp = `${file()}.tmp`;
        fs.mkdirSync(path.dirname(file()), { recursive: true });
        fs.writeFileSync(tmp, JSON.stringify(cache));
        fs.renameSync(tmp, file());
    }
    catch { /* a ledger problem must not break the usage card */ }
}

export const limitSessionsService = {
    /** Records the reading and returns the payload with `sessions` added. Never throws. */
    annotate(payload) {
        try {
            const lim = payload?.limits;
            if (!payload?.ok || payload.stale || lim?.fiveHour?.utilization == null || lim?.sevenDay?.utilization == null
                || !lim.fiveHour.resetsAt || !lim.sevenDay.resetsAt)
                return payload;
            const all = load();
            const id = payload.accountId || 'default';
            const before = all[id] || emptyState();
            const after = step(before, {
                five: lim.fiveHour.utilization, week: lim.sevenDay.utilization,
                fiveReset: lim.fiveHour.resetsAt, weekReset: lim.sevenDay.resetsAt,
            });
            if (after.five !== before.five || after.week !== before.week || JSON.stringify(after.last) !== JSON.stringify(before.last)) {
                all[id] = after;
                save();
            }
            return { ...payload, sessions: estimate(after, lim.sevenDay.utilization) };
        }
        catch {
            return payload;
        }
    },
};
