// The runner's computer gets its `claude` from this server, so it never has to reach Anthropic's download hosts.
// The server fetches the npm platform package once (the same version as its own CLI), keeps the gzipped binary on disk.
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import { resolveClaudeCodeExecutablePath } from '../../shared/claude-cli-path.js';

export const PLATFORMS = {
    'win32-x64': 'claude.exe',
    'win32-arm64': 'claude.exe',
    'linux-x64': 'claude',
    'linux-arm64': 'claude',
    'darwin-x64': 'claude',
    'darwin-arm64': 'claude',
};
const root = () => process.env.YABCCF_RUNNER_DIR || path.join(os.homedir(), '.cloudcli', 'runner');

let version;
/** The version of the CLI this server runs: the runner must speak the same protocol as the SDK. */
export function serverClaudeVersion() {
    version ||= new Promise((resolve, reject) => {
        const bin = process.env.YABCCF_RUNNER_CLAUDE_VERSION || resolveClaudeCodeExecutablePath(process.env.CLAUDE_CLI_PATH);
        if (/^\d+\.\d+\.\d+$/.test(bin)) return resolve(bin);
        execFile(bin, ['--version'], { timeout: 20_000 }, (e, out) => {
            const v = /(\d+\.\d+\.\d+)/.exec(String(out));
            if (e || !v) { version = undefined; return reject(e || new Error('cannot read the claude version')); }
            resolve(v[1]);
        });
    });
    return version;
}

const inflight = new Map();
/** Path of the gzipped binary for `platform`, downloading it first if needed. */
export async function claudeBinary(platform) {
    platform = platform.replace(/^windows-/, 'win32-'); // the runner names systems the Go way
    const name = PLATFORMS[platform];
    if (!name) throw Object.assign(new Error('unknown platform'), { status: 400 });
    const v = await serverClaudeVersion();
    const dest = path.join(root(), 'claude', v, platform, `${name}.gz`);
    if (fs.existsSync(dest)) return { file: dest, version: v };
    const key = dest;
    if (!inflight.has(key)) {
        inflight.set(key, download(platform, name, v, dest).finally(() => inflight.delete(key)));
    }
    await inflight.get(key);
    return { file: dest, version: v };
}

function download(platform, name, v, dest) {
    const url = process.env.YABCCF_RUNNER_NPM_URL
        ? `${process.env.YABCCF_RUNNER_NPM_URL}/claude-code-${platform}-${v}.tgz`
        : `https://registry.npmjs.org/@anthropic-ai/claude-code-${platform}/-/claude-code-${platform}-${v}.tgz`;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const tmp = `${dest}.part`;
    return new Promise((resolve, reject) => {
        const get = (u, hops = 0) => (u.startsWith('http:') ? import('node:http') : Promise.resolve({ default: https })).then(({ default: m }) => m.get(u, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && hops < 4) { res.resume(); return get(new URL(res.headers.location, u).href, hops + 1); }
            if (res.statusCode !== 200) { res.resume(); return reject(new Error(`npm registry answered ${res.statusCode} for ${platform}`)); }
            const tar = spawn('tar', ['-xzO', `package/${name}`], { stdio: ['pipe', 'pipe', 'inherit'] });
            tar.on('error', reject);
            res.pipe(tar.stdin);
            tar.stdin.on('error', () => {});
            pipeline(tar.stdout, zlib.createGzip({ level: 6 }), fs.createWriteStream(tmp)).then(() => {
                if (fs.statSync(tmp).size < 1024) throw new Error(`package/${name} not found in the tarball`);
                fs.renameSync(tmp, dest);
                resolve();
            }).catch((e) => { fs.rmSync(tmp, { force: true }); reject(e); });
        }).on('error', reject), reject);
        get(url);
    });
}
