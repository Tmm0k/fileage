'use strict';

const fs = require('node:fs');
const { IgnoreError } = require('./ignore');
const startMonitor = require('./project-monitor');
const { openLog, StderrCollisionError } = require('./watch-log');

function humanLine(record) {
  const { observedAt, path, event, modifiedAt, sizeBytes, sizeDeltaBytes, eventCount, error } = record;
  const details = error ? error.message : `mtime ${modifiedAt}, ${sizeBytes} B`;
  const previous = record.previousSizeBytes === null ? '' : `, previous ${record.previousSizeBytes} B`;
  const delta = sizeDeltaBytes === null ? '' : `, delta ${sizeDeltaBytes >= 0 ? '+' : ''}${sizeDeltaBytes} B`;
  return `${observedAt} ${JSON.stringify(path)} ${event} #${eventCount}: ${details}${previous}${delta}`;
}

function monitor(paths, json, output, options, onOutputError, log, onLogError) {
  const { stop, resume } = startMonitor(paths, record => {
    const line = (json ? JSON.stringify(record) : humanLine(record)) + '\n';
    let logAccepted = true;
    if (log) {
      try {
        logAccepted = log.write(line, error => { if (error) onLogError(error); });
      } catch (error) {
        onLogError(error);
        return false;
      }
    }
    try {
      return output.write(line, onOutputError && (error => {
        if (error) onOutputError(error);
      })) && logAccepted;
    } catch (error) {
      if (!onOutputError) throw error;
      onOutputError(error);
      return false;
    }
  }, options);
  function resumeWhenReady() {
    if (!output.writableNeedDrain && !log?.writableNeedDrain) resume();
  }
  output.on('drain', resumeWhenReady);
  log?.on('drain', resumeWhenReady);
  return () => {
    output.off('drain', resumeWhenReady);
    log?.off('drain', resumeWhenReady);
    stop();
  };
}

function runWatch(paths, json, { recursive, initial, exclude, noIgnore, ignorePreset, outputPath, append, overwrite } = {}) {
  let logging;
  if (outputPath) {
    try {
      logging = openLog(outputPath, paths, { append, overwrite });
    } catch (error) {
      // Neither stderr (the log itself) nor stdout (the event stream) is
      // safe for a diagnostic when stderr aliases the requested destination.
      if (!(error instanceof StderrCollisionError)) console.error(`fileage: log: ${error.message}`);
      process.exitCode = 1;
      return;
    }
  }
  const log = logging?.stream;
  // Redirected stdout can write synchronously on Windows. Keep blocking writes
  // off the event loop so a stalled reader cannot prevent signal handling.
  const output = process.platform === 'win32' && !process.stdout.isTTY
    ? fs.createWriteStream(null, { fd: 1, autoClose: false })
    : process.stdout;
  const stop = monitor(paths, json, output, {
    // The CLI's boolean "watch" flag must never replace the fs.watch factory.
    recursive, initial, exclude, ignorePreset, ignoreFiles: !noIgnore, directories: true,
    onError: logging ? monitorFail : fail, logExcludes: logging?.excludes,
    onDirectoryReady: count => console.error(
      `fileage: monitoring ready (${count} directory root${count === 1 ? '' : 's'}, ${recursive ? 'recursive' : 'non-recursive'})`),
  }, fail, log, logFail);
  let stopped = false;
  let logFailed = false;

  function finish(code) {
    if (stopped) return;
    stopped = true;
    stop();
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
    process.exitCode = code;
    // File writes accepted by the monitor must finish before the existing
    // bounded stdout shutdown policy may force process exit.
    function flushStdout() {
      if (output.writableLength) setTimeout(() => process.exit(process.exitCode), 250).unref();
    }
    if (log && !log.closed) {
      log.once('close', flushStdout);
      log.end();
    } else flushStdout();
  }
  function interrupt() { finish(130); }
  function terminate() { finish(143); }
  function logFail(error) {
    if (logFailed) return;
    logFailed = true;
    console.error(`fileage: log ${JSON.stringify(outputPath)}: ${error.message}`);
    finish(1);
    process.exitCode = 1;
  }
  function monitorFail(error) {
    if (stopped) return;
    if (error instanceof IgnoreError) return fail(error);
    console.error(`fileage: monitoring: ${error.message}`);
    finish(1);
  }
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
  log?.on('error', logFail);
  output.on('error', fail);
  output.once('close', () => finish(0));
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', terminate);
}

module.exports = { monitor, runWatch };
