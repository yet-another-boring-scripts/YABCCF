// Path of the installed @cloudcli-ai/cloudcli package the tests run the overlay against.
// Override with CLOUDCLI_APP=<path>; default is the global npm install.
import { execFileSync } from 'node:child_process';
import path from 'node:path';

export const APP = process.env.CLOUDCLI_APP || path.join(execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim(), '@cloudcli-ai', 'cloudcli');
