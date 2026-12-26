'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { tmpdir } = require('node:os');
const { basename, dirname, join, relative } = require('node:path');
const { EventEmitter } = require('node:events');
const { directoryMonitor } = require('../src/directory-monitor');

// Advance only the requested timer or work queue. Real filesystem observations
// are independent of host notification order and timer resolution.
function project(t, count = 2, maxWatchers = 256, onRecord = () => {}, roots = root => [root], options = {}) {
  const root = fs.mkdtempSync(join(tmpdir(), 'fileage-reconcile-'));
  const dirs = Array.from({ length: count }, (_, i) => join(root, String(i)));
  for (const dir of dirs) {
    fs.mkdirSync(dir);
    fs.writeFileSync(join(dir, 'file'), 'a');
  }
  const jobs = new Map();
  let time = 0;
  let tick;
  function enqueue(callback, ms = 0) {
    jobs.set(callback, ms);
    return callback;
  }
  function drain() {
    let steps = 0;
    while (jobs.size) {
      assert.ok(++steps < 10000, 'reconciliation failed to settle');
      const [callback, ms] = jobs.entries().next().value;
      jobs.delete(callback);
      time += ms;
      callback();
    }
    return steps;
  }
  const callbacks = new Map();
  const records = [];
  const opened = [];
  const original = fs.opendirSync;
  fs.opendirSync = (path, ...args) => {
    opened.push(path);
    return original(path, ...args);
  };
  const engine = directoryMonitor(roots(root, dirs), record => {
    records.push(record);
    onRecord(record);
  }, {
    ...options, recursive: true, maxWatchers, now: () => time,
    clock: {
      setInterval(fn) { tick = fn; return fn; },
      clearInterval() { tick = null; },
      setImmediate: enqueue, setTimeout: enqueue,
      clearImmediate: key => jobs.delete(key), clearTimeout: key => jobs.delete(key),
    },
    watch(path, callback) {
      callbacks.set(path, callback);
      const handle = new EventEmitter();
      handle.close = () => { callbacks.delete(path); handle.emit('close'); };
      return handle;
    },
  });
  t.after(() => {
    fs.opendirSync = original;
    engine.stop();
    fs.rmSync(root, { recursive: true, force: true });
    assert.equal(jobs.size, 0);
    assert.equal(callbacks.size, 0);
    assert.equal(tick, null);
  });
  drain();
  const baseline = opened.splice(0);
  function poll() { time += 1000; tick(); return drain(); }
  return { root, dirs, callbacks, opened, baseline, records, engine, drain, poll };
}

test('coalesces repeated named hints locally and escalates unknown names', t => {
  const { dirs, root, callbacks, opened, records, drain } = project(t);
  fs.appendFileSync(join(dirs[0], 'file'), 'b');
  for (let i = 0; i < 100; i++) callbacks.get(dirs[0])('change', 'file');
  drain();
  assert.deepEqual(opened, [dirs[0]]);
  assert.deepEqual(records.map(r => r.sizeDeltaBytes), [1]);
  fs.unlinkSync(join(dirs[1], 'file'));
  callbacks.get(root)('rename', null);
  drain();
  assert.ok(opened.includes(dirs[1]));
  assert.equal(records.at(-1).event, 'deleted');
});

test('a full queue escalates to include uncovered siblings', t => {
  const { dirs, callbacks, opened, records, drain } = project(t, 256);
  const other = dirs.find(dir => !callbacks.has(dir));
  fs.appendFileSync(join(other, 'file'), 'x');
  for (const notify of callbacks.values()) notify('change', 'file');
  drain();
  assert.ok(opened.includes(other));
  assert.deepEqual(records.map(r => r.path), [join(other, 'file')]);
});

test('idle audits recover missed changes and skip covered file reads between audits', t => {
  const { dirs, poll, records, opened } = project(t);
  poll();
  poll();
  fs.appendFileSync(join(dirs[0], 'file'), 'b');
  poll();
  assert.equal(records.length, 0);
  poll();
  assert.deepEqual(records.map(r => r.event), ['changed']);
  assert.deepEqual(opened, []);
  for (let i = 4; i < 30; i++) poll();
  assert.ok(opened.includes(dirs[0]));
});

test('uncovered paths are sampled each tick despite pending hints and pause', t => {
  const { root, dirs, callbacks, records, engine, poll, drain } = project(t, 2, 1);
  const file = join(dirs[0], 'file');
  for (let i = 1; i <= 5; i++) {
    engine.pause();
    fs.appendFileSync(file, 'x');
    callbacks.get(root)('change', 'other');
    poll();
    assert.equal(records.length, i - 1);
    engine.resume();
    drain();
    assert.equal(records.length, i);
  }
});

test('targeted discovery expands for a new subtree and polling detects root replacement', t => {
  const { root, dirs, callbacks, records, drain, poll } = project(t);
  const nested = join(dirs[0], 'new');
  fs.mkdirSync(nested);
  fs.writeFileSync(join(nested, 'item'), 'x');
  callbacks.get(dirs[0])('rename', 'new');
  drain();
  assert.deepEqual(records.map(r => r.event), ['created']);
  const old = root + '-old';
  fs.renameSync(root, old);
  try {
    fs.mkdirSync(root);
    fs.writeFileSync(join(root, 'replacement'), 'x');
    poll();
    assert.ok(records.some(r => r.path === join(root, 'replacement') && r.event === 'created'));
    assert.equal(records.filter(r => r.event === 'deleted').length, 3);
    assert.equal(callbacks.size, 1);
  } finally {
    fs.rmSync(old, { recursive: true, force: true });
  }
});

test('a hint and a tick in one turn can detect a second membership change', t => {
  const { dirs, callbacks, poll, records } = project(t, 1, 256, record => {
    if (record.event === 'changed') {
      fs.unlinkSync(record.path);
      // Force a distinct directory timestamp even on coarse filesystems.
      fs.utimesSync(dirs[0], 1000, 1000);
    }
  });
  fs.appendFileSync(join(dirs[0], 'file'), 'x');
  callbacks.get(dirs[0])('change', 'file');
  poll();
  assert.deepEqual(records.map(r => r.event), ['changed', 'deleted']);
  poll();
  assert.equal(records.length, 2);
});

test('a paused polling sweep validates directory identity before reading more children', t => {
  const { dirs, poll, records, engine, drain, opened } = project(t, 1, 0, () => {
    if (records.length === 1) engine.pause();
  });
  const dir = dirs[0];
  fs.writeFileSync(join(dir, 'other'), 'a');
  fs.utimesSync(dir, 1000, 1000);
  poll();
  engine.resume();
  drain();
  records.length = 0;
  opened.length = 0;
  for (const name of ['file', 'other']) fs.appendFileSync(join(dir, name), 'x');
  poll();
  assert.equal(records.length, 1);
  assert.deepEqual(opened, []);
  fs.renameSync(dir, dir + '-old');
  fs.mkdirSync(dir);
  for (const name of ['file', 'other']) fs.writeFileSync(join(dir, name), 'xyz');
  engine.resume();
  drain();
  assert.ok(opened.includes(dir));
  assert.equal(records.filter(r => r.event === 'replaced').length, 2);
});

test('polling catches new entries when a directory mtime is restored', async t => {
  const { dirs, poll, records } = project(t, 1, 0);
  const dir = dirs[0];
  const old = new Date('2020-01-01T00:00:00Z');
  fs.utimesSync(dir, old, old);
  poll(); // Establish a stable, exactly reproducible directory stamp.
  const before = fs.lstatSync(dir, { bigint: true });
  await new Promise(resolve => setTimeout(resolve, 25));
  const file = join(dir, 'new');
  fs.writeFileSync(file, 'new');
  fs.utimesSync(dir, old, old);
  const after = fs.lstatSync(dir, { bigint: true });
  assert.equal(after.mtimeNs, before.mtimeNs);
  if (after.ctimeNs === before.ctimeNs) {
    t.skip('Filesystem did not expose a directory change timestamp');
    return;
  }
  poll();
  assert.deepEqual(records.map(r => [r.path, r.event]), [[file, 'created']]);
});

test('polling does not sample a cached descendant through a replaced ancestor symlink', t => {
  let trigger;
  let outside;
  let swapped = false;
  const { root, dirs, poll, records } = project(t, 1, 0, record => {
    if (record.path !== trigger || record.event !== 'changed' || swapped) return;
    swapped = true;
    fs.renameSync(dirs[0], outside);
    fs.symlinkSync(outside, dirs[0], 'junction');
    fs.appendFileSync(join(outside, 'nested', 'file'), 'outside');
  });
  const dir = dirs[0];
  trigger = join(dir, 'file');
  outside = root + '-outside';
  const probe = root + '-link-probe';
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  try {
    fs.symlinkSync(dir, probe, 'junction');
    fs.rmSync(probe, { recursive: true, force: true });
  } catch (error) {
    if (!['EPERM', 'EACCES', 'ENOSYS'].includes(error.code)) throw error;
    t.skip('Directory symlinks unavailable');
    return;
  }
  const nested = join(dir, 'nested');
  fs.mkdirSync(nested);
  fs.writeFileSync(join(nested, 'file'), 'a');
  poll();
  records.length = 0;
  fs.appendFileSync(trigger, 'x');
  poll();
  assert.equal(swapped, true);
  assert.ok(!records.some(r => r.path === join(nested, 'file') && r.event === 'changed'),
    JSON.stringify(records));
  poll();
  assert.ok(records.some(r => r.path === join(nested, 'file') && r.event === 'deleted'));
});

function swapOnDelivery(t, named) {
  let outside;
  let swapped = false;
  const { root, dirs, poll, records, callbacks, drain } = project(t, 1, named ? 2 : 0, record => {
    if (record.event !== 'changed' || swapped) return;
    swapped = true;
    fs.renameSync(dirs[0], outside);
    fs.symlinkSync(outside, dirs[0], 'junction');
    // Whichever file is next in cached order now resides outside the root.
    for (const name of ['file', 'other']) fs.appendFileSync(join(outside, name), 'outside');
  });
  const dir = dirs[0];
  outside = root + '-outside';
  const probe = root + '-link-probe';
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  try {
    fs.symlinkSync(dir, probe, 'junction');
    fs.rmSync(probe, { recursive: true, force: true });
  } catch (error) {
    if (!['EPERM', 'EACCES', 'ENOSYS'].includes(error.code)) throw error;
    t.skip('Directory symlinks unavailable');
    return;
  }
  fs.writeFileSync(join(dir, 'other'), 'a');
  // Establish both entries even if creation shares the baseline timestamp.
  fs.utimesSync(dir, 1000, 1000);
  poll();
  assert.deepEqual(records.map(r => [r.event, r.path]), [['created', join(dir, 'other')]]);
  records.length = 0;
  for (const name of ['file', 'other']) fs.appendFileSync(join(dir, name), 'x');
  if (named) {
    callbacks.get(dir)('change', 'file');
    drain();
  } else {
    poll();
  }
  assert.equal(swapped, true);
  assert.equal(records.filter(r => r.event === 'changed').length, 1, JSON.stringify(records));
  poll();
  assert.equal(records.filter(r => r.event === 'deleted').length, 2);
}

test('polling revalidates immediately after delivering an observation', t => swapOnDelivery(t, false));
test('named hints revalidate immediately after delivering an observation', t => swapOnDelivery(t, true));

test('a missing root retries independently of named hints and uncovered siblings', t => {
  const { root, dirs, callbacks, records, opened, poll, drain } = project(t, 2, 1, undefined,
    (root, dirs) => [join(root, 'missing'), ...dirs]);
  const missing = join(root, 'missing');
  assert.deepEqual(records.map(r => r.event), ['missing']);
  const notify = callbacks.get(dirs[0]);
  fs.appendFileSync(join(dirs[0], 'file'), 'x');
  notify('change', 'file');
  drain();
  assert.deepEqual(opened, [dirs[0]]);
  opened.length = 0;
  fs.appendFileSync(join(dirs[1], 'file'), 'x');
  poll();
  assert.deepEqual(opened, []);
  assert.deepEqual(records.slice(1).map(r => r.path), dirs.map(d => join(d, 'file')));
  fs.mkdirSync(missing);
  fs.writeFileSync(join(missing, 'new'), 'x');
  poll();
  assert.deepEqual(opened, [missing]);
  assert.equal(records.at(-1).event, 'created');
  assert.equal(callbacks.get(dirs[0]), notify);
});

test('an inaccessible root retains history without invalidating other watches', t => {
  const { dirs, callbacks, opened, records, poll, drain } = project(t, 2, 256, undefined,
    (_, dirs) => dirs);
  const original = fs.opendirSync;
  const notify = callbacks.get(dirs[0]);
  fs.opendirSync = (path, ...args) => {
    if (path === dirs[1]) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return original(path, ...args);
  };
  callbacks.get(dirs[1])('change', 'file');
  drain();
  poll();
  assert.deepEqual(records.map(r => r.event), ['error']);
  assert.deepEqual(opened, []);
  assert.equal(callbacks.get(dirs[0]), notify);
  fs.opendirSync = original;
  fs.appendFileSync(join(dirs[1], 'file'), 'x');
  poll();
  assert.deepEqual(opened, [dirs[1]]);
  assert.equal(records.at(-1).sizeDeltaBytes, 1);
  fs.rmSync(dirs[1], { recursive: true });
  poll();
  assert.equal(callbacks.has(dirs[1]), false);
  assert.equal(callbacks.get(dirs[0]), notify);
  assert.deepEqual(opened, [dirs[1]]);
});

test('a local rebuild preserves shared watches and independent root histories', t => {
  const { dirs, callbacks, records, drain, opened } = project(t, 2, 256, undefined,
    (root, dirs) => [root, dirs[0], dirs[1]]);
  const shared = callbacks.get(dirs[1]);
  fs.mkdirSync(join(dirs[0], 'nested'));
  callbacks.get(dirs[0])('rename', 'nested');
  drain();
  assert.equal(callbacks.get(dirs[1]), shared);
  opened.length = 0;
  fs.appendFileSync(join(dirs[1], 'file'), 'x');
  shared('change', 'file');
  drain();
  assert.deepEqual(opened, [dirs[1], dirs[1]]);
  assert.deepEqual(records.map(r => [r.event, r.eventCount]), [['changed', 1], ['changed', 1]]);
});

for (const transient of [true, false]) {
  test(`polling rejects a ${transient ? 'transient' : 'persistent'} sibling parent redirect by another process`, t => {
    const realpath = fs.realpathSync;
    const lstat = fs.lstatSync;
    let redirected = false;
    let parent, outside, sibling;
    const reads = [];

    // Synchronize an independent writer at syscall boundaries. Both lookups
    // return real results, even if the writer restores the tree before delivery.
    function redirect(enable) {
      execFileSync(process.execPath, ['-e', `
        const fs = require('node:fs');
        const [parent, outside, sibling, action] = process.argv.slice(1);
        const file = require('node:path').join(outside, sibling, 'file');
        if (action === 'move') {
          fs.renameSync(parent, outside);
          fs.symlinkSync(outside, parent, 'junction');
          fs.appendFileSync(file, 'external-only');
        } else {
          fs.truncateSync(file, 1);
          fs.utimesSync(file, 1000, 1000);
          fs.unlinkSync(parent);
          fs.renameSync(outside, parent);
          fs.utimesSync(require('node:path').dirname(parent), 1000, 1000);
        }
      `, parent, outside, sibling, enable ? 'move' : 'restore']);
      redirected = enable;
    }
    function afterLookup() {
      if (transient && redirected) redirect(false);
    }
    t.after(() => {
      fs.realpathSync = realpath;
      fs.lstatSync = lstat;
      if (outside) fs.rmSync(outside, { recursive: true, force: true });
    });
    function instrument(resolve) {
      return function (...args) {
        const result = resolve(...args);
        afterLookup();
        return result;
      };
    }
    fs.realpathSync = Object.assign(instrument(realpath), realpath, { native: instrument(realpath.native) });
    const { poll, records } = project(t, 2, 0, undefined, (root, dirs) => {
      parent = join(root, 'parent');
      outside = root + '-outside';
      fs.mkdirSync(parent);
      for (const dir of dirs) {
        fs.utimesSync(join(dir, 'file'), 1000, 1000);
        fs.renameSync(dir, join(parent, basename(dir)));
      }
      return [root];
    });
    let siblings = 0;
    fs.lstatSync = (path, ...args) => {
      if ((path === join(parent, '0') || path === join(parent, '1')) && ++siblings === 2) {
        sibling = basename(path);
        redirect(true);
        return lstat(path, ...args);
      }
      const result = lstat(path, ...args);
      if (redirected && basename(path) === 'file') reads.push(realpath(path));
      afterLookup();
      return result;
    };
    poll();
    assert.ok(sibling, 'must reach the second sibling');
    assert.equal(redirected, !transient);
    if (redirected) redirect(false);
    poll();
    assert.deepEqual(reads, []);
    if (transient) assert.deepEqual(records, []);
    else assert.deepEqual(records.map(r => [r.event, r.sizeBytes]),
      [['deleted', null], ['deleted', null], ['created', 1], ['created', 1]]);
  });
}

test('polling validates every quiet sibling before reading its files', t => {
  const realpath = fs.realpathSync;
  const lstat = fs.lstatSync;
  const reads = new Set();
  const verified = new Set();
  function instrument(resolve) {
    return function (...args) {
      verified.add(args[0]);
      return resolve(...args);
    };
  }
  fs.realpathSync = Object.assign(instrument(realpath), realpath, { native: instrument(realpath.native) });
  t.after(() => { fs.realpathSync = realpath; fs.lstatSync = lstat; });
  const { dirs, poll, records } = project(t, 96, 0);
  fs.lstatSync = (path, ...args) => {
    if (basename(path) === 'file') assert.ok(verified.has(dirname(path)));
    reads.add(path);
    return lstat(path, ...args);
  };
  verified.clear();
  // The 96 files and 97 directories must consume at least four 64-step batches.
  assert.ok(poll() >= 4);
  assert.equal(records.length, 0);
  for (const dir of dirs) {
    assert.ok(reads.has(dir));
    assert.ok(reads.has(join(dir, 'file')));
  }
});

test('quiet small directories fit a fresh batch without repeated containment lookups', t => {
  const realpath = fs.realpathSync;
  const calls = new Map();
  function instrument(resolve) {
    return function (absolute, ...args) {
      calls.set(absolute, (calls.get(absolute) || 0) + 1);
      return resolve(absolute, ...args);
    };
  }
  fs.realpathSync = Object.assign(instrument(realpath), realpath, { native: instrument(realpath.native) });
  t.after(() => { fs.realpathSync = realpath; });
  const { dirs, poll, records, opened } = project(t, 32, 0, undefined, (root, dirs) => {
    for (const dir of dirs) {
      for (let i = 0; i < 9; i++) fs.writeFileSync(join(dir, 'extra' + i), 'a');
    }
    return [root];
  });
  calls.clear();
  assert.ok(poll() >= 6, 'must still yield regularly');
  assert.deepEqual(records, []);
  assert.deepEqual(opened, []);
  for (const dir of dirs) assert.equal(calls.get(dir), 1, 'one fresh containment check per quiet directory');
  fs.appendFileSync(join(dirs.at(-1), 'extra8'), 'b');
  poll();
  assert.deepEqual(records.map(r => [r.path, r.event, r.sizeBytes]), [
    [join(dirs.at(-1), 'extra8'), 'changed', 2],
  ]);
});

test('canonical resolution preserves labels beneath a symlink ancestor and Unicode directory', t => {
  // The watched operand itself is a real directory; its intermediate alias
  // is part of the supplied root spelling, not a descendant to traverse.
  let operand, name;
  const { dirs, poll, records } = project(t, 1, 0, undefined, (root, dirs) => {
    const alias = join(root, 'alias');
    try { fs.symlinkSync(root, alias, 'junction'); }
    catch (error) {
      if (!['EPERM', 'EACCES', 'ENOSYS'].includes(error.code)) throw error;
      t.skip('Directory symlinks unavailable');
      return [root];
    }
    fs.mkdirSync(join(dirs[0], 'caf\u00e9'));
    name = fs.readdirSync(dirs[0]).find(entry => entry !== 'file');
    fs.writeFileSync(join(dirs[0], name, 'item'), 'a');
    operand = join(alias, '0');
    return [operand];
  });
  if (!operand) return;
  fs.appendFileSync(join(dirs[0], name, 'item'), 'b');
  poll();
  assert.deepEqual(records.map(r => [r.path, r.event, r.sizeBytes]), [
    [join(operand, name, 'item'), 'changed', 2],
  ]);
});

test('polling distinguishes same-size writes, replacements and renames', t => {
  const { dirs, poll, records } = project(t, 3, 0);
  const first = join(dirs[0], 'file');
  const second = join(dirs[1], 'file');
  const third = join(dirs[2], 'file');
  const old = new Date('2020-01-01T00:00:00Z');
  for (const file of [first, second, third]) fs.utimesSync(file, old, old);
  poll();
  records.length = 0;
  poll();
  fs.writeFileSync(first, 'b');
  fs.utimesSync(first, 1600000000, 1600000000);
  const temp = join(dirs[1], 'temp');
  fs.writeFileSync(temp, 'c');
  fs.utimesSync(temp, old, old);
  fs.renameSync(temp, second);
  fs.renameSync(third, join(dirs[2], 'renamed'));
  for (const dir of dirs.slice(1)) fs.utimesSync(dir, old, old);
  poll();
  assert.deepEqual(records.map(r => [r.path, r.event]).sort(),
    [[first, 'changed'], [second, 'replaced'], [third, 'deleted'], [join(dirs[2], 'renamed'), 'created']].sort());
  assert.equal(records.find(r => r.path === first).sizeDeltaBytes, 0);
});

test('a sibling cannot reuse a parent check after the consumer redirects the root',
  { skip: process.platform === 'win32' }, t => {
    let moved = false;
    const { root, dirs, poll, records } = project(t, 2, 0, record => {
      if (moved || record.event !== 'changed') return;
      moved = true;
      fs.renameSync(root, root + '-outside');
      fs.symlinkSync(root + '-outside', root);
    });
    t.after(() => fs.rmSync(root + '-outside', { recursive: true, force: true }));
    const lstat = fs.lstatSync;
    let outsideReads = 0;
    fs.lstatSync = (path, ...args) => {
      if (moved && dirs.some(dir => path === join(dir, 'file'))) outsideReads++;
      return lstat(path, ...args);
    };
    t.after(() => { fs.lstatSync = lstat; });
    for (const dir of dirs) fs.appendFileSync(join(dir, 'file'), 'x');
    poll();
    assert.ok(moved);
    assert.equal(outsideReads, 0);
    assert.equal(records.filter(r => r.event === 'changed').length, 1);
  });

test('rescans preserve each operand label across absolute and relative aliases', t => {
  const { dirs, callbacks, drain, records } = project(t, 1, 256, undefined,
    root => [root, relative(process.cwd(), root)]);
  const file = join(dirs[0], 'file');
  const other = relative(process.cwd(), file);
  for (let i = 1; i <= 2; i++) {
    fs.appendFileSync(file, 'x');
    // POSIX roots containing '..' retain that spelling for kernel resolution.
    for (const [path, hint] of callbacks) {
      if (basename(path) === '0') hint('change', i === 1 ? 'file' : null);
    }
    drain();
    assert.deepEqual(records.splice(0).map(r => [r.path, r.eventCount]),
      [[file, i], [other, i]]);
  }
});

for (const native of [true, false]) {
  test(`ignore rules survive ${native ? 'native hints' : 'polling'}, rebuilds and recovery`, t => {
    const config = '.fileageignore';
    const { root, callbacks, baseline, opened, records, drain, poll } = project(t, 0, native ? 256 : 0,
      undefined, root => {
        fs.writeFileSync(join(root, config), 'cache/\n*.tmp\n.fileageignore\n');
        fs.mkdirSync(join(root, 'cache', 'deep'), { recursive: true });
        fs.writeFileSync(join(root, 'cache', 'deep', 'hidden'), 'a');
        fs.writeFileSync(join(root, 'hidden.tmp'), 'a');
        return [root];
      }, { ignoreFiles: true, initial: true });
    assert.deepEqual(baseline, [root]);
    assert.deepEqual(records, []);
    assert.deepEqual([...callbacks.keys()], native ? [root] : []);
    if (native) {
      callbacks.get(root)('change', 'hidden.tmp');
      drain();
      assert.deepEqual(opened, []);
    }

    // A reload would now fail. Cached rules must also cover new directories.
    fs.writeFileSync(join(root, config), '!invalid');
    const src = join(root, 'src');
    const file = join(src, 'visible');
    fs.mkdirSync(join(src, 'cache'), { recursive: true });
    fs.writeFileSync(join(src, 'cache', 'hidden'), 'a');
    fs.writeFileSync(join(src, 'hidden.tmp'), 'a');
    fs.writeFileSync(file, 'a');
    fs.utimesSync(root, 1000, 1000);
    function reconcile(dir, name) {
      if (native) {
        callbacks.get(dir)('rename', name);
        drain();
      } else poll();
    }
    reconcile(root, 'src');
    assert.deepEqual([...callbacks.keys()], native ? [root, src] : []);
    fs.appendFileSync(file, 'b');
    reconcile(src, 'visible');
    fs.unlinkSync(file);
    fs.utimesSync(src, 2000, 2000);
    reconcile(src, 'visible');
    fs.writeFileSync(file, 'new');
    fs.utimesSync(src, 3000, 3000);
    reconcile(src, 'visible');
    if (native) reconcile(root, null);
    for (let i = 0; i < 30; i++) poll();
    assert.ok(opened.every(path => path === root || path === src));
    assert.deepEqual(records.map(r => [r.path, r.event]), [
      [file, 'created'], [file, 'changed'], [file, 'deleted'], [file, 'created'],
    ]);
  });
}

test('overlapping roots use separate rules when handling a shared native hint', t => {
  const { dirs, records, callbacks, drain } = project(t, 2, 256, undefined, (root, dirs) => {
    fs.writeFileSync(join(root, '.fileageignore'), '0/file\n1/\n');
    fs.writeFileSync(join(dirs[0], '.fileageignore'), '*.tmp\n');
    fs.writeFileSync(join(dirs[0], 'outer.tmp'), 'a');
    return [root, ...dirs];
  }, { ignoreFiles: true });
  for (const [dir, name] of [[dirs[0], 'file'], [dirs[0], 'outer.tmp'], [dirs[1], 'file']]) {
    fs.appendFileSync(join(dir, name), 'x');
    callbacks.get(dir)('change', name);
    drain();
  }
  assert.deepEqual(records.map(r => r.path),
    [join(dirs[0], 'file'), join(dirs[0], 'outer.tmp'), join(dirs[1], 'file')]);
});

test('late roots load once and retain exclusions after disappearing and returning', t => {
  const { root, records, poll } = project(t, 0, 0, undefined,
    root => [join(root, 'late')], { ignoreFiles: true });
  const dir = join(root, 'late');
  const visible = join(dir, 'visible');
  assert.equal(records.shift().event, 'missing');
  function appear(rules) {
    fs.mkdirSync(dir);
    fs.writeFileSync(join(dir, '.fileageignore'), rules);
    fs.writeFileSync(join(dir, 'hidden'), 'x');
    fs.writeFileSync(visible, 'y');
    poll();
  }
  appear('hidden\n.fileageignore');
  fs.rmSync(dir, { recursive: true });
  poll();
  appear('!invalid');
  assert.deepEqual(records.filter(r => r.path !== dir).map(r => [r.path, r.event]),
    [[visible, 'created'], [visible, 'deleted'], [visible, 'created']]);
});

test('absent root configuration stays absent and nested files are ordinary observations', t => {
  const { root, dirs, records, poll } = project(t, 1, 0, undefined, (root, dirs) => {
    fs.writeFileSync(join(dirs[0], '.fileageignore'), '!invalid');
    return [root];
  }, { ignoreFiles: true, initial: true });
  assert.deepEqual(records.map(r => r.path).sort(), [join(dirs[0], '.fileageignore'), join(dirs[0], 'file')]);
  fs.writeFileSync(join(root, '.fileageignore'), '!invalid');
  for (let i = 0; i < 30; i++) poll();
  assert.equal(records.at(-1).path, join(root, '.fileageignore'));
});

for (const native of [true, false]) {
  test(`dev prunes only the named directories through ${native ? 'hints' : 'polling'} and rebuilds`, t => {
    const hidden = ['.git', '.svn', '.hg', 'node_modules', '.venv', '__pycache__', '.pytest_cache',
      '.mypy_cache', '.ruff_cache', '.gradle', '.next', '.nuxt', '.turbo'];
    const visible = ['vendor', 'build', 'dist', 'target', 'coverage'];
    const { root, baseline, opened, records, callbacks, drain, poll } = project(t, 0, native ? 256 : 0,
      undefined, root => {
        for (const name of [...hidden, ...visible]) {
          fs.mkdirSync(join(root, name));
          fs.writeFileSync(join(root, name, 'file'), 'x');
        }
        return [root];
      }, { ignorePreset: 'dev', initial: true });
    const expected = [root, ...visible.map(name => join(root, name))].sort();
    assert.deepEqual(baseline.sort(), expected);
    assert.deepEqual(records.map(r => r.path).sort(), visible.map(name => join(root, name, 'file')).sort());
    const dir = join(root, 'build');
    fs.mkdirSync(join(dir, 'node_modules'));
    fs.writeFileSync(join(dir, 'node_modules', 'hidden'), 'x');
    fs.writeFileSync(join(dir, '.git'), 'gitdir: ../repo');
    fs.utimesSync(dir, 1000, 1000);
    if (native) {
      callbacks.get(dir)('rename', 'node_modules');
      drain();
    } else poll();
    assert.equal(records.at(-1).path, join(dir, '.git'));
    for (let i = 0; i < 30; i++) poll();
    assert.equal(records.length, visible.length + 1);
    assert.ok(opened.every(path => expected.includes(path)));
    assert.deepEqual([...callbacks.keys()].sort(), native ? expected : []);
  });
}

test('dev is opt-in and explicitly watched preset roots keep independent rules', t => {
  for (const enabled of [true, false]) {
    const { root, records } = project(t, 0, 256, undefined, root => {
      const nested = join(root, 'node_modules');
      fs.mkdirSync(nested);
      fs.writeFileSync(join(nested, 'file'), 'x');
      return [root, nested];
    }, { initial: true, ignorePreset: enabled ? 'dev' : undefined });
    assert.deepEqual(records.map(r => r.path), Array(enabled ? 1 : 2).fill(join(root, 'node_modules', 'file')));
  }
});

test('a denied first scan retries without probing or freezing missing ignore rules', t => {
  const lstat = fs.lstatSync;
  let blocked = true;
  let probes = 0;
  const denied = () => Object.assign(new Error('denied'), { code: 'EACCES' });
  t.after(() => { fs.lstatSync = lstat; });
  const { root, poll, records } = project(t, 0, 0, undefined, root => {
    const config = join(root, '.fileageignore');
    const open = fs.opendirSync;
    fs.opendirSync = (...args) => {
      if (blocked) throw denied();
      return open(...args);
    };
    fs.lstatSync = (path, ...args) => {
      if (path === config && blocked) {
        probes++;
        throw denied();
      }
      return lstat(path, ...args);
    };
    return [root];
  }, { ignoreFiles: true });
  assert.equal(records.shift().error.code, 'PERMISSION_DENIED');
  assert.equal(probes, 0);
  fs.writeFileSync(join(root, '.fileageignore'), '.fileageignore\n*.log');
  fs.writeFileSync(join(root, 'private.log'), 'hidden');
  fs.writeFileSync(join(root, 'visible'), 'x');
  blocked = false;
  poll();
  assert.deepEqual(records.map(r => r.path), [join(root, 'visible')]);
});
