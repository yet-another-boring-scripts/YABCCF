// Reports const/let references that execute before the declaration in the same function (TDZ).
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire('/opt/fnm/node-versions/v26.13.1/installation/lib/node_modules/@cloudcli-ai/cloudcli/package.json');
const { parse } = require('@babel/parser');
const traverse = require('@babel/traverse').default;
const src = fs.readFileSync(process.argv[2], 'utf8');
const ast = parse(src, { sourceType: 'module', plugins: process.argv[3] === 'jsx' ? ['jsx'] : [] });
let n = 0;
traverse(ast, {
  Scopable(path) {
    for (const [name, b] of Object.entries(path.scope.bindings)) {
      if (b.kind !== 'const' && b.kind !== 'let') continue;
      const declEnd = b.path.node.end;
      for (const ref of b.referencePaths) {
        if (ref.node.start >= declEnd) continue;
        if (ref.node.start >= b.path.node.start) continue; // inside own initializer handled by runtime anyway
        // same function? reference not inside a nested function relative to the binding scope
        const fnRef = ref.getFunctionParent(), fnDecl = b.path.getFunctionParent();
        if (fnRef !== fnDecl && fnRef?.node !== fnDecl?.node) continue;
        n++; console.log(`TDZ ${name} line ${ref.node.loc.start.line} (decl line ${b.path.node.loc.start.line})`);
      }
    }
  },
});
console.log(n ? `${n} TDZ hits` : 'TDZ clean');
