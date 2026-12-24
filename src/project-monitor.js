'use strict';

const fileMonitor = require('./monitor');
const { directoryMonitor, directoryOperand } = require('./directory-monitor');

// Keep the established single-file monitor and its original ordering/duplicates.
// Both engines pause together when a consumer stops accepting output.
module.exports = function projectMonitor(paths, onRecord, options = {}) {
  const files = [];
  const roots = [];
  for (const operand of paths) {
    (options.directories && directoryOperand(operand) ? roots : files).push(operand);
  }
  if (!roots.length) return fileMonitor(files, onRecord, options);
  const engines = [];
  let remaining = Number(files.length > 0) + 1;
  function ready() {
    if (--remaining === 0) {
      options.onReady?.();
      options.onDirectoryReady?.(roots.length);
    }
  }
  function deliver(record, index) {
    const accepted = onRecord(record, index);
    if (accepted === false) for (const engine of engines) engine.pause();
    return accepted;
  }
  function stop() { for (const engine of engines) engine.stop(); }
  function fail(error) {
    stop();
    if (options.onError) options.onError(error);
    else throw error;
  }
  const shared = { ...options, onReady: ready, onError: fail };
  if (files.length) engines.push(fileMonitor(files, deliver, shared));
  engines.push(directoryMonitor(roots, deliver, shared));
  return { stop, resume() { for (const engine of engines) engine.resume(); } };
};
