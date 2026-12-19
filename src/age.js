'use strict';

const readMetadata = require('./metadata');
const { normalizePaths } = require('./options');

function query(path, now) {
  const { stats, error } = readMetadata(path);
  if (error) return { path, status: 'error', error };
  return { path, status: 'ok', modifiedAt: stats.mtime.toISOString(), ageMs: now - stats.mtimeMs };
}

function getFileAge(input) {
  const paths = normalizePaths(input);
  const now = Date.now();
  return paths.map(path => query(path, now));
}

module.exports = { query, getFileAge };
