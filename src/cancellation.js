'use strict';

function abortError(signal) {
  const error = new Error('The operation was aborted', { cause: signal.reason });
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
}

// Use one listener even when a caller passes the same signal to many operations.
const subscriptions = new WeakMap();

function subscribe(signal, cancel) {
  if (!signal) return () => {};
  let entry = subscriptions.get(signal);
  if (!entry) {
    const callbacks = new Set();
    function abort() {
      subscriptions.delete(signal);
      for (const callback of callbacks) callback(abortError(signal));
      callbacks.clear();
    }
    signal.addEventListener('abort', abort, { once: true });
    entry = { callbacks, abort };
    subscriptions.set(signal, entry);
  }
  entry.callbacks.add(cancel);
  return () => {
    if (entry.callbacks.delete(cancel) && !entry.callbacks.size) {
      signal.removeEventListener('abort', entry.abort);
      subscriptions.delete(signal);
    }
  };
}

module.exports = { abortError, subscribe };
