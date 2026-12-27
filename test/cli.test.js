'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');
const { version } = require('../package.json');

const cli = require.resolve('../bin/fileage');
const dir = fs.mkdtempSync(join(tmpdir(), 'fileage-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

const now = Date.UTC(2024, 0, 2);
const clock = join(dir, 'clock.cjs');
fs.writeFileSync(clock, `Date.now = () => ${now};`);

function invoke(args, status, options = []) {
  const result = spawnSync(process.execPath, ['--require', clock, ...options, cli, ...args], {
    cwd: dir, encoding: 'utf8',
  });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stderr);
  return result;
}

function run(args, status, options) {
  const result = invoke(args, status, options);
  assert.equal(status ? result.stdout : result.stderr, '');
  return (status ? result.stderr : result.stdout).trim();
}

function fixture(name, ageMinutes) {
  const path = join(dir, name);
  fs.writeFileSync(path, 'example');
  const time = new Date(now - ageMinutes * 60000);
  fs.utimesSync(path, time, time);
  return path;
}

test('help and package version', () => {
  const help = run(['--help'], 0);
  assert.match(help, /^Usage: fileage/);
  for (const heading of ['Modes:', 'Options:', 'Examples:', 'Notes:', 'Exit codes:']) {
    assert.ok(help.includes(heading), `Missing help section: ${heading}`);
  }
  for (const flag of ['--watch', '--active', '--wait', '--json', '--duration',
    '--interval', '--quiet', '--timeout', '--no-ignore', '--ignore-preset dev', '--output <path>', '--append', '--overwrite', '--help', '--version']) {
    assert.ok(help.includes(flag), `Missing flag: ${flag}`);
  }
  for (const example of ['fileage report.csv', 'fileage --watch app.log',
    'fileage --active --duration 10000 app.log', 'fileage --wait --quiet 3000 report.csv']) {
    assert.ok(help.includes(example), `Missing example: ${example}`);
  }
  for (const value of [5000, 250, 2000, 30000]) {
    assert.ok(help.includes(`(default: ${value})`), `Missing default: ${value}`);
  }
  assert.ok(help.split(/\r?\n/).every(line => line.length <= 80));
  assert.equal(run(['--unknown'], 1), help);
  assert.equal(run(['--version'], 0), version);
});

test('rejects invalid arguments', () => {
  for (const args of [[], [''], ['--'], ['--unknown'], ['a', ''], ['a', '--unknown'], ['--help', 'a'],
    ['--watch'], ['--watch', '--watch', 'a'], ['--json', '--watch', '--']]) {
    assert.match(run(args, 1), /Usage:/);
  }
});

test('uses modification time for relative, absolute and dash-prefixed paths', () => {
  const path = fixture('some file.txt', 150);
  assert.equal(run([path], 0), '2 hours ago');
  assert.equal(run(['some file.txt'], 0), '2 hours ago');
  fixture('--help', -150);
  assert.equal(run(['--', '--help'], 0), 'in 2 hours');
});

test('reports missing files, directories and invalid path components', () => {
  assert.match(run(['missing'], 1), /file not found/);
  assert.match(run(['.'], 1), /is a directory/);
  assert.match(run([join(fixture('file', 1), 'child')], 1), /invalid path|file not found/);
});

test('follows file symlinks and reports dangling targets', t => {
  const target = fixture('target', 90);
  try {
    fs.symlinkSync(target, join(dir, 'link'), 'file');
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOSYS'].includes(error.code)) return t.skip(error.message);
    throw error;
  }
  assert.equal(run(['link'], 0), '1 hour ago');
  assert.deepEqual(records(['link'], 0)[0], { ...records([target], 0)[0], path: 'link' });
  fs.unlinkSync(target);
  assert.equal(records(['link'], 1)[0].error.code, 'DANGLING_SYMLINK');
  assert.match(run(['link'], 1), /symlink target not found/);
});

test('reports denied metadata access even under privileged accounts', () => {
  for (const code of ['EPERM', 'EACCES']) {
    const script = `
      require('node:fs').statSync = () => { throw Object.assign(new Error('denied'), { code: '${code}' }); };
      require(process.argv[1]);
    `;
    assert.equal(run(['secret'], 1, ['-e', script]), 'fileage: secret: permission denied');
  }
});

test('reports both missing operands', () => {
  assert.equal(run(['a', 'b'], 1), 'fileage: a: file not found\nfileage: b: file not found');
});

test('continues past errors and preserves operand spelling and order', () => {
  const absolute = fixture('résumé notes.txt', 150);
  fixture('-draft', -90);
  const result = invoke(['--', './résumé notes.txt', 'missing', '-draft', absolute, '-draft'], 1);
  assert.equal(result.stderr, 'fileage: missing: file not found\n');
  assert.equal(result.stdout,
    `./résumé notes.txt: 2 hours ago\n-draft: in 1 hour\n${absolute}: 2 hours ago\n-draft: in 1 hour\n`);
});

function records(args, status, options) {
  const result = invoke(['--json', ...args], status, options);
  assert.equal(result.stderr, '');
  assert.ok(result.stdout.endsWith('\n'));
  return JSON.parse(result.stdout);
}

test('returns ordered JSON records with exact timestamps and signed ages', () => {
  const absolute = fixture('大会 notes.txt', 90);
  fixture('--json', -2);
  const past = { path: absolute, status: 'ok', modifiedAt: '2024-01-01T22:30:00.000Z', ageMs: 5400000 };
  const future = { path: '--json', status: 'ok', modifiedAt: '2024-01-02T00:02:00.000Z', ageMs: -120000 };
  assert.deepEqual(records([absolute], 0), [past]);
  assert.deepEqual(records(['--', absolute, './absent', '--json', '.', absolute], 1), [
    past, { path: './absent', status: 'error', error: { code: 'NOT_FOUND', message: 'file not found' } },
    future, { path: '.', status: 'error', error: { code: 'IS_DIRECTORY', message: 'is a directory' } }, past,
  ]);
});

test('validates the entire JSON invocation before writing results', () => {
  for (const args of [[], ['--'], ['a', ''], ['a', '--bad'], ['--json', 'a'], ['--help'], ['--version']]) {
    assert.match(run(['--json', ...args], 1), /Usage:/);
  }
});

test('maps filesystem errors to stable codes', () => {
  for (const [native, expected] of Object.entries({
    EACCES: 'PERMISSION_DENIED', EPERM: 'PERMISSION_DENIED', ELOOP: 'SYMLINK_LOOP',
    ENOTDIR: 'INVALID_PATH', ENAMETOOLONG: 'INVALID_PATH', EINVAL: 'INVALID_PATH', EIO: 'IO_ERROR',
  })) {
    const script = `require('node:fs').statSync = () => { throw Object.assign(new Error('failed'), {code: '${native}'}) }; require(process.argv[1]);`;
    assert.equal(records(['file'], 1, ['-e', script])[0].error.code, expected);
  }
  const script = "require('node:fs').statSync = () => ({isFile: () => false, isDirectory: () => false}); require(process.argv[1]);";
  assert.equal(records(['device'], 1, ['-e', script])[0].error.code, 'NOT_REGULAR_FILE');
});

test('accepts paths expanded by a POSIX shell', { skip: process.platform === 'win32' }, () => {
  fixture('glob-one.txt', 2);
  fixture('glob-two words.txt', -3);
  const result = spawnSync('sh', ['-c', 'exec "$@" --json -- glob-*.txt', 'sh',
    process.execPath, '--require', clock, cli], { cwd: dir, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).map(record => record.path), ['glob-one.txt', 'glob-two words.txt']);
});

test('validates active timing options, modes and operands before sampling', () => {
  for (const args of [
    [], [''], ['--'], ['--active', 'a'], ['--watch', 'a'], ['--duration'],
    ['--duration', '49', 'a'], ['--interval', '-1', 'a'], ['--interval', '2.5', 'a'],
    ['--duration', '2147483648', 'a'], ['--duration', '2s', 'a'],
    ['--interval', '100', '--duration', '50', 'a'],
    ['--interval', '100', '--interval', '100', 'a'], ['a', '--json'],
  ]) {
    assert.match(run(['--active', ...args], 2), /Usage:/);
  }
  assert.match(run(['--interval', '50', 'a'], 1), /Usage:/);
  assert.match(run(['--watch', '--duration', '50', 'a'], 1), /Usage:/);
});

test('active mode preserves operand spelling, duplicates and JSON error details', () => {
  const absolute = fixture('résumé log', 0);
  fixture('--active', 0);
  const paths = [absolute, '--active', 'absent', absolute, '.'];
  const result = invoke(['--json', '--duration', '50', '--active', '--', ...paths], 2);
  assert.equal(result.stderr, '');
  const errors = [null, null, { code: 'NOT_FOUND', message: 'file not found' }, null,
    { code: 'IS_DIRECTORY', message: 'is a directory' }];
  assert.deepEqual(JSON.parse(result.stdout), paths.map((path, i) => ({
    path, status: errors[i] ? 'unknown' : 'quiet', durationMs: 50, intervalMs: 50,
    firstChange: null, error: errors[i],
  })));
  const quiet = invoke(['--active', '--duration', '50', '--', '--active'], 1);
  assert.equal(quiet.stdout, '--active: no activity observed\n');
  assert.equal(quiet.stderr, '');
  assert.equal(run(['--', '--active'], 0), 'less than a second ago');
});

test('active reports permission failures even under privileged accounts', () => {
  const script = `
    require('node:fs').statSync = () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); };
    require(process.argv[1]);
  `;
  const result = invoke(['--duration', '50', '--active', 'secret'], 2, ['-e', script]);
  assert.equal(result.stdout, 'secret: unknown (permission denied)\n');
  assert.equal(result.stderr, '');
});

test('active follows symlinks and distinguishes dangling targets', t => {
  const target = fixture('active-target', 30);
  try {
    fs.symlinkSync(target, join(dir, 'active-link'), 'file');
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOSYS'].includes(error.code)) return t.skip(error.message);
    throw error;
  }
  const args = ['--active', '--duration', '50', '--json', 'active-link'];
  assert.equal(JSON.parse(invoke(args, 1).stdout)[0].status, 'quiet');
  fs.unlinkSync(target);
  assert.equal(JSON.parse(invoke(args, 2).stdout)[0].error.code, 'DANGLING_SYMLINK');
});

test('default active window detects a temporary change through polling alone', () => {
  const path = fixture('poll-only', 60);
  const script = `
    const fs = require('node:fs');
    fs.watch = () => { throw new Error('watching unavailable'); };
    const stat = fs.statSync;
    let original;
    let reads = 0;
    process.on('exit', () => require('node:assert/strict').ok(reads >= 3));
    fs.statSync = (path, options) => {
      const stats = stat(path, options);
      if (path === 'poll-only') {
        reads++;
        // Restore the original state after the first periodic observation.
        if (reads === 1) {
          original = stats;
          fs.appendFileSync(path, '!');
        }
        if (reads === 2) {
          fs.truncateSync(path, Number(original.size));
          fs.utimesSync(path, original.atime, original.mtime);
        }
      }
      return stats;
    };
    require(process.argv[1]);
  `;
  const initial = fs.statSync(path, { bigint: true });
  const output = run(['--active', '--json', 'poll-only'], 0, ['-e', script]);
  assert.deepEqual(JSON.parse(output), [{
    path: 'poll-only', status: 'active', durationMs: 5000, intervalMs: 250,
    firstChange: 'changed', error: null,
  }]);
  const final = fs.statSync(path, { bigint: true });
  assert.equal(final.size, initial.size);
  assert.equal(final.mtimeNs, initial.mtimeNs);
});

test('wait rejects invalid timing, mode combinations and missing operands', () => {
  for (const args of [
    [], [''], ['--'], ['--active', 'a'], ['--watch', 'a'], ['--wait', 'a'],
    ['--quiet', '49', 'a'], ['--quiet', '50.5', 'a'], ['--timeout', '2147483648', 'a'],
    ['--timeout', '2000', 'a'], ['--duration', '100', 'a'], ['--quiet', '50', '--interval', '51', 'a'],
    ['--quiet', '50', '--quiet', '100', 'a'], ['--json', '--timeout'],
  ]) {
    assert.match(run(['--wait', ...args], 2), /Usage:/);
  }
  assert.match(run(['--quiet', '100', 'a'], 1), /Usage:/);
  assert.match(run(['--active', '--timeout', '100', 'a'], 2), /Usage:/);
  assert.match(run(['--watch', '--timeout', '100', 'a'], 1), /Usage:/);
});

test('wait keeps original operands and reports verified durations in one JSON object', () => {
  fixture('--wait', 120);
  const absolute = fixture('quiet 日本.txt', 10);
  const paths = ['--wait', './quiet 日本.txt', absolute, '--wait'];
  const result = invoke(['--json', '--quiet', '50', '--wait', '--', ...paths], 0);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout.split('\n').length, 2);
  const report = JSON.parse(result.stdout);
  assert.ok(Number.isInteger(report.elapsedMs) && report.elapsedMs >= 50);
  assert.deepEqual(report, {
    status: 'quiet', quietMs: 50, timeoutMs: 30000, intervalMs: 50, elapsedMs: report.elapsedMs,
    results: paths.map((path, index) => {
      const { observedQuietMs } = report.results[index];
      assert.ok(Number.isInteger(observedQuietMs) && observedQuietMs >= 50 && observedQuietMs <= report.elapsedMs);
      return { path, observedQuietMs, error: null };
    }),
  });
  assert.equal(run(['--', '--wait'], 0), '2 hours ago');
});

test('wait distinguishes timeouts from terminal metadata errors', () => {
  const args = ['--wait', '--quiet', '50', '--timeout', '150'];
  const result = invoke([...args, '--json', 'missing'], 1);
  assert.equal(result.stderr, '');
  const report = JSON.parse(result.stdout);
  assert.ok(report.elapsedMs >= 150);
  assert.deepEqual(report, {
    status: 'timeout', quietMs: 50, timeoutMs: 150, intervalMs: 50, elapsedMs: report.elapsedMs,
    results: [{ path: 'missing', observedQuietMs: null, error: { code: 'NOT_FOUND', message: 'file not found' } }],
  });
  assert.equal(run(['--wait', '.'], 2), 'fileage: .: is a directory');
  const error = invoke(['--wait', '--json', '.'], 2);
  assert.equal(error.stderr, '');
  const failed = JSON.parse(error.stdout);
  assert.equal(failed.status, 'error');
  assert.equal(failed.quietMs, 2000);
  assert.equal(failed.intervalMs, 250);
  assert.equal(failed.results[0].error.code, 'IS_DIRECTORY');
});

test('wait follows symlinks and never qualifies an absent target', t => {
  const target = fixture('wait-target', 60);
  try {
    fs.symlinkSync(target, join(dir, 'wait-link'), 'file');
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOSYS'].includes(error.code)) return t.skip(error.message);
    throw error;
  }
  const args = ['--wait', '--quiet', '50', '--timeout', '500', '--json', 'wait-link'];
  assert.equal(JSON.parse(invoke(args, 0).stdout).status, 'quiet');
  fs.unlinkSync(target);
  const result = JSON.parse(invoke(args, 1).stdout);
  assert.equal(result.status, 'timeout');
  assert.equal(result.results[0].error.code, 'DANGLING_SYMLINK');
  assert.equal(result.results[0].observedQuietMs, null);
});

test('wait fails on denied metadata access without waiting for timeout', () => {
  const script = `
    require('node:fs').statSync = () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); };
    require(process.argv[1]);
  `;
  const result = invoke(['--wait', '--json', 'secret'], 2, ['-e', script]);
  assert.equal(result.stderr, '');
  assert.equal(JSON.parse(result.stdout).results[0].error.code, 'PERMISSION_DENIED');
});

test('the dev preset requires watch mode, one flag and an exact preset name', () => {
  for (const args of [['--ignore-preset', 'dev', '.'], ['--watch', '--ignore-preset'],
    ['--watch', '--ignore-preset', 'unknown', '.'], ['--watch', '--ignore-preset', 'DEV', '.'],
    ['--watch', '--ignore-preset', 'dev', '--ignore-preset', 'dev', '.']]) {
    assert.match(run(args, 1), /Usage:/);
  }
  for (const mode of ['--active', '--wait']) assert.match(run([mode, '--ignore-preset', 'dev', '.'], 2), /Usage:/);
});
