'use strict';

const fs = require('node:fs');
const { dirname, basename } = require('node:path');
const readMetadata = require('./metadata');
const observe = require('./observation');

// Deliver transitions by operand index. Returning false pauses sampling until resume().
module.exports = function monitor(paths, onRecord, { watch = fs.watch, pollMs = 1000 } = {}) {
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

  function schedule() {
    if (!stopped && !paused && !immediate && pending.size) immediate = setImmediate(check);
  }

  function check() {
    immediate = null;
    const state = pending.values().next().value;
    pending.delete(state);
    const metadata = readMetadata(state.path, { bigint: true });
    const record = observe(state, metadata, Date.now());
    if (record) paused = onRecord(record, state.index) === false;
    schedule();
  }

  function resume() {
    paused = false;
    schedule();
  }

  function attach(parent, group) {
    if (group.watcher) return;
    try {
      const watcher = watch(parent, (event, name) => {
        if (stopped) return;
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
  return { stop, resume };
};
