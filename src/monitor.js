'use strict';

const fs = require('node:fs');
const { dirname, basename } = require('node:path');
const readMetadata = require('./metadata');
const observe = require('./observation');

// Deliver transitions by operand index. Returning false pauses sampling until resume().
module.exports = function monitor(paths, onRecord, {
  watch = fs.watch, pollMs = 1000, read = readMetadata, onReady, onError, logExcludes,
} = {}) {
  const states = paths.map((path, index) => ({ path, index, name: basename(path) }));
  const groups = new Map();
  for (const state of states) {
    const parent = dirname(state.path);
    if (!groups.has(parent)) groups.set(parent, { states: [], watcher: null });
    groups.get(parent).states.push(state);
  }

  // A Set bounds pending work to one entry per operand. Initial insertion order
  // also keeps all initial records ahead of rechecks, including across drains.
  const pending = new Set(states);
  let immediate;
  let paused = false;
  let stopped = false;
  let remaining = states.length;
  let onComplete;
  let onVerified;

  function schedule() {
    if (!stopped && !paused && !immediate && pending.size) immediate = setImmediate(check);
  }

  function check() {
    immediate = null;
    try {
      sample();
    } catch (error) {
      stop();
      if (!onError) throw error;
      onError(error);
    }
  }

  function sample() {
    const state = pending.values().next().value;
    pending.delete(state);
    const metadata = read(state.path, { bigint: true });
    if (logExcludes?.(null, metadata.stats)) {
      throw new Error(`watched operand now aliases the log: ${JSON.stringify(state.path)}`);
    }
    const record = observe(state, metadata, Date.now());
    if (record) paused = onRecord(record, state.index) === false;
    if (stopped) return;
    if (remaining && --remaining === 0) onReady?.();
    if (onVerified && !pending.size) {
      const done = onVerified;
      onVerified = null;
      done();
    }
    if (onComplete && !pending.size) {
      stop();
      onComplete();
      return;
    }
    schedule();
  }

  function pause() {
    paused = true;
    clearImmediate(immediate);
    immediate = null;
  }

  function resume() {
    paused = false;
    schedule();
  }

  function attach(parent, group) {
    if (group.watcher) return;
    try {
      const watcher = watch(parent, (event, name) => {
        if (stopped || onComplete) return;
        for (const state of group.states) {
          if (name == null || name === state.name) pending.add(state);
        }
        schedule();
      });
      group.watcher = watcher;
      function detach() {
        if (group.watcher === watcher) group.watcher = null;
      }
      watcher.once('close', detach);
      watcher.on('error', () => {
        // A failed native handle can already be closed without a close event.
        detach();
        watcher.close();
      });
    } catch {
      // Missing parents and unavailable native watches are retried on each poll.
    }
  }

  function reconcile() {
    for (const [parent, group] of groups) attach(parent, group);
    if (onVerified) return;
    for (const state of states) pending.add(state);
    schedule();
  }

  reconcile();
  const timer = setInterval(reconcile, pollMs);
  function stop() {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    clearImmediate(immediate);
    pending.clear();
    for (const group of groups.values()) group.watcher?.close();
  };

  // Freeze the queue at the deadline. Yield between final reads so signals
  // can still cancel a large batch, even under continuous notifications.
  function finish(done) {
    if (stopped || onComplete) return;
    onComplete = done;
    clearInterval(timer);
    pending.clear();
    for (const state of states) pending.add(state);
    schedule();
  }

  // A verification pass replaces periodic scans until it drains. Native hints
  // can still queue another read of a path already checked in this pass.
  function verify(done) {
    if (stopped || onComplete || onVerified) return;
    onVerified = done;
    for (const state of states) pending.add(state);
    schedule();
  }

  return { stop, pause, resume, finish, verify };
};
