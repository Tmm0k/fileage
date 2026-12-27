'use strict';

const assert = require('node:assert/strict');

function processState() {
  return {
    exitCode: process.exitCode,
    interrupt: process.listeners('SIGINT'),
    terminate: process.listeners('SIGTERM'),
  };
}

async function consume() {
  const before = processState();
  const api = process.argv[2] === 'esm' ? await import('fileage-cli') : require('fileage-cli');
  assert.deepEqual(Object.keys(api).sort(), ['detectActivity', 'getFileAge', 'waitForQuiet', 'watchFiles']);
  const path = 'sample.txt';
  assert.equal(api.getFileAge(path)[0].status, 'ok');
  const events = api.watchFiles(path);
  try {
    assert.equal((await events.next()).value.event, 'initial');
    const activity = api.detectActivity(path, { durationMs: 100 });
    const quiet = api.waitForQuiet(path, { quietMs: 100 });
    assert.deepEqual(processState(), before);
    assert.equal((await activity)[0].status, 'quiet');
    assert.equal((await quiet).status, 'quiet');
  } finally {
    await events.return();
  }
  const directoryEvents = api.watchFiles('.', { directories: true, initial: true, exclude: ['node_modules'] });
  try {
    const { value } = await directoryEvents.next();
    assert.equal(value.event, 'initial');
  } finally {
    await directoryEvents.return();
  }
  assert.deepEqual(processState(), before);
}

// A pending Promise alone cannot keep Node alive. Detect premature exit too.
let completed = false;
process.on('exit', () => assert.ok(completed));
consume().then(() => { completed = true; });
