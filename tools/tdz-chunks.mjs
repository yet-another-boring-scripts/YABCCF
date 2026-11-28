// Low-memory TDZ check: runs tdz analysis only on top-level statements that differ from a previous clean build.
// usage: node tdz-chunks.mjs prev.js next.js
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire('/opt/fnm/node-versions/v26.13.1/installation/lib/node_modules/@cloudcli-ai/cloudcli/package.json');
const { parse } = require('@babel/parser');
const traverse = require('@babel/traverse').default;
const chunks = (src) => {
  const out = []; let cur = [];
  for (const line of src.split('\n')) {
    if (/^(function |async function |const |let |var |class |export )/.test(line) && cur.length) { out.push(cur.join('\n')); cur = []; }
    cur.push(line);
  }
  out.push(cur.join('\n'));
  return out;
};
const [prevF, nextF] = process.argv.slice(2);
const prev = new Set(chunks(fs.readFileSync(prevF, 'utf8')));
const changed = chunks(fs.readFileSync(nextF, 'utf8')).filter((c) => !prev.has(c));
let hits = 0;
for (const code of changed) {
  let ast;
  try { ast = parse(code, { sourceType: 'module', errorRecovery: false }); } catch (e) { console.log(`PARSE ${e.message} in chunk: ${code.slice(0, 80)}`); hits++; continue; }
  traverse(ast, { Scopable(path) {
    for (const [name, b] of Object.entries(path.scope.bindings)) {
      if (b.kind !== 'const' && b.kind !== 'let') continue;
      for (const ref of b.referencePaths) {
        if (ref.node.start >= b.path.node.start) continue;
        if (ref.getFunctionParent()?.node !== b.path.getFunctionParent()?.node) continue;
        hits++; console.log(`TDZ ${name} in chunk: ${code.slice(0, 60).replace(/\n/g, ' ')}`);
      }
    }
  } });
}
console.log(hits ? `${hits} TDZ hits` : `TDZ clean (${changed.length} changed chunks checked)`);
