'use strict';

const fs = require('node:fs');
const path = require('node:path');
const observe = require('./observation');
const { describeError } = require('./metadata');

const absent = { error: { code: 'NOT_FOUND', message: 'file not found' } };
const missing = error => ['ENOENT', 'ENOTDIR'].includes(error.code);

// Literal basename rules apply anywhere; slash-separated rules are root-relative.
function excluded(relative, rules) {
  const parts = relative.split(path.sep);
  return rules.some(rule => rule.includes('/') ? parts.join('/') === rule : parts.at(-1) === rule);
}

function directoryOperand(operand) {
  const trailingSeparator = operand.endsWith(path.sep) || (process.platform === 'win32' && operand.endsWith('/'));
  try {
    const stat = fs.lstatSync(path.resolve(operand));
    return stat.isDirectory() || trailingSeparator;
  } catch {
    return trailingSeparator;
  }
}

function directoryMonitor(roots, onRecord, {
  recursive = false, exclude = [], initial = false, pollMs = 1000,
  watch = fs.watch, maxWatchers = 256, onReady, onError,
} = {}) {
  const states = roots.map(root => ({
    root, absolute: path.resolve(root), files: new Map(), errors: new Map(), baseline: true,
  }));
  const watchers = new Map();
  let generation = 0;
  let scan;
  let immediate;
  let paused = false;
  let stopped = false;
  let dirty = true;
  let ready = false;
  const interval = setInterval(request, pollMs);

  function request() {
    dirty = true;
    schedule();
  }

  function schedule() {
    if (!stopped && !paused && !immediate && (scan || dirty)) immediate = setImmediate(step);
  }

  function detach(key, entry) {
    if (watchers.get(key) === entry) watchers.delete(key);
    entry.handle.close();
  }

  function attach(absolute, stat) {
    const existing = watchers.get(absolute);
    const identity = stat.dev + ':' + stat.ino;
    if (existing) {
      if (existing.identity === identity) {
        existing.generation = generation;
        return;
      }
      detach(absolute, existing);
    }
    if (watchers.size >= maxWatchers) return;
    try {
      // Notifications are hints only; reconciliation is independent of filenames.
      const handle = watch(absolute, request);
      const entry = { handle, identity, generation };
      watchers.set(absolute, entry);
      handle.once('close', () => {
        if (watchers.get(absolute) === entry) watchers.delete(absolute);
      });
      handle.on('error', () => detach(absolute, entry));
    } catch {
      // Polling covers unavailable native watches and the watcher cap.
    }
  }

  function label(state, relative) {
    return relative ? path.join(state.root, relative) : state.root;
  }

  function diagnostic(state, relative, error) {
    const previous = state.errors.get(relative);
    if (previous?.error.code === error.code) {
      previous.generation = generation;
      return null;
    }
    state.errors.set(relative, { error, generation });
    return observe({ path: label(state, relative) }, { error }, Date.now());
  }

  function* scanRoot(state) {
    const dirs = [''];
    const inaccessible = new Set();
    let canonicalRoot;
    for (let index = 0; index < dirs.length; index++) {
      const relative = dirs[index];
      const absolute = path.join(state.absolute, relative);
      try {
        const stat = fs.lstatSync(absolute, { bigint: true });
        if (!stat.isDirectory()) {
          if (!relative) yield diagnostic(state, relative, { code: 'NOT_REGULAR_FILE', message: 'expected a non-symlink directory' });
          continue;
        }
        const canonical = fs.realpathSync(absolute);
        if (!relative) canonicalRoot = canonical;
        // A queued directory may have been moved or had an ancestor replaced
        // by a symlink since discovery. Do not walk an aliased subtree.
        if (path.relative(path.join(canonicalRoot, relative), canonical) !== '') continue;
        attach(absolute, stat);
        // Use a bounded directory read buffer. Close handles on cancellation too.
        const dir = fs.opendirSync(absolute);
        try {
          for (let entry; (entry = dir.readSync()) !== null;) {
            const child = path.join(relative, entry.name);
            if (excluded(child, exclude)) { yield; continue; }
            const full = path.join(state.absolute, child);
            let metadata;
            try {
              const stats = fs.lstatSync(full, { bigint: true });
              if (stats.isDirectory() && recursive) dirs.push(child);
              if (stats.isFile()) metadata = { stats };
            } catch (error) {
              if (!missing(error)) {
                inaccessible.add(child);
                yield diagnostic(state, child, describeError(error, full));
              }
            }
            if (metadata) {
              let file = state.files.get(child);
              if (!file) {
                file = { path: label(state, child) };
                state.files.set(child, file);
              }
              file.generation = generation;
              const record = observe(file, metadata, Date.now());
              if (record?.event === 'initial' && !state.baseline) record.event = 'created';
              if (record && (record.event !== 'initial' || initial)) yield record;
            }
            yield;
          }
        } finally { dir.closeSync(); }
      } catch (error) {
        if (!missing(error)) inaccessible.add(relative);
        if (!relative || !missing(error)) yield diagnostic(state, relative, describeError(error, absolute));
      }
      yield;
    }
    function blocked(relative) {
      for (let current = relative; ; current = path.dirname(current)) {
        if (inaccessible.has(current === '.' ? '' : current)) return true;
        if (current === '.' || current === '') return false;
      }
    }
    for (const [relative, file] of state.files) {
      if (file.generation !== generation && !blocked(relative)) {
        state.files.delete(relative);
        yield observe(file, absent, Date.now());
      }
      yield;
    }
    for (const [relative, issue] of state.errors) {
      if (issue.generation !== generation && !blocked(relative)) state.errors.delete(relative);
      yield;
    }
    state.baseline = false;
  }

  function* reconcile() {
    generation++;
    for (const state of states) yield* scanRoot(state);
    for (const [key, watcher] of watchers) {
      if (watcher.generation !== generation) detach(key, watcher);
      yield;
    }
  }

  function step() {
    immediate = null;
    try {
      if (!scan) {
        dirty = false;
        scan = reconcile();
      }
      // Yield regularly even while traversing large, unchanged trees.
      for (let i = 0; i < 64 && !stopped && !paused; i++) {
        const next = scan.next();
        if (next.done) {
          scan = undefined;
          if (!ready) { ready = true; onReady?.(); }
          break;
        }
        if (next.value && onRecord(next.value) === false) paused = true;
      }
      schedule();
    } catch (error) {
      stop();
      if (onError) onError(error);
      else throw error;
    }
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

  function stop() {
    if (stopped) return;
    stopped = true;
    clearInterval(interval);
    clearImmediate(immediate);
    scan?.return();
    for (const [key, watcher] of watchers) detach(key, watcher);
    for (const state of states) { state.files.clear(); state.errors.clear(); }
  }

  schedule();
  return { pause, resume, stop };
}

module.exports = { directoryMonitor, directoryOperand };
