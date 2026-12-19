'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { getEventListeners } = require('node:events');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { getFileAge, detectActivity, waitForQuiet } = require('../src');

const dir = fs.mkdtempSync(join(tmpdir(), 'fileage-api-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const file = join(dir, 'résumé notes');
const missing = join(dir, 'missing');
fs.writeFileSync(file, 'sample');

test('age results use a shared reference time and preserve errors and duplicates', () => {
  const future = new Date('2100-01-01T00:00:00.000Z');
  fs.utimesSync(file, future, future);
  const results = getFileAge([file, missing, file]);
  assert.equal(results[0].modifiedAt, future.toISOString());
  assert.ok(results[0].ageMs < 0);
  assert.deepEqual(results[0], results[2]);
  assert.deepEqual(results[1], {
    path: missing, status: 'error', error: { code: 'NOT_FOUND', message: 'file not found' },
  });
  assert.equal(getFileAge(file).length, 1);
});

test('invalid inputs throw for age queries and reject for finite operations', async () => {
  for (const paths of [null, 1, '', [], [file, 3], Array(1), 'bad\0path']) {
    assert.throws(() => getFileAge(paths), TypeError);
    await assert.rejects(detectActivity(paths), TypeError);
    await assert.rejects(waitForQuiet(paths), TypeError);
  }
  for (const options of [null, [], { other: true }, { signal: {} }, { intervalMs: '50' }]) {
    await assert.rejects(detectActivity(file, options), TypeError);
    await assert.rejects(waitForQuiet(file, options), TypeError);
  }
  for (const intervalMs of [NaN, Infinity, 49, 50.2, 2147483648]) {
    await assert.rejects(detectActivity(file, { intervalMs }), RangeError);
  }
  await assert.rejects(detectActivity(file, { durationMs: 50, intervalMs: 100 }), RangeError);
  await assert.rejects(waitForQuiet(file, { quietMs: 200, timeoutMs: 200 }), RangeError);
});

test('concurrent finite calls snapshot options and resolve filesystem outcomes', async () => {
  const paths = [file, missing];
  const options = { durationMs: 50 };
  const detection = detectActivity(paths, options);
  paths.reverse();
  options.durationMs = 5000;
  const [results, quiet, timeout, error] = await Promise.all([
    detection,
    waitForQuiet(file, { quietMs: 50 }),
    waitForQuiet([file, missing], { quietMs: 50, timeoutMs: 250 }),
    waitForQuiet(dir),
  ]);
  assert.deepEqual(results.map(r => r.status), ['quiet', 'unknown']);
  assert.equal(results[0].durationMs, 50);
  assert.equal(results[1].error.code, 'NOT_FOUND');
  assert.equal(quiet.status, 'quiet');
  assert.equal(timeout.status, 'timeout');
  assert.equal(timeout.results[1].error.code, 'NOT_FOUND');
  assert.equal(error.status, 'error');
  assert.equal(error.results[0].error.code, 'IS_DIRECTORY');
});

test('aborting finite operations rejects once and releases shared listeners', async () => {
  const controller = new AbortController();
  const { signal } = controller;
  const reason = new Error('stop sampling');
  const expected = { name: 'AbortError', code: 'ABORT_ERR', cause: reason };
  const operations = Array.from({ length: 12 }, (_, i) =>
    i % 2 ? detectActivity(file, { signal }) : waitForQuiet(missing, { signal }));
  controller.abort(reason);
  for (const operation of operations) await assert.rejects(operation, expected);
  await assert.rejects(detectActivity(file, { signal }), expected);
  await assert.rejects(waitForQuiet(file, { signal }), expected);
  assert.equal(getEventListeners(signal, 'abort').length, 0);
});

test('completion detaches listeners without cancelling another caller', async () => {
  const controller = new AbortController();
  const { signal } = controller;
  const waiting = waitForQuiet(missing, { signal });
  const complete = await detectActivity(file, { signal, durationMs: 50 });
  assert.equal(complete[0].status, 'quiet');
  controller.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
  assert.equal(getEventListeners(signal, 'abort').length, 0);
});
