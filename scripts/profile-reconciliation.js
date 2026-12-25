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
assert.ok(Number.isSafeInteger(directories) && directories > 0);

const counts = { lstatSync: 0, realpathSync: 0, opendirSync: 0 };
for (const name of Object.keys(counts)) {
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

function watch(path, notify) {
  try {
    if (polling) throw Object.assign(new Error('forced fallback'), { code: 'EMFILE' });
    const handle = fs.watch(path, (...args) => {
      hints++;
      notify(...args);
    });
    attached++;
    handle.once('close', () => closed++);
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
    await waitFor(() => closed === attached);
  }
  console.log(JSON.stringify({ ...result, closed }));
}

measure().finally(() => fs.rmSync(root, { recursive: true, force: true }));
