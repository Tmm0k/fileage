'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { spawnSync } = require('node:child_process');
const { loadIgnore, IgnoreError } = require('../src/ignore');

function fixture(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'fileage-ignore-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return join(root, '.fileageignore');
}

test('root anchoring, names, directory rules and Unicode glob segments', t => {
  const file = fixture(t);
  fs.writeFileSync(file, '\uFEFF# comment\r\n\r\n  \n' + [
    'build/', '/top', 'src/cache/', '**/tests/**/*.tmp', 'a/*/b', '?.log',
    'data/**/file?.js', 'foo.*', 'two words', '/out/', 'literal.name',
  ].join('\r\n'));
  const match = loadIgnore(file, () => true);
  for (const name of ['top', 'tests/x.tmp', 'x/tests/y/z/.tmp', 'a/.hidden/b', '🌐.log',
    'data/file1.js', 'data/x/y/fileα.js', 'x/foo.', 'two words', 'a/literal.name']) {
    assert.ok(match(join(name), false), name);
  }
  for (const name of ['x/top', 'a/b', 'a/x/y/b', '12.log', 'X.LOG', 'build', 'out',
    'src/cache', 'x/data/file1.js', 'data/file.js', 'literalXname', 'comment']) {
    assert.equal(match(join(name), false), false, name);
  }
  for (const name of ['build', 'a/build', 'out', 'src/cache']) assert.ok(match(join(name), true));
  for (const name of ['a/out', 'x/src/cache', 'BUILD']) assert.equal(match(join(name), true), false);
});

test('escapes are literal and unsupported syntax rejects the entire file', t => {
  const file = fixture(t);
  assert.equal(loadIgnore(file, () => true), null);
  fs.writeFileSync(file, ['\\#hash', '\\!bang', 'x\\*', 'x\\?', '\\[a\\]'].join('\n'));
  const match = loadIgnore(file, () => true);
  for (const name of ['#hash', '!bang', 'x*', 'x?', '[a]']) assert.ok(match(name, false));
  assert.equal(match('xx', false), false);
  for (const bad of ['!keep', 'x**', '[abc]', '{a,b}', 'a//b', '/', './a', '../x', 'x\\',
    'a\\bad', 'x\0', '@(one|two)']) {
    fs.writeFileSync(file, 'valid\n' + bad);
    assert.throws(() => loadIgnore(file, () => true), /line 2/, bad);
  }
  fs.writeFileSync(file, 'ok');
  assert.throws(() => loadIgnore(file, () => false), /root changed/);
});

test('unreadable configuration fails explicitly and never falls back to partial rules', t => {
  const file = fixture(t);
  fs.writeFileSync(file, 'hidden');
  const open = fs.openSync;
  t.after(() => { fs.openSync = open; });
  fs.openSync = (path, ...args) => {
    if (path === file) throw Object.assign(new Error('access denied'), { code: 'EACCES' });
    return open(path, ...args);
  };
  assert.throws(() => loadIgnore(file, () => true),
    error => error instanceof IgnoreError && /\.fileageignore.*access denied/.test(error.message));
});

test('CLI rejects malformed, invalid UTF-8 and non-file configuration on stderr', t => {
  const file = fixture(t);
  const cli = require.resolve('../bin/fileage');
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], {
    cwd: join(file, '..'), encoding: 'utf8', timeout: 5000,
  });
  for (const contents of ['first\n!unsupported', 'first\n# logs\r*.log\r', 'first\n\r',
    'first\n# comment\0', Buffer.from([0xff]), null]) {
    if (contents) fs.writeFileSync(file, contents);
    else {
      fs.unlinkSync(file);
      fs.mkdirSync(file);
    }
    const result = run('--watch', '--initial', '--json', '.');
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /ignore configuration: .*\.fileageignore/);
    if (typeof contents === 'string') assert.match(result.stderr, /line 2/);
  }
  fs.writeFileSync(join(file, '..', 'file'), 'data');
  assert.equal(run('file').status, 0);
  for (const args of [[], ['--wait'], ['--active'], ['--watch', '--no-ignore']]) {
    assert.match(run(...args, '--no-ignore', 'file').stderr, /Usage:/);
  }
});
