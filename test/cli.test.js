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
  assert.match(run(['--help'], 0), /Usage: fileage/);
  assert.equal(run(['--version'], 0), version);
});

test('rejects invalid arguments', () => {
  for (const args of [[], [''], ['--'], ['--unknown'], ['a', ''], ['a', '--unknown'], ['--help', 'a']]) {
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
  fs.unlinkSync(target);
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
