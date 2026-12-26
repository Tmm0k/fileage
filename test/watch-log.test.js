'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { openLog } = require('../src/watch-log');
const { directoryMonitor } = require('../src/directory-monitor');
const cli = require.resolve('../bin/fileage');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'fileage-log-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function run(cwd, args, script) {
  const result = spawnSync(process.execPath, [...(script ? ['-e', script] : []), cli, ...args],
    { cwd, encoding: 'utf8', timeout: 12000 });
  assert.ifError(result.error);
  return result;
}

async function until(predicate) {
  const deadline = Date.now() + 10000;
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail('Timed out waiting for watch output');
    await new Promise(resolve => setTimeout(resolve, 15));
  }
}

// IPC invokes the installed signal handlers on Windows, where child.kill()
// terminates the process instead of delivering a graceful POSIX signal.
function start(cwd, args, preload = '', signals = true, stderrFd = 'pipe') {
  const script = `
    ${preload}
    if (process.send) process.on('message', signal => { process.disconnect(); process.emit(signal); });
    process.argv = [process.execPath, ...process.argv.slice(1)];
    require(process.argv[1]);
  `;
  const child = spawn(process.execPath, ['-e', script, cli, ...args],
    { cwd, stdio: ['ignore', 'pipe', stderrFd, ...(process.platform === 'win32' && signals ? ['ipc'] : [])] });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', data => { stdout += data; });
  child.stderr?.setEncoding('utf8').on('data', data => { stderr += data; });
  const closed = once(child, 'close');
  return {
    child, closed, get stdout() { return stdout; }, get stderr() { return stderr; },
    async stop(signal = 'SIGTERM') {
      if (process.platform === 'win32') { if (child.connected) child.send(signal); }
      else child.kill(signal);
      return closed;
    },
    async cleanup() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await closed;
    },
  };
}

for (const json of [false, true]) {
  test(`inside-root ${json ? 'NDJSON' : 'human'} logging is identical and excludes only its own file`, { timeout: 20000 }, async t => {
    const root = fixture(t);
    fs.mkdirSync(path.join(root, 'nested'));
    fs.mkdirSync(path.join(root, 'node_modules'));
    fs.writeFileSync(path.join(root, 'node_modules', 'noise'), 'x');
    fs.writeFileSync(path.join(root, '.fileageignore'), 'ignored.txt\n');
    fs.writeFileSync(path.join(root, 'ignored.txt'), 'x');
    fs.writeFileSync(path.join(root, 'nested', 'activity log'), 'visible');
    fs.writeFileSync(path.join(root, 'source'), 'old');
    const log = path.join(root, 'activity log');
    const watch = start(root, ['--watch', '--recursive', '--initial', '--ignore-preset', 'dev',
      ...(json ? ['--json'] : []), '--output', './activity log', '.']);
    try {
      await until(() => watch.stderr.includes('monitoring ready'));
      fs.appendFileSync(path.join(root, 'source'), 'new');
      await until(() => watch.stdout.includes('changed'));
      // Permit a periodic audit, not just a native notification.
      await new Promise(resolve => setTimeout(resolve, 1400));
      assert.deepEqual(await watch.stop('SIGINT'), [130, null], watch.stderr);
      assert.equal(fs.readFileSync(log, 'utf8'), watch.stdout);
      const lines = watch.stdout.trim().split('\n');
      const names = lines.map(line => json ? JSON.parse(line).path :
        JSON.parse(line.match(/^[^ ]+ ("(?:[^"\\]|\\.)*") /)[1]));
      assert.ok(names.includes(path.join('nested', 'activity log')));
      assert.ok(names.includes('source'));
      assert.ok(!names.includes('activity log'));
      assert.ok(!names.includes('ignored.txt'));
      assert.ok(!names.some(name => name.includes('node_modules')));
      assert.equal(lines.length, 4);
    } finally { await watch.cleanup(); }
  });
}

test('CLI validates logging options and protects an existing log', t => {
  const root = fixture(t);
  fs.writeFileSync(path.join(root, 'log'), 'existing');
  for (const args of [
    ['--output', 'log', '.'],
    ['--watch', '--append', '.'],
    ['--watch', '--overwrite', '.'],
    ['--watch', '--output', 'log', '--append', '--overwrite', '.'],
    ['--watch', '--output', 'log', '--output', 'other', '.'],
    ['--watch', '--output'],
  ]) assert.equal(run(root, args).status, 1);
  const result = run(root, ['--watch', '--output', 'log', '.']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /already exists/);
  assert.equal(fs.readFileSync(path.join(root, 'log'), 'utf8'), 'existing');
  for (const output of ['missing/log', '.', '.fileageignore']) {
    const result = run(root, ['--watch', '--output', output, '--overwrite', '.']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /fileage: log:/);
  }
});

for (const mode of ['--append', '--overwrite']) {
  test(`${mode} preserves the expected contents and NDJSON boundaries`, { timeout: 15000 }, async t => {
    const root = fixture(t);
    const log = path.join(root, 'log');
    const prior = '{"previous":true}';
    fs.writeFileSync(log, prior);
    fs.writeFileSync(path.join(root, 'source'), 'data');
    const watch = start(root, ['--watch', '--json', '--output', log, mode, 'source']);
    try {
      await until(() => watch.stdout.includes('\n'));
      assert.deepEqual(await watch.stop(), [143, null], watch.stderr);
      const content = fs.readFileSync(log, 'utf8');
      assert.equal(content, (mode === '--append' ? prior + '\n' : '') + watch.stdout);
      content.trim().split('\n').forEach(line => JSON.parse(line));
    } finally { await watch.cleanup(); }
  });
}

test('explicit output operands are rejected before truncation, including aliases', t => {
  const root = fixture(t);
  const log = path.join(root, 'log');
  fs.writeFileSync(log, 'preserve');
  fs.mkdirSync(path.join(root, 'nested'));
  for (const operand of ['log', './log', 'nested/../log', log]) {
    const result = run(root, ['--watch', '--output', log, '--overwrite', operand]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /conflicts with watched operand/);
    assert.equal(fs.readFileSync(log, 'utf8'), 'preserve');
  }
  assert.equal(run(root, ['--watch', '--output', 'new', './new']).status, 1);
  assert.ok(!fs.existsSync(path.join(root, 'new')));
});

test('symlink destinations and hardlinked destinations are refused; parent aliases are resolved', async t => {
  const root = fixture(t);
  const real = path.join(root, 'real');
  fs.mkdirSync(real);
  const log = path.join(real, 'log');
  fs.writeFileSync(log, 'preserve');
  const hard = path.join(root, 'hard');
  fs.linkSync(log, hard);
  assert.throws(() => openLog(log, [root], { overwrite: true }), /hard links/);
  fs.unlinkSync(hard);
  try {
    fs.symlinkSync(real, path.join(root, 'alias'), 'junction');
    fs.symlinkSync(log, path.join(root, 'link'), 'file');
  } catch (error) {
    if (!['EPERM', 'EACCES', 'ENOSYS'].includes(error.code)) throw error;
    t.skip('Symlinks unavailable');
    return;
  }
  assert.throws(() => openLog(path.join(root, 'link'), [root], { overwrite: true }), /symbolic/);
  assert.throws(() => openLog(path.join(root, 'alias', 'log'), [log], { overwrite: true }), /conflicts/);
  assert.throws(() => openLog(log, [path.join(root, 'link')], { overwrite: true }), /conflicts/);
  assert.equal(fs.readFileSync(log, 'utf8'), 'preserve');
  const { stream, excludes } = openLog(path.join(root, 'alias', 'log'), [root], { append: true });
  const closed = once(stream, 'close');
  stream.end('next\n');
  await closed;
  assert.ok(excludes(fs.realpathSync.native(log)));
  assert.equal(fs.readFileSync(log, 'utf8'), 'preserve\nnext\n');
});

test('polling and periodic rebuild exclude the open inode even after rename and hardlink', { timeout: 10000 }, async t => {
  const root = fixture(t);
  const log = path.join(root, 'log');
  const { stream, excludes } = openLog(log, [root], {});
  const records = [];
  let ready;
  const started = new Promise(resolve => { ready = resolve; });
  const engine = directoryMonitor([root], record => { records.push(record); }, {
    recursive: true, initial: true, pollMs: 50, maxWatchers: 0, logExcludes: excludes, onReady: ready,
  });
  try {
    await started;
    const source = path.join(root, 'source');
    fs.writeFileSync(source, 'data');
    await until(() => records.some(r => r.path === source));
    if (process.platform !== 'win32') {
      fs.renameSync(log, path.join(root, 'renamed'));
      fs.linkSync(path.join(root, 'renamed'), path.join(root, 'hard'));
    }
    stream.write('line\n');
    await new Promise(resolve => setTimeout(resolve, 1800));
    assert.deepEqual(records.map(r => r.path), [source]);
  } finally {
    engine.stop();
    const closed = once(stream, 'close');
    stream.end();
    await closed;
  }
});

test('file write failures (including EPIPE) are fatal, not stdout pipe success', t => {
  const root = fixture(t);
  fs.writeFileSync(path.join(root, 'source'), 'data');
  for (const errorCode of ['EIO', 'EPIPE']) {
    const result = run(root, ['--watch', '--output', 'log', '--overwrite', 'source'], `
      const fs = require('node:fs');
      const write = fs.write;
      fs.write = (fd, ...args) => fd === 1 || fd === 2 ? write(fd, ...args) :
        setImmediate(() => args.at(-1)(Object.assign(new Error('injected log failure'), { code: '${errorCode}' })));
      process.argv = [process.execPath, ...process.argv.slice(1)];
      require(process.argv[1]);
    `);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /fileage: log "log": injected log failure/);
  }
});

test('slow file writes apply backpressure and drain accepted records on shutdown', { timeout: 20000 }, async t => {
  const root = fixture(t);
  for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(root, 'source-' + i), 'data');
  const watch = start(root, ['--watch', '--initial', '--json', '--output', 'log', '.'], `
    const fs = require('node:fs');
    const create = fs.createWriteStream;
    fs.createWriteStream = (name, options) => {
      if (options.fd === 1) return create(name, options);
      const write = fs.write;
      const writev = fs.writev;
      return create(name, { ...options, highWaterMark: 512, fs: {
        write(fd, ...args) { setTimeout(() => write(fd, ...args), 75); },
        writev(fd, ...args) { setTimeout(() => writev(fd, ...args), 75); },
        close: fs.close,
      } });
    };
  `);
  try {
    await until(() => watch.stdout.split('\n').length >= 3);
    assert.deepEqual(await watch.stop(), [143, null], watch.stderr);
    assert.equal(fs.readFileSync(path.join(root, 'log'), 'utf8'), watch.stdout);
    assert.ok(watch.stdout.length > 0);
    assert.ok(watch.stdout.length < 300 * 300, 'producer should pause under backpressure');
  } finally { await watch.cleanup(); }
});

test('unwritable logs fail without truncation', t => {
  if (process.platform === 'win32' || process.getuid?.() === 0) return t.skip('POSIX permissions required');
  const root = fixture(t);
  const log = path.join(root, 'log');
  fs.writeFileSync(log, 'preserve', { mode: 0o400 });
  try {
    for (const mode of ['--append', '--overwrite']) {
      const result = run(root, ['--watch', '--output', log, mode, '.']);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /fileage: log:/);
      assert.equal(fs.readFileSync(log, 'utf8'), 'preserve');
    }
  } finally { fs.chmodSync(log, 0o600); }
});

test('log close errors during graceful shutdown override the signal exit code', { timeout: 15000 }, async t => {
  const root = fixture(t);
  fs.writeFileSync(path.join(root, 'source'), 'data');
  const watch = start(root, ['--watch', '--output', 'log', 'source'], `
    const fs = require('node:fs');
    const close = fs.close;
    fs.close = (fd, done) => {
      close(fd, error => done(error || Object.assign(new Error('injected close failure'), { code: 'EIO' })));
    };
  `);
  try {
    await until(() => watch.stdout.includes('\n'));
    assert.deepEqual(await watch.stop(), [1, null], watch.stderr);
    assert.match(watch.stderr, /injected close failure/);
  } finally { await watch.cleanup(); }
});

test('append to a newline-terminated log adds no extra separator', async t => {
  const root = fixture(t);
  const log = path.join(root, 'log');
  fs.writeFileSync(log, 'prior\n');
  const { stream } = openLog(log, [root], { append: true });
  const closed = once(stream, 'close');
  stream.end('next\n');
  await closed;
  assert.equal(fs.readFileSync(log, 'utf8'), 'prior\nnext\n');
});

test('log cannot alias redirected stdout', t => {
  const root = fixture(t);
  const log = path.join(root, 'log');
  fs.writeFileSync(log, 'preserve');
  const fd = fs.openSync(log, 'a');
  try {
    const result = spawnSync(process.execPath, [cli, '--watch', '--overwrite', '--output', log, '.'],
      { cwd: root, stdio: ['ignore', fd, 'pipe'], encoding: 'utf8', timeout: 12000 });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /redirected stdout/);
    assert.equal(fs.readFileSync(log, 'utf8'), 'preserve');
  } finally { fs.closeSync(fd); }
});

test('explicit file that becomes a log alias fails rather than feeding back', { timeout: 15000 }, async t => {
  const root = fixture(t);
  const source = path.join(root, 'source');
  const log = path.join(root, 'log');
  fs.writeFileSync(source, 'data');
  const watch = start(root, ['--watch', '--json', '--output', log, 'source'], '', false);
  try {
    await until(() => watch.stdout.includes('\n'));
    fs.unlinkSync(source);
    fs.linkSync(log, source);
    assert.deepEqual(await watch.closed, [1, null], watch.stderr);
    assert.match(watch.stderr, /watched operand now aliases the log/);
    assert.ok(!watch.stdout.includes('"event":"replaced"'));
  } finally { await watch.cleanup(); }
});

for (const mode of ['--append', '--overwrite']) {
  test(`${mode} rejects redirected stderr without changing log bytes or stdout`, t => {
    const root = fixture(t);
    const log = path.join(root, 'activity log.ndjson');
    // No trailing newline: even the append separator must not be written.
    const prior = Buffer.from('{"previous":true}');
    fs.writeFileSync(log, prior);
    fs.writeFileSync(path.join(root, 'source'), 'data');
    fs.mkdirSync(path.join(root, 'nested'));
    const fd = fs.openSync(log, 'a');
    try {
      const result = spawnSync(process.execPath,
        [cli, '--watch', '--json', '--initial', '--output', 'nested/../activity log.ndjson', mode, '.'],
        { cwd: root, stdio: ['ignore', 'pipe', fd], encoding: 'utf8', timeout: 12000 });
      assert.ifError(result.error);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, '');
      assert.deepEqual(fs.readFileSync(log), prior);
    } finally { fs.closeSync(fd); }
  });
}

test('stderr collision takes priority over default protection and simultaneous stdout collision', t => {
  const root = fixture(t);
  const log = path.join(root, 'log');
  const prior = Buffer.from('{"previous":true}\n');
  fs.writeFileSync(log, prior);
  const fd = fs.openSync(log, 'a');
  try {
    for (const mode of [[], ['--overwrite']]) {
      const result = spawnSync(process.execPath,
        [cli, '--watch', '--json', '--output', log, ...mode, '.'],
        { cwd: root, stdio: ['ignore', fd, fd], encoding: 'utf8', timeout: 12000 });
      assert.ifError(result.error);
      assert.equal(result.status, 1);
      assert.deepEqual(fs.readFileSync(log), prior);
    }
  } finally { fs.closeSync(fd); }
});

test('stderr collision through a hard link is silent even when the destination is otherwise unsafe', t => {
  const root = fixture(t);
  const log = path.join(root, 'log');
  const alias = path.join(root, 'alias');
  const prior = Buffer.from('{"previous":true}\n');
  fs.writeFileSync(log, prior);
  fs.linkSync(log, alias);
  const fd = fs.openSync(alias, 'a');
  try {
    const result = spawnSync(process.execPath,
      [cli, '--watch', '--json', '--overwrite', '--output', log, '.'],
      { cwd: root, stdio: ['ignore', 'pipe', fd], encoding: 'utf8', timeout: 12000 });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.deepEqual(fs.readFileSync(log), prior);
  } finally { fs.closeSync(fd); }
});

test('separate redirected stderr receives diagnostics while stdout and logging remain identical', { timeout: 15000 }, async t => {
  const root = fixture(t);
  const project = path.join(root, 'project');
  const log = path.join(root, 'log');
  const diagnostics = path.join(root, 'diagnostics');
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'source'), 'data');
  const fd = fs.openSync(diagnostics, 'a');
  const watch = start(root, ['--watch', '--json', '--initial', '--output', log, 'project'], '', true, fd);
  try {
    await until(() => fs.readFileSync(diagnostics, 'utf8').includes('monitoring ready') && watch.stdout.includes('\n'));
    assert.deepEqual(await watch.stop(), [143, null]);
    assert.equal(fs.readFileSync(log, 'utf8'), watch.stdout);
    assert.equal(JSON.parse(watch.stdout).event, 'initial');
    assert.match(fs.readFileSync(diagnostics, 'utf8'), /monitoring ready/);
    // A distinct stderr file must also receive ordinary errors.
    const result = spawnSync(process.execPath, [cli, '--watch', '--output', log, 'project'],
      { cwd: root, stdio: ['ignore', 'pipe', fd], encoding: 'utf8', timeout: 12000 });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(fs.readFileSync(diagnostics, 'utf8'), /already exists/);
    assert.equal(fs.readFileSync(log, 'utf8'), watch.stdout);
  } finally {
    await watch.cleanup();
    fs.closeSync(fd);
  }
});

test('POSIX stderr descriptor paths and symlink aliases never contaminate the redirected log', t => {
  if (process.platform === 'win32') return t.skip('POSIX descriptor paths');
  const root = fixture(t);
  const log = path.join(root, 'activity.ndjson');
  const prior = Buffer.from('{"previous":true}');
  fs.writeFileSync(path.join(root, 'source'), 'data');
  const direct = ['/dev/stderr', '/dev/fd/2', '/dev/./fd/2',
    '/proc/self/fd/2', '/proc/thread-self/fd/2'].filter(name => fs.existsSync(name));
  if (!direct.length) return t.skip('No descriptor paths available');
  // Exercise both an absolute symlink and a relative leaf symlink chain.
  fs.symlinkSync(direct[0], path.join(root, 'descriptor'));
  fs.symlinkSync('descriptor', path.join(root, 'alias'));
  fs.symlinkSync(root, path.join(root, 'parent'));
  const destinations = [...direct, 'descriptor', './alias', 'parent/alias'];
  for (const destination of destinations) {
    for (const mode of ['--append', '--overwrite', null]) {
      fs.writeFileSync(log, prior);
      const fd = fs.openSync(log, 'r+');
      try {
        const result = spawnSync(process.execPath,
          [cli, '--watch', '--json', '--initial', '--output', destination, ...(mode ? [mode] : []), 'source'],
          { cwd: root, stdio: ['ignore', 'pipe', fd], encoding: 'utf8', timeout: 12000 });
        assert.ifError(result.error);
        assert.equal(result.status, 1, `${destination} ${mode}`);
        assert.equal(result.stdout, '', `${destination} ${mode}`);
        assert.deepEqual(fs.readFileSync(log), prior, `${destination} ${mode}`);
      } finally { fs.closeSync(fd); }
    }
  }
});

test('a duplicated stderr descriptor also cannot contaminate the log', t => {
  if (process.platform === 'win32') return t.skip('POSIX descriptor paths');
  const root = fixture(t);
  const log = path.join(root, 'activity.ndjson');
  const prior = Buffer.from('{"previous":true}\n');
  fs.writeFileSync(path.join(root, 'source'), 'data');
  const destinations = ['/dev/fd/3', '/proc/self/fd/3'].filter(name => fs.existsSync(path.dirname(name)));
  if (!destinations.length) return t.skip('No descriptor directories available');
  for (const destination of destinations) {
    for (const mode of ['--append', '--overwrite']) {
      fs.writeFileSync(log, prior);
      const fd = fs.openSync(log, 'a');
      try {
        const result = spawnSync(process.execPath,
          [cli, '--watch', '--json', '--initial', '--output', destination, mode, 'source'],
          { cwd: root, stdio: ['ignore', 'pipe', fd, fd], encoding: 'utf8', timeout: 12000 });
        assert.ifError(result.error);
        assert.equal(result.status, 1, `${destination} ${mode}`);
        assert.equal(result.stdout, '');
        assert.deepEqual(fs.readFileSync(log), prior, `${destination} ${mode}`);
      } finally { fs.closeSync(fd); }
    }
  }
});
