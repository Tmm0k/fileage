#!/usr/bin/env node
'use strict';

const { query } = require('../src/age');
const { normalizeOptions, validExclude } = require('../src/options');
const { version } = require('../package.json');
const formatAge = require('../src/format-age');

const usage = `Usage: fileage [options] [--] <path>...
       fileage watch [options] [--] [<path>...]
       fileage --help
       fileage --version

Check file modification age, monitor changes, or wait for quiet.

Modes:
  (default)         Show time since the last modification timestamp.
  watch             Monitor projects (default: ., recursive, dev preset).
  --watch           Legacy watch mode (explicit paths, non-recursive).
  --active          Check for activity during an observation window.
  --wait            Wait until all requested files are quiet together.

Options:
  --recursive       Watch nested directories (watch modes only).
  --no-recursive    Watch immediate files only (watch subcommand only).
  --all             Disable dev preset (watch subcommand only).
  --exclude <path>  Skip a basename or root-relative path; repeatable.
  --ignore-preset dev  Skip common dependency, VCS and cache directories.
  --no-ignore       Skip .fileageignore only, keeping presets and --exclude.
  --initial         Emit initial directory file records (watch modes only).
  --json            Output machine-readable JSON (NDJSON for watch modes).
  -j                Alias for --json (watch subcommand only).
  --output <path>   Also write watch events to a new log file.
  -o <path>         Alias for --output (watch subcommand only).
  --append          Append to an existing log (requires --output).
  --overwrite       Replace an existing log (requires --output).
  --duration <ms>   --active observation window (default: 5000).
  --interval <ms>   --active/--wait check interval (default: 250).
  --quiet <ms>      --wait required quiet period (default: 2000).
  --timeout <ms>    --wait time limit (default: 30000).
  --help            Show this help.
  --version         Show the installed version.
  --                Treat all following arguments as literal paths.

Examples:
  fileage report.csv
  fileage report.csv app.log
  fileage --json report.csv
  fileage watch
  fileage watch src/
  fileage watch app.log
  fileage watch -o activity.log
  fileage watch -j -o activity.ndjson
  fileage watch --all
  fileage watch --no-recursive ./output/
  fileage -- watch
  fileage --watch app.log
  fileage --active --duration 10000 app.log
  fileage --wait --quiet 3000 report.csv

Notes:
  Choose one mode. Put flags before paths; quote paths containing spaces.
  Timing values are integer milliseconds (50 to 2147483647).
  For --active, interval <= duration. For --wait, interval <= quiet < timeout.
  The default interval shortens to fit shorter windows.
  --wait allows missing files to appear before the timeout.
  Directory watches load each root .fileageignore once (*, ?, **).
  --all only disables the dev preset; --no-ignore skips .fileageignore.
  --exclude stays literal and applies even with --all and --no-ignore.
  --all conflicts with --ignore-preset dev; --no-recursive with --recursive.
  Legacy --watch keeps its defaults; explicit file operands are unchanged.
  Use fileage -- watch or fileage ./watch to inspect a file named watch.
  Directory snapshots are quiet unless --initial; readiness goes to stderr.
  --output is watch-only; existing logs require --append or --overwrite.
  Built-in logs are excluded from monitoring; shell redirection is not.
  Do not redirect stdout or stderr to the built-in log.
  Use a trailing separator for a directory that does not exist yet.
  Observed changes do not prove a process is still writing.
  Quiet does not guarantee that a file is complete or unlocked.

Exit codes:
  Age:       0 all paths succeed, 1 error.
  watch/--watch: 0 closed output pipe, 1 invalid usage/fatal error.
  --active:  0 activity observed, 1 all quiet, 2 unknown/error.
  --wait:    0 quiet, 1 timeout, 2 error.
  Monitoring: 130 interrupted (SIGINT), 143 terminated (SIGTERM).
  Failed stdout delivery: age 1, --active/--wait 2; watch 0 on a closed
  pipe, otherwise 1.

JSON: age/--active return arrays; --wait returns one object;
      --watch and watch return one event per line.`;

// Use explicit writes: Console can suppress stdout errors (including EPIPE).
// Keep the error listener installed until process exit, since a write can report
// the same failure through both its callback and the stream's error event.
function finiteOutput(code) {
  const output = process.stdout;
  let failed = false;
  function fail(error) {
    if (failed) return;
    failed = true;
    process.exitCode = code;
    console.error(`fileage: output: ${error.message}`);
  }
  output.on('error', fail);
  return line => {
    if (failed) return;
    try {
      output.write(line + '\n', error => { if (error) fail(error); });
    } catch (error) {
      fail(error);
    }
  };
}

function report(paths, json) {
  const write = finiteOutput(1);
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
      write(paths.length > 1 ? `${path}: ${age}` : age);
    }
  }
  if (json) write(JSON.stringify(records));
}

function parse(args) {
  const watchCommand = args[0] === 'watch';
  if (watchCommand) args = args.slice(1);
  const flags = new Set();
  const timing = {};
  const exclude = [];
  let ignorePreset;
  let outputPath;
  let index = 0;
  while (index < args.length && args[index].startsWith('-') && args[index] !== '--') {
    let flag = args[index++];
    if (watchCommand) {
      if (flag === '-j') flag = '--json';
      if (flag === '-o') flag = '--output';
      if (flag === '--watch') return null;
    }
    if (!watchCommand && ['--all', '--no-recursive'].includes(flag)) return null;
    if (flag === '--exclude') {
      const value = args[index++];
      if (!value || value.startsWith('-') || !validExclude(value)) return null;
      exclude.push(value);
      continue;
    }
    if (flags.has(flag)) return null;
    if (flag === '--output') {
      outputPath = args[index++];
      if (!outputPath || outputPath.startsWith('-')) return null;
    } else if (flag === '--ignore-preset') {
      ignorePreset = args[index++];
      if (ignorePreset !== 'dev') return null;
    } else if (['--duration', '--interval', '--quiet', '--timeout'].includes(flag)) {
      const value = args[index++];
      if (!/^[0-9]+$/.test(value)) return null;
      timing[flag.slice(2) + 'Ms'] = Number(value);
    } else if (!['--watch', '--json', '--active', '--wait', '--recursive', '--initial', '--no-ignore', '--append', '--overwrite', '--all', '--no-recursive'].includes(flag)) {
      return null;
    }
    flags.add(flag);
  }
  const literal = args[index] === '--';
  const paths = args.slice(literal ? index + 1 : index);
  if (watchCommand && !literal && !paths.length) paths.push('.');
  if (!paths.length || paths.some(path => !path || (!literal && path.startsWith('-')))) return null;

  const active = flags.has('--active');
  const watch = watchCommand || flags.has('--watch');
  const wait = flags.has('--wait');
  if ([active, watch, wait].filter(Boolean).length > 1) return null;
  const all = flags.has('--all');
  const noRecursive = flags.has('--no-recursive');
  if ((all && ignorePreset) || (noRecursive && flags.has('--recursive'))) return null;
  if (watchCommand && !all) ignorePreset = 'dev';
  const recursive = !noRecursive && (watchCommand || flags.has('--recursive'));
  const initial = flags.has('--initial');
  const noIgnore = flags.has('--no-ignore');
  const append = flags.has('--append');
  const overwrite = flags.has('--overwrite');
  if ((append && overwrite) || ((append || overwrite) && !outputPath) || (outputPath && !watch)) return null;
  if (!watch && (ignorePreset || noIgnore || recursive || initial || exclude.length)) return null;
  const options = { paths, active, watch, wait, json: flags.has('--json'), recursive, initial, exclude, noIgnore, ignorePreset, outputPath, append, overwrite };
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
    const write = finiteOutput(2);
    if (options.json) write(JSON.stringify(results));
    else if (options.active) write(results.map(activityLine).join('\n'));
    else if (code === 2) console.error(waitReport(results));
    else write(waitReport(results));
  });
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', terminate);
}

const args = process.argv.slice(2);
if ((args.length === 1 && args[0] === '--help') ||
    (args.length === 2 && args[0] === 'watch' && args[1] === '--help')) {
  finiteOutput(1)(usage);
} else if (args.length === 1 && args[0] === '--version') {
  finiteOutput(1)(version);
} else {
  const options = parse(args);
  if (!options) {
    console.error(usage);
    const separator = args.indexOf('--');
    const flags = separator < 0 ? args : args.slice(0, separator);
    process.exitCode = args[0] !== 'watch' && (flags.includes('--active') || flags.includes('--wait')) ? 2 : 1;
  } else if (options.active || options.wait) {
    runFinite(options);
  } else if (options.watch) {
    require('../src/watch').runWatch(options.paths, options.json, options);
  } else {
    report(options.paths, options.json);
  }
}
