'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { version } = require('../package.json');

const root = join(__dirname, '..');
const temp = fs.mkdtempSync(join(tmpdir(), 'fileage-package-'));
const project = join(temp, 'consumer');

function npm(args, cwd) {
  return execFileSync(process.execPath, [process.env.npm_execpath, ...args], {
    cwd, encoding: 'utf8',
  });
}

function cli(arg, status) {
  // All arguments below are fixed single words. Exercise npm's native launcher.
  const result = process.platform === 'win32'
    ? spawnSync('cmd.exe', ['/d', '/c', 'node_modules\\.bin\\fileage.cmd', arg],
      { cwd: project, encoding: 'utf8' })
    : spawnSync('./node_modules/.bin/fileage', [arg], { cwd: project, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stderr);
  assert.equal(status ? result.stdout : result.stderr, '');
  return (status ? result.stderr : result.stdout).trim();
}

try {
  const [pack] = JSON.parse(npm(['pack', '--json', '--pack-destination', temp], root));
  const files = pack.files.map(file => file.path).sort();
  assert.deepEqual(files, ['README.md', 'bin/fileage.js', 'package.json', 'src/format-age.js']);

  fs.mkdirSync(project);
  fs.writeFileSync(join(project, 'package.json'), '{"private":true}');
  npm(['install', '--no-audit', '--no-fund', join(temp, pack.filename)], project);

  assert.match(cli('--help', 0), /Usage: fileage/);
  assert.equal(cli('--version', 0), version);
  const fixture = join(project, 'sample.txt');
  fs.writeFileSync(fixture, 'example');
  const modified = new Date(Date.now() - 90 * 60000);
  fs.utimesSync(fixture, modified, modified);
  assert.equal(cli('sample.txt', 0), '1 hour ago');
  assert.equal(cli('missing.txt', 1), 'fileage: missing.txt: file not found');
  console.log(`Verified ${pack.filename}: ${files.join(', ')}`);
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
