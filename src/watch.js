'use strict';

const fs = require('node:fs');
const { dirname, basename } = require('node:path');
const readMetadata = require('./metadata');
const observe = require('./observation');

function humanLine(record) {
  const { observedAt, path, event, modifiedAt, sizeBytes, sizeDeltaBytes, eventCount, error } = record;
  const details = error ? error.message : `mtime ${modifiedAt}, ${sizeBytes} B`;
  const previous = record.previousSizeBytes === null ? '' : `, previous ${record.previousSizeBytes} B`;
  const delta = sizeDeltaBytes === null ? '' : `, delta ${sizeDeltaBytes >= 0 ? '+' : ''}${sizeDeltaBytes} B`;
  return `${observedAt} ${JSON.stringify(path)} ${event} #${eventCount}: ${details}${previous}${delta}`;
}

function monitor(paths, json, output, { watch = fs.watch, pollMs = 1000 } = {}) {
  const states = paths.map(path => ({ path, name: basename(path) }));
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
    if (record) {
      const line = json ? JSON.stringify(record) : humanLine(record);
      paused = !output.write(line + '\n');
    }
    schedule();
  }

  function drain() {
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

  output.on('drain', drain);
  reconcile();
  const timer = setInterval(reconcile, pollMs);
  return function stop() {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    clearImmediate(immediate);
    output.off('drain', drain);
    pending.clear();
    for (const group of groups.values()) group.watcher?.close();
  };
}

function runWatch(paths, json) {
  // Redirected stdout can write synchronously on Windows. Keep blocking writes
  // off the event loop so a stalled reader cannot prevent signal handling.
  const output = process.platform === 'win32' && !process.stdout.isTTY
    ? fs.createWriteStream(null, { fd: 1, autoClose: false })
    : process.stdout;
  const stop = monitor(paths, json, output);
  let stopped = false;

  function finish(code) {
    if (stopped) return;
    stopped = true;
    stop();
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
    process.exitCode = code;
    // Give already accepted output a bounded opportunity to flush.
    if (output.writableLength) setTimeout(() => process.exit(code), 250).unref();
  }
  function interrupt() { finish(130); }
  function terminate() { finish(143); }
  output.once('error', error => {
    if (['EPIPE', 'ECONNRESET'].includes(error.code)) finish(0);
    else {
      console.error(`fileage: output: ${error.message}`);
      finish(1);
    }
  });
  output.once('close', () => finish(0));
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', terminate);
}

module.exports = { monitor, runWatch };
