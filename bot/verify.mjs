// Daily authenticity check of the provider pool. Every provider record is asked 5 "write hundreds of random integers" prompts, each in a fresh context
// (one request each); the answers are compared with the library of the model it claims to be (fingerprint.mjs). 90+ stays; under 80 goes to
// quarantine; 80-90 gets 5 more prompts and the verdict is taken on all 10 (90+ stays, otherwise quarantine). Quarantine only renames the record
// (reversible, "↩️ Вернуть" in the owner's message), nothing is deleted. Records the library has no model for are skipped, and a provider that
// cannot be reached is reported, not judged.
import { challenges, numbersOf, referenceId, similarity as defaultSimilarity, closest as defaultClosest } from './fingerprint.mjs';

const DAY = 24 * 3600_000;
const PASS = 90, FAIL = 80, ROUND = 5;

export function createVerifier({ api, store, notify, ownerId, button, esc, now = Date.now, log = {}, similarity = defaultSimilarity, closest = defaultClosest, random = Math.random, retryPauseMs = 1500, perHost = 3, everyMs = DAY, retryMs = 30 * 60_000 }) {
    let running = null;
    const exemptKey = (record) => `verify:exempt:${record.provider}.${record.recordId}`;

    const skipReason = (record) => {
        if (!record.usable) return 'no key';
        if (/^(byok-|quarantine:)/.test(record.modelId) || /:ABK(#\d+)?$/i.test(record.modelId)) return 'private';
        if (store.kv.get(exemptKey(record)) || (record.host && store.kv.get(`verify:exempt-host:${record.host}`))) return 'exempt'; // by record ("↩️ Вернуть") or by the whole provider host (kv, set by hand)
        return referenceId(record.modelId) || referenceId(record.name) ? null : 'no reference';
    };

    const ask = async (record, challenge) => {
        const reply = await api('POST', `/records/${record.provider}/${record.recordId}/ask`, { system: challenge.system, prompt: challenge.prompt }).catch(() => null);
        // an empty or number-free answer (a provider that cut the reply, a router that fell over) says nothing about the model: it counts as no answer
        return reply?.ok && numbersOf(reply.text).length >= 10 ? reply.text : null;
    };

    /** One round: `ROUND` different challenges, one request each, all at once. Returns the answers that came back. */
    const round = async (record, pool) => {
        const picked = pool.splice(0, ROUND);
        // the 5 prompts go out together, each in its own request (a fresh context)
        const replies = await Promise.all(picked.map(async (challenge) => ({ challenge, text: await ask(record, challenge) })));
        // A provider with a rate limit or a small queue answers few of five at once: the missing ones are asked again again, one by one.
        if (replies.filter((reply) => reply.text !== null).length < ROUND - 2) {
            for (const reply of replies) {
                if (reply.text !== null) continue;
                await new Promise((resolve) => setTimeout(resolve, retryPauseMs));
                reply.text = await ask(record, reply.challenge);
            }
        }
        const answers = replies.filter((reply) => reply.text !== null).map((reply) => ({ text: reply.text, expected: reply.challenge.expected }));
        return { answers, failed: picked.length - answers.length };
    };

    /** -> { status: 'ok' | 'fail' | 'unreachable', score, rounds, closest } */
    async function check(record) {
        const id = referenceId(record.modelId) || referenceId(record.name);
        const pool = [...challenges()].sort(() => random() - 0.5);
        let { answers, failed } = await round(record, pool);
        if (failed > ROUND - 3) return { status: 'unreachable', rounds: 1 };
        const judge = () => similarity(id, answers.map((a) => a.text), answers.map((a) => a.expected));
        let score = judge(), rounds = 1;
        if (score < PASS && score >= FAIL) {
            const more = await round(record, pool);
            answers = [...answers, ...more.answers];
            score = judge();
            rounds = 2;
        }
        const status = score >= PASS ? 'ok' : 'fail';
        return { status, score, rounds, closest: status === 'fail' ? closest(answers.map((a) => a.text), answers.map((a) => a.expected)) : null };
    }

    const keyOf = (record) => `${record.provider}.${record.recordId}`;
    const waiting = () => { try { return JSON.parse(store.kv.get('verify:waiting') ?? '[]'); } catch { return []; } };

    /** `only`: the keys of records that did not answer last time; they are tried again and judged as soon as they answer. */
    async function run({ act = store.kv.get('verify:act') !== '0', onResult, only } = {}) {
        const { records: all } = await api('GET', '/records');
        const records = only ? all.filter((record) => only.includes(keyOf(record))) : all;
        const stillWaiting = [];
        const tally = { ok: 0, fail: 0, unreachable: 0, skipped: 0 };
        const lines = [];
        const hosts = new Map(); // up to `perHost` records at a time per provider host, different hosts in parallel
        for (const record of records) {
            if (skipReason(record)) { tally.skipped += 1; continue; }
            hosts.set(record.host, [...(hosts.get(record.host) ?? []), record]);
        }
        await Promise.all([...hosts.values()].flatMap((list) => Array.from({ length: Math.min(perHost, list.length) }, async () => {
            for (let record; (record = list.shift());) {
                let result;
                try { result = await check(record); }
                catch (error) { log.error?.(`verify ${record.modelId}: ${error.message}`); result = { status: 'unreachable' }; }
                tally[result.status] += 1;
                if (result.status === 'unreachable') stillWaiting.push(keyOf(record));
                if (result.status === 'fail') {
                    if (act) await api('PATCH', `/records/${record.provider}/${record.recordId}`, { quarantine: true });
                    lines.push(`❌ <code>${esc(record.modelId)}</code> (${esc(record.host)}): ${result.score}%, ${result.rounds === 2 ? '10' : '5'} промптов, похоже на ${esc(result.closest)}`);
                    if (act && ownerId()) await notify(ownerId(), `🧪 Провайдер не прошёл проверку и убран в карантин: <code>${esc(record.modelId)}</code> (${esc(record.host)}), совпадение ${result.score}%, больше всего похоже на ${esc(result.closest)}.`, [[button('↩️ Вернуть и не проверять', `vfy:back:${record.provider}.${record.recordId}`)]]);
                }
                else if (result.status === 'unreachable') lines.push(`⚠️ <code>${esc(record.modelId)}</code> (${esc(record.host)}): не ответил, не оценивался`);
                onResult?.(record, result);
            }
        })));
        store.kv.set('verify:waiting', JSON.stringify(stillWaiting));
        if (only) {
            store.kv.set('verify:retry:at', now());
            if (tally.ok + tally.fail === 0) return { tally, summary: '' }; // nobody woke up: nothing to report
        }
        else store.kv.set('verify:at', now());
        const summary = `Проверка провайдеров${act ? '' : ' (пробный прогон, ничего не убрано)'}: прошли ${tally.ok}, не прошли ${tally.fail}, не ответили ${tally.unreachable}, пропущено ${tally.skipped} (нет эталона, свой ключ или уже в карантине).${lines.length ? `\n${lines.join('\n')}` : ''}`;
        if (ownerId()) await notify(ownerId(), summary);
        return { tally, summary };
    }

    /** Called by the bot's tick: starts the daily run in the background (a run takes long; the tick must not wait for it). */
    function tick() {
        if (running) return;
        const failed = (error) => log.error?.(`verify: ${error.message}`);
        if (now() - Number(store.kv.get('verify:at') ?? 0) >= everyMs) {
            store.kv.set('verify:at', now());
            running = run().catch(failed).finally(() => { running = null; });
        }
        else if (waiting().length && now() - Number(store.kv.get('verify:retry:at') ?? 0) >= retryMs) {
            store.kv.set('verify:retry:at', now());
            running = run({ only: waiting() }).catch(failed).finally(() => { running = null; });
        }
    }

    /** vfy:back:<provider>.<recordId>: the owner puts a record back and it is never checked again. */
    async function back(query, target) {
        const [provider, recordId] = String(target).split('.');
        await api('PATCH', `/records/${provider}/${recordId}`, { quarantine: false });
        store.kv.set(exemptKey({ provider, recordId }), '1');
        return notify(query.from.id, 'Провайдер возвращён и больше не проверяется.');
    }

    const hasReference = (record) => Boolean(referenceId(record.modelId) || referenceId(record.name));
    return { run, check, tick, back, skipReason, hasReference, busy: () => Boolean(running) };
}
