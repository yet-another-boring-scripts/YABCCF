import { createRequire } from 'node:module';
import { APP } from '../tests/helpers/app.mjs';
import fs from 'node:fs';
const require = createRequire(APP + '/package.json');
const { parse } = require('@babel/parser');
const generate = require('@babel/generator').default;
const src = fs.readFileSync(process.argv[2], 'utf8');
const ast = parse(src, { sourceType: 'module' });
fs.writeFileSync(process.argv[3], generate(ast, { compact: false, retainLines: false, comments: false }).code);
