'use strict';

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const test = require('node:test');

const cli = require.resolve('../bin/fileage');
const modes = [
  { name: 'age', args: [], failure: 1 },
  { name: 'active', args: ['--active', '--duration', '50'], failure: 2 },
  { name: 'wait', args: ['--wait', '--quiet', '50'], failure: 2 },
  { name: 'watch', args: ['--watch'], failure: 1, streaming: true },
];
const fixture = __filename;

for (const mode of modes) {
  for (const json of [false, true]) {
    const label = mode.name + (json ? ' JSON' : ' human');
    const args = [...mode.args, ...(json ? ['--json'] : []), fixture];
    for (const code of ['EPIPE', 'EIO']) {
      test(`${label}: ${code} write failure exits cleanly`, () => {
        // Writable reports the error through the callback and error event.
        // Inject the same failure on Windows' redirected watch stream.
        const script = `
          const fs = require('node:fs');
          const { Writable } = require('node:stream');
          const output = new Writable({
            write(chunk, encoding, done) {
              done(Object.assign(new Error('injected ${code}'), { code: '${code}' }));
            },
          });
          Object.defineProperty(process, 'stdout', { value: output });
          const create = fs.createWriteStream;
          fs.createWriteStream = (path, options) =>
            options?.fd === 1 ? output : create(path, options);
          process.argv = [process.execPath, ...process.argv.slice(1)];
          require(process.argv[1]);
        `;
        const result = spawnSync(process.execPath, ['-e', script, cli, ...args], {
          encoding: 'utf8', timeout: 12000,
        });
        assert.ifError(result.error);
        assert.equal(result.signal, null);
        const graceful = mode.streaming && code === 'EPIPE';
        assert.equal(result.status, graceful ? 0 : mode.failure, result.stderr);
        assert.equal(result.stdout, '');
        assert.equal(result.stderr, graceful ? '' : `fileage: output: injected ${code}\n`);
      });
    }

    test(`${label}: real closed reader terminates without a stack trace`, async () => {
      // Gate CLI startup on IPC so closing the reader precedes the first
      // write, independent of process scheduling or observation duration.
      const script = `
        process.once('message', () => {
          process.disconnect();
          process.argv = [process.execPath, ...process.argv.slice(1)];
          require(process.argv[1]);
        });
        process.send('ready');
      `;
      const child = spawn(process.execPath, ['-e', script, cli, ...args], {
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      const closed = once(child, 'close');
      let stderr = '';
      child.stderr.setEncoding('utf8').on('data', data => { stderr += data; });
      const timeout = setTimeout(() => child.kill('SIGKILL'), 12000);
      try {
        const [ready] = await Promise.race([once(child, 'message'), closed]);
        assert.equal(ready, 'ready');
        const disconnected = once(child.stdout, 'close');
        child.stdout.destroy();
        await disconnected;
        child.send('go');
        assert.deepEqual(await closed, [mode.streaming ? 0 : mode.failure, null], stderr);
        if (mode.streaming) assert.equal(stderr, '');
        else assert.match(stderr, /^fileage: output: [^\r\n]+\r?\n$/);
      } finally {
        clearTimeout(timeout);
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        child.stdout.destroy();
        await closed;
      }
    });
  }
}

test('successful age output still delivers every human or JSON result', () => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'fileage-output-'));
  try {
    fs.writeFileSync(join(dir, 'one'), 'a');
    fs.writeFileSync(join(dir, 'two'), 'b');
    for (const json of [false, true]) {
      const result = spawnSync(process.execPath, [cli, ...(json ? ['--json'] : []), 'one', 'two'], {
        cwd: dir, encoding: 'utf8', timeout: 12000,
      });
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, '');
      if (json) assert.deepEqual(JSON.parse(result.stdout).map(record => [record.path, record.status]),
        [['one', 'ok'], ['two', 'ok']]);
      else assert.match(result.stdout, /^one: .+\ntwo: .+\n$/);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
