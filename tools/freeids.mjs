// For lines added vs stock, list module-scope identifiers they reference, with a snippet of each declaration.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import { execSync } from 'node:child_process';
const require = createRequire('/opt/fnm/node-versions/v26.13.1/installation/lib/node_modules/@cloudcli-ai/cloudcli/package.json');
const { parse } = require('@babel/parser');
const traverse = require('@babel/traverse').default;
const [stockF, workF] = process.argv.slice(2);
const diff = execSync(`diff ${stockF} ${workF} || true`, { maxBuffer: 1e8 }).toString();
const added = new Set();
for (const m of diff.matchAll(/^\d+(?:,\d+)?[ac](\d+)(?:,(\d+))?$/gm)) { const a = +m[1], b = +(m[2] || m[1]); for (let i = a; i <= b; i++) added.add(i); }
const src = fs.readFileSync(workF, 'utf8'); const lines = src.split('\n');
const ast = parse(src, { sourceType: 'module' });
const seen = new Map();
traverse(ast, { ReferencedIdentifier(p) {
  const l = p.node.loc.start.line; if (!added.has(l)) return;
  const b = p.scope.getBinding(p.node.name);
  if (!b) { seen.set(p.node.name, (seen.get(p.node.name) || 'GLOBAL')); return; }
  if (b.scope.block.type !== 'Program') return;
  const dl = b.path.node.loc.start.line;
  if (!seen.has(p.node.name)) seen.set(p.node.name, `decl ${dl}: ${lines[dl - 1].trim().slice(0, 90)}   [first use ${l}]`);
}});
for (const [k, v] of [...seen].sort()) console.log(k.padEnd(10), v);
