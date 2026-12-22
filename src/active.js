'use strict';

const monitor = require('./monitor');
const timers = require('node:timers');

const changes = new Set(['changed', 'replaced', 'created', 'deleted', 'recreated']);

function update(result, record) {
  if (result.firstChange) return;
  if (changes.has(record.event)) {
    result.status = 'active';
    result.firstChange = record.event;
    result.error = null;
  } else if (record.error && !result.error) {
    result.status = 'unknown';
    result.error = record.error;
  }
}

function exitCode(results) {
  if (results.some(result => result.status === 'unknown')) return 2;
  return results.some(result => result.status === 'active') ? 0 : 1;
}

function detect(paths, { durationMs, intervalMs }, done, {
  now = process.hrtime.bigint, clock = timers, read, watch, onError,
} = {}) {
  const results = paths.map(path => ({
    path, status: 'quiet', durationMs, intervalMs, firstChange: null, error: null,
  }));
  let timer;
  let deadline;

  function checkDeadline() {
    const remainingNs = deadline - now();
    if (remainingNs > 0n) {
      // Timers may fire early. Round up and recheck against the monotonic clock.
      timer = clock.setTimeout(checkDeadline, Math.ceil(Number(remainingNs) / 1e6));
    } else {
      engine.finish(() => done(results, exitCode(results)));
    }
  }

  const engine = monitor(paths, (record, index) => update(results[index], record), {
    pollMs: intervalMs, read, watch, onError,
    onReady() {
      deadline = now() + BigInt(durationMs) * 1000000n;
      checkDeadline();
    },
  });

  return function cancel() {
    clock.clearTimeout(timer);
    engine.stop();
  };
}

module.exports = detect;
