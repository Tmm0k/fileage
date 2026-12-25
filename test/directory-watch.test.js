'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { join, sep } = require('node:path');
const { tmpdir } = require('node:os');
const { EventEmitter, once } = require('node:events');
const { spawn, spawnSync } = require('node:child_process');
const { createInterface } = require('node:readline');
const { directoryMonitor } = require('../src/directory-monitor');
const { watchFiles } = require('../src');
const cli = require.resolve('../bin/fileage');

const cleanups = new WeakMap();

function fixture(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'fileage-tree-'));
  const releases = [];
  cleanups.set(t, releases);
  t.after(async () => {
    for (const release of releases.reverse()) await release();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

function startTree(t, roots, options = {}) {
  const records = [];
  let resolveReady;
  const ready = new Promise(resolve => { resolveReady = resolve; });
  const engine = directoryMonitor(roots, record => { records.push(record); }, {
    pollMs: 50, onReady: resolveReady, ...options,
  });
  cleanups.get(t).push(engine.stop);
  async function find(predicate) {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const record = records.find(predicate);
      if (record) return record;
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    assert.fail('Missing observation: ' + JSON.stringify(records));
  }
  return { records, engine, ready, find };
}

test('recursive baseline, discovery, append, truncation, replacement, rename and deletion', { timeout: 15000 }, async t => {
  const root = fixture(t);
  const sub = join(root, 'src');
  fs.mkdirSync(sub);
  const file = join(sub, 'main.js');
  fs.writeFileSync(file, 'abc');
  const tree = startTree(t, [root], { recursive: true });
  const event = (path, event, size) => tree.find(r => r.path === path && r.event === event &&
    (size === undefined || r.sizeBytes === size));
  await tree.ready;
  assert.deepEqual(tree.records, []);
  fs.appendFileSync(file, 'd');
  assert.equal((await event(file, 'changed', 4)).sizeDeltaBytes, 1);
  fs.truncateSync(file, 2);
  assert.equal((await event(file, 'changed', 2)).sizeDeltaBytes, -2);
  const nested = join(sub, 'new', 'deep');
  fs.mkdirSync(nested, { recursive: true });
  const created = join(nested, 'file.txt');
  fs.writeFileSync(created, 'hello');
  assert.ok((await event(created, 'created', 5)).observedAt);
  const temp = join(root, 'temp');
  fs.writeFileSync(temp, 'replacement');
  fs.renameSync(temp, file);
  await event(file, 'replaced', 11);
  const renamed = join(sub, 'renamed.js');
  fs.renameSync(file, renamed);
  await event(file, 'deleted');
  await event(renamed, 'created', 11);
  fs.unlinkSync(renamed);
  assert.equal((await event(renamed, 'deleted')).previousSizeBytes, 11);
  tree.engine.stop();
});

test('exclusions prune subtrees, and nonrecursive mode ignores nested files', { timeout: 12000 }, async t => {
  const root = fixture(t);
  for (const dir of ['src', 'node_modules', 'src/node_modules', 'src/cache', 'cache']) {
    fs.mkdirSync(join(root, dir), { recursive: true });
    fs.writeFileSync(join(root, dir, 'entry.txt'), 'x');
  }
  fs.writeFileSync(join(root, 'top.txt'), 'x');
  const flat = startTree(t, [root], { initial: true });
  const recursive = startTree(t, [root], { recursive: true, initial: true, exclude: ['node_modules', 'src/cache'] });
  await Promise.all([flat.ready, recursive.ready]);
  assert.deepEqual(flat.records.map(r => r.path), [join(root, 'top.txt')]);
  assert.deepEqual(recursive.records.map(r => r.path).sort(),
    ['top.txt', 'src/entry.txt', 'cache/entry.txt'].map(name => join(root, name)).sort());
  fs.mkdirSync(join(root, 'fresh', 'node_modules'), { recursive: true });
  fs.writeFileSync(join(root, 'fresh', 'node_modules', 'hidden.txt'), 'x');
  fs.writeFileSync(join(root, 'fresh', 'visible.txt'), 'x');
  await recursive.find(r => r.path === join(root, 'fresh', 'visible.txt'));
  assert.ok(recursive.records.every(r => !r.path.includes('node_modules')));
});

test('missing root, removal and recreation recover through polling with no native handles', { timeout: 15000 }, async t => {
  const root = join(fixture(t), 'late');
  const tree = startTree(t, [root + sep], { recursive: true, watch() { throw new Error('unavailable'); } });
  await tree.ready;
  assert.equal(tree.records[0].event, 'missing');
  fs.mkdirSync(root);
  const file = join(root, 'file');
  fs.writeFileSync(file, 'a');
  await tree.find(r => r.path === file && r.event === 'created');
  fs.rmSync(root, { recursive: true });
  await tree.find(r => r.path === file && r.event === 'deleted');
  fs.mkdirSync(root);
  fs.writeFileSync(file, 'second');
  await tree.find(r => r.path === file && r.event === 'created' && r.sizeBytes === 6);
});

test('native watcher cap, polling discovery and shutdown', { timeout: 15000 }, async t => {
  const root = fixture(t);
  for (let i = 0; i < 30; i++) fs.mkdirSync(join(root, String(i)));
  const handles = [];
  const tree = startTree(t, [root], {
    recursive: true, maxWatchers: 3,
    watch() {
      const handle = new EventEmitter();
      handle.close = () => { handle.closed = true; handle.emit('close'); };
      handles.push(handle);
      return handle;
    },
  });
  await tree.ready;
  assert.equal(handles.length, 3);
  const file = join(root, '29', 'new.txt');
  fs.writeFileSync(file, 'x');
  await tree.find(r => r.path === file);
  tree.engine.stop();
  assert.ok(handles.every(handle => handle.closed));
});

test('does not follow directory symlinks or symlink files', async t => {
  const parent = fixture(t);
  const root = join(parent, 'project');
  const outside = join(parent, 'outside');
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  fs.writeFileSync(join(outside, 'secret'), 'x');
  try {
    fs.symlinkSync(outside, join(root, 'outside'), 'junction');
    fs.symlinkSync(root, join(root, 'loop'), 'junction');
    fs.symlinkSync(join(outside, 'secret'), join(root, 'link'), 'file');
  } catch (error) {
    if (!['EPERM', 'EACCES', 'ENOSYS'].includes(error.code)) throw error;
    t.skip('Symlinks unavailable');
    return;
  }
  const tree = startTree(t, [root], { recursive: true, initial: true });
  await tree.ready;
  assert.deepEqual(tree.records, []);
});

test('directory API opt-in keeps explicit file semantics and supports cancellation', { timeout: 10000 }, async t => {
  const root = fixture(t);
  const file = join(root, 'file');
  fs.writeFileSync(file, 'abc');
  const controller = new AbortController();
  const iterator = watchFiles([file, root], { directories: true, initial: true, signal: controller.signal, intervalMs: 50 });
  cleanups.get(t).push(() => iterator.return());
  for (let i = 0; i < 2; i++) {
    const { value } = await iterator.next();
    assert.deepEqual([value.path, value.event], [file, 'initial']);
  }
  const pending = iterator.next();
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.throws(() => watchFiles(root, { exclude: ['../outside'] }), TypeError);
  assert.throws(() => watchFiles(root, { recursive: 'yes' }), TypeError);
});

test('CLI accepts repeatable exclusions, emits NDJSON and human lines, rejects invalid usage', { timeout: 15000 }, async t => {
  const root = fixture(t);
  fs.writeFileSync(join(root, 'main.txt'), 'abc');
  fs.mkdirSync(join(root, 'node_modules'));
  fs.writeFileSync(join(root, 'node_modules', 'ignore'), 'abc');
  for (const json of [true, false]) {
    const child = spawn(process.execPath, [cli, '--watch', '--recursive', '--initial',
      '--exclude', 'node_modules', '--exclude', '.git', ...(json ? ['--json'] : []), '.'],
      { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] });
    const closed = once(child, 'close');
    try {
      const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
      async function line() {
        let timer;
        try {
          return (await Promise.race([lines.next(), new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('Timed out waiting for CLI output')), 5000);
          })])).value;
        } finally { clearTimeout(timer); }
      }
      const first = await line();
      if (json) assert.equal(JSON.parse(first).path, 'main.txt');
      else assert.match(first, /"main.txt" initial #0/);
      fs.appendFileSync(join(root, 'main.txt'), 'd');
      const second = await line();
      if (json) assert.equal(JSON.parse(second).sizeDeltaBytes, 1);
      else assert.match(second, /changed #1.*delta \+1 B/);
    } finally {
      child.kill('SIGKILL');
      await closed;
    }
  }
  for (const args of [['--recursive', '.'], ['--watch', '--exclude', '../bad', '.'], ['--initial', '.']]) {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
  }
});

test('directory backpressure does not enqueue unbounded observations', { timeout: 12000 }, async t => {
  const root = fixture(t);
  const file = join(root, 'file');
  fs.writeFileSync(file, 'a');
  const records = [];
  const engine = directoryMonitor([root], record => {
    records.push(record);
    return false;
  }, { initial: true, pollMs: 50 });
  cleanups.get(t).push(engine.stop);
  const waitFor = async count => {
    const deadline = Date.now() + 8000;
    while (records.length < count && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    assert.equal(records.length, count);
  };
  await waitFor(1);
  for (let i = 0; i < 100; i++) fs.appendFileSync(file, 'b');
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(records.length, 1);
  engine.resume();
  await waitFor(2);
  assert.equal(records[1].sizeDeltaBytes, 100);
  engine.stop();
});

test('inaccessible subtree retains previous file observations until recovery', { timeout: 12000, skip: process.platform === 'win32' }, async t => {
  const root = fixture(t);
  const dir = join(root, 'private');
  fs.mkdirSync(dir);
  const file = join(dir, 'file');
  fs.writeFileSync(file, 'abc');
  const tree = startTree(t, [root], { recursive: true });
  await tree.ready;
  try {
    fs.chmodSync(dir, 0);
    try {
      fs.readdirSync(dir);
      t.skip('Current user can read restricted directories');
      return;
    } catch (error) {
      if (error.code !== 'EACCES') throw error;
    }
    await tree.find(r => r.path === dir && r.error?.code === 'PERMISSION_DENIED');
    assert.ok(!tree.records.some(r => r.path === file && r.event === 'deleted'));
  } finally {
    fs.chmodSync(dir, 0o700);
  }
  fs.appendFileSync(file, 'd');
  assert.equal((await tree.find(r => r.path === file && r.event === 'changed')).sizeDeltaBytes, 1);
});

test('empty directory reports baseline readiness on stderr without polluting NDJSON', { timeout: 12000 }, async t => {
  const root = fixture(t);
  const child = spawn(process.execPath, [cli, '--watch', '--recursive', '--json', '.'],
    { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = once(child, 'close');
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  async function until(predicate) {
    const deadline = Date.now() + 5000;
    while (!predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(predicate(), JSON.stringify({ stdout, stderr }));
  }
  try {
    await until(() => stderr.includes('monitoring ready (1 directory root, recursive)'));
    assert.equal(stdout, '');
    fs.writeFileSync(join(root, 'new.txt'), 'hello');
    await until(() => stdout.includes('\n'));
    const record = JSON.parse(stdout.trim());
    assert.equal(record.event, 'created');
    assert.equal(record.path, 'new.txt');
  } finally {
    child.kill('SIGTERM');
    if (process.platform === 'win32') await closed;
    else assert.deepEqual(await closed, [143, null]);
  }
});

test('native watcher errors reattach; unnamed notifications reconcile', { timeout: 12000 }, async t => {
  const root = fixture(t);
  const handles = [];
  const tree = startTree(t, [root], {
    pollMs: 100,
    watch(absolute, notify) {
      const handle = new EventEmitter();
      handle.close = () => { handle.closed = true; handle.emit('close'); };
      handles.push({ handle, notify });
      return handle;
    },
  });
  await tree.ready;
  handles[0].handle.emit('error', new Error('native failure'));
  const deadline = Date.now() + 1500;
  while (handles.length < 2 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(handles.length, 2);
  assert.equal(handles[0].handle.closed, true);
  const file = join(root, 'new.txt');
  fs.writeFileSync(file, 'x');
  handles[1].notify('rename', null);
  await tree.find(r => r.path === file && r.event === 'created');
});

test('paused scan does not sample a replaced directory through its stale handle', { timeout: 12000 }, async t => {
  const parent = fixture(t);
  const root = join(parent, 'project');
  fs.mkdirSync(root);
  const old = join(parent, 'old');
  for (let i = 0; i < 80; i++) fs.writeFileSync(join(root, `file-${i}`), 'old');
  const records = [];
  let first;
  const firstRecord = new Promise(resolve => { first = resolve; });
  let paused = false;
  const engine = directoryMonitor([root], record => {
    records.push(record);
    if (!paused) { paused = true; first(); return false; }
  }, { initial: true, recursive: true, pollMs: 50, watch() { throw new Error('poll only'); } });
  cleanups.get(t).push(engine.stop);
  await firstRecord;
  try { fs.renameSync(root, old); }
  catch (error) {
    if (process.platform === 'win32' && ['EACCES', 'EPERM', 'EBUSY'].includes(error.code)) {
      t.skip('Host forbids renaming an open directory');
      return;
    }
    throw error;
  }
  fs.mkdirSync(root);
  for (let i = 0; i < 80; i++) fs.writeFileSync(join(root, `file-${i}`), 'replacement');
  engine.resume();
  const deadline = Date.now() + 5000;
  while (records.filter(r => r.sizeBytes === 11).length < 80 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  assert.equal(records.filter(r => r.sizeBytes === 11).length, 80);
  assert.equal(records.filter(r => r.sizeBytes === 3).length, 1);
  assert.ok(records.filter(r => r.sizeBytes === 11).every(r => r.event === 'created' || r.event === 'replaced'));
});

test('large tree reconciles beyond the native cap and closes all handles', { timeout: 20000 }, async t => {
  const root = fixture(t);
  for (let i = 0; i < 275; i++) {
    const dir = join(root, String(i));
    fs.mkdirSync(dir);
    for (let j = 0; j < 4; j++) fs.writeFileSync(join(dir, String(j)), 'x');
  }
  const handles = [];
  const tree = startTree(t, [root], {
    recursive: true,
    initial: true,
    watch() {
      const handle = new EventEmitter();
      handle.close = () => { handle.closed = true; handle.emit('close'); };
      handles.push(handle);
      return handle;
    },
  });
  await tree.ready;
  assert.equal(tree.records.length, 1100);
  assert.equal(handles.length, 256);
  fs.appendFileSync(join(root, '274', '0'), 'yy');
  await tree.find(r => r.path === join(root, '274', '0') && r.sizeDeltaBytes === 2);
  tree.engine.stop();
  assert.ok(handles.every(handle => handle.closed));
});

test('continuous native hints coalesce and excluded hints do not force scans', { timeout: 10000 }, async t => {
  const root = fixture(t);
  fs.mkdirSync(join(root, 'node_modules'));
  let notify;
  let scans = 0;
  const original = fs.opendirSync;
  fs.opendirSync = function (...args) {
    if (args[0] === root) scans++;
    return original.apply(this, args);
  };
  t.after(() => { fs.opendirSync = original; });
  const tree = startTree(t, [root], {
    recursive: true, exclude: ['node_modules'], pollMs: 3000,
    watch(absolute, cb) {
      notify = cb;
      const handle = new EventEmitter();
      handle.close = () => handle.emit('close');
      return handle;
    },
  });
  await tree.ready;
  for (let i = 0; i < 100; i++) notify('change', 'node_modules');
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(scans, 1);
  const timer = setInterval(() => notify('change', null), 1);
  try {
    fs.writeFileSync(join(root, 'visible.txt'), 'x');
    await tree.find(r => r.event === 'created');
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.ok(scans >= 2 && scans <= 10, `unexpected scan count: ${scans}`);
  } finally { clearInterval(timer); }
});

test('CLI delivers watcher hints without polling for files, directories and mixed operands', async t => {
  const root = fixture(t);
  const preload = join(root, 'hints.cjs');
  fs.mkdirSync(join(root, 'src'));
  // The parent signals after all initial records. No periodic scan can mask
  // a missing attachment, and the test does not depend on host notifications.
  fs.writeFileSync(preload, `
    const fs = require('node:fs');
    const { EventEmitter } = require('node:events');
    global.setInterval = () => undefined;
    fs.watch = (parent, notify) => {
      const handle = new EventEmitter();
      const hint = () => notify('change', 'input');
      process.stdin.on('data', hint);
      handle.close = () => process.stdin.off('data', hint);
      return handle;
    };
  `);
  for (const operands of [['input'], ['src'], ['input', 'src']]) {
    const files = operands.map(p => p === 'src' ? join(p, 'input') : p);
    for (const file of files) fs.writeFileSync(join(root, file), 'a');
    const child = spawn(process.execPath, ['-r', preload, cli, '--watch', '--initial', '--json', ...operands],
      { cwd: root, stdio: ['pipe', 'pipe', 'inherit'] });
    const closed = once(child, 'close');
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
    try {
      const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
      async function records(event) {
        const paths = [];
        for (const file of files) {
          const next = await lines.next();
          assert.ok(!next.done, 'missing ' + event + ' for ' + operands);
          const record = JSON.parse(next.value);
          assert.equal(record.event, event);
          assert.equal(record.sizeBytes, event === 'initial' ? 1 : 2);
          paths.push(record.path);
        }
        assert.deepEqual(paths.sort(), files.slice().sort());
      }
      await records('initial');
      for (const file of files) fs.appendFileSync(join(root, file), 'b');
      child.stdin.write('hint');
      await records('changed');
    } finally {
      clearTimeout(timer);
      child.kill('SIGKILL');
      await closed;
    }
  }
});

test('POSIX directory operands resolve links before parent segments in API and CLI',
  { skip: process.platform === 'win32', timeout: 10000 }, async t => {
    const root = fixture(t);
    fs.mkdirSync(join(root, 'real', 'child'), { recursive: true });
    fs.mkdirSync(join(root, 'real', 'target', 'nested'), { recursive: true });
    fs.mkdirSync(join(root, 'target'));
    fs.writeFileSync(join(root, 'target', 'wrong'), 'decoy');
    fs.writeFileSync(join(root, 'real', 'target', 'nested', 'right'), 'abc');
    fs.symlinkSync('real/child', join(root, 'alias'));
    const operand = 'alias/../target';
    const absolute = root + '/' + operand;
    const events = watchFiles(absolute, { recursive: true, initial: true, intervalMs: 50 });
    cleanups.get(t).push(() => events.return());
    const { value } = await events.next();
    assert.equal(value.path, absolute + '/nested/right');
    assert.equal(fs.readFileSync(value.path, 'utf8'), 'abc');
    fs.appendFileSync(value.path, '!');
    assert.equal((await events.next()).value.sizeDeltaBytes, 1);

    const child = spawn(process.execPath, [cli, '--watch', '--recursive', '--initial', '--json', operand],
      { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] });
    const closed = once(child, 'close');
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
    try {
      const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
      const { value: line } = await lines.next();
      assert.equal(JSON.parse(line).path, operand + '/nested/right');
    } finally {
      clearTimeout(timer);
      child.kill('SIGKILL');
      await closed;
    }
  });

test('missing POSIX parent components are retried without opening a lexical sibling',
  { skip: process.platform === 'win32', timeout: 10000 }, async t => {
    const root = fixture(t);
    fs.mkdirSync(join(root, 'target'));
    fs.writeFileSync(join(root, 'target', 'item'), 'abc');
    const operand = root + '/pending/../target/';
    const events = watchFiles(operand, { directories: true, initial: true, intervalMs: 50 });
    cleanups.get(t).push(() => events.return());
    assert.equal((await events.next()).value.event, 'missing');
    fs.mkdirSync(join(root, 'pending'));
    const { value } = await events.next();
    assert.equal(value.event, 'created');
    assert.equal(value.path, operand + 'item');
  });

test('CLI directory ignore rules are additive and explicit files take precedence', { timeout: 30000 }, async t => {
  const root = fixture(t);
  const sub = join(root, 'project');
  fs.mkdirSync(sub);
  fs.writeFileSync(join(root, '.fileageignore'), '!invalid');
  fs.writeFileSync(join(sub, '.fileageignore'), '*.log\ncache/\n');
  for (const name of ['app.log', 'other.log', 'visible.tmp', 'skip', 'cache']) {
    fs.writeFileSync(join(sub, name), 'x');
  }
  fs.mkdirSync(join(sub, 'deep'));
  fs.writeFileSync(join(sub, 'deep', 'inside'), 'x');
  fs.mkdirSync(join(sub, 'node_modules'));
  for (const name of ['direct', 'hidden']) fs.writeFileSync(join(sub, 'node_modules', name), 'x');
  for (const [recursive, preset, noIgnore] of [[true, false, false], [true, true, false],
    [true, true, true], [false, false, true]]) {
    if (noIgnore) fs.writeFileSync(join(sub, '.fileageignore'), '!invalid');
    const child = spawn(process.execPath, [cli, '--watch', '--initial', '--json',
      ...(recursive ? ['--recursive'] : []), ...(preset ? ['--ignore-preset', 'dev'] : []),
      ...(noIgnore ? ['--no-ignore'] : []), '--exclude', 'skip', '--exclude', '*.tmp',
      '.', 'app.log', join('node_modules', 'direct')], { cwd: sub, stdio: ['ignore', 'pipe', 'pipe'] });
    const closed = once(child, 'close');
    const lines = createInterface({ input: child.stdout });
    const records = [];
    const marker = join(sub, 'ready-marker');
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('missing marker')), 10000);
        closed.then(() => { clearTimeout(timer); reject(new Error('early CLI exit')); });
        child.stderr.on('data', data => {
          if (String(data).includes('monitoring ready')) fs.writeFileSync(marker, 'ok');
        });
        lines.on('line', line => {
          const record = JSON.parse(line);
          if (record.path === 'ready-marker') {
            clearTimeout(timer);
            resolve();
          } else records.push(record);
        });
      });
      const expected = ['.fileageignore', 'app.log', 'cache', 'visible.tmp',
        join('node_modules', 'direct')];
      if (recursive) expected.push(join('deep', 'inside'));
      if (recursive && !preset) expected.push(join('node_modules', 'direct'), join('node_modules', 'hidden'));
      if (noIgnore) expected.push('app.log', 'other.log');
      assert.deepEqual(records.map(r => r.path).sort(), expected.sort());
      assert.ok(records.every(r => r.event === 'initial'));
    } finally {
      child.kill();
      await closed;
      fs.rmSync(marker, { force: true });
    }
  }
});

test('immediate watches honor rules and watchFiles retains its existing behavior', { timeout: 10000 }, async t => {
  const root = fixture(t);
  const config = join(root, '.fileageignore');
  const file = join(root, 'hidden');
  fs.writeFileSync(config, 'hidden');
  fs.writeFileSync(file, 'x');
  const tree = startTree(t, [root], { ignoreFiles: true, initial: true });
  await tree.ready;
  assert.deepEqual(tree.records.map(r => r.path), [config]);
  fs.writeFileSync(config, '!invalid');
  await tree.find(r => r.path === config && r.event === 'changed');
  const iterator = watchFiles(root, { directories: true, initial: true });
  cleanups.get(t).push(() => iterator.return());
  const paths = [(await iterator.next()).value.path, (await iterator.next()).value.path];
  assert.deepEqual(paths.sort(), [config, file].sort());
});

test('ignore configuration never follows a directory link', async t => {
  const parent = fixture(t);
  const root = join(parent, 'project');
  fs.mkdirSync(root);
  try {
    fs.symlinkSync(parent, join(root, '.fileageignore'), 'junction');
  } catch (error) {
    if (!['EPERM', 'EACCES', 'ENOSYS'].includes(error.code)) throw error;
    return t.skip('Symlinks unavailable');
  }
  const result = spawnSync(process.execPath, [cli, '--watch', '--json', root], { encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /\.fileageignore.*regular file/);
});
