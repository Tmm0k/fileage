#!/usr/bin/env node
'use strict';

const readMetadata = require('../src/metadata');
const { version } = require('../package.json');
const formatAge = require('../src/format-age');

const usage = `Usage: fileage [--json] [--] <path>...
       fileage --watch [--json] [--] <path>...
       fileage --help
       fileage --version

Show the age of each file's modification timestamp.
Use --json for an ordered array of results, or NDJSON events with --watch.
Use -- before a path that starts with a dash.`;

function query(path, now) {
  const { stats, error } = readMetadata(path);
  if (error) return { path, status: 'error', error };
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
  const flags = new Set();
  let index = 0;
  while (['--json', '--watch'].includes(args[index]) && !flags.has(args[index])) {
    flags.add(args[index++]);
  }
  const json = flags.has('--json');
  const operands = args.slice(index);
  const literal = operands[0] === '--';
  const paths = literal ? operands.slice(1) : operands;
  if (!paths.length || paths.some(path => !path || (!literal && path.startsWith('-')))) {
    console.error(usage);
    process.exitCode = 1;
  } else if (flags.has('--watch')) {
    require('../src/watch').runWatch(paths, json);
  } else {
    report(paths, json);
  }
}
