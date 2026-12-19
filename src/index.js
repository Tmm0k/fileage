'use strict';

const { getFileAge } = require('./age');
const watchFiles = require('./watch-files');
const detect = require('./active');
const wait = require('./wait');
const { normalizePaths, normalizeOptions } = require('./options');
const { abortError, subscribe } = require('./cancellation');

function run(start, paths, options) {
  const { signal } = options;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) throw abortError(signal);
    let stop;
    const unsubscribe = subscribe(signal, fail);
    function fail(error) {
      unsubscribe();
      stop?.();
      reject(error);
    }
    function complete(result) {
      unsubscribe();
      resolve(result);
    }
    try {
      stop = start(paths, options, complete, { onError: fail });
    } catch (error) {
      fail(error);
    }
  });
}

async function detectActivity(paths, options) {
  return run(detect, normalizePaths(paths), normalizeOptions('active', options));
}

async function waitForQuiet(paths, options) {
  return run(wait, normalizePaths(paths), normalizeOptions('wait', options));
}

module.exports = { getFileAge, detectActivity, watchFiles, waitForQuiet };
