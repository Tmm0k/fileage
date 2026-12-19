#!/usr/bin/env node
'use strict';

const { query } = require('../src/age');
const { normalizeOptions } = require('../src/options');
const { version } = require('../package.json');
const formatAge = require('../src/format-age');

const usage = `Usage: fileage [--json] [--] <path>...
       fileage --watch [--json] [--] <path>...
       fileage --active [--duration <ms>] [--interval <ms>] [--json] [--] <path>...
       fileage --wait [--quiet <ms>] [--timeout <ms>] [--interval <ms>] [--json] [--] <path>...
       fileage --help
       fileage --version

Show the age of each file's modification timestamp.
Use --json for an array with age or --active, NDJSON with --watch, or one object with --wait.
Use --active to observe changes for 5000 ms with checks every 250 ms by default.
Observed changes cannot establish whether a process is still writing.
The default interval shortens to fit windows under 250 ms.
Timing values are integer milliseconds (50 to 2147483647). For --active, interval <= duration.
Active exit codes: 0 activity observed, 1 all quiet, 2 unknown or invalid usage.
Use --wait for all files to stay quiet together (quiet 2000 ms, timeout 30000 ms,
interval 250 ms by default). Require interval <= quiet < timeout.
Missing files wait for creation. Quiet cannot guarantee a completed or unlocked file.
Wait exit codes: 0 quiet, 1 timeout, 2 error, 130 SIGINT, 143 SIGTERM.
Use -- before a path that starts with a dash.`;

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
  const flags = new Set();
  const timing = {};
  let index = 0;
  while (index < args.length && args[index].startsWith('-') && args[index] !== '--') {
    const flag = args[index++];
    if (flags.has(flag)) return null;
    if (['--duration', '--interval', '--quiet', '--timeout'].includes(flag)) {
      const value = args[index++];
      if (!/^[0-9]+$/.test(value)) return null;
      timing[flag.slice(2) + 'Ms'] = Number(value);
    } else if (!['--watch', '--json', '--active', '--wait'].includes(flag)) {
      return null;
    }
    flags.add(flag);
  }
  const literal = args[index] === '--';
  const paths = args.slice(literal ? index + 1 : index);
  if (!paths.length || paths.some(path => !path || (!literal && path.startsWith('-')))) return null;

  const active = flags.has('--active');
  const watch = flags.has('--watch');
  const wait = flags.has('--wait');
  if ([active, watch, wait].filter(Boolean).length > 1) return null;
  const options = { paths, active, watch, wait, json: flags.has('--json') };
  if (!active && !wait) return Object.keys(timing).length ? null : options;
  try {
    return { ...options, ...normalizeOptions(wait ? 'wait' : 'active', timing) };
  } catch (error) {
    if (error instanceof TypeError || error instanceof RangeError) return null;
    throw error;
  }
}

function activityLine({ path, status, error }) {
  if (error) return `${path}: unknown (${error.message})`;
  return `${path}: ${status === 'active' ? 'activity observed' : 'no activity observed'}`;
}

function waitReport({ status, elapsedMs, results }) {
  if (status === 'error') {
    return results.filter(result => result.error)
      .map(({ path, error }) => `fileage: ${path}: ${error.message}`).join('\n');
  }
  const lines = [];
  if (status === 'timeout') lines.push(`Timed out after ${elapsedMs} ms`);
  for (const { path, observedQuietMs, error } of results) {
    if (error) lines.push(`${path}: ${error.message}`);
    else if (observedQuietMs === null) lines.push(`${path}: not sampled`);
    else lines.push(`${path}: quiet for ${observedQuietMs} ms`);
  }
  return lines.join('\n');
}

function runFinite(options) {
  const observe = options.wait ? require('../src/wait') : require('../src/active');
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

  const stop = observe(options.paths, options, (results, code) => {
    cleanup();
    process.exitCode = code;
    process.stdout.once('error', error => {
      console.error(`fileage: output: ${error.message}`);
      process.exitCode = 2;
    });
    if (options.json) console.log(JSON.stringify(results));
    else if (options.active) console.log(results.map(activityLine).join('\n'));
    else if (code === 2) console.error(waitReport(results));
    else console.log(waitReport(results));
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
    process.exitCode = flags.includes('--active') || flags.includes('--wait') ? 2 : 1;
  } else if (options.active || options.wait) {
    runFinite(options);
  } else if (options.watch) {
    require('../src/watch').runWatch(options.paths, options.json);
  } else {
    report(options.paths, options.json);
  }
}
