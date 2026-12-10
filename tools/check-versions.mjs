// The client version lives in two files and must match (and the release tag, when given: node tools/check-versions.mjs client-v0.3.0).
import fs from 'node:fs';
const read = p => JSON.parse(fs.readFileSync(new URL(`../client/${p}`, import.meta.url), 'utf8')).version;
const versions = { 'package.json': read('package.json'), 'tauri.conf.json': read('src-tauri/tauri.conf.json') };
const tag = process.argv[2];
if (tag) versions[tag] = tag.replace(/^client-v/, '');
if (new Set(Object.values(versions)).size !== 1) { console.error('version mismatch:', versions); process.exit(1); }
console.log('client version', versions['package.json']);
