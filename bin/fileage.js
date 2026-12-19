#!/usr/bin/env node
'use strict';

const { statSync, lstatSync } = require('node:fs');
const { version } = require('../package.json');
const formatAge = require('../src/format-age');

const usage = `Usage: fileage [--] <path>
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

function reportAge(path) {
  try {
    const stats = statSync(path);
    if (stats.isDirectory()) throw new Error('is a directory');
    if (!stats.isFile()) throw new Error('not a regular file');
    console.log(formatAge(Date.now() - stats.mtimeMs));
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
} else if (args.length === 2 && args[0] === '--' && args[1]) {
  reportAge(args[1]);
} else if (args.length === 1 && args[0] && !args[0].startsWith('-')) {
  reportAge(args[0]);
} else {
  console.error(usage);
  process.exitCode = 1;
}
