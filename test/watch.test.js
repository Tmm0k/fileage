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
function directory(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'fileage-watch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function launch(t, cwd, args) {
  const child = spawn(process.execPath, [cli, ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
  });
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
  const dir = directory(t);
  const file = join(dir, '-日志');
  fs.writeFileSync(file, 'abc');
  const late = join('later', 'log');
  const { record } = launch(t, dir, ['--json', '--watch', '--', '-日志', late, '-日志']);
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
  fs.mkdirSync(join(dir, 'later'));
  fs.writeFileSync(join(dir, late), 'new');
  assert.equal((await record()).event, 'created');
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
  fs.writeFileSync(file, 'fresh');
  await both('recreated', 5, null);
});

test('pauses on backpressure, retries failed watchers and releases resources', async t => {
  const dir = directory(t);
  const file = join(dir, 'a');
  fs.writeFileSync(file, 'A');
  const output = new EventEmitter();
  const records = [];
  let resume;
  const watchers = [];
  function watch(parent, callback) {
    const watcher = new EventEmitter();
    watcher.close = () => { watcher.closed = true; watcher.emit('close'); };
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
  t.after(stop);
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
  stop();
  stop();
  assert.ok(watchers.every(({ watcher }) => watcher.closed));
  assert.equal(output.listenerCount('drain'), 0);
  assert.equal(records.length, 2);
});

for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  test(`handles ${signal} after human output`, { skip: process.platform === 'win32' }, async t => {
    const dir = directory(t);
    const { child, line, closed } = launch(t, dir, ['--watch', 'absent']);
    assert.match(await line(), /"absent" missing #0: file not found/);
    child.kill(signal);
    assert.deepEqual(await closed, [code, null]);
  });
}

test('a disconnected reader stops the monitor on its next output', async t => {
  const dir = directory(t);
  const { child, line, closed } = launch(t, dir, ['--watch', '--json', 'log']);
  assert.equal(JSON.parse(await line()).event, 'missing');
  child.stdout.destroy();
  fs.writeFileSync(join(dir, 'log'), 'created');
  const timeout = setTimeout(() => child.kill('SIGKILL'), 12000);
  try { assert.deepEqual(await closed, [0, null]); }
  finally { clearTimeout(timeout); }
});

test('termination has a deadline when output cannot drain', { skip: process.platform === 'win32' }, async t => {
  const dir = directory(t);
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
  const child = spawn(process.execPath, ['-e', script, require.resolve('../src/watch')], {
    cwd: dir, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const closed = once(child, 'close');
  const timeout = setTimeout(() => child.kill('SIGKILL'), 12000);
  t.after(() => clearTimeout(timeout));
  const ready = await Promise.race([once(child, 'message'), closed]);
  assert.equal(ready[0], 'paused');
  child.kill('SIGTERM');
  // Drain only after exit: child 'close' can wait for the parent's stream.
  await once(child, 'exit');
  child.stdout.resume();
  assert.deepEqual(await closed, [143, null]);
});
