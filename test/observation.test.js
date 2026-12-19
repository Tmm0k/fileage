'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const observe = require('../src/observation');

test('compares full precision metadata and counts emitted transitions per operand', () => {
  const state = { path: 'file' };
  const now = Date.UTC(2024, 0, 2);
  const stamp = new Date(now).toISOString();
  const file = { dev: 1n, ino: 2n ** 56n, size: 12n, mtimeNs: BigInt(now) * 1000000n, mtime: new Date(now) };
  function present(stats) { return observe(state, { stats }, now); }
  function absent(code) { return observe(state, { error: { code, message: code } }, now); }
  const initial = { path: 'file', event: 'initial', observedAt: stamp, modifiedAt: stamp, sizeBytes: 12,
    previousSizeBytes: null, sizeDeltaBytes: null, eventCount: 0, error: null };
  assert.deepEqual(present(file), initial);
  assert.equal(present({ ...file }), null);
  const overwritten = { ...file, mtimeNs: file.mtimeNs + 1n };
  assert.deepEqual(present(overwritten), { ...initial, event: 'changed', previousSizeBytes: 12,
    sizeDeltaBytes: 0, eventCount: 1 });
  assert.deepEqual(present({ ...file, ino: file.ino + 1n, size: 2n }), {
    ...initial, event: 'replaced', sizeBytes: 2, previousSizeBytes: 12, sizeDeltaBytes: -10, eventCount: 2,
  });
  assert.deepEqual(absent('NOT_FOUND'), { ...initial, event: 'deleted', modifiedAt: null, sizeBytes: null,
    previousSizeBytes: 2, eventCount: 3, error: { code: 'NOT_FOUND', message: 'NOT_FOUND' } });
  assert.equal(absent('NOT_FOUND'), null);
  assert.deepEqual(present(file), { ...initial, event: 'recreated', eventCount: 4 });
  assert.equal(absent('PERMISSION_DENIED').previousSizeBytes, 12);
  assert.equal(absent('PERMISSION_DENIED'), null);
  assert.deepEqual(present(file), { ...initial, event: 'recovered', eventCount: 6 });

  const other = { path: 'file' };
  const missing = observe(other, { error: { code: 'DANGLING_SYMLINK', message: 'missing' } }, now);
  assert.equal(missing.event, 'missing');
  assert.equal(missing.eventCount, 0);
  assert.deepEqual(observe(other, { stats: file }, now), { ...initial, event: 'created', eventCount: 1 });
});
