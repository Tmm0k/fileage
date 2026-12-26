'use strict';

// Development-only probe. A long timer isolates the native edit from polling.
// Run in a fresh process so instrumentation never affects other consumers.
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { performance } = require('node:perf_hooks');
const { setTimeout: delay } = require('node:timers/promises');
const assert = require('node:assert/strict');

const checkout = resolve(process.argv[2] || '.');
const directories = Number(process.argv[3] || 2500);
const polling = process.argv.includes('--poll');
const sustained = process.argv.includes('--sustained');
assert.ok(Number.isSafeInteger(directories) && directories > 0);

const counts = { lstatSync: 0, realpathSync: 0, realpathNative: 0, opendirSync: 0 };
const nativeRealpath = fs.realpathSync.native;
fs.realpathSync.native = function (...args) {
  counts.realpathNative++;
  return nativeRealpath(...args);
};
for (const name of ['lstatSync', 'realpathSync', 'opendirSync']) {
  const original = fs[name];
  fs[name] = Object.assign(function (...args) {
    counts[name]++;
    return original(...args);
  }, original);
}

const { directoryMonitor } = require(join(checkout, 'src', 'directory-monitor'));
const root = fs.mkdtempSync(join(tmpdir(), 'fileage-profile-'));
let attached = 0;
let closed = 0;
let hints = 0;
let failed = 0;
let errored = 0;
let closeCalls = 0;
const attachedPaths = new Map();

function watch(path, notify) {
  try {
    if (polling) throw Object.assign(new Error('forced fallback'), { code: 'EMFILE' });
    const handle = fs.watch(path, (...args) => {
      hints++;
      notify(...args);
    });
    attached++;
    attachedPaths.set(path, handle);
    const close = handle.close.bind(handle);
    let terminal = false;
    let closeCalled = false;
    handle.close = () => {
      if (!closeCalled) { closeCalled = true; closeCalls++; }
      return close();
    };
    function ended(error) {
      if (terminal) return;
      terminal = true;
      if (error) errored++;
      else closed++;
      if (attachedPaths.get(path) === handle) attachedPaths.delete(path);
    }
    // Node's asynchronous FSWatcher error closes its native handle without
    // emitting 'close'. Count that path separately; monitor must still detach.
    handle.once('close', () => ended(false));
    handle.once('error', () => ended(true));
    return handle;
  } catch (error) {
    failed++;
    throw error;
  }
}

async function measure() {
  const file = join(root, 'f0');
  for (let i = 0; i < directories; i++) {
    const dir = i ? join(root, 'd' + i) : root;
    if (i) fs.mkdirSync(dir);
    for (let j = 0; j < 10; j++) fs.writeFileSync(join(dir, 'f' + j), 'x');
  }

  if (sustained) return measureSustained();
  let ready = false;
  const started = performance.now();
  let latency;
  let edited;
  const engine = directoryMonitor([root], record => {
    if (record.path === file && record.sizeBytes === 2) latency = performance.now() - edited;
  }, { recursive: true, pollMs: polling ? 1000 : 60000, watch, onReady() { ready = true; } });

  const waitFor = async condition => {
    while (!condition()) {
      assert.ok(performance.now() - started < 50000, 'Observation timed out');
      await delay(10);
    }
  };
  let result;
  try {
    await waitFor(() => ready);
    const startupMs = performance.now() - started;
    if (!polling) assert.ok(attached > 0, 'Native watchers unavailable');
    const initial = { ...counts };
    for (const name of Object.keys(counts)) counts[name] = 0;
    edited = performance.now();
    fs.appendFileSync(file, 'y');
    await waitFor(() => latency !== undefined);
    // Include the remainder of the pass after the changed entry was emitted.
    let previous;
    await waitFor(() => {
      const reads = counts.lstatSync;
      const settled = previous === reads;
      previous = reads;
      return settled;
    });
    if (!polling) assert.ok(hints > 0, 'No native callback');
    result = { node: process.version, platform: process.platform, directories, polling,
      startupMs, initial, latency, afterEdit: { ...counts }, attached, hints, failed };
  } finally {
    engine.stop();
    await waitFor(() => closed + errored === attached && closeCalls === attached);
  }
  console.log(JSON.stringify({ ...result, closed, errored, closeCalls }));
}

// Fixed-cadence edits, independent of observation speed. Measure phases after
// readiness, excluding fixture creation and shutdown. The same probe runs
// against a baseline or candidate checkout without changing runtime code.
async function measureSustained() {
  const records = new Map();
  const changed = new Map();
  const dirFor = i => i ? join(root, 'd' + i) : root;
  let ready = false;
  let unexpected = 0;
  const start = performance.now();
  const engine = directoryMonitor([root], record => {
    const edit = changed.get(record.path);
    if (!edit || records.has(record.path) || record.event !== 'changed' || record.sizeBytes !== 2) {
      unexpected++;
      return;
    }
    records.set(record.path, { covered: edit.covered, latency: performance.now() - edit.at });
  }, { recursive: true, pollMs: 1000, watch, onReady() { ready = true; } });
  const waitFor = async (fn, timeout = 10000) => {
    const deadline = performance.now() + timeout;
    while (!fn()) {
      assert.ok(performance.now() < deadline, 'Timed out waiting for benchmark readiness/cleanup');
      await delay(10);
    }
  };
  const phases = {};
  async function phase(name, fn) {
    const before = { ...counts };
    const cpu = process.cpuUsage();
    const at = performance.now();
    await fn();
    const duration = performance.now() - at;
    const usage = process.cpuUsage(cpu);
    phases[name] = {
      durationMs: duration, cpuPercent: (usage.user + usage.system) / (duration * 10),
      calls: Object.fromEntries(Object.keys(counts).map(key => [key, counts[key] - before[key]])),
    };
  }
  let result;
  try {
    await waitFor(() => ready);
    const startupMs = performance.now() - start;
    // Allow async fs.watch attachment errors to arrive before classification.
    await delay(100);
    const nativeDirs = [], fallbackDirs = [];
    for (let i = 0; i < directories; i++) {
      const dir = dirFor(i);
      (attachedPaths.has(dir) ? nativeDirs : fallbackDirs).push(dir);
    }
    const initialCoverage = nativeDirs.length;
    const initial = { ...counts };
    // A 32-second idle window includes the 30-tick full membership audit.
    // FILEAGE_PROFILE_IDLE_MS can shorten an exploratory run; report duration.
    const idleMs = Number(process.env.FILEAGE_PROFILE_IDLE_MS || 32000);
    assert.ok(Number.isSafeInteger(idleMs) && idleMs >= 1000);
    await phase('idle', () => delay(idleMs));
    function edit(dir, index) {
      const file = join(dir, 'f' + index);
      assert.ok(!changed.has(file), 'Repeated edit target');
      changed.set(file, { covered: attachedPaths.has(dir), at: performance.now() });
      fs.appendFileSync(file, 'y');
    }
    // Choose unique existing files in each class, distributing edits over
    // directories first. If a class is empty or its capacity is exhausted,
    // use the other; record coverage at the instant of each write.
    const pools = [nativeDirs, fallbackDirs];
    const offsets = [0, 0];
    function editNext(preferred) {
      let pool = preferred;
      if (offsets[pool] >= pools[pool].length * 10) pool = 1 - pool;
      assert.ok(offsets[pool] < pools[pool].length * 10, 'Insufficient unique edit targets');
      const offset = offsets[pool]++;
      edit(pools[pool][offset % pools[pool].length], Math.floor(offset / pools[pool].length));
    }
    assert.ok(directories >= 32, 'Sustained fixture requires at least 32 directories');
    await phase('active', async () => {
      for (let i = 0; i < 16; i++) {
        editNext(i % 2);
        await delay(500);
      }
    });
    await phase('burst', async () => {
      for (let i = 0; i < 100; i++) {
        editNext(i % 2);
      }
      await delay(3000);
    });
    await phase('settle', () => delay(2000));
    const latency = { covered: [], uncovered: [] };
    for (const record of records.values()) latency[record.covered ? 'covered' : 'uncovered'].push(record.latency);
    function p95(values) {
      return values.length ? [...values].sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1] : null;
    }
    result = { node: process.version, platform: process.platform, arch: process.arch, directories,
      polling, startupMs, initial, phases, attachedDirectories: initialCoverage,
      attached, failed, hints, expected: changed.size, observed: records.size, unexpected,
      latency: { covered: latency.covered, uncovered: latency.uncovered,
        coveredP95: p95(latency.covered), uncoveredP95: p95(latency.uncovered) },
      peakRssMiB: process.resourceUsage().maxRSS / 1024 };
    assert.equal(records.size, changed.size, 'Missing final-state observations');
    assert.equal(unexpected, 0, 'Unexpected observations');
  } finally {
    engine.stop();
    await waitFor(() => closed + errored === attached && closeCalls === attached);
  }
  console.log(JSON.stringify({ ...result, closed, errored, closeCalls }));
}

measure().finally(() => fs.rmSync(root, { recursive: true, force: true }));
