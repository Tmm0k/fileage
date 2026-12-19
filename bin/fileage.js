#!/usr/bin/env node
'use strict';

const { statSync, lstatSync } = require('node:fs');
const { version } = require('../package.json');
const formatAge = require('../src/format-age');

const usage = `Usage: fileage [--json] [--] <path>...
       fileage --help
       fileage --version

Show the age of each file's modification timestamp.
Use --json for an ordered array of results.
Use -- before a path that starts with a dash.`;

function describeError(error, path) {
  switch (error.code) {
    case 'ENOENT':
      try {
        if (lstatSync(path).isSymbolicLink()) {
          return { code: 'DANGLING_SYMLINK', message: 'symlink target not found' };
        }
      } catch {
        // The path itself may be missing or inaccessible on the second lookup.
      }
      return { code: 'NOT_FOUND', message: 'file not found' };
    case 'EACCES':
    case 'EPERM':
      return { code: 'PERMISSION_DENIED', message: 'permission denied' };
    case 'ELOOP':
      return { code: 'SYMLINK_LOOP', message: 'too many symbolic links' };
    case 'ENOTDIR':
    case 'ENAMETOOLONG':
    case 'EINVAL':
      return { code: 'INVALID_PATH', message: 'invalid path' };
    default:
      return { code: 'IO_ERROR', message: error.message };
  }
}

function query(path, now) {
  let stats;
  try {
    stats = statSync(path);
  } catch (error) {
    return { path, status: 'error', error: describeError(error, path) };
  }
  if (!stats.isFile()) {
    const error = stats.isDirectory()
      ? { code: 'IS_DIRECTORY', message: 'is a directory' }
      : { code: 'NOT_REGULAR_FILE', message: 'not a regular file' };
    return { path, status: 'error', error };
  }
  return { path, status: 'ok', modifiedAt: stats.mtime.toISOString(), ageMs: now - stats.mtimeMs };
}

function report(paths, json) {
  const now = Date.now();
  const records = [];
  for (const path of paths) {
    const result = query(path, now);
    if (result.status === 'error') process.exitCode = 1;
    if (json) {
      records.push(result);
    } else if (result.status === 'error') {
      console.error(`fileage: ${path}: ${result.error.message}`);
    } else {
      const age = formatAge(result.ageMs);
      console.log(paths.length > 1 ? `${path}: ${age}` : age);
    }
  }
  if (json) console.log(JSON.stringify(records));
}

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--help') {
  console.log(usage);
} else if (args.length === 1 && args[0] === '--version') {
  console.log(version);
} else {
  const json = args[0] === '--json';
  const operands = json ? args.slice(1) : args;
  const literal = operands[0] === '--';
  const paths = literal ? operands.slice(1) : operands;
  if (!paths.length || paths.some(path => !path || (!literal && path.startsWith('-')))) {
    console.error(usage);
    process.exitCode = 1;
  } else {
    report(paths, json);
  }
}
