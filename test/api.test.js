'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { getEventListeners } = require('node:events');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { getFileAge, detectActivity, watchFiles, waitForQuiet } = require('../src');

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

test('watch is lazy, validates immediately and snapshots inputs', async () => {
  const { signal } = new AbortController();
  assert.throws(() => watchFiles([]), TypeError);
  assert.throws(() => watchFiles(file, { intervalMs: 2 }), RangeError);
  assert.throws(() => watchFiles(file, { timeoutMs: 100 }), TypeError);
  const paths = [missing, file, missing];
  const iterator = watchFiles(paths, { signal });
  paths.reverse();
  paths.length = 0;
  assert.equal(getEventListeners(signal, 'abort').length, 0);
  const events = [];
  for await (const event of iterator) {
    events.push(event);
    if (events.length === 3) break;
  }
  assert.deepEqual(events.map(e => [e.path, e.event, e.eventCount]), [
    [missing, 'missing', 0], [file, 'initial', 0], [missing, 'missing', 0],
  ]);
  assert.equal(events[0].error.code, 'NOT_FOUND');
  assert.equal(getEventListeners(signal, 'abort').length, 0);
  assert.equal((await iterator.next()).done, true);
});

test('explicit return settles a pending read, including before the first observation', async () => {
  const iterator = watchFiles(file);
  const read = iterator.next();
  await assert.rejects(iterator.next(), TypeError);
  await iterator.return();
  assert.equal((await read).done, true);
  assert.equal((await iterator.next()).done, true);
});

test('watch abort rejects once before startup, while pending and between reads', async () => {
  for (const stage of ['before', 'pending', 'between']) {
    const controller = new AbortController();
    const { signal } = controller;
    const iterator = watchFiles([file, missing], { signal });
    if (stage === 'between') await iterator.next();
    const read = stage === 'pending' ? iterator.next() : null;
    controller.abort('cancel watch');
    await assert.rejects(read ?? iterator.next(), {
      name: 'AbortError', code: 'ABORT_ERR', cause: 'cancel watch',
    });
    assert.equal((await iterator.next()).done, true);
    assert.equal(getEventListeners(signal, 'abort').length, 0);
  }
});

test('independent consumers survive a peer abort and resume after backpressure', { timeout: 5000 }, async t => {
  const path = join(dir, 'shared');
  fs.writeFileSync(path, 'a');
  const controller = new AbortController();
  const first = watchFiles(path, { signal: controller.signal, intervalMs: 50 });
  const second = watchFiles([path, path], { intervalMs: 50 });
  t.after(() => Promise.all([first.return(), second.return()]));
  await Promise.all([first.next(), second.next()]);
  const pending = first.next();
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await new Promise(resolve => setImmediate(resolve));
  const duplicate = await second.next();
  assert.equal(duplicate.value.eventCount, 0);
  fs.appendFileSync(path, 'b');
  for (let i = 0; i < 2; i++) {
    const { value } = await second.next();
    assert.deepEqual([value.event, value.sizeDeltaBytes, value.eventCount], ['changed', 1, 1]);
  }
});

test('a throwing consumer cleans up and leaves a shared wait running', async () => {
  const controller = new AbortController();
  const { signal } = controller;
  const completion = waitForQuiet(file, { signal, quietMs: 50 });
  await assert.rejects(async () => {
    for await (const event of watchFiles(file, { signal })) throw new Error(event.event);
  }, /initial/);
  assert.equal((await completion).status, 'quiet');
  assert.equal(getEventListeners(signal, 'abort').length, 0);
});

test('editing a returned error cannot change later watch transitions', { timeout: 5000 }, async t => {
  const path = join(dir, 'appears');
  const events = watchFiles(path, { intervalMs: 50 });
  t.after(() => events.return());
  const { value } = await events.next();
  assert.equal(value.event, 'missing');
  value.error.code = 'IO_ERROR';
  fs.writeFileSync(path, 'ready');
  assert.equal((await events.next()).value.event, 'created');
});
