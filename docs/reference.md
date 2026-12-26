# Fileage technical reference

For installation and quick examples, see the [README](../README.md).

Show how long ago a file's modification timestamp was recorded. Requires Node.js 18 or later and has no runtime dependencies.

## Node.js API

Install with `npm install fileage-cli`, or install the tarball as described [below](#try-it-from-a-checkout). The package runs locally and returns plain JavaScript data. It never prints results, changes exit codes, installs process signal handlers or contacts a service.

Use named imports in ES modules or destructure `require('fileage-cli')` in CommonJS. TypeScript declarations are included for both formats. With NodeNext resolution you can also use `import type { WatchEvent, WaitReport } from 'fileage-cli'`.

```js
import { getFileAge, detectActivity, watchFiles, waitForQuiet } from 'fileage-cli';

const files = ['export.csv', 'manifest.json'];
for (const result of getFileAge(files)) {
  if (result.status === 'ok') console.log(result.path, result.ageMs);
  else console.warn(result.path, result.error.code);
}

const activity = await detectActivity(files, { durationMs: 1000 });
const changed = activity.filter(item => item.status === 'active');
console.log(changed.map(item => item.path));
```

Each function accepts a path string or a nonempty array of strings. Paths are literal, including spaces and leading dashes. Arrays are copied at call time. Results and initial watch observations preserve input order and duplicates. Timestamps are UTC ISO strings. The returned objects use the same fields as the corresponding CLI JSON records.

| Call | Return | Timing defaults in milliseconds |
| --- | --- | --- |
| `getFileAge(paths)` | Synchronous [AgeResult[]](#json-for-scripts-and-ai-agents), even for one path. Future timestamps give negative ages. | One reference time for the batch |
| `detectActivity(paths, options?)` | Promise of [ActivityResult[]](#activity-json-and-exit-codes) with `active`, `quiet` or `unknown` per path | `durationMs: 5000`, `intervalMs: 250` |
| `watchFiles(paths, options?)` | Async iterator of [WatchEvent](#streaming-json) objects | `intervalMs: 1000` |
| `waitForQuiet(paths, options?)` | Promise of one [WaitReport](#wait-results-for-scripts-and-ai-agents) with ordered `results` | `quietMs: 2000`, `timeoutMs: 30000`, `intervalMs: 250` |

For scripts and AI agents, branch on status and stable error codes. A missing file produces an age error, can leave activity unknown, and can recover during a watch or wait. Quiet requires all files to be available and quiet together. A timeout or filesystem error resolves to a report. Observed inactivity cannot guarantee that a writer finished or released a lock.

```js
const { waitForQuiet } = require('fileage-cli');

async function checkExport(signal) {
  const report = await waitForQuiet(['export.csv', 'manifest.json'], {
    quietMs: 1500, timeoutMs: 10000, intervalMs: 100, signal,
  });
  return {
    status: report.status,
    errors: report.results.filter(item => item.error)
      .map(item => ({ path: item.path, code: item.error.code })),
  };
}
```

### Cancellation and cleanup

Pass an optional `signal` to any asynchronous operation. Aborting rejects a pending operation or the pending or next watch read with an `AbortError` (`code: 'ABORT_ERR'`, `cause: signal.reason`). A pre-aborted signal prevents monitoring. Calls are independent unless you intentionally cancel several with the same signal.

```js
import { watchFiles } from 'fileage-cli';

const controller = new AbortController();
const timer = setTimeout(() => controller.abort(), 10000);
try {
  for await (const event of watchFiles('export.csv', { signal: controller.signal })) {
    console.log(event.event, event.sizeBytes);
    if (event.event === 'changed') break;
  }
} catch (error) {
  if (error.code !== 'ABORT_ERR') throw error;
} finally {
  clearTimeout(timer);
}
```

Watching starts on the first `next()`. Use one pending read per iterator. A second concurrent read rejects with `TypeError`. Breaking or throwing out of a loop releases the watch. Manual readers should call `await iterator.return()` in a `finally` block, which also finishes any pending read. After cancellation the iterator reports the error once and then ends. A slow reader can leave one unread event buffered. Further hints coalesce, so intermediate changes can be missed. Counts track observations per operand, never write calls.

### Validation and platforms

Use a plain options object with only the keys listed for that function and optional `signal`. Timing values must be integers from 50 to 2147483647 ms. For activity and wait, the interval cannot exceed the duration or quiet period respectively. The default interval shrinks to fit shorter windows. The quiet period must be shorter than the timeout.

Invalid paths (including empty strings or embedded null bytes), option names and types produce `TypeError`. Invalid numeric ranges produce `RangeError`. Age and watch validate synchronously. Activity and wait reject their Promises. Unexpected monitoring failures reject the operation or watch read.

The library uses Node built-ins without native add-ons. Raspberry Pi OS ARM64 with Node.js 18+ is expected to work, but has not been verified on a Raspberry Pi. Filesystem precision and native notifications vary by platform.

## Installation

Install globally with `npm install -g fileage-cli`, run without a global installation using `npx fileage-cli report.csv`, or install as a Node.js library with `npm install fileage-cli`.

## Try it from a checkout

Run `node bin/fileage.js README.md` from the repository root. To try the installed command, run `npm pack` here, then install the resulting archive in a temporary npm project with `npm install /path/to/fileage-cli-0.1.0.tgz`. Run `npx --no-install fileage --help` there.

## Usage

```console
$ fileage "project notes.txt"
2 hours ago
$ fileage -- -draft
less than a second ago
$ fileage -- "project notes.txt" -draft
project notes.txt: 2 hours ago
-draft: less than a second ago
```

Use `fileage [--json] [--] <path>...` with one or more relative or absolute paths. Supply `--json` first. Use `--` before the paths if any name starts with a dash. Each operand produces one result in input order, including duplicates. Use `--help` or `--version` on its own.

The command reads the clock once and compares it with each file's modification time. Human output rounds down to whole days (24 hours), hours, minutes or seconds, using the largest applicable unit. Future times appear as `in 2 minutes`. Symbolic links use the target's timestamp. The command only needs access to metadata.

### Shell globs

In shells such as Bash and zsh, `fileage -- *.txt` uses the paths expanded by the shell. Quoting the pattern passes it literally. The shell also controls what happens when nothing matches. Fileage performs no wildcard expansion.

Windows Command Prompt and PowerShell generally pass wildcards literally to native commands. Pass individual paths in Command Prompt. In PowerShell, expand the pattern first and pass the resulting paths as separate arguments:

```powershell
$paths = @(Get-ChildItem -File -Filter '*.txt' | ForEach-Object { $_.FullName })
if ($paths.Count -gt 0) { fileage --json -- @paths }
```

### JSON for scripts and AI agents

`fileage --json -- "project notes.txt" missing.txt` can produce the following array (formatted here for readability) and exit with code 1.

```json
[
  {"path":"project notes.txt","status":"ok","modifiedAt":"2024-01-01T22:00:00.000Z","ageMs":7200000},
  {"path":"missing.txt","status":"error","error":{"code":"NOT_FOUND","message":"file not found"}}
]
```

The output is one newline-terminated JSON array, including for a single path. Each object has exactly the required fields for its status.

| Field | Type | Present on | Meaning |
| --- | --- | --- | --- |
| `path` | string | Both | Original operand, including its spelling and any relative prefix. |
| `status` | string | Both | Either `ok` or `error`. |
| `modifiedAt` | string | Success | UTC ISO 8601 modification timestamp with millisecond precision and a trailing `Z`. |
| `ageMs` | number | Success | Invocation time minus filesystem `mtimeMs`. May be fractional. Future timestamps have negative ages. |
| `error` | object | Failure | Contains exactly two strings, `code` for branching and `message` for display. |

Stable error codes are `NOT_FOUND`, `DANGLING_SYMLINK`, `PERMISSION_DENIED`, `SYMLINK_LOOP`, `INVALID_PATH`, `IS_DIRECTORY`, `NOT_REGULAR_FILE`, and `IO_ERROR` for other filesystem errors. Error messages may vary by platform.

| Outcome | Exit | Streams |
| --- | --- | --- |
| All paths succeed, or standalone help/version | 0 | Output on stdout. |
| One or more paths fail | 1 | Every path is processed. JSON mode puts all results on stdout and leaves stderr empty. Human mode prints successes to stdout and diagnostics to stderr. |
| Failed stdout delivery (including a closed pipe) | 1 | Diagnostic on stderr where possible; output may be incomplete. |
| Invalid invocation | 1 | Empty stdout and usage on stderr. Includes zero operands, empty operands, unknown or repeated options and invalid option combinations. |

For a script or agent, pass each path as a separate argument and capture both streams. For example, from a checkout in Node.js:

```js
const { spawnSync } = require('node:child_process');
const paths = ['README.md', 'missing.txt'];
const result = spawnSync(process.execPath, ['bin/fileage.js', '--json', '--', ...paths], {
  encoding: 'utf8',
});
if (result.error) throw result.error;
if (!result.stdout) throw new Error(result.stderr || 'fileage produced no results');
for (const record of JSON.parse(result.stdout)) {
  if (record.status === 'ok') console.log(record.path, record.ageMs);
  else console.error(record.path, record.error.code);
}
```

## Detect activity during a fixed window

Use `fileage --active [--duration <ms>] [--interval <ms>] [--json] [--] <path>...` to check for changes during a single observation window. A file modified just before the command starts can still be quiet. Observing a change cannot establish whether a process is still writing.

```console
$ fileage --active app.log archive.log missing.log
app.log: activity observed
archive.log: no activity observed
missing.log: unknown (file not found)
```

The default duration is **5,000 ms**. Native directory notifications trigger metadata checks, with a periodic check every **250 ms** by default. When a watcher fails, periodic checks continue. Shorter intervals mean more metadata reads. To check files for ten seconds with a 500 ms interval, run `fileage --active --duration 10000 --interval 500 -- *.log`.

- Supply flags once each, in any order before the paths. Use `--` before literal names such as `--active`. Use `--duration` only with `--active`. Choose one of `--active`, `--wait` and `--watch`.
- Supply decimal integers from 50 through 2147483647 milliseconds. An explicit interval must fit within the duration. The default interval shortens to fit shorter windows.
- All operands share a monotonic timer that starts after initial metadata collection. Fileage checks every operand again at the deadline and prints one final report. Initial and final reads, slow filesystems and scheduler delays can extend runtime.

### Activity JSON and exit codes

`fileage --active --json app.log archive.log missing.log` might produce this result and exit with code 2. The actual output is one newline-terminated JSON array on stdout, even for a single path.

```json
[
  {"path":"app.log","status":"active","durationMs":5000,"intervalMs":250,"firstChange":"changed","error":null},
  {"path":"archive.log","status":"quiet","durationMs":5000,"intervalMs":250,"firstChange":null,"error":null},
  {"path":"missing.log","status":"unknown","durationMs":5000,"intervalMs":250,"firstChange":null,"error":{"code":"NOT_FOUND","message":"file not found"}}
]
```

Each object has these six fields. `path` is the original string in input order, including duplicate operands. `durationMs` and `intervalMs` are the effective integer settings. Use the string `status` to interpret the remaining fields.

| Status | Meaning | `firstChange` | `error` |
| --- | --- | --- | --- |
| `active` | A qualifying change was observed, even if a read also failed. | First of `changed`, `replaced`, `created`, `deleted`, `recreated` | null |
| `quiet` | All samples succeeded and showed no change. | null | null |
| `unknown` | At least one sample failed without a qualifying change. | null | First error with the same string `code` and `message` as age queries |

Size changes and same-size mtime changes qualify. Replacement can be detected through device and inode identity. Appearance or disappearance of a regular file counts as path activity. Symlinks follow their targets. Persistent absence, dangling links, denied metadata and nonregular files yield unknown. Regaining access alone cannot establish activity.

A timestamp update alone can trigger activity. Short-lived changes between checks can be missed, especially when native notifications are unavailable or coalesced. A same-size overwrite can be invisible when timestamp and identity are indistinguishable.

| Exit | Meaning |
| --- | --- |
| 0 | At least one active operand and no unknown results. |
| 1 | Every operand was quiet. |
| 2 | Any unknown result, invalid active usage, failed stdout delivery or fatal failure. Invalid usage writes diagnostics to stderr and leaves stdout empty. |
| 130 / 143 | Handled SIGINT / SIGTERM during observation. Fileage cancels without a partial report. |

Scripts and agents should parse the complete array whenever a report is available, including on exits 1 and 2. If stdout delivery fails (including a closed pipe), activity exits 2 and output may be incomplete. Check each status before acting on a mixed batch. For example, in a POSIX shell:

```sh
status=0
fileage --active --json -- app.log worker.log > activity.json || status=$?
case "$status" in
  0) echo "Activity observed" ;;
  1) echo "All quiet" ;;
  2) if [ -s activity.json ]; then
       echo "Check unknown paths in activity.json"
     else
       echo "Activity check failed" >&2
     fi ;;
  *) exit "$status" ;;
esac
```

## Wait for files to become quiet

`fileage --wait [--quiet <ms>] [--timeout <ms>] [--interval <ms>] [--json] [--] <path>...` waits until **all paths are available and quiet at the same time**. The command prints one final report. For example, this waits for three seconds of quiet across two files, with a one-minute limit.

```console
$ fileage --wait --quiet 3000 --timeout 60000 -- "project notes.txt" output.csv
project notes.txt: quiet for 4205 ms
output.csv: quiet for 3001 ms
```

| Option | Default | Meaning |
| --- | ---: | --- |
| `--quiet` | 2000 | Consecutive milliseconds without an observed change on every file. |
| `--timeout` | 30000 | Total budget in milliseconds, including setup and verification. |
| `--interval` | 250 | Periodic metadata check interval in milliseconds. |

Use decimal integer values from 50 through 2147483647 with `interval <= quiet < timeout`. An omitted interval shortens to fit the quiet period. Supply each flag once before the paths. Use `--` for literal filenames starting with a dash. The quiet and timeout flags require wait mode. The interval flag works in both wait and active modes.

### What resets the wait?

Each file starts its own timer at its first successful metadata read, regardless of the file's age. Growth, truncation, a changed modification timestamp (including a same-size overwrite), or a detectable replacement starts a fresh quiet period for that path. Fileage continues checking files that reached the threshold while others are still changing.

Missing files, deleted files and dangling symlinks lose their quiet history. Fileage waits for them to appear, including when the parent directory is missing. Once available, each must pass a full quiet period. Symlinks use target metadata. Permission denial, invalid paths, directories, other nonregular files, symlink loops and other metadata errors end the wait immediately.

Directory notifications trigger reads. Unchanged metadata leaves the timer alone. Periodic checks continue if native watching fails. Once every file qualifies, fileage reads all operands again and processes queued notifications. A newly discovered change restarts the affected timer. The monotonic timeout keeps running throughout. Verification must finish strictly before the deadline. Slow metadata reads and scheduling delays can extend the time taken to return a report.

**Quiet cannot guarantee a completed or unlocked file.** A producer can pause and resume. Coalesced notifications and limited timestamp or file identity precision can hide changes. Sequential reads cannot provide an atomic snapshot across paths.

### Wait results for scripts and AI agents

Use the aggregate `status` or exit code to decide whether to proceed. For example, `fileage --wait --json -- a.log b.log` can exit 1 with the following timeout report, formatted here for readability.

```json
{
  "status": "timeout",
  "quietMs": 2000,
  "timeoutMs": 30000,
  "intervalMs": 250,
  "elapsedMs": 30003,
  "results": [
    {"path":"a.log","observedQuietMs":5200,"error":null},
    {"path":"b.log","observedQuietMs":null,"error":{"code":"NOT_FOUND","message":"file not found"}}
  ]
}
```

For a completed wait, JSON stdout contains one newline-terminated object. Every key shown is required. `quietMs`, `timeoutMs` and `intervalMs` are the effective settings. `elapsedMs` is actual monotonic elapsed time rounded down to whole milliseconds. The `results` array preserves input order and duplicates, even for one path.

- `path` is the original operand string.
- `observedQuietMs` is the whole number of milliseconds since the most recent quiet period began, counted up to the decision or deadline, whichever came first. It is null for unavailable and unsampled paths.
- `error` contains the current filesystem error with the same string `code` and `message` as age queries. It is null for successful reads and paths still unsampled at termination.

| Exit | JSON status | Meaning |
| --- | --- | --- |
| 0 | `quiet` | All files passed verification together. |
| 1 | `timeout` | The deadline arrived first, including when a path remained missing. |
| 2 | `error` | A terminal filesystem error ended observation. |
| 2 | No complete report | Invalid usage, failed stdout delivery or a fatal failure. Diagnostics go to stderr where possible. |
| 130 / 143 | No report | Handled SIGINT / SIGTERM during observation. |

Human mode writes quiet and timeout reports to stdout and terminal errors to stderr. Failed stdout delivery (including a closed pipe) exits 2 and may leave incomplete output. In a POSIX shell, capture the exit code even when the wait times out:

```sh
status=0
fileage --wait --quiet 3000 --timeout 60000 --json -- download.zip > wait.json || status=$?
case "$status" in
  0) echo "Quiet period satisfied" ;;
  1) echo "Timed out. Inspect wait.json for unavailable paths." ;;
  2) echo "Check failed. Inspect stderr and any error report." >&2 ;;
  *) exit "$status" ;;
esac
```

## Monitor files continuously

`fileage watch [options] [--] [<path>...]` follows pathnames through changes,
rotation and recreation. Without operands it watches the current working
directory (`.`) recursively, with the `dev` ignore preset and each explicit
root's `.fileageignore` enabled. Existing directory files do not produce
initial records unless `--initial` is set. Explicit file operands still
produce initial records.

| Subcommand option | Behavior |
| --- | --- |
| `--no-recursive` | Monitor only immediate files in each directory |
| `--all` | Disable the development preset, keeping project ignore files |
| `--no-ignore` | Disable project ignore files, keeping the preset if enabled |
| `--exclude <path>` | Add a literal exclusion (repeatable) |
| `-j`, `--json` | Stream NDJSON instead of human-readable records |
| `-o <path>`, `--output <path>` | Duplicate events into an explicit log |

`--all --no-ignore` disables both automatic ignore sources; explicit
exclusions and built-in log protection still apply. Explicit `--recursive`
and `--ignore-preset dev` are accepted, but conflict with `--no-recursive`
and `--all`, respectively. Aliases count as the same option (for example,
`-j --json` is invalid). Options precede operands. Use `--` before literal
leading-dash paths; if present, supply at least one path after it.

The existing `fileage --watch [options] [--] <path>...` form still requires
explicit paths and defaults to non-recursive monitoring with no preset.
The short aliases and the two new overrides (`--all`, `--no-recursive`)
are exclusive to the subcommand. A bare first token `watch` is reserved;
use `fileage -- watch`, `fileage ./watch` or `fileage --json watch`
to inspect a file with that name. There are no changes to the Node API.

For example:

```console
$ fileage watch -- "app log" worker.log
2026-12-19T12:00:00.000Z "app log" initial #0: mtime 2026-12-19T11:59:00.000Z, 100 B
2026-12-19T12:00:00.001Z "worker.log" missing #0: file not found
2026-12-19T12:00:02.100Z "app log" changed #1: mtime 2026-12-19T12:00:02.080Z, 120 B, previous 100 B, delta +20 B
```

### Watch logging

```sh
# Watch while a coding agent runs in another terminal.
fileage watch -o "agent activity.log"
fileage watch -j -o activity.ndjson
fileage watch -j -o activity.ndjson --append
```

No log is opened by default. `--output <path>` (or `-o <path>` with
the subcommand) duplicates the live stdout event stream into a file: human
lines without ANSI escapes by default, or one JSON event per line with
`--json`. The log contains neither readiness messages nor stderr diagnostics.
These options are CLI-only and require watch mode. Quote paths with spaces;
use a relative path starting with `./` for a filename beginning with a dash.

| Option | Existing file | Missing file |
| --- | --- | --- |
| `--output <path>` | Refuse (exit 1) | Create exclusively |
| `--append` | Preserve bytes and add a newline if needed before events | Create |
| `--overwrite` | Truncate after safety checks | Create |

Append and overwrite are mutually exclusive and require `--output`.
Parent directories must already exist. Append requires read and write access
to check the final byte; it does not repair or validate older records, so
append to a compatible log format. Only regular files with one hard link are
accepted; symlink destinations, special files and `.fileageignore` are refused.
Windows alternate data streams and device paths are also refused.
An existing symlink in the parent path is resolved through the filesystem.
Do not redirect stdout or stderr to the built-in log (even via an alias).
Fileage rejects these collisions before truncating or appending. If stderr
identifies the log, it exits with status 1 and no diagnostic on either
stream, because writing to stderr would corrupt the log and writing to
stdout would corrupt the event stream. On POSIX, this also rejects stderr
descriptor paths such as `/dev/stderr`, `/dev/fd/2` and
`/proc/self/fd/2`, including symlink aliases and descriptors that duplicate
the redirected stderr file. Use a separate diagnostics file.
Explicit operands that identify the log (including aliases) are rejected
before truncation, even if another exclusion would otherwise hide them.
Ambiguous dangling explicit symlinks and operands whose identity cannot be
safely checked are also refused when logging. When creating a new log on
macOS or Windows, potentially case-equivalent explicit operands are refused
conservatively even on case-sensitive volumes.

Directory monitoring excludes both the canonical log pathname and its open
file identity across startup, native hints, polling and reconciliation.
Other files with the same basename are not excluded. If the log is renamed
during the watch, writes continue to the open descriptor and its identity
remains excluded; the original name remains reserved. An explicit file
operand that becomes an alias of the open log stops the watch with an error.
These checks are best effort on a concurrently changing filesystem; do not
rotate or replace the destination while a watch is running.

Both sinks receive the same serialized records in the same order. The
monitor pauses if either sink applies backpressure; hints may coalesce as in
ordinary watch mode. SIGINT/SIGTERM stop monitoring and close the log after
accepted writes drain, returning 130/143 respectively. This is not a
power-loss durability guarantee (no per-record fsync). A log open, write or
close failure reports a diagnostic on stderr and exits 1 even during shutdown.
Stdout retains its existing closed-pipe behavior; logging stops and flushes
accepted file writes when the stdout reader closes. A failed sink can leave
the two outputs incomplete or different.

Ordinary shell redirection or `tee` cannot automatically identify their
destination; keep those logs outside watched roots or exclude them explicitly.

### Directory and project monitoring

```sh
fileage watch --no-recursive ./output/
fileage watch ./city-compare-web
fileage watch -j > ../citylens-activity.ndjson
```

An existing directory operand watches its regular files. The subcommand
recurses by default, including directories created during the watch; use
`--no-recursive` to limit it to immediate files. Legacy `--watch` requires
`--recursive` to include nested directories.
A missing directory operand must end in a platform path separator (for example
`./output/`); otherwise it is treated as an explicitly named file. The operand
kind is fixed at startup. File operands, including duplicates, retain their
existing behavior.

Use repeatable `--exclude <path>` options with watch mode. Rules are literal,
case-sensitive names, not globs: a basename such as `node_modules` matches at
any depth; a slash-separated rule such as `src/generated` matches that exact
path relative to each root (use forward slashes on every OS). Matching
directories are pruned. Explicit operands take precedence over these exclusions.
Use built-in logging for logs inside watched roots; with ordinary shell
redirection, write outside watched roots or explicitly exclude the destination.

#### Optional dev preset

```sh
fileage watch
fileage watch --exclude dist -j
fileage watch --no-ignore --exclude generated
fileage watch --all
```

The subcommand enables the preset by default; use `--all` to opt out.
Legacy `--watch` has no preset unless explicitly requested. Both forms
accept `--ignore-preset dev` once. Missing, repeated or unknown preset
values are usage errors.
The preset uses the same case-sensitive directory rules as an ignore file.
It prunes these exact directory basenames at any depth before opening them
or allocating watches.

| Group | Directory rules |
| --- | --- |
| Version control | `.git/`, `.svn/`, `.hg/` |
| Dependencies and Python caches | `node_modules/`, `.venv/`, `__pycache__/`, `.pytest_cache/`, `.mypy_cache/`, `.ruff_cache/` |
| Tool and framework caches | `.gradle/`, `.next/`, `.nuxt/`, `.turbo/` |

Regular files with these names remain visible, including a worktree's
`.git` file. The preset leaves `vendor`, `build`, `dist`, `target` and
`coverage` visible unless another rule excludes them. Immediate watches
already skip subdirectories, so the preset is most useful with `--recursive`.

A match from any of the preset, the root's `.fileageignore` or a literal
`--exclude` skips the discovered entry. `--no-ignore` disables only automatic
file loading. In the third example the preset and `generated` exclusion both
remain active. Explicit file and directory operands still take precedence.
For example, adding `./node_modules/package` as a separate root monitors
that package and applies the preset to its children.

#### Project ignore files

For both immediate and recursive CLI directory watches, Fileage looks for
one UTF-8 `.fileageignore` directly inside each directory operand. Create the
file yourself. A missing file means no additional exclusions. Fileage never
searches parents or reads nested ignore files as configuration, unless you
explicitly watch those directories as separate roots. It does not use
`.gitignore` or implement the full Git pattern language.

```text
# Names at any depth
node_modules/
*.log
# Only the top-level cache directory
/cache/
# Root-relative paths with zero or more intervening directories
src/**/test?.tmp
```

```sh
fileage watch --initial -j
fileage watch --exclude generated
fileage watch --no-ignore --exclude generated
```

- Write one pattern per line using LF or CRLF. An initial UTF-8 BOM is
  accepted. Blank lines and lines starting with `#` are ignored. Other spaces
  and inline `#` characters are literal.
- Matching is case-sensitive, including on Windows. Use `/` as the only path
  separator. Dotfiles match like other names. A trailing `/` restricts a rule
  to directories. A matching directory and its descendants are skipped before
  directory enumeration or watcher allocation.
- After removing the optional trailing slash, a pattern without a slash
  matches a complete basename at any depth. A leading slash or an internal
  slash makes it relative to the watched root. For example, `build/` matches
  directories at any depth, `/build/` only the root's build directory, and
  `src/build` only that exact file or directory under the root.
- Within a name, `*` matches zero or more Unicode code points and `?` matches
  exactly one. Neither crosses a separator. A complete `**` component matches
  zero or more path components. For example, `src/**/test?.tmp` matches
  `src/test1.tmp` and `src/lib/testα.tmp`. A trailing `/**` can match the
  prefix itself. A standalone `**` matches everything.
- Backslash quotes a literal backslash or one of `# ! * ? [ ] { } @ +`.
  For example, `\#notes` and `\!keep` match literal names. Other escapes,
  empty components, `.`, `..`, embedded double stars, NUL and bare carriage
  returns are invalid. Leading `!` negation, character classes, braces and
  extended globs such as `@(a|b)` are unsupported and rejected.

Ignore-file rules and literal `--exclude` options are additive.
There is no re-inclusion. `--no-ignore` is watch-only and bypasses automatic
loading for all roots. It leaves `--exclude` in force. Naming a file directly
always monitors it, even inside a pruned directory. Each explicitly watched
root uses only its own ignore file, even if another operand covers it.

Rules are compiled once when the root can first be read, including a
trailing-separator root created after startup. A missing configuration is
also remembered. An inaccessible root is retried before loading its rules.
On POSIX this includes directories that allow listing names but deny
search permission to look up their entries. When the root is accessible,
an unreadable ignore file remains a fatal configuration error.
Restart to pick up edits, additions or removals, even after
a root disappears and returns. The ignore file itself can emit events unless
a rule matches it. Invalid UTF-8, invalid patterns, unreadable files and
nonregular configuration entries (including links and junctions) stop the
watch with exit code 1. The diagnostic goes to stderr and includes the path
and, for pattern errors, line number. No partial rule set is applied.
Other operands may already have emitted records.

The library's `watchFiles()` keeps its existing literal `exclude` option and
does not discover ignore files. Age, activity and quiet-period queries are
unaffected.

#### Directory observations

Directory roots establish a quiet baseline on their first scan. Existing files
do not emit records unless `--initial` is supplied. The CLI prints a one-time
monitoring-ready message to stderr after the first scan (including empty roots);
stdout remains exclusively event records. Changes during the initial
scan can be absorbed into the baseline; it is not an atomic snapshot. Directory
child paths are normalized using native path separators, relative to the
working directory for relative roots and absolute for absolute roots. On POSIX,
directory roots containing `..` retain those segments in child paths so the
filesystem resolves intervening symlinks and checks missing components in order.
For example, `alias/../target` can refer to a different directory than `target`.
Explicit file operands retain their original spelling. Overlapping roots can
produce independent observations; ordering between file and directory engines is not
guaranteed.

A new directory child emits `created` with count 0; existing children start
at count 0 (even when initial output is suppressed). Deletion removes the
child's history to bound memory, so a later appearance emits `created` again.
Missing/inaccessible directories emit diagnostic records on first observation
or error-code change, with count 0; they are retried. A successful directory
scan clears its diagnostic state silently. Descendants of inaccessible paths
retain their last known metadata until they can be observed again, rather
than reporting false deletions. Nonregular discovered entries, including
symlinks and junctions, are skipped.

Directory trees use the same metadata comparison and output schema as explicit
file watches. Named notifications normally trigger a read of the affected
parent directory. Repeated hints coalesce. Missing or inaccessible paths
and subtree changes trigger recovery within the affected root. Other roots
keep their watches and polling schedule. Ambiguous hints and queue overflow
can still trigger a scan of all roots. The engine limits native
directory watches to 256 per invocation and retries failed watches after a
cooldown.

Every second by default, the engine checks directory metadata (including
modification time, change time and mode) and samples files without native
coverage. Checking change time helps discover new entries when tools
restore directory modification timestamps. Both cached and enumerated
directories are rechecked before reading another child after delivering a
record or crossing a batch boundary. The engine audits covered files every one to four
ticks and rebuilds the tree every 30 ticks, even if directory timestamps
appear unchanged. Missed hints can therefore delay detection, especially
for new entries on filesystems with coarse directory timestamps. A pending
tick takes priority over the cooldown between scans. [Performance notes](recursive-performance.md)
describe the trade-offs. Filesystem
operations are synchronous within each bounded batch, so a slow filesystem
can still delay cancellation and observations.
Memory scales with currently observed files/directories, not the number of
notifications or deleted paths; scans pause under output backpressure.
Very large or slow trees may take longer than the polling interval to scan.
Symlink checks are best effort on a changing filesystem, not a security sandbox.

The Node API retains existing file-only behavior unless requested:
`watchFiles(root, { directories: true, recursive: true, exclude: ['.git', 'node_modules'], initial: false })`.
The options `recursive: true`, `initial: true`, or a nonempty `exclude` array
also enable directory monitoring unless explicitly disabled (a contradictory
configuration is invalid). All other watch options and cancellation remain
supported. Directory-specific options are not accepted in finite modes.

Fileage observes metadata, not file-content diffs, authenticated process
attribution or a complete write audit. Rename may appear as deletion plus
creation, and transient changes between observations can be missed.

### Streaming JSON

`fileage watch -j -- "app log" worker.log` writes one JSON object per line (NDJSON) to stdout. Scripts and AI agents can read each line as it arrives, even if some files are missing. For example, this pipeline selects size changes as a tab-separated stream:

```sh
fileage watch -j -- app.log | jq --unbuffered -r 'select(.event == "changed") | [.path, .sizeDeltaBytes] | @tsv'
```

Example event:

```json
{"path":"app log","event":"changed","observedAt":"2026-12-19T12:00:02.100Z","modifiedAt":"2026-12-19T12:00:02.080Z","sizeBytes":120,"previousSizeBytes":100,"sizeDeltaBytes":20,"eventCount":1,"error":null}
```

Every line has all nine fields. `path` is the original file operand or a discovered directory path as described above; `event` is one of the values below. `observedAt` is the UTC observation time. `modifiedAt` is the target's UTC modification time, formatted with millisecond precision. Sizes are JSON numbers in bytes. The signed delta equals current minus previous size. Values beyond JavaScript's safe integer range may be rounded in JSON.

| Event | Meaning | Current mtime and size | Previous size and delta | Error |
| --- | --- | --- | --- | --- |
| `initial` | First observation finds a regular file | Current | Both null | null |
| `changed` | Same identity, different mtime or size | Current | Previous size and signed delta | null |
| `replaced` | Consecutive present observations have different identities | Current | Previous file's size and signed delta | null |
| `missing` | Absent target without a directly preceding present observation | Both null | Both null | Structured |
| `deleted` | Present target is now absent | Both null | Previous size, null delta | Structured |
| `created` / `recreated` | Regular file appears after observed absence. Recreated means previously seen present | Current | Both null | null |
| `error` | Metadata lookup failed for another reason, or target is nonregular | Both null | Previous size if directly preceding observation was present, null delta | Structured |
| `recovered` | Regular file is observable directly after an error | Current | Both null | null |

Structured errors have the same `code` and `message` fields and codes as one-shot JSON. A dangling symlink counts as an absent target. Explicit file operands get their first records in argument order, including duplicates. Its `eventCount` starts at 0 and increments for each subsequent emitted observation. Identical operands have independent histories and share the same path label. An unchanged observation or repeated error code produces no line.

### Timing, recovery and exit codes

Fileage watches parent directories for low-latency hints and rechecks metadata once per second, including after a missing parent or native watcher failure. Explicit file symlinks follow the target; discovered directory entries do not. The filesystem determines the available timestamp precision and reliability of file identity. Fileage compares available nanosecond mtime and device/inode values before formatting output. A same-size overwrite can be visible through mtime alone. If the identity is indistinguishable and size and mtime match, a change may be invisible.

Native notifications can be merged or missed, especially on network or virtual filesystems. A rotation can appear as a replacement or as deletion followed by recreation, depending on which states fileage observes. When output is slow, fileage pauses emission and keeps at most one pending check per operand. This coalescing can suppress intermediate transitions. The count measures emitted observations and cannot tell you how many writes occurred or whether a process is actively writing.

Watch mode keeps running through per-path errors. Invalid usage exits 1 with empty stdout and usage on stderr. Fatal monitor or output failures exit 1. A handled Ctrl-C (`SIGINT`) exits 130 and a handled `SIGTERM` exits 143. Forced termination by the OS, including Windows process termination, can bypass signal handlers. A detected closed output pipe (EPIPE or ECONNRESET) exits 0; detection can require another write. Other stdout failures exit 1 with a diagnostic on stderr where possible. This applies to human and NDJSON output. Shutdown closes watchers and timers and allows up to 250 ms for buffered output before exit. A stalled consumer can lose the final buffered data.

## What the timestamp tells you

The filesystem modification timestamp (`mtime`) is a proxy for the last content edit. A command such as `touch` can update it without changing any bytes. A copy or restore operation can replace the contents while preserving an old timestamp. Fileage cannot verify whether or when the contents changed.

See [Contributing](../CONTRIBUTING.md) for tests and the branch workflow.

## License

[MIT](../LICENSE).
