'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');
const cli = require.resolve('../bin/fileage');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'fileage-watch-command-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(root, name, data = 'data') {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
}

function invoke(root, args, stdio) {
  const result = spawnSync(process.execPath, [cli, ...args],
    { cwd: root, encoding: 'utf8', timeout: 12000, ...(stdio ? { stdio } : {}) });
  assert.ifError(result.error);
  return result;
}

function start(root, args) {
  // Use the actual CLI and its signal handlers. Windows child.kill does not
  // deliver a graceful signal, so trigger the same handler via IPC there.
  const script = `
    if (process.send) process.on('message', signal => {
      process.disconnect(); process.emit(signal);
    });
    process.argv = [process.execPath, ...process.argv.slice(1)];
    require(process.argv[1]);
  `;
  const child = spawn(process.execPath, ['-e', script, cli, ...args], {
    cwd: root, stdio: ['ignore', 'pipe', 'pipe', ...(process.platform === 'win32' ? ['ipc'] : [])],
  });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', data => { stdout += data; });
  child.stderr.setEncoding('utf8').on('data', data => { stderr += data; });
  const closed = once(child, 'close');
  async function until(predicate) {
    const deadline = Date.now() + 10000;
    while (!predicate()) {
      if (child.exitCode !== null || child.signalCode !== null || Date.now() > deadline) {
        assert.fail(`Missing expected output: ${stderr}\n${stdout}`);
      }
      await new Promise(resolve => setTimeout(resolve, 15));
    }
  }
  return {
    get stdout() { return stdout; }, get stderr() { return stderr; },
    async ready() { await until(() => stderr.includes('monitoring ready')); },
    until,
    async stop() {
      if (process.platform === 'win32') child.send('SIGTERM');
      else child.kill('SIGTERM');
      assert.deepEqual(await closed, [143, null], stderr);
    },
    async cleanup() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await closed;
    },
  };
}

const records = output => output.split('\n').slice(0, -1).filter(Boolean).map(JSON.parse);
const names = output => records(output).map(r => r.path).sort();
const paths = (...values) => values.map(v => path.join(...v.split('/'))).sort();

test('bare watch starts a quiet recursive cwd watch with project and dev ignores, without a log', { timeout: 15000 }, async t => {
  const root = fixture(t);
  write(root, 'src/deep/source');
  write(root, 'node_modules/hidden');
  write(root, '.fileageignore', 'private/\n');
  write(root, 'private/hidden');
  const watch = start(root, ['watch']);
  try {
    await watch.ready();
    assert.match(watch.stderr, /recursive/);
    assert.equal(watch.stdout, '');
    write(root, 'node_modules/hidden', 'changed');
    write(root, 'private/hidden', 'changed');
    write(root, 'src/deep/source', 'changed');
    await watch.until(() => watch.stdout.includes(JSON.stringify(path.join('src', 'deep', 'source'))));
    await watch.stop();
    assert.match(watch.stdout, /changed/);
    assert.doesNotMatch(watch.stdout, /node_modules|private/);
    assert.deepEqual(fs.readdirSync(root).sort(), ['.fileageignore', 'node_modules', 'private', 'src'].sort());
  } finally { await watch.cleanup(); }
});

test('watch overrides combine independently; legacy watch defaults remain unchanged', { timeout: 30000 }, async t => {
  const root = fixture(t);
  for (const name of ['top', 'src/deep/source', 'node_modules/dependency', 'src/.git/cache',
    'private/secret', 'generated/out', 'dist/out']) write(root, name);
  write(root, '.fileageignore', 'private/\n');
  const common = ['.fileageignore', 'top', 'generated/out', 'dist/out', 'src/deep/source'];
  const cases = [
    [['watch', '--initial', '-j'], common],
    [['watch', '--initial', '-j', '--all'], [...common, 'node_modules/dependency', 'src/.git/cache']],
    [['watch', '--initial', '-j', '--no-ignore'], [...common, 'private/secret']],
    [['watch', '--initial', '-j', '--all', '--no-ignore', '--exclude', 'generated', '--exclude', 'dist'],
      ['.fileageignore', 'top', 'src/deep/source', 'node_modules/dependency', 'src/.git/cache', 'private/secret']],
    [['watch', '--initial', '-j', '--no-recursive'], ['.fileageignore', 'top']],
    [['watch', '--initial', '-j', '--no-recursive', '--all'], ['.fileageignore', 'top']],
    [['watch', '--initial', '--json', '--recursive', '--ignore-preset', 'dev'], common],
    [['--watch', '--initial', '--json', '.'], ['.fileageignore', 'top']],
    [['--watch', '--initial', '--json', '--recursive', '.'], [...common, 'node_modules/dependency', 'src/.git/cache']],
  ];
  for (const [args, expected] of cases) {
    const watch = start(root, args);
    try {
      await watch.ready();
      await watch.until(() => records(watch.stdout).length >= expected.length);
      await watch.stop();
      assert.deepEqual(names(watch.stdout), paths(...expected), args.join(' '));
      assert.ok(records(watch.stdout).every(r => r.event === 'initial'));
    } finally { await watch.cleanup(); }
  }
});

test('explicit directory roots and files keep operand spelling and precedence', { timeout: 15000 }, async t => {
  const root = fixture(t);
  write(root, 'src/deep/file');
  write(root, 'src/node_modules/skipped');
  write(root, 'node_modules/explicit');
  write(root, 'watch');
  write(root, '-draft');
  write(root, 'app log');
  write(root, '.fileageignore', 'app log\n');
  const watch = start(root, ['watch', '-j', '--initial', 'src/', 'node_modules' + path.sep,
    'node_modules/explicit', path.join(root, 'app log')]);
  try {
    await watch.ready();
    await watch.until(() => records(watch.stdout).length >= 4);
    await watch.stop();
    const actual = records(watch.stdout).map(r => r.path);
    assert.equal(actual.filter(name => path.normalize(name) === path.join('node_modules', 'explicit')).length, 2);
    assert.ok(actual.includes(path.join('src', 'deep', 'file')));
    assert.ok(actual.includes(path.join(root, 'app log')));
    assert.equal(actual.length, 4);
    assert.ok(!actual.some(name => name.includes('skipped')));
  } finally { await watch.cleanup(); }
  const absolute = start(root, ['watch', '-j', '--initial', path.join(root, 'src')]);
  try {
    await absolute.ready();
    await absolute.until(() => records(absolute.stdout).length >= 1);
    await absolute.stop();
    assert.deepEqual(names(absolute.stdout), [path.join(root, 'src', 'deep', 'file')]);
  } finally { await absolute.cleanup(); }
  const files = start(root, ['watch', '-j', '--', 'watch', '-draft', 'watch', 'app log']);
  try {
    await files.until(() => records(files.stdout).length === 4);
    await files.stop();
    assert.deepEqual(records(files.stdout).map(r => r.path), ['watch', '-draft', 'watch', 'app log']);
  } finally { await files.cleanup(); }
});

test('watch subcommand logging supports the short and long forms without self-events', { timeout: 30000 }, async t => {
  const root = fixture(t);
  for (const json of [false, true]) {
    const log = json ? 'activity.ndjson' : 'activity.log';
    write(root, 'src/source', 'before');
    const watch = start(root, ['watch', ...(json ? ['-j'] : []), '-o', log]);
    try {
      await watch.ready();
      write(root, 'src/source', 'after change');
      await watch.until(() => watch.stdout.includes('changed'));
      await watch.stop();
      assert.equal(fs.readFileSync(path.join(root, log), 'utf8'), watch.stdout);
      assert.ok(!watch.stdout.includes(log));
    } finally { await watch.cleanup(); }
    const before = fs.readFileSync(path.join(root, log));
    const refused = invoke(root, ['watch', '-o', log]);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /already exists/);
    assert.deepEqual(fs.readFileSync(path.join(root, log)), before);
  }
  for (const mode of ['--append', '--overwrite']) {
    const log = 'existing.ndjson';
    write(root, log, '{"prior":true}');
    const watch = start(root, ['watch', '--json', '--output', log, mode, 'src/source']);
    try {
      await watch.until(() => watch.stdout.includes('\n'));
      await watch.stop();
      assert.equal(fs.readFileSync(path.join(root, log), 'utf8'),
        (mode === '--append' ? '{"prior":true}\n' : '') + watch.stdout);
    } finally { await watch.cleanup(); }
  }
});

test('new syntax retains log collision protections', t => {
  const root = fixture(t);
  const log = path.join(root, 'activity.ndjson');
  const prior = Buffer.from('{"prior":true}');
  fs.writeFileSync(log, prior);
  const result = invoke(root, ['watch', '-j', '-o', log, '--overwrite', 'activity.ndjson']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /conflicts with watched operand/);
  const fd = fs.openSync(log, 'a');
  try {
    const collision = invoke(root, ['watch', '-j', '-o', log, '--overwrite'], ['ignore', 'pipe', fd]);
    assert.equal(collision.status, 1);
    assert.equal(collision.stdout, '');
    assert.deepEqual(fs.readFileSync(log), prior);
  } finally { fs.closeSync(fd); }
});

test('reserved watch filename remains accessible and invalid combinations fail before creating logs', t => {
  const root = fixture(t);
  write(root, 'watch');
  for (const args of [['--', 'watch'], ['./watch'], ['--json', 'watch']]) {
    assert.equal(invoke(root, args).status, 0);
  }
  assert.match(invoke(root, ['watch', '--help']).stdout, /fileage watch \[options\]/);
  for (const args of [
    ['watch', '-j', '--json'], ['watch', '-o', 'new', '--output', 'other'],
    ['watch', '-o'], ['watch', '--append'], ['watch', '--overwrite'],
    ['watch', '-o', 'new', '--append', '--overwrite'],
    ['watch', '--all', '--ignore-preset', 'dev'], ['watch', '--no-recursive', '--recursive'],
    ['watch', '--active'], ['watch', '--wait'], ['watch', '--watch'], ['watch', '--interval', '100'],
    ['watch', '--no-ignore', '--no-ignore'], ['watch', '--all', '--all'], ['watch', '--'],
    ['watch', '--unknown'], ['watch', 'watch', '-j'], ['--watch', '--all', '.'],
    ['--watch', '--no-recursive', '.'], ['--watch', '-o', 'new', '.'], ['--watch', '-j', '.'],
  ]) {
    const result = invoke(root, args);
    assert.equal(result.status, 1, args.join(' '));
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /Usage:/);
  }
  assert.ok(!fs.existsSync(path.join(root, 'new')));
  assert.ok(!fs.existsSync(path.join(root, 'other')));
});
