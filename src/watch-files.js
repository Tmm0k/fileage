'use strict';

const monitor = require('./project-monitor');
const { normalizeOptions, normalizePaths } = require('./options');
const { abortError, subscribe } = require('./cancellation');

module.exports = function watchFiles(input, options) {
  const paths = normalizePaths(input);
  const { signal, intervalMs, ...directoryOptions } = normalizeOptions('watch', options);
  let engine;
  let unsubscribe;
  let pending;
  let buffered;
  let failure;
  let closed = false;

  function close(error) {
    if (closed) return;
    closed = true;
    unsubscribe?.();
    engine?.stop();
    engine = unsubscribe = buffered = undefined;
    if (pending) {
      if (error) pending.reject(error);
      else pending.resolve({ done: true });
      pending = undefined;
    } else {
      failure = error;
    }
  }

  function deliver(record) {
    if (pending) {
      pending.resolve({ value: record, done: false });
      pending = undefined;
      return true;
    }
    // Keep one unread event. The monitor coalesces additional hints until
    // the consumer asks for this event and resumes sampling.
    buffered = record;
    return false;
  }

  return {
    [Symbol.asyncIterator]() { return this; },

    async next() {
      if (pending) throw new TypeError('A watch read is already pending');
      if (!closed && !engine) {
        if (signal?.aborted) close(abortError(signal));
        else {
          try {
            unsubscribe = subscribe(signal, close);
            engine = monitor(paths, deliver, { ...directoryOptions, pollMs: intervalMs, onError: close });
          } catch (error) {
            close(error);
          }
        }
      }
      if (failure) {
        const error = failure;
        failure = undefined;
        throw error;
      }
      if (closed) return { done: true };
      if (buffered) {
        const value = buffered;
        buffered = undefined;
        engine.resume();
        return { value, done: false };
      }
      return new Promise((resolve, reject) => { pending = { resolve, reject }; });
    },

    async return() {
      close();
      failure = undefined;
      return { done: true };
    },
  };
};
