'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { setImmediate: nextTurn } = require('node:timers/promises');
const detect = require('../src/active');

const settings = { durationMs: 60000, intervalMs: 60000 };
const file = { stats: { dev: 1n, ino: 2n ** 56n, mtime: new Date(0), mtimeNs: 0n, size: 12n } };
const missing = { error: { code: 'NOT_FOUND', message: 'file not found' } };
const denied = { error: { code: 'PERMISSION_DENIED', message: 'permission denied' } };

// Drive deadline callbacks and filesystem notifications independently of wall time.
async function windowFor(t, paths, samples) {
  const events = new EventEmitter();
  const watcher = new EventEmitter();
  watcher.close = () => { watcher.closed = true; };
  let notify;
  let now = 0n;
  let timer;
  let reads = 0;
  const ready = once(events, 'ready');
  const completed = once(events, 'done');
  const cancel = detect(paths, settings, (...args) => events.emit('done', ...args), {
    now: () => now,
    clock: {
      setTimeout(fn, delay) {
        timer = { fn, delay };
        events.emit('ready');
        return timer;
      },
      clearTimeout() { timer = null; },
    },
    watch(parent, callback) {
      notify = callback;
      return watcher;
    },
    read() { return samples[reads++]; },
  });
  t.after(cancel);
  await ready;
  assert.equal(reads, paths.length);
  assert.equal(timer.delay, settings.durationMs);
  return {
    watcher, cancel, completed,
    get reads() { return reads; },
    get timer() { return timer; },
    async hint() {
      notify('change', null);
      notify('change', null);
      await nextTurn();
    },
    advance(ns) {
      now += ns;
      timer.fn();
    },
  };
}

test('deadline rechecks early timers and samples every operand even without a hint', async t => {
  const changed = { stats: { ...file.stats, mtimeNs: 1n } };
  const replaced = { stats: { ...file.stats, ino: file.stats.ino + 1n } };
  const paths = ['a', 'b', 'a', 'c', 'd', 'e'];
  const run = await windowFor(t, paths, [
    file, file, file, file, missing, file,
    changed, replaced, changed, file, file, missing,
  ]);
  run.advance(59999999999n);
  assert.equal(run.timer.delay, 1);
  assert.equal(run.reads, paths.length);
  run.advance(1n);
  const [results, code] = await run.completed;
  assert.equal(code, 0);
  assert.equal(run.reads, 2 * paths.length);
  assert.ok(run.watcher.closed);
  const first = ['changed', 'replaced', 'changed', null, 'created', 'deleted'];
  assert.deepEqual(results, paths.map((path, i) => ({
    path, ...settings, status: first[i] ? 'active' : 'quiet', firstChange: first[i], error: null,
  })));
});

test('retains intermittent activity and the first error across recovery', async t => {
  const run = await windowFor(t, ['log', 'other'], [
    file, denied, { stats: { ...file.stats, size: 0n } }, file, denied, file,
  ]);
  await run.hint();
  await nextTurn();
  assert.equal(run.reads, 4);
  run.advance(60000000000n);
  const [results, code] = await run.completed;
  assert.equal(code, 2);
  assert.deepEqual(results, [
    { path: 'log', ...settings, status: 'active', firstChange: 'changed', error: null },
    { path: 'other', ...settings, status: 'unknown', firstChange: null, error: denied.error },
  ]);
});

test('polling remains usable after native failure and recovery alone is inconclusive', async t => {
  const run = await windowFor(t, ['a', 'b'], [file, denied, file, file]);
  run.watcher.emit('error', new Error('failed'));
  run.advance(60000000000n);
  const [results, code] = await run.completed;
  assert.equal(code, 2);
  assert.deepEqual(results.map(result => result.status), ['quiet', 'unknown']);
});

test('cancellation clears the timer and pending final sweep', async t => {
  const run = await windowFor(t, ['a'], [file]);
  run.advance(60000000000n);
  run.cancel();
  await nextTurn();
  assert.equal(run.reads, 1);
  assert.equal(run.timer, null);
  assert.ok(run.watcher.closed);
});
