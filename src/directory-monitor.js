'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { loadIgnore, IgnoreError, devPreset } = require('./ignore');
const observe = require('./observation');
const { describeError } = require('./metadata');

const maxPendingParents = 256;
const maxAuditTicks = 4;
const rebuildTicks = 30;
const batchSteps = 64;
const bigintStatOptions = { bigint: true };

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
  // macOS's native resolver performs the same filesystem canonicalization
  // without the JS resolver's repeated component/string handling. Keep the
  // established resolver on other platforms (notably musl and Windows).
  const realpath = process.platform === 'darwin' ? fs.realpathSync.native : fs.realpathSync;
  return { absolute: path.resolve(root), realpath };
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
  recursive = false, ignoreFiles = false, ignorePreset, exclude = [], initial = false, pollMs = 1000,
  watch = fs.watch, maxWatchers = 256, onReady, onError, logExcludes,
  clock = globalThis, now = () => performance.now(),
} = {}) {
  // Compile once per watch. The preset only matches directories.
  const preset = ignorePreset === 'dev' ? devPreset() : null;
  function ignored(state, child, directory) {
    return state.ignore?.(child, directory) || (directory && preset?.(child, true));
  }

  const states = roots.map(root => ({
    root, ...directoryRoot(root),
    files: new Map(), errors: new Map(), directories: new Map(), baseline: true,
  }));
  const watchers = new Map();
  const failedWatches = new Map();
  let generation = 0;
  let scan;
  let immediate;
  let delayed;
  let nextScanAt = 0;
  let scanStartedAt = 0;
  let rebuilding = false;
  let batch = 0;
  let remaining;
  let paused = false;
  let stopped = false;
  // One queued parent per watched directory, regardless of hint volume.
  const pending = new Set();
  // Local failures and topology changes only invalidate their own root.
  const retries = new Set();
  let full = true;
  let polling = false;
  let ticks = 0;
  let auditEvery = 1;
  let ready = false;
  const interval = clock.setInterval(() => {
    polling = true;
    clock.clearTimeout(delayed);
    delayed = null;
    schedule();
  }, pollMs);

  function request() {
    full = true;
    pending.clear();
    schedule();
  }

  function schedule() {
    if (stopped || paused || immediate || delayed) return;
    if (!scan && !full && !polling && !pending.size && !retries.size) return;
    const delay = scan || polling ? 0 : nextScanAt - now();
    if (delay > 0) {
      delayed = clock.setTimeout(() => { delayed = null; schedule(); }, Math.ceil(delay));
    } else {
      immediate = clock.setImmediate(step);
    }
  }

  function detach(key, entry) {
    if (watchers.get(key) === entry) watchers.delete(key);
    entry.handle.close();
  }

  function attach(absolute, stat, canonical) {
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
      if (now() < failed.retryAt) return;
    }
    if (watchers.size >= maxWatchers) return;
    function backoff() {
      failedWatches.set(absolute, {
        identity, generation,
        retryAt: now() + Math.min(5000, Math.max(250, pollMs * 5)),
      });
    }
    try {
      // Notifications are hints only; reconciliation is independent of filenames.
      const handle = watch(absolute, (event, filename) => {
        if (stopped || watchers.get(absolute) !== entry) return;
        if (logExcludes && typeof filename === 'string' && filename &&
            path.basename(filename) === filename && logExcludes(path.join(canonical, filename))) return;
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
            return parts.some((_, i) => {
              const child = parts.slice(0, i + 1).join(path.sep);
              // A named hint does not tell us the final component's type.
              // Reconcile ambiguous directory-only matches (including deletions).
              return excluded(child, exclude) || ignored(state, child, i < parts.length - 1);
            });
          })) return;
        }
        if (typeof filename !== 'string' || !filename || filename === '.' ||
            filename === '..' || path.basename(filename) !== filename) {
          request();
        } else if (!full) {
          pending.add(absolute);
          if (pending.size >= maxPendingParents) request();
          else schedule();
        }
      });
      const entry = { handle, identity, generation };
      failedWatches.delete(absolute);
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

  function sample(file, stats) {
    const record = observe(file, { stats }, Date.now());
    // Keep comparison fields only. BigIntStats also retains unused dates and times.
    if (record) {
      const { dev, ino, mtimeNs, size } = stats;
      file.previous = { stats: { dev, ino, mtimeNs, size } };
    }
    return record;
  }

  function retry(state) {
    retries.add(state);
  }

  function* scanRoot(state, target) {
    // Child names come from directory entries and are already root-relative.
    const prefix = state.absolute.endsWith(path.sep) ? state.absolute : state.absolute + path.sep;
    const dirs = target ? [target] : [{ relative: '' }];
    if (!target) state.directories.clear();
    const inaccessible = new Set();
    let canonicalRoot = state.canonical;
    for (let index = 0; index < dirs.length; index++) {
      const { relative, identity } = dirs[index];
      const absolute = relative ? prefix + relative : state.absolute;
      try {
        const stat = fs.lstatSync(absolute, bigintStatOptions);
        if (!stat.isDirectory()) {
          if (target) return retry(state);
          if (!relative) yield diagnostic(state, relative, { code: 'NOT_REGULAR_FILE', message: 'expected a non-symlink directory' });
          continue;
        }
        if (identity && identity !== stat.dev + ':' + stat.ino) {
          inaccessible.add(relative);
          retry(state);
          continue;
        }
        const canonical = state.realpath(absolute);
        if (target && canonical !== target.canonical) return retry(state);
        if (!relative) state.canonical = canonicalRoot = canonical;
        // A queued directory may have been moved or had an ancestor replaced
        // by a symlink since discovery. Do not walk an aliased subtree.
        if (path.relative(path.join(canonicalRoot, relative), canonical) !== '') continue;
        function stillCurrent() {
          const current = fs.lstatSync(absolute, bigintStatOptions);
          return current.isDirectory() && current.dev === stat.dev && current.ino === stat.ino &&
            state.realpath(absolute) === canonical;
        }
        attach(absolute, stat, canonical);
        const folder = {
          absolute, relative, canonical, identity: stat.dev + ':' + stat.ino,
          dev: stat.dev, ino: stat.ino,
          mtimeNs: stat.mtimeNs, ctimeNs: stat.ctimeNs, mode: stat.mode, files: new Map(), children: new Map(),
        };
        // Use a bounded directory read buffer. Close handles on cancellation too.
        const dir = fs.opendirSync(absolute);
        try {
          let verifiedBatch = -1;
          for (;;) {
            // A paused/yielded scan may hold a handle to a directory that was
            // renamed or replaced. Avoid sampling children via its new path.
            if (verifiedBatch !== batch) {
              verifiedBatch = batch;
              if (!stillCurrent()) {
                inaccessible.add(relative);
                retry(state);
                break;
              }
            }
            const entry = dir.readSync();
            // Even an empty root must be readable before caching its rules
            // (or their absence). Failed opens and reads use normal recovery.
            if (!relative && ignoreFiles && state.ignore === undefined) {
              state.ignore = loadIgnore(prefix + '.fileageignore', stillCurrent);
            }
            if (!entry) {
              if (!stillCurrent()) { inaccessible.add(relative); retry(state); }
              break;
            }
            const child = path.join(relative, entry.name);
            if (excluded(child, exclude) || ignored(state, child, false)) { yield; continue; }
            // The absolute spelling is stable for this root and relative key.
            // Reuse it across rescans, including when it is also the label.
            let file = state.files.get(child);
            const absoluteChild = file?.absolute ?? prefix + child;
            const canonicalChild = logExcludes && path.join(canonical, entry.name);
            let metadata;
            try {
              const stats = fs.lstatSync(absoluteChild, bigintStatOptions);
              if (stats.isDirectory() && recursive && !ignored(state, child, true)) {
                const identity = stats.dev + ':' + stats.ino;
                folder.children.set(child, identity);
                if (!target) dirs.push({ relative: child, identity });
                else if (target.children.get(child) !== identity) retry(state);
              }
              if (stats.isFile()) {
                if (logExcludes?.(canonicalChild, stats)) state.files.delete(child);
                else metadata = { stats };
              }
            } catch (error) {
              if (!missing(error)) {
                inaccessible.add(child);
                verifiedBatch = -1;
                yield diagnostic(state, child, describeError(error, absoluteChild));
              }
            }
            if (metadata) {
              if (!file) {
                const name = state.root === state.absolute ? absoluteChild : label(state, child);
                file = { path: name, absolute: absoluteChild };
                state.files.set(child, file);
              }
              file.generation = generation;
              folder.files.set(child, file);
              const record = sample(file, metadata.stats);
              if (record?.event === 'initial' && !state.baseline) record.event = 'created';
              if (record && (record.event !== 'initial' || initial)) {
                // Delivery can replace an ancestor even within this batch.
                verifiedBatch = -1;
                yield record;
              }
            }
            yield;
          }
        } catch (error) {
          if (error instanceof IgnoreError) throw error;
          inaccessible.add(relative);
          if (missing(error)) retry(state);
          else yield diagnostic(state, relative, describeError(error, absolute));
        } finally { dir.closeSync(); }
        if (target && folder.children.size !== target.children.size) retry(state);
        if (!inaccessible.has(relative)) state.directories.set(absolute, folder);
      } catch (error) {
        if (error instanceof IgnoreError) throw error;
        if (target) retry(state);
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
    if (target && (inaccessible.size || full || retries.has(state))) return retry(state);
    // A hint and a tick can inspect this parent twice in one generation.
    const members = target && state.directories.get(target.absolute).files;
    for (const [relative, file] of target ? target.files : state.files) {
      if ((!logExcludes || !target || state.files.get(relative) === file) &&
          (members ? !members.has(relative) : file.generation !== generation && !blocked(relative))) {
        state.files.delete(relative);
        yield observe(file, absent, Date.now());
      }
      yield;
    }
    if (target) return;
    for (const [relative, issue] of state.errors) {
      if (issue.generation !== generation && !blocked(relative)) state.errors.delete(relative);
      yield;
    }
    state.baseline = false;
  }

  // Directory timestamps track membership only. Poll uncovered file contents
  // by metadata every tick even when the parent timestamp has not changed.
  function* sweep(state, audit) {
    if (!state.directories.size || state.errors.size) return retry(state);
    for (const folder of state.directories.values()) {
      if (full || retries.has(state)) return;
      const { absolute } = folder;
      // Prefer yielding before a small directory, rather than splitting its
      // file samples across batches. Start the next batch before any lookup
      // so all directory identity and containment checks are still fresh.
      // Large directories retain the existing per-file budget and rechecks.
      const steps = folder.files.size + 1;
      if ((audit || !watchers.has(absolute)) && steps <= batchSteps && steps > remaining) {
        remaining = 1;
        yield;
        if (full || retries.has(state)) return;
      }
      const stat = fs.lstatSync(absolute, bigintStatOptions);
      if (!stat.isDirectory() || stat.dev !== folder.dev || stat.ino !== folder.ino) return retry(state);
      if (stat.mtimeNs !== folder.mtimeNs || stat.ctimeNs !== folder.ctimeNs || stat.mode !== folder.mode) {
        yield* scanRoot(state, folder);
      } else {
        const uncovered = !watchers.has(absolute);
        if (audit || uncovered) {
          const failed = uncovered && failedWatches.get(absolute);
          const attempt = uncovered && watchers.size < maxWatchers && (!failed || now() >= failed.retryAt);
          // Another process can redirect a common ancestor between siblings
          // even within one synchronous batch. A matching directory inode
          // cannot establish containment through that ancestor.
          if (state.realpath(absolute) !== folder.canonical) return retry(state);
          if (attempt) attach(absolute, stat, folder.canonical);
          let verified = batch;
          for (const file of folder.files.values()) {
            if (verified !== batch) {
              verified = batch;
              const current = fs.lstatSync(absolute, bigintStatOptions);
              if (!current.isDirectory() || current.dev !== stat.dev || current.ino !== stat.ino ||
                  state.realpath(absolute) !== folder.canonical) return retry(state);
            }
            const stats = fs.lstatSync(file.absolute, bigintStatOptions);
            if (!stats.isFile() || logExcludes?.(null, stats)) {
              return retry(state);
            }
            // Count unchanged files against the same batch budget without
            // allocating an observation or suspending the generator per file.
            if (!observe.compareStats(file.previous.stats, stats)) {
              if (remaining > 1) remaining--;
              else yield;
              continue;
            }
            verified = -1;
            yield sample(file, stats);
          }
        }
      }
      yield;
    }
  }

  function* reconcile() {
    generation++;
    const due = polling;
    polling = false;
    if (due) ticks++;
    if (due && ticks % rebuildTicks === 0) full = true;
    if (!full) {
      const targets = Array.from(pending);
      pending.clear();
      if (targets.length) auditEvery = 1;
      for (const absolute of targets) {
        for (const state of states) {
          if (retries.has(state)) continue;
          const folder = state.directories.get(absolute);
          if (folder) yield* scanRoot(state, folder);
          else if (state.errors.size && state.errors.has(path.relative(state.absolute, absolute))) retry(state);
        }
      }
      if (due && !full) {
        for (const state of states) {
          if (retries.has(state)) continue;
          try {
            yield* sweep(state, ticks % auditEvery === 0);
          } catch (error) {
            if (!error.code) throw error;
            retry(state);
          }
        }
        auditEvery = Math.min(maxAuditTicks, auditEvery * 2);
      }
      if (!full && !retries.size) return;
      // A partial read in this turn cannot prove membership in the rebuild.
      generation++;
    }
    const affected = full ? states : Array.from(retries);
    const retained = full ? [] : states.filter(state => !retries.has(state));
    retries.clear();
    rebuilding = true;
    if (full) {
      full = false;
      pending.clear();
      auditEvery = 1;
    }
    for (const state of affected) yield* scanRoot(state);

    // Other roots may still own a shared watch or be waiting to retry it.
    function stale(key, entry) {
      return entry.generation !== generation && !retained.some(state => state.directories.has(key));
    }
    for (const [key, watcher] of watchers) {
      if (stale(key, watcher)) detach(key, watcher);
      yield;
    }
    for (const [key, failed] of failedWatches) {
      if (!watchers.has(key) && stale(key, failed)) failedWatches.delete(key);
      yield;
    }
  }

  function step() {
    immediate = null;
    try {
      if (!scan) {
        rebuilding = false;
        scanStartedAt = now();
        scan = reconcile();
      }
      // Yield regularly even while traversing large, unchanged trees.
      batch++;
      for (remaining = batchSteps; remaining > 0 && !stopped && !paused; remaining--) {
        const next = scan.next();
        if (next.done) {
          scan = undefined;
          // Bound rescan pressure during sustained native hints. For large
          // trees allow a cooldown proportional to the cost of the last pass.
          const end = now();
          nextScanAt = end + (ready && rebuilding ? Math.min(pollMs, Math.max(50, end - scanStartedAt)) : 50);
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
    clock.clearImmediate(immediate);
    clock.clearTimeout(delayed);
    immediate = delayed = null;
  }

  function resume() {
    paused = false;
    schedule();
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    clock.clearInterval(interval);
    clock.clearImmediate(immediate);
    clock.clearTimeout(delayed);
    scan?.return();
    for (const [key, watcher] of watchers) detach(key, watcher);
    failedWatches.clear();
    retries.clear();
    pending.clear();
    for (const state of states) { state.files.clear(); state.errors.clear(); state.directories.clear(); }
  }

  schedule();
  return { pause, resume, stop };
}

module.exports = { directoryMonitor, directoryOperand };
