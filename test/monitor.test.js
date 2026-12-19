'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const monitor = require('../src/monitor');

test('verification repeats unchanged reads and drains hints for earlier operands', async t => {
  const reads = [];
  const events = [];
  let notify;
  let ready;
  const baseline = new Promise(resolve => { ready = resolve; });
  const engine = monitor(['a', 'b'], record => events.push(record.event), {
    onReady: ready,
    pollMs: 60000,
    watch(parent, callback) {
      notify = callback;
      const watcher = new EventEmitter();
      watcher.close = () => watcher.emit('close');
      return watcher;
    },
    read(path) {
      reads.push(path);
      if (reads.length === 4) {
        notify('change', 'a');
        notify('change', 'a');
      }
      return { stats: { mtime: new Date(0), mtimeNs: 0n, size: 1n, dev: 1n, ino: 2n } };
    },
  });
  t.after(engine.stop);
  await baseline;
  await new Promise(resolve => engine.verify(resolve));
  assert.deepEqual(reads, ['a', 'b', 'a', 'b', 'a']);
  await new Promise(resolve => engine.verify(resolve));
  assert.deepEqual(reads.slice(5), ['a', 'b']);
  assert.deepEqual(events, ['initial', 'initial']);
});
