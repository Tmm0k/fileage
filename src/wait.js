'use strict';

const timers = require('node:timers');
const monitor = require('./monitor');

const nsPerMs = 1000000n;
const exitCodes = { quiet: 0, timeout: 1, error: 2 };

module.exports = function wait(paths, { quietMs, timeoutMs, intervalMs }, done, {
  now = process.hrtime.bigint, clock = timers, read, watch, onError,
} = {}) {
  const start = now();
  const deadline = start + BigInt(timeoutMs) * nsPerMs;
  const period = BigInt(quietMs) * nsPerMs;
  const states = paths.map(path => ({ path, since: null, error: null }));
  let unavailable = paths.length;
  let candidate = null;
  let timer;
  let verifying = false;
  let stopped = false;

  function cancel() {
    if (stopped) return;
    stopped = true;
    clock.clearTimeout(timer);
    engine.stop();
  }

  function complete(status, time) {
    cancel();
    const cutoff = time < deadline ? time : deadline;
    const results = states.map(({ path, since, error }) => ({
      path, observedQuietMs: since === null ? null : Number((cutoff - since) / nsPerMs), error,
    }));
    done({
      status, quietMs, timeoutMs, intervalMs,
      elapsedMs: Number((time - start) / nsPerMs), results,
    }, exitCodes[status]);
  }

  function schedule(time) {
    clock.clearTimeout(timer);
    const target = !verifying && candidate !== null && candidate < deadline ? candidate : deadline;
    timer = clock.setTimeout(check, Math.ceil(Number(target - time) / 1e6));
  }

  function check() {
    if (stopped) return;
    const time = now();
    if (time >= deadline) return complete('timeout', time);
    if (!verifying && candidate !== null && time >= candidate) {
      const expected = candidate;
      verifying = true;
      engine.verify(() => {
        verifying = false;
        const end = now();
        if (end >= deadline) return complete('timeout', end);
        if (candidate === expected) return complete('quiet', end);
        check();
      });
    }
    schedule(time);
  }

  function transition(record, index) {
    const time = now();
    if (time >= deadline) return complete('timeout', time);
    const state = states[index];
    state.error = record.error;
    if (record.error) {
      if (state.since !== null) unavailable++;
      state.since = null;
      candidate = null;
      if (record.event === 'error') return complete('error', time);
    } else {
      // Only transitions reach this callback. The latest successful transition
      // starts the earliest possible quiet window shared by every operand.
      if (state.since === null) unavailable--;
      state.since = time;
      if (!unavailable) candidate = time + period;
    }
    if (!verifying) schedule(time);
  }

  const engine = monitor(paths, transition, { read, watch, onError, pollMs: intervalMs });
  schedule(now());
  return cancel;
};
