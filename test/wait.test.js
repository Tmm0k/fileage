'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { setImmediate: nextTurn } = require('node:timers/promises');
const wait = require('../src/wait');

const settings = { quietMs: 100, timeoutMs: 500, intervalMs: 100 };
const stats = { dev: 1n, ino: 2n ** 56n, mtime: new Date(0), mtimeNs: 0n, size: 7n };
const file = { stats };
const missing = { error: { code: 'NOT_FOUND', message: 'file not found' } };
const denied = { error: { code: 'PERMISSION_DENIED', message: 'permission denied' } };

function scenario(t, initial) {
  const paths = Object.keys(initial);
  const samples = new Map(Object.entries(initial));
  const watcher = new EventEmitter();
  watcher.close = () => { watcher.closed = true; };
  let time = 0n;
  let timer;
  let notify;
  let result;
  let reads = 0;
  const cancel = wait(paths, settings, (report, code) => {
    assert.equal(result, undefined);
    result = { report, code };
  }, {
    now: () => time,
    clock: {
      setTimeout(fn, delay) {
        assert.equal(timer, undefined);
        timer = { fn, delay };
        return timer;
      },
      clearTimeout(handle) {
        if (handle === timer) timer = undefined;
      },
    },
    watch(parent, callback) {
      notify = callback;
      return watcher;
    },
    read(path) {
      reads++;
      return samples.get(path);
    },
  });
  t.after(cancel);
  return {
    cancel, samples, watcher,
    get timer() { return timer; },
    get reads() { return reads; },
    get result() { return result; },
    setTime(ms) { time = BigInt(ms) * 1000000n; },
    fire(ms) {
      this.setTime(ms);
      const { fn } = timer;
      timer = undefined;
      fn();
    },
    async change(ms, name, sample) {
      this.setTime(ms);
      samples.set(name, sample);
      notify('change', name);
      await nextTurn();
    },
    async sweep() {
      for (const path of paths) await nextTurn();
    },
  };
}

test('requires concurrent quiet and ignores hints without metadata changes', async t => {
  const run = scenario(t, { a: file, b: file });
  await run.sweep();
  await run.change(80, 'b', { stats: { ...stats, mtimeNs: 1n } });
  await run.change(150, 'a', { stats: { ...stats, size: 0n } });
  await run.change(170, 'a', { stats: { ...stats, size: 0n } });
  run.fire(249);
  assert.equal(run.timer.delay, 1);
  assert.equal(run.result, undefined);
  run.fire(250);
  await run.sweep();
  assert.deepEqual(run.result, { code: 0, report: {
    ...settings, status: 'quiet', elapsedMs: 250,
    results: [
      { path: 'a', observedQuietMs: 100, error: null },
      { path: 'b', observedQuietMs: 170, error: null },
    ],
  } });
  assert.ok(run.watcher.closed);
  assert.equal(run.timer, undefined);
});

test('a replacement discovered during verification starts a fresh period', async t => {
  const run = scenario(t, { a: file });
  await run.sweep();
  run.samples.set('a', { stats: { ...stats, ino: stats.ino + 1n } });
  run.fire(100);
  await run.sweep();
  assert.equal(run.result, undefined);
  assert.equal(run.timer.delay, 100);
  run.fire(200);
  await run.sweep();
  assert.equal(run.result.code, 0);
  assert.equal(run.result.report.results[0].observedQuietMs, 100);
  assert.equal(run.reads, 3);
});

test('missing, created, deleted and recreated files lose quiet history', async t => {
  const run = scenario(t, { a: missing });
  await run.sweep();
  assert.equal(run.timer.delay, 500);
  await run.change(70, 'a', file);
  run.samples.set('a', missing);
  run.fire(170);
  await run.sweep();
  assert.equal(run.timer.delay, 330);
  await run.change(220, 'a', file);
  run.fire(320);
  await run.sweep();
  assert.equal(run.result.code, 0);
  assert.equal(run.result.report.results[0].observedQuietMs, 100);
});

test('timeout caps diagnostic time and retains the missing operand error', async t => {
  const run = scenario(t, { a: file, b: missing });
  await run.sweep();
  run.fire(505);
  assert.deepEqual(run.result, { code: 1, report: {
    ...settings, status: 'timeout', elapsedMs: 505,
    results: [
      { path: 'a', observedQuietMs: 500, error: null },
      { path: 'b', observedQuietMs: null, error: missing.error },
    ],
  } });
});

test('absolute deadline wins even on the last unchanged verification read', async t => {
  const run = scenario(t, { a: file, b: file });
  await run.sweep();
  run.fire(499);
  await nextTurn();
  assert.equal(run.timer.delay, 1);
  run.setTime(500);
  await nextTurn();
  assert.equal(run.result.code, 1);
  assert.equal(run.result.report.status, 'timeout');
});

test('permission denial stops immediately and leaves unsampled paths unset', async t => {
  const run = scenario(t, { a: denied, b: file });
  await run.sweep();
  assert.equal(run.reads, 1);
  assert.equal(run.result.code, 2);
  assert.equal(run.result.report.status, 'error');
  assert.deepEqual(run.result.report.results, [
    { path: 'a', observedQuietMs: null, error: denied.error },
    { path: 'b', observedQuietMs: null, error: null },
  ]);
});

test('cancellation stops baseline and verification reads without reporting', async t => {
  for (const verifying of [false, true]) {
    const run = scenario(t, { a: file, b: file });
    if (verifying) {
      await run.sweep();
      run.fire(100);
    }
    await nextTurn();
    run.cancel();
    await nextTurn();
    assert.equal(run.reads, verifying ? 3 : 1);
    assert.equal(run.timer, undefined);
    assert.ok(run.watcher.closed);
    assert.equal(run.result, undefined);
  }
});
