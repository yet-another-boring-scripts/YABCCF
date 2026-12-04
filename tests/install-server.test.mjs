// install-server.sh with stub system commands: the order of steps, the unit file, the admin account and Production mode.
//   node --test tests/install-server.test.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'install-server.sh');
const dir = await mkdtemp(path.join(os.tmpdir(), 'install-server-'));
const bin = path.join(dir, 'bin');
const log = path.join(dir, 'calls.log');
const fakeApp = path.join(dir, 'npm-root', '@cloudcli-ai', 'cloudcli');
await mkdir(bin, { recursive: true });
await mkdir(fakeApp, { recursive: true });
await mkdir(path.join(dir, 'tarball'), { recursive: true });
await writeFile(path.join(dir, 'tarball', 'install.sh'), `#!/bin/sh\necho "install.sh $1 plugins=$CLOUDCLI_AGENT_PLUGINS_DIR" >> ${log}\n`);
execFileSync('tar', ['czf', path.join(dir, 'repo.tar.gz'), '-C', path.dirname(path.join(dir, 'tarball')), 'tarball']);

const stub = async (name, body) => { await writeFile(path.join(bin, name), `#!/bin/sh\n${body}\n`); await chmod(path.join(bin, name), 0o755); };
const record = `echo "${'$'}(basename "$0") $*" >> ${log}`;
await stub('sudo', 'if [ "$1" = -n ]; then shift; fi; exec "$@"');
for (const name of ['apt-get', 'useradd', 'chown', 'systemctl', 'pkill']) await stub(name, record);
await stub('npm', `${record}\nif [ "$1" = root ]; then echo ${path.join(dir, 'npm-root')}; fi`);
// curl answers by URL; REGISTER_FAILS simulates a server that already has its account.
await stub('curl', `${record}
for last; do :; done
case "$last" in
  *repo.tar.gz*|*github.com*) cat ${path.join(dir, 'repo.tar.gz')} ;;
  */api/auth/register) [ -n "\${REGISTER_FAILS:-}" ] && exit 22; echo '{"token":"TOKEN-1"}' ;;
  */api/auth/login) echo '{"token":"TOKEN-2"}' ;;
  *) ;;
esac`);

const run = (env = {}) => spawnSync('sh', [script], {
    encoding: 'utf8',
    env: { PATH: `${bin}:${process.env.PATH}`, YABCCF_ROOT: path.join(dir, 'root'), YABCCF_ADMIN_USER: 'boss', YABCCF_ADMIN_PASS: 'long-password-1', ...env },
});
const calls = async () => readFile(log, 'utf8').catch(() => '');
test.beforeEach(async () => { await rm(log, { force: true }); await rm(path.join(dir, 'root'), { recursive: true, force: true }); });
test.after(() => rm(dir, { recursive: true, force: true }));

test('personal: installs, writes the unit, creates the admin, does not touch Production mode', async () => {
    const out = run();
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /YABCCF_RESULT \{"port":3001,"mode":"personal","admin":"boss","created":true\}/);
    const text = await calls();
    assert.match(text, /npm install -g @cloudcli-ai\/cloudcli@1\.37\.11/);
    assert.match(text, /useradd .*yabccf/);
    assert.match(text, /install\.sh .*plugins=.*\/var\/lib\/yabccf\/\.cloudcli\/agent-plugins/);
    assert.match(text, /systemctl restart yabccf/);
    assert.doesNotMatch(text, /api\/admin\/mode/);
    const unit = await readFile(path.join(dir, 'root', 'etc/systemd/system/yabccf.service'), 'utf8');
    assert.match(unit, /User=yabccf/);
    assert.match(unit, /Environment=SERVER_PORT=3001/);
    assert.match(unit, /ExecStart=.*dist-server\/server\/index\.js/);
});

test('production: switches the mode on with the admin token', async () => {
    const out = run({ YABCCF_MODE: 'production', YABCCF_PORT: '4000' });
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /"port":4000,"mode":"production"/);
    assert.match(await calls(), /-X PUT .*authorization: Bearer TOKEN-1.*--data \{"enabled":true\} http:\/\/127\.0\.0\.1:4000\/api\/admin\/mode/);
});

test('an existing account is kept: the script signs in instead of registering', async () => {
    const out = run({ YABCCF_MODE: 'production', REGISTER_FAILS: '1' });
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /"created":false/);
    assert.match(await calls(), /Bearer TOKEN-2/);
});

test('bad input is refused before anything is installed', async () => {
    for (const env of [{ YABCCF_ADMIN_PASS: 'short' }, { YABCCF_MODE: 'nope' }, { YABCCF_ADMIN_USER: 'a b' }, { YABCCF_PORT: '80x' }]) {
        const out = run(env);
        assert.notEqual(out.status, 0, JSON.stringify(env));
        assert.match(out.stderr, /ERROR/);
    }
    assert.equal(await calls(), '');
});
