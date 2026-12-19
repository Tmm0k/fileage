#!/usr/bin/env node
'use strict';

const readMetadata = require('../src/metadata');
const { version } = require('../package.json');
const formatAge = require('../src/format-age');

const usage = `Usage: fileage [--json] [--] <path>...
       fileage --watch [--json] [--] <path>...
       fileage --active [--duration <ms>] [--interval <ms>] [--json] [--] <path>...
       fileage --help
       fileage --version

Show the age of each file's modification timestamp.
Use --json for an ordered array of results, or NDJSON events with --watch.
Use --active to observe changes for 5000 ms with checks every 250 ms by default.
Observed changes cannot establish whether a process is still writing.
The default interval shortens to fit windows under 250 ms.
Timing values are integer milliseconds (50 to 2147483647), interval <= duration.
Active exit codes: 0 activity observed, 1 all quiet, 2 unknown or invalid usage.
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

function parse(args) {
  const flags = new Map();
  let index = 0;
  while (index < args.length && args[index].startsWith('-') && args[index] !== '--') {
    const flag = args[index++];
    if (flags.has(flag)) return null;
    if (flag === '--duration' || flag === '--interval') {
      const value = args[index++];
      if (!/^[0-9]+$/.test(value) || Number(value) < 50 || Number(value) > 2147483647) return null;
      flags.set(flag, Number(value));
    } else if (['--watch', '--json', '--active'].includes(flag)) {
      flags.set(flag, true);
    } else {
      return null;
    }
  }
  const literal = args[index] === '--';
  const paths = args.slice(literal ? index + 1 : index);
  if (!paths.length || paths.some(path => !path || (!literal && path.startsWith('-')))) return null;

  const active = flags.has('--active');
  const watch = flags.has('--watch');
  if (active && watch) return null;
  if (!active && (flags.has('--duration') || flags.has('--interval'))) return null;
  const durationMs = flags.get('--duration') ?? 5000;
  const intervalMs = flags.get('--interval') ?? Math.min(250, durationMs);
  if (intervalMs > durationMs) return null;
  return { paths, active, watch, json: flags.has('--json'), durationMs, intervalMs };
}

function activityLine({ path, status, error }) {
  if (error) return `${path}: unknown (${error.message})`;
  return `${path}: ${status === 'active' ? 'activity observed' : 'no activity observed'}`;
}

function runActive(options) {
  const detect = require('../src/active');
  function cleanup() {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  }
  function interrupt() { cancel(130); }
  function terminate() { cancel(143); }
  function cancel(code) {
    stop();
    cleanup();
    process.exitCode = code;
  }

  const stop = detect(options.paths, options, (results, code) => {
    cleanup();
    process.exitCode = code;
    process.stdout.once('error', error => {
      console.error(`fileage: output: ${error.message}`);
      process.exitCode = 2;
    });
    console.log(options.json ? JSON.stringify(results) : results.map(activityLine).join('\n'));
  });
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', terminate);
}

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--help') {
  console.log(usage);
} else if (args.length === 1 && args[0] === '--version') {
  console.log(version);
} else {
  const options = parse(args);
  if (!options) {
    console.error(usage);
    const separator = args.indexOf('--');
    const flags = separator < 0 ? args : args.slice(0, separator);
    process.exitCode = flags.includes('--active') ? 2 : 1;
  } else if (options.active) {
    runActive(options);
  } else if (options.watch) {
    require('../src/watch').runWatch(options.paths, options.json);
  } else {
    report(options.paths, options.json);
  }
}
