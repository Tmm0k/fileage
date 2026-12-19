#!/usr/bin/env node
'use strict';

const { statSync, lstatSync } = require('node:fs');
const { version } = require('../package.json');
const formatAge = require('../src/format-age');

const usage = `Usage: fileage [--] <path>...
       fileage --help
       fileage --version

Show the age of a file's modification timestamp.
Use -- before a path that starts with a dash.`;

function describeError(error, path) {
  switch (error.code) {
    case 'ENOENT':
      try {
        if (lstatSync(path).isSymbolicLink()) return 'symlink target not found';
      } catch {
        // The path itself may be missing or inaccessible on the second lookup.
      }
      return 'file not found';
    case 'EACCES':
    case 'EPERM':
      return 'permission denied';
    case 'ELOOP':
      return 'too many symbolic links';
    case 'ENOTDIR':
    case 'ENAMETOOLONG':
    case 'EINVAL':
      return 'invalid path';
    default:
      return error.message;
  }
}

function reportAge(path, now, multiple) {
  try {
    const stats = statSync(path);
    if (stats.isDirectory()) throw new Error('is a directory');
    if (!stats.isFile()) throw new Error('not a regular file');
    const age = formatAge(now - stats.mtimeMs);
    console.log(multiple ? `${path}: ${age}` : age);
  } catch (error) {
    console.error(`fileage: ${path}: ${describeError(error, path)}`);
    process.exitCode = 1;
  }
}

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--help') {
  console.log(usage);
} else if (args.length === 1 && args[0] === '--version') {
  console.log(version);
} else {
  const paths = args[0] === '--' ? args.slice(1) : args;
  if (!paths.length || paths.some(path => !path || (args[0] !== '--' && path.startsWith('-')))) {
    console.error(usage);
    process.exitCode = 1;
  } else {
    const now = Date.now();
    for (const path of paths) reportAge(path, now, paths.length > 1);
  }
}
