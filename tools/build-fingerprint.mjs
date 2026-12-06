// node tools/build-fingerprint.mjs <unified_reference.jsonl> -> bot/fingerprint-reference.json (the library of lm.ikale.io, reduced to what the check needs)
// "twins": models the library cannot tell apart (a held-out record of one wins as the other in at least 10% of trials); a provider claiming one passes as any of them.
import { readFileSync, writeFileSync } from 'node:fs';
import { dist, features, prepare } from '../bot/fingerprint.mjs';

const challenges = new Map(), records = {};
for (const line of readFileSync(process.argv[2], 'utf8').split('\n').filter(Boolean)) {
    const record = JSON.parse(line);
    const rows = [];
    for (const sample of record.samples) {
        if (!challenges.has(sample.challenge_id)) challenges.set(sample.challenge_id, { id: sample.challenge_id, system: sample.system_prompt, prompt: sample.prompt, expected: sample.expected_count });
        rows.push(features(sample.text, sample.expected_count).map((x) => Math.round(x * 1e4) / 1e4));
    }
    (records[record.model.id] ??= []).push(rows);
}
const ids = Object.keys(records);
const models = Object.fromEntries(ids.map((id) => [id, records[id].flat()]));

let seed = 11;
const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const confusion = {};
for (const id of ids.filter((m) => records[m].length >= 2)) {
    records[id].forEach((held, index) => {
        const reference = prepare({ challenges: [1], models: Object.fromEntries(ids.map((m) => [m, m === id ? records[m].filter((_, i) => i !== index).flat() : models[m]])) });
        for (let trial = 0; trial < 3; trial += 1) {
            const probes = [...held].sort(() => random() - 0.5).slice(0, 5);
            const winner = ids.map((m) => [m, probes.reduce((total, v) => total + dist(v, reference.models[m].centre, reference.scale) ** 2, 0)]).sort((a, b) => a[1] - b[1])[0][0];
            const row = (confusion[id] ??= { trials: 0, wins: {} });
            row.trials += 1;
            row.wins[winner] = (row.wins[winner] ?? 0) + 1;
        }
    });
}
const twins = Object.fromEntries(ids.map((id) => [id, new Set([id])]));
for (const [id, { trials, wins }] of Object.entries(confusion)) for (const [winner, count] of Object.entries(wins)) if (count / trials >= 0.1) { twins[id].add(winner); twins[winner].add(id); }

writeFileSync(new URL('../bot/fingerprint-reference.json', import.meta.url), JSON.stringify({ challenges: [...challenges.values()], models, twins: Object.fromEntries(Object.entries(twins).map(([id, set]) => [id, [...set]])) }));
console.log(challenges.size, 'challenges', ids.length, 'models');
