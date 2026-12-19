'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { EventEmitter, once } = require('node:events');
const { spawn } = require('node:child_process');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { createInterface } = require('node:readline');
const { monitor } = require('../src/watch');

const cli = require.resolve('../bin/fileage');
function fixture(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'fileage-watch-'));
  const cleanup = [];
  // One hook owns teardown. Windows keeps the working directory locked until
  // the child exits, and a failed removal must never prevent child cleanup.
  t.after(async () => {
    for (const release of cleanup.reverse()) await release();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function start(args, stdio = ['ignore', 'pipe', 'inherit']) {
    const child = spawn(process.execPath, args, { cwd: dir, stdio });
    const closed = once(child, 'close');
    cleanup.push(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      child.stdout.destroy();
      await closed;
    });
    return { child, closed };
  }
  return { dir, start, cleanup };
}

function launch(start, args) {
  const { child, closed } = start([cli, ...args]);
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function line() {
    let timeout;
    try {
      const result = await Promise.race([lines.next(), new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error('Timed out waiting for watch output')), 12000);
      })]);
      assert.equal(result.done, false);
      return result.value;
    } finally { clearTimeout(timeout); }
  }
  return { child, closed, line, record: async () => JSON.parse(await line()) };
}

test('observes lifecycle changes by pathname, including duplicates and a late parent', async t => {
  const { dir, start } = fixture(t);
  const file = join(dir, '-日志');
  fs.writeFileSync(file, 'abc');
  const late = join('later', 'log');
  const { record } = launch(start, ['--json', '--watch', '--', '-日志', late, '-日志']);
  for (const [path, event] of [['-日志', 'initial'], [late, 'missing'], ['-日志', 'initial']]) {
    const initial = await record();
    assert.deepEqual([initial.path, initial.event, initial.eventCount], [path, event, 0]);
  }
  async function pair(event, count, size, delta) {
    for (let i = 0; i < 2; i++) {
      const r = await record();
      assert.deepEqual([r.path, r.event, r.eventCount, r.sizeBytes, r.sizeDeltaBytes],
        ['-日志', event, count, size, delta]);
    }
  }
  fs.writeFileSync(join(dir, 'staged'), 'new');
  fs.mkdirSync(join(dir, 'later'));
  fs.renameSync(join(dir, 'staged'), join(dir, late));
  const created = await record();
  assert.deepEqual([created.path, created.event, created.sizeBytes, created.eventCount],
    [late, 'created', 3, 1]);
  fs.appendFileSync(file, 'd');
  await pair('changed', 1, 4, 1);
  // Change mtime explicitly so coarse clocks also reveal a same-size overwrite.
  // The write and utimes may produce separate observations; consume until the known mtime.
  fs.writeFileSync(file, 'ABCD', { flag: 'r+' });
  const stamp = new Date('2020-01-01T00:00:00Z');
  fs.utimesSync(file, stamp, stamp);
  let seen = 0;
  while (seen < 2) {
    const r = await record();
    assert.equal(r.event, 'changed');
    assert.equal(r.sizeDeltaBytes, 0);
    if (r.modifiedAt === stamp.toISOString()) seen++;
  }
  async function both(event, size, delta) {
    for (let i = 0; i < 2; i++) {
      const r = await record();
      assert.deepEqual([r.event, r.sizeBytes, r.sizeDeltaBytes], [event, size, delta]);
    }
  }
  fs.truncateSync(file, 1);
  await both('changed', 1, -3);
  fs.writeFileSync(join(dir, 'replacement'), 'next');
  fs.renameSync(join(dir, 'replacement'), file);
  await both('replaced', 4, 3);
  fs.renameSync(file, join(dir, 'rotated'));
  await both('deleted', null, null);
  // Opening a new file and filling it are distinct observable states. Wait
  // for both operands to see the empty file before writing its contents.
  fs.writeFileSync(file, '');
  await both('recreated', 0, null);
  fs.appendFileSync(file, 'fresh');
  await both('changed', 5, 5);
});

test('pauses on backpressure, retries failed watchers and releases resources', { timeout: 12000 }, async t => {
  const { dir, cleanup } = fixture(t);
  const file = join(dir, 'a');
  fs.writeFileSync(file, 'A');
  const output = new EventEmitter();
  const records = [];
  let resume;
  const watchers = [];
  function watch(parent, callback) {
    const watcher = new EventEmitter();
    // Exercise a native failure that closes the handle without a close event.
    watcher.close = () => { watcher.closed = true; };
    watchers.push({ watcher, callback });
    return watcher;
  }
  output.write = line => {
    records.push(JSON.parse(line));
    resume();
    return false;
  };
  let emitted = new Promise(resolve => { resume = resolve; });
  const stop = monitor([file, file], true, output, { watch, pollMs: 10 });
  cleanup.push(stop);
  await emitted;
  watchers[0].watcher.emit('error', new Error('native watcher failed'));
  for (let i = 0; i < 1000; i++) watchers[0].callback('change', null);
  fs.writeFileSync(file, 'new size');
  emitted = new Promise(resolve => { resume = resolve; });
  output.emit('drain');
  await emitted;
  assert.deepEqual(records.map(r => [r.event, r.sizeBytes]), [['initial', 1], ['initial', 8]]);
  // Reconciliation reattaches the watcher even while output is paused.
  await new Promise((resolve, reject) => {
    const deadline = Date.now() + 5000;
    function check() {
      if (watchers.length === 2) resolve();
      else if (Date.now() >= deadline) reject(new Error('watcher was not retried'));
      else setTimeout(check, 10);
    }
    check();
  });
  assert.equal(records.length, 2);
  emitted = new Promise(resolve => { resume = resolve; });
  output.emit('drain');
  await emitted;
  assert.equal(records[2].event, 'changed');
  assert.equal(records[2].sizeDeltaBytes, 7);
  assert.equal(records[2].eventCount, 1);
  stop();
  stop();
  assert.ok(watchers.every(({ watcher }) => watcher.closed));
  assert.equal(output.listenerCount('drain'), 0);
  assert.equal(records.length, 3);
});

for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  test(`handles ${signal} after human output`, { skip: process.platform === 'win32' }, async t => {
    const { start, cleanup } = fixture(t);
    const { child, line, closed } = launch(start, ['--watch', 'absent']);
    assert.match(await line(), /"absent" missing #0: file not found/);
    const timeout = setTimeout(() => child.kill('SIGKILL'), 12000);
    cleanup.push(() => clearTimeout(timeout));
    child.kill(signal);
    assert.deepEqual(await closed, [code, null]);
  });
}

test('a disconnected reader stops the monitor on its next output', async t => {
  const { dir, start } = fixture(t);
  const { child, line, closed } = launch(start, ['--watch', '--json', 'log']);
  assert.equal(JSON.parse(await line()).event, 'missing');
  const disconnected = once(child.stdout, 'close');
  child.stdout.destroy();
  await disconnected;
  fs.writeFileSync(join(dir, 'log'), 'created');
  const timeout = setTimeout(() => child.kill('SIGKILL'), 12000);
  try { assert.deepEqual(await closed, [0, null]); }
  finally { clearTimeout(timeout); }
});

test('termination has a deadline when output cannot drain', { skip: process.platform === 'win32' }, async t => {
  const { start, cleanup } = fixture(t);
  const script = `
    const { runWatch } = require(process.argv[1]);
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = line => {
      const ready = write(line);
      if (!ready) process.send('paused');
      return ready;
    };
    runWatch(Array(500).fill('a'.repeat(4000)), true);
  `;
  const { child, closed } = start(['-e', script, require.resolve('../src/watch')],
    ['ignore', 'pipe', 'inherit', 'ipc']);
  const exited = once(child, 'exit');
  const timeout = setTimeout(() => child.kill('SIGKILL'), 12000);
  cleanup.push(() => clearTimeout(timeout));
  const ready = await Promise.race([once(child, 'message'), closed]);
  assert.equal(ready[0], 'paused');
  child.kill('SIGTERM');
  // Drain only after exit: child 'close' can wait for the parent's stream.
  await exited;
  child.stdout.resume();
  assert.deepEqual(await closed, [143, null]);
});

test('active mode observes ongoing and intermittent writes, replacements and quiet files', async t => {
  const { dir, start } = fixture(t);
  const paths = ['ongoing', 'intermittent', 'overwrite', 'truncate', 'replace', 'quiet', 'deleted', 'later/file'];
  for (const name of paths.slice(0, -1)) fs.writeFileSync(join(dir, name), 'abcd');
  fs.writeFileSync(join(dir, 'staged'), 'next');

  // Notify the parent after the last baseline read, including a missing target.
  const preload = join(dir, 'ready.cjs');
  fs.writeFileSync(preload, `
    const fs = require('node:fs');
    const stat = fs.statSync;
    fs.statSync = (path, options) => {
      if (path === 'later/file') {
        fs.statSync = stat;
        setImmediate(() => process.send('ready'));
      }
      return stat(path, options);
    };
  `);
  const { child, closed } = start(['--require', preload, cli, '--active', '--duration', '1500',
    '--interval', '100', '--json', ...paths], ['ignore', 'pipe', 'inherit', 'ipc']);
  let output = '';
  child.stdout.setEncoding('utf8').on('data', data => { output += data; });
  const timeout = setTimeout(() => child.kill('SIGKILL'), 12000);
  let writer;
  try {
    const [message] = await Promise.race([once(child, 'message'), closed]);
    assert.equal(message, 'ready');
    writer = setInterval(() => fs.appendFileSync(join(dir, 'ongoing'), 'x'), 25);
    fs.appendFileSync(join(dir, 'intermittent'), '!');
    const overwrite = join(dir, 'overwrite');
    fs.writeFileSync(overwrite, 'ABCD', { flag: 'r+' });
    fs.utimesSync(overwrite, 1000000000, 1000000000);
    fs.truncateSync(join(dir, 'truncate'), 0);
    fs.renameSync(join(dir, 'staged'), join(dir, 'replace'));
    fs.unlinkSync(join(dir, 'deleted'));
    fs.mkdirSync(join(dir, 'later'));
    fs.writeFileSync(join(dir, 'later', 'file'), 'new');
    assert.deepEqual(await closed, [0, null]);
  } finally {
    clearInterval(writer);
    clearTimeout(timeout);
  }
  const changes = ['changed', 'changed', 'changed', 'changed', 'replaced', null, 'deleted', 'created'];
  assert.deepEqual(JSON.parse(output), paths.map((path, i) => ({
    path, status: changes[i] ? 'active' : 'quiet', durationMs: 1500, intervalMs: 100,
    firstChange: changes[i], error: null,
  })));
});

for (const mode of ['--active', '--wait']) {
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    test(`${mode} cancels without a partial report on ${signal}`, async t => {
      const { dir, start, cleanup } = fixture(t);
      const preload = join(dir, 'interrupt.cjs');
      fs.writeFileSync(preload, `
        const fs = require('node:fs');
        const stat = fs.statSync;
        fs.statSync = (path, options) => {
          if (path === 'absent') {
            fs.statSync = stat;
            setImmediate(() => {
              if (process.platform === 'win32') process.emit('${signal}');
              else process.kill(process.pid, '${signal}');
            });
          }
          return stat(path, options);
        };
      `);
      const { child, closed } = start(['--require', preload, cli, mode, '--json', 'absent']);
      const timeout = setTimeout(() => child.kill('SIGKILL'), 12000);
      cleanup.push(() => clearTimeout(timeout));
      let output = '';
      child.stdout.on('data', data => { output += data; });
      assert.deepEqual(await closed, [code, null]);
      assert.equal(output, '');
    });
  }
}

test('wait restarts after bursts and replacement while a missing parent appears', async t => {
  const { dir, cleanup } = fixture(t);
  const wait = require('../src/wait');
  const readMetadata = require('../src/metadata');
  const paths = ['bursts', 'replacement', 'late/file', 'quiet'].map(name => join(dir, name));
  const [bursts, replacement, late, quiet] = paths;
  for (const path of [bursts, replacement, quiet]) fs.writeFileSync(path, 'abc');
  const staged = join(dir, 'staged');
  fs.writeFileSync(staged, 'xyz');
  // Match the original size and mtime so identity is the only replacement signal.
  for (const path of [staged, replacement]) fs.utimesSync(path, 1000000000, 1000000000);

  const steps = [
    () => fs.appendFileSync(bursts, '!'),
    () => fs.truncateSync(bursts, 1),
    () => {
      fs.writeFileSync(bursts, 'Z', { flag: 'r+' });
      fs.utimesSync(bursts, 1000000000, 1000000000);
    },
    () => {
      fs.mkdirSync(join(dir, 'late'));
      fs.writeFileSync(late, 'now present');
    },
    () => fs.renameSync(staged, replacement),
  ];
  let lastWrite;
  const result = await new Promise(resolve => {
    const stop = wait(paths, { quietMs: 200, timeoutMs: 5000, intervalMs: 50 }, (report, code) => {
      resolve({ report, code, end: process.hrtime.bigint() });
    }, {
      watch() { throw new Error('no native watches'); },
      read(path, options) {
        const metadata = readMetadata(path, options);
        // The last operand marks the end of each real polling pass. Advance
        // the writer only after the previous state has been sampled.
        if (path === quiet && steps.length) {
          const write = steps.shift();
          write();
          lastWrite = process.hrtime.bigint();
        }
        return metadata;
      },
    });
    cleanup.push(stop);
  });
  assert.equal(steps.length, 0);
  assert.equal(result.code, 0);
  assert.ok(result.end - lastWrite >= 200000000n);
  assert.ok(result.report.results.every(item => item.observedQuietMs >= 200));
  assert.ok(result.report.results[1].observedQuietMs < result.report.results[2].observedQuietMs);
});

test('wait times out on a perpetual writer even when another file is quiet', async t => {
  const { dir, start, cleanup } = fixture(t);
  fs.writeFileSync(join(dir, 'busy'), 'start');
  fs.writeFileSync(join(dir, 'quiet'), 'steady');
  const preload = join(dir, 'writer.cjs');
  fs.writeFileSync(preload, `
    const fs = require('node:fs');
    const stat = fs.statSync;
    fs.statSync = (path, options) => {
      const metadata = stat(path, options);
      if (path === 'busy') {
        fs.statSync = stat;
        setInterval(() => fs.appendFileSync(path, '!'), 20).unref();
      }
      return metadata;
    };
  `);
  const { child, closed } = start(['--require', preload, cli, '--wait', '--quiet', '300',
    '--timeout', '1000', '--interval', '50', '--json', 'busy', 'quiet']);
  const timeout = setTimeout(() => child.kill('SIGKILL'), 12000);
  cleanup.push(() => clearTimeout(timeout));
  let output = '';
  child.stdout.setEncoding('utf8').on('data', data => { output += data; });
  assert.deepEqual(await closed, [1, null]);
  const report = JSON.parse(output);
  assert.equal(report.status, 'timeout');
  assert.ok(report.elapsedMs >= 1000);
  assert.ok(report.results[1].observedQuietMs >= 300);
  assert.ok(fs.statSync(join(dir, 'busy')).size > 5);
});
