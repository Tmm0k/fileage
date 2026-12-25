'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createInterface } = require('node:readline');

const posix = { skip: process.platform === 'win32', timeout: 15000 };

function fixture(t) {
  const cwd = fs.mkdtempSync(join(tmpdir(), 'fileage-search-'));
  const root = join(cwd, 'project');
  const config = join(root, '.fileageignore');
  fs.mkdirSync(root);
  t.after(() => {
    fs.chmodSync(root, 0o700);
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  // Also exercise real permission checks in root-owned Linux containers.
  const options = { cwd, stdio: ['ignore', 'pipe', 'pipe'] };
  let cli = require.resolve('../bin/fileage');
  if (process.getuid() === 0) {
    options.uid = options.gid = 65534;
    fs.chmodSync(cwd, 0o755);
    fs.chownSync(root, options.uid, options.gid);
    for (const name of ['bin', 'src', 'package.json']) {
      fs.cpSync(join(__dirname, '..', name), join(cwd, name), { recursive: true });
    }
    cli = join(cwd, 'bin', 'fileage.js');
  }
  fs.writeFileSync(join(root, 'visible'), 'one');
  fs.writeFileSync(join(root, 'private.log'), 'hidden');
  fs.writeFileSync(config, '*.log\n.fileageignore\n');
  const args = [cli, '--watch', '--recursive', '--initial', '--json', 'project'];
  return { root, config, options, args };
}

for (const polling of [false, true]) {
  test(`0400 root recovers with ${polling ? 'forced polling' : 'native watching'}`, posix, async t => {
    const { root, config, options, args } = fixture(t);
    if (polling) fs.unlinkSync(config);
    fs.chmodSync(root, 0o400);
    // Verify the exact failure mode inside the CLI process before startup.
    fs.writeFileSync(join(options.cwd, 'probe.cjs'), `
      const fs = require('node:fs');
      const assert = require('node:assert/strict');
      assert.notEqual(process.getuid(), 0);
      assert.ok(fs.readdirSync('project').includes('visible'));
      assert.throws(() => fs.lstatSync('project/visible'), { code: 'EACCES' });
      const watch = fs.watch;
      fs.watch = (...args) => {
        if (${polling}) {
          console.error('polling forced');
          throw Object.assign(new Error('unavailable'), { code: 'EMFILE' });
        }
        const handle = watch(...args);
        console.error('native attached');
        return handle;
      };
    `);
    const child = spawn(process.execPath, ['-r', './probe.cjs', ...args], options);
    const closed = once(child, 'close');
    const timer = setTimeout(() => child.kill('SIGKILL'), 10000);
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    async function next() {
      const line = await lines.next();
      assert.equal(line.done, false, stderr);
      return JSON.parse(line.value);
    }
    try {
      const denied = await next();
      assert.deepEqual([denied.path, denied.event, denied.error.code], ['project', 'error', 'PERMISSION_DENIED']);
      if (polling) {
        // Add the rules before enumeration becomes possible again.
        fs.chmodSync(root, 0o300);
        fs.writeFileSync(config, '*.log\n.fileageignore\n');
      }
      fs.chmodSync(root, 0o700);
      const visible = join('project', 'visible');
      const recovered = await next();
      assert.deepEqual([recovered.path, recovered.event], [visible, 'created']);
      fs.appendFileSync(join(root, 'private.log'), 'ignored');
      fs.appendFileSync(join(root, 'visible'), 'two');
      const changed = await next();
      assert.deepEqual([changed.path, changed.event, changed.sizeBytes], [visible, 'changed', 6]);
      child.kill('SIGTERM');
      assert.deepEqual(await closed, [143, null]);
      assert.match(stderr, polling ? /polling forced/ : /native attached/);
      assert.doesNotMatch(stderr, /ignore configuration/);
    } finally {
      clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await closed;
    }
  });
}

test('unreadable ignore file in a searchable directory is still fatal', posix, t => {
  const { config, args, options } = fixture(t);
  fs.chmodSync(config, 0);
  const result = spawnSync(process.execPath, args, { ...options, encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /ignore configuration: .*\.fileageignore.*EACCES/);
});
