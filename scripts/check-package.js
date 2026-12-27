'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { createInterface } = require('node:readline');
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

function cli(args, status, errorOutput = false) {
  // All arguments below are fixed single words. Exercise npm's native launcher.
  const options = {
    cwd: project, encoding: 'utf8', timeout: 15000,
    env: { ...process.env, NODE_OPTIONS: '--require=./clock.cjs' },
  };
  const result = process.platform === 'win32'
    ? spawnSync('cmd.exe', ['/d', '/c', 'node_modules\\.bin\\fileage.cmd', ...args], options)
    : spawnSync('./node_modules/.bin/fileage', args, options);
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stderr);
  assert.equal(errorOutput ? result.stdout : result.stderr, '');
  return (errorOutput ? result.stderr : result.stdout).trim();
}

function verifyTypes() {
  const consumers = ['commonjs.cts', 'esm.mts'];
  for (const name of consumers) {
    fs.copyFileSync(join(__dirname, 'consumers', name), join(project, name));
  }
  execFileSync(process.execPath, [
    require.resolve('typescript/bin/tsc'), '--noEmit', '--strict', '--target', 'ES2022',
    '--module', 'NodeNext', '--lib', 'ES2022', '--types', 'node',
    '--typeRoots', join(root, 'node_modules', '@types'), ...consumers,
  ], { cwd: project, stdio: 'inherit' });
}

function verifyLibrary() {
  const name = 'runtime.cjs';
  fs.copyFileSync(join(__dirname, 'consumers', name), join(project, name));
  for (const format of ['cjs', 'esm']) {
    const result = spawnSync(process.execPath, [name, format], {
      cwd: project, encoding: 'utf8', timeout: 15000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, '');
  }
}

async function verifyWatch(args, log) {
  fs.writeFileSync(join(project, 'sample.txt'), 'example');
  const installed = join(project, 'node_modules', 'fileage-cli');
  const entry = require(join(installed, 'package.json')).bin.fileage;
  const child = spawn(process.execPath, [join(installed, entry), ...args, log, 'sample.txt'], {
    cwd: project, stdio: ['ignore', 'pipe', 'inherit'],
  });
  const closed = once(child, 'close');
  const timeout = setTimeout(() => child.kill('SIGKILL'), 15000);
  try {
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const first = JSON.parse((await lines.next()).value);
    assert.equal(first.event, 'initial');
    fs.appendFileSync(join(project, 'sample.txt'), '!');
    const next = JSON.parse((await lines.next()).value);
    assert.deepEqual([next.path, next.event, next.sizeDeltaBytes, next.eventCount],
      ['sample.txt', 'changed', 1, 1]);
    const disconnected = once(child.stdout, 'close');
    child.stdout.destroy();
    await disconnected;
    fs.unlinkSync(join(project, 'sample.txt'));
    assert.deepEqual(await closed, [0, null]);
    const logged = fs.readFileSync(join(project, log), 'utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(logged.slice(0, 2), [first, next]);
  } finally {
    clearTimeout(timeout);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    child.stdout.destroy();
    await closed;
  }
}

async function main() {
  const [pack] = JSON.parse(npm(['pack', '--json', '--pack-destination', temp], root));
  assert.equal(pack.name, 'fileage-cli');
  assert.equal(pack.version, version);
  assert.equal(pack.filename, `fileage-cli-${version}.tgz`);
  const files = pack.files.map(file => file.path).sort();
  assert.deepEqual(files, [
    'CHANGELOG.md', 'LICENSE', 'README.md', 'bin/fileage.js', 'package.json', 'src/active.js', 'src/format-age.js',
    'src/metadata.js', 'src/monitor.js', 'src/observation.js', 'src/wait.js', 'src/watch.js',
    'src/age.js', 'src/cancellation.js', 'src/ignore.js', 'src/index.js', 'src/index.mjs',
    'src/options.js', 'src/watch-files.js', 'src/watch-log.js', 'src/directory-monitor.js', 'src/project-monitor.js',
    'types/index.d.cts', 'types/index.d.mts',
  ].sort());

  fs.mkdirSync(project);
  fs.writeFileSync(join(project, 'package.json'), '{"private":true}');
  npm(['install', '--no-audit', '--no-fund', join(temp, pack.filename)], project);

  const installed = join(project, 'node_modules', 'fileage-cli');
  const metadata = require(join(installed, 'package.json'));
  assert.equal(metadata.name, 'fileage-cli');
  assert.deepEqual(metadata.bin, { fileage: 'bin/fileage.js' });
  assert.equal(metadata.version, version);
  assert.equal(metadata.license, 'MIT');
  const lock = require('../package-lock.json');
  assert.equal(lock.name, 'fileage-cli');
  assert.equal(lock.version, version);
  assert.equal(lock.packages[''].version, version);
  assert.equal(lock.packages[''].name, 'fileage-cli');
  assert.equal(lock.packages[''].license, 'MIT');
  assert.deepEqual(fs.readFileSync(join(installed, 'LICENSE')), fs.readFileSync(join(root, 'LICENSE')));

  assert.deepEqual(fs.readFileSync(join(installed, 'CHANGELOG.md')), fs.readFileSync(join(root, 'CHANGELOG.md')));
  assert.deepEqual(fs.readFileSync(join(installed, 'README.md')), fs.readFileSync(join(root, 'README.md')));
  assert.deepEqual(metadata.dependencies ?? {}, {});

  verifyTypes();
  const now = Date.UTC(2024, 0, 2);
  fs.writeFileSync(join(project, 'clock.cjs'), `Date.now = () => ${now};`);
  assert.match(cli(['--help'], 0), /Usage: fileage/);
  assert.match(cli(['--help'], 0), /--no-ignore/);
  assert.match(cli(['watch', '--help'], 0), /fileage watch -j -o activity.ndjson/);
  assert.match(cli(['--help'], 0), /--output <path>/);
  fs.mkdirSync(join(project, 'tree'));
  fs.writeFileSync(join(project, 'tree', '.fileageignore'), 'ok\n!unsupported');
  assert.match(cli(['--watch', '--json', 'tree'], 1, true), /\.fileageignore.*line 2/);
  assert.equal(cli(['--version'], 0), version);
  assert.equal(npm(['exec', '--offline', '--', 'fileage-cli', '--version'], project).trim(), version);
  const fixture = join(project, 'sample.txt');
  fs.writeFileSync(fixture, 'example');
  const modified = new Date(now - 90 * 60000);
  fs.utimesSync(fixture, modified, modified);
  assert.equal(cli(['sample.txt'], 0), '1 hour ago');
  assert.equal(cli(['missing.txt'], 1, true), 'fileage: missing.txt: file not found');
  fs.copyFileSync(fixture, join(project, 'second.txt'));
  fs.utimesSync(join(project, 'second.txt'), modified, modified);
  assert.equal(cli(['second.txt', 'sample.txt'], 0), 'second.txt: 1 hour ago\nsample.txt: 1 hour ago');
  const success = { status: 'ok', modifiedAt: modified.toISOString(), ageMs: 5400000 };
  assert.deepEqual(JSON.parse(cli(['--json', 'second.txt', 'missing.txt', 'sample.txt'], 1)), [
    { path: 'second.txt', ...success },
    { path: 'missing.txt', status: 'error', error: { code: 'NOT_FOUND', message: 'file not found' } },
    { path: 'sample.txt', ...success },
  ]);
  const active = ['--active', '--duration', '100', '--interval', '50'];
  assert.equal(cli([...active, 'sample.txt'], 1), 'sample.txt: no activity observed');
  const settings = { durationMs: 100, intervalMs: 50, firstChange: null };
  assert.deepEqual(JSON.parse(cli([...active, '--json', 'sample.txt', 'missing.txt'], 2)), [
    { path: 'sample.txt', status: 'quiet', ...settings, error: null },
    { path: 'missing.txt', status: 'unknown', ...settings,
      error: { code: 'NOT_FOUND', message: 'file not found' } },
  ]);
  const wait = ['--wait', '--quiet', '100', '--interval', '50'];
  assert.match(cli([...wait, 'sample.txt'], 0), /^sample\.txt: quiet for \d+ ms$/);
  const quiet = JSON.parse(cli([...wait, '--json', 'second.txt', 'sample.txt'], 0));
  assert.equal(quiet.status, 'quiet');
  assert.deepEqual(quiet.results.map(item => item.path), ['second.txt', 'sample.txt']);
  assert.ok(quiet.results.every(item => item.observedQuietMs >= 100 && item.error === null));
  const timeout = JSON.parse(cli([...wait, '--timeout', '300', '--json', 'missing.txt'], 1));
  assert.equal(timeout.status, 'timeout');
  assert.equal(timeout.results[0].error.code, 'NOT_FOUND');
  assert.equal(timeout.results[0].observedQuietMs, null);
  assert.match(cli([...wait, '--timeout', '100', 'sample.txt'], 2, true), /Usage:/);
  verifyLibrary();
  await verifyWatch(['--watch', '--json', '--output'], 'watch.ndjson');
  await verifyWatch(['watch', '-j', '-o'], 'subcommand.ndjson');
  console.log(`Verified ${pack.filename}: ${files.join(', ')}`);
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => fs.rmSync(temp, { recursive: true, force: true }));
