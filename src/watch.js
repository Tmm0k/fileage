'use strict';

const fs = require('node:fs');
const { IgnoreError } = require('./ignore');
const startMonitor = require('./project-monitor');

function humanLine(record) {
  const { observedAt, path, event, modifiedAt, sizeBytes, sizeDeltaBytes, eventCount, error } = record;
  const details = error ? error.message : `mtime ${modifiedAt}, ${sizeBytes} B`;
  const previous = record.previousSizeBytes === null ? '' : `, previous ${record.previousSizeBytes} B`;
  const delta = sizeDeltaBytes === null ? '' : `, delta ${sizeDeltaBytes >= 0 ? '+' : ''}${sizeDeltaBytes} B`;
  return `${observedAt} ${JSON.stringify(path)} ${event} #${eventCount}: ${details}${previous}${delta}`;
}

function monitor(paths, json, output, options, onOutputError) {
  const { stop, resume } = startMonitor(paths, record => {
    const line = json ? JSON.stringify(record) : humanLine(record);
    try {
      return output.write(line + '\n', onOutputError && (error => {
        if (error) onOutputError(error);
      }));
    } catch (error) {
      if (!onOutputError) throw error;
      onOutputError(error);
      return false;
    }
  }, options);
  output.on('drain', resume);
  return () => {
    output.off('drain', resume);
    stop();
  };
}

function runWatch(paths, json, { recursive, initial, exclude, noIgnore, ignorePreset } = {}) {
  // Redirected stdout can write synchronously on Windows. Keep blocking writes
  // off the event loop so a stalled reader cannot prevent signal handling.
  const output = process.platform === 'win32' && !process.stdout.isTTY
    ? fs.createWriteStream(null, { fd: 1, autoClose: false })
    : process.stdout;
  const stop = monitor(paths, json, output, {
    // The CLI's boolean "watch" flag must never replace the fs.watch factory.
    recursive, initial, exclude, ignorePreset, ignoreFiles: !noIgnore, directories: true, onError: fail,
    onDirectoryReady: count => console.error(
      `fileage: monitoring ready (${count} directory root${count === 1 ? '' : 's'}, ${recursive ? 'recursive' : 'non-recursive'})`),
  }, fail);
  let stopped = false;

  function finish(code) {
    if (stopped) return;
    stopped = true;
    stop();
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
    process.exitCode = code;
    // Give already accepted output a bounded opportunity to flush.
    if (output.writableLength) setTimeout(() => process.exit(code), 250).unref();
  }
  function interrupt() { finish(130); }
  function terminate() { finish(143); }
  function fail(error) {
    if (stopped) return;
    if (['EPIPE', 'ECONNRESET'].includes(error.code)) finish(0);
    else {
      const source = error instanceof IgnoreError ? 'ignore configuration' : 'output';
      console.error(`fileage: ${source}: ${error.message}`);
      finish(1);
    }
  }
  // The write callback and stream error event can both report a failure.
  output.on('error', fail);
  output.once('close', () => finish(0));
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', terminate);
}

module.exports = { monitor, runWatch };
