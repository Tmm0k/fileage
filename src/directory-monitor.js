'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const observe = require('./observation');
const { describeError } = require('./metadata');

const absent = { error: { code: 'NOT_FOUND', message: 'file not found' } };
const missing = error => ['ENOENT', 'ENOTDIR'].includes(error.code);

// Literal basename rules apply anywhere; slash-separated rules are root-relative.
function excluded(relative, rules) {
  const parts = relative.split(path.sep);
  return rules.some(rule => rule.includes('/') ? parts.join('/') === rule : parts.at(-1) === rule);
}

// On POSIX the kernel must traverse an intermediate component before "..".
// Normalizing first can skip a missing component or walk the wrong symlink parent.
function directoryRoot(root) {
  if (process.platform !== 'win32' && root.split('/').includes('..')) {
    const base = root.replace(/\/+$/, '');
    const absolute = path.isAbsolute(base) ? base : process.cwd() + '/' + base;
    return { absolute, labelBase: base, realpath: fs.realpathSync.native };
  }
  return { absolute: path.resolve(root), realpath: fs.realpathSync };
}

function directoryOperand(operand) {
  const trailingSeparator = operand.endsWith(path.sep) || (process.platform === 'win32' && operand.endsWith('/'));
  try {
    const stat = fs.lstatSync(directoryRoot(operand).absolute);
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
    root, ...directoryRoot(root), files: new Map(), errors: new Map(), baseline: true,
  }));
  const watchers = new Map();
  const failedWatches = new Map();
  let generation = 0;
  let scan;
  let immediate;
  let delayed;
  let nextScanAt = 0;
  let scanStartedAt = 0;
  let batch = 0;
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
    if (stopped || paused || immediate || delayed || (!scan && !dirty)) return;
    const delay = scan ? 0 : nextScanAt - performance.now();
    if (delay > 0) {
      delayed = setTimeout(() => { delayed = null; schedule(); }, Math.ceil(delay));
    } else {
      immediate = setImmediate(step);
    }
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
    const failed = failedWatches.get(absolute);
    if (failed?.identity === identity) {
      failed.generation = generation;
      if (performance.now() < failed.retryAt) return;
    }
    if (watchers.size >= maxWatchers) return;
    function backoff() {
      failedWatches.set(absolute, {
        identity, generation,
        retryAt: performance.now() + Math.min(5000, Math.max(250, pollMs * 5)),
      });
    }
    try {
      // Notifications are hints only; reconciliation is independent of filenames.
      const handle = watch(absolute, (event, filename) => {
        failedWatches.delete(absolute);
        // Only discard a named hint when every applicable root filters it.
        // Unnamed/ambiguous hints still request reconciliation.
        if (typeof filename === 'string' && filename && !path.isAbsolute(filename)) {
          const affected = path.resolve(absolute, filename);
          const applicable = states.filter(state => {
            const relative = path.relative(state.absolute, affected);
            return relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
          });
          if (applicable.length && applicable.every(state => {
            const parts = path.relative(state.absolute, affected).split(path.sep);
            return parts.some((_, i) => excluded(parts.slice(0, i + 1).join(path.sep), exclude));
          })) return;
        }
        request();
      });
      const entry = { handle, identity, generation };
      watchers.set(absolute, entry);
      handle.once('close', () => {
        if (watchers.get(absolute) === entry) watchers.delete(absolute);
      });
      handle.on('error', () => {
        if (watchers.get(absolute) !== entry) return;
        backoff();
        detach(absolute, entry);
      });
    } catch {
      // Polling covers unavailable native watches and the watcher cap.
      backoff();
    }
  }

  function label(state, relative) {
    if (!relative) return state.root;
    return state.labelBase ? state.labelBase + '/' + relative : path.join(state.root, relative);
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
    // Child names come from directory entries and are already root-relative.
    const prefix = state.absolute.endsWith(path.sep) ? state.absolute : state.absolute + path.sep;
    const dirs = [{ relative: '' }];
    const inaccessible = new Set();
    let canonicalRoot;
    for (let index = 0; index < dirs.length; index++) {
      const { relative, identity } = dirs[index];
      const absolute = relative ? prefix + relative : state.absolute;
      try {
        const stat = fs.lstatSync(absolute, { bigint: true });
        if (!stat.isDirectory()) {
          if (!relative) yield diagnostic(state, relative, { code: 'NOT_REGULAR_FILE', message: 'expected a non-symlink directory' });
          continue;
        }
        if (identity && identity !== stat.dev + ':' + stat.ino) {
          inaccessible.add(relative);
          request();
          continue;
        }
        const canonical = state.realpath(absolute);
        if (!relative) canonicalRoot = canonical;
        // A queued directory may have been moved or had an ancestor replaced
        // by a symlink since discovery. Do not walk an aliased subtree.
        if (path.relative(path.join(canonicalRoot, relative), canonical) !== '') continue;
        attach(absolute, stat);
        // Use a bounded directory read buffer. Close handles on cancellation too.
        const dir = fs.opendirSync(absolute);
        try {
          let verifiedBatch = -1;
          function stillCurrent() {
            const current = fs.lstatSync(absolute, { bigint: true });
            return current.isDirectory() && current.dev === stat.dev && current.ino === stat.ino &&
              state.realpath(absolute) === canonical;
          }
          for (;;) {
            // A paused/yielded scan may hold a handle to a directory that was
            // renamed or replaced. Avoid sampling children via its new path.
            if (verifiedBatch !== batch) {
              verifiedBatch = batch;
              if (!stillCurrent()) {
                inaccessible.add(relative);
                request();
                break;
              }
            }
            const entry = dir.readSync();
            if (!entry) {
              if (!stillCurrent()) { inaccessible.add(relative); request(); }
              break;
            }
            const child = path.join(relative, entry.name);
            if (excluded(child, exclude)) { yield; continue; }
            const full = prefix + child;
            let metadata;
            try {
              const stats = fs.lstatSync(full, { bigint: true });
              if (stats.isDirectory() && recursive) dirs.push({ relative: child, identity: stats.dev + ':' + stats.ino });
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
        } catch (error) {
          inaccessible.add(relative);
          if (missing(error)) request();
          else yield diagnostic(state, relative, describeError(error, absolute));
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
    for (const [key, failed] of failedWatches) {
      if (failed.generation !== generation && !watchers.has(key)) failedWatches.delete(key);
      yield;
    }
  }

  function step() {
    immediate = null;
    try {
      if (!scan) {
        dirty = false;
        scanStartedAt = performance.now();
        scan = reconcile();
      }
      // Yield regularly even while traversing large, unchanged trees.
      batch++;
      for (let i = 0; i < 64 && !stopped && !paused; i++) {
        const next = scan.next();
        if (next.done) {
          scan = undefined;
          // Bound rescan pressure during sustained native hints. For large
          // trees allow a cooldown proportional to the cost of the last pass.
          const now = performance.now();
          nextScanAt = now + Math.min(pollMs, Math.max(50, now - scanStartedAt));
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
    clearTimeout(delayed);
    immediate = delayed = null;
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
    clearTimeout(delayed);
    scan?.return();
    for (const [key, watcher] of watchers) detach(key, watcher);
    failedWatches.clear();
    for (const state of states) { state.files.clear(); state.errors.clear(); }
  }

  schedule();
  return { pause, resume, stop };
}

module.exports = { directoryMonitor, directoryOperand };
