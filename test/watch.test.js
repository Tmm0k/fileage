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
