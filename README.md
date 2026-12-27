# Fileage

[![npm version](https://img.shields.io/npm/v/fileage-cli)](https://www.npmjs.com/package/fileage-cli)
[![npm monthly downloads](https://img.shields.io/npm/dm/fileage-cli)](https://www.npmjs.com/package/fileage-cli)
[![CI](https://github.com/Tmm0k/fileage/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Tmm0k/fileage/actions/workflows/ci.yml)
[![MIT license](https://img.shields.io/github/license/Tmm0k/fileage)](https://github.com/Tmm0k/fileage/blob/main/LICENSE)
[![Node.js 18+](https://img.shields.io/node/v/fileage-cli)](https://nodejs.org/)

**Understand how files change over time.**

Find out how long ago a file was modified, detect activity, monitor changes, or wait for files to become quiet.

A lightweight CLI and Node.js library for developers, scripts and AI agents. Works locally with Node.js 18+ and zero runtime dependencies.

![Animated split-terminal demo of Fileage checking file age, monitoring project and directory changes, and saving text and NDJSON activity logs](docs/assets/terminal-demo.gif)

[Reproduce the terminal demo](docs/terminal-demo.md).

## Installation

**Install the CLI globally:**

```bash
npm install -g fileage-cli
```

**Run without a global installation:**

```bash
npx fileage-cli report.csv
```

**Install as a Node.js library:**

```bash
npm install fileage-cli
```

## Usage

Check a single file:

```console
$ fileage report.csv
2 hours ago
```

Check multiple files:

```console
$ fileage report.csv app.log
report.csv: 2 hours ago
app.log: 12 seconds ago
```

Use quotes for paths containing spaces, such as `fileage "project notes.txt"`.

### Monitor changes

```console
$ fileage watch app.log
2026-12-19T12:00:00.000Z "app.log" initial #0: mtime 2026-12-19T11:59:00.000Z, 100 B
2026-12-19T12:00:02.100Z "app.log" changed #1: mtime 2026-12-19T12:00:02.080Z, 120 B, previous 100 B, delta +20 B
```

Watch a project's filesystem activity while Codex runs in another terminal:

```sh
fileage watch
fileage watch src/
```

With no paths, `watch` monitors the current directory recursively and skips
common development caches and dependency directories. Supply paths to watch
them instead, or use `--no-recursive` for immediate files only.
Existing directory files are quiet by default; add `--initial` to print their
initial metadata. A monitoring-ready message appears on stderr after the first
scan. Add `-j` (or `--json`) to stream NDJSON.
These are observed file changes, not a record of an agent's commands, thoughts or writes.

Keep the live feed and save a log (including inside the watched project):

```sh
fileage watch -o activity.log
fileage watch -j -o activity.ndjson
fileage watch -j -o activity.ndjson --append
```

No log is created unless you specify `-o` (or `--output`). Existing logs are
protected by default. Use `--append` to continue a log or
`--overwrite` to replace it. Fileage automatically excludes its own log;
ordinary shell redirection cannot identify its destination. Do not redirect
stdout or stderr to the built-in log; a stderr collision exits silently
with status 1 to preserve the log. See the
[logging reference](docs/reference.md#watch-logging) for safety and shutdown details.

The default [dev preset](docs/reference.md#optional-dev-preset) skips
common dependency, version-control and cache directories such as
`node_modules/`, `.git/` and `.venv/`. It leaves regular files and project
outputs such as `build/` and `dist/` visible by default.

```sh
fileage watch --all
fileage watch --exclude dist -j
fileage watch --no-recursive ./output/
```

Use `--all` to disable only the dev preset, or `--no-ignore` to bypass only
project ignore files. Combine both to disable both sets of rules; explicit
exclusions and built-in log protection still apply.

To share project exclusions, create a UTF-8 `.fileageignore` directly in the
directory you watch. For example, save this in your project root and run
the commands below from there.

```text
# Skip these directories at any depth
.git/
node_modules/
dist/
*.log
src/**/scratch?.tmp
```

```sh
fileage watch
fileage watch --exclude generated -j
fileage watch --no-ignore
```

Immediate and recursive CLI watches load each root's rules once. Restart after
editing them. Literal `--exclude` options always apply, even with `--no-ignore`.
Explicit files and separately watched roots keep their own behavior. Invalid
or unreadable configuration stops the watch with a diagnostic on stderr.
See the [pattern rules and examples](docs/reference.md#project-ignore-files)
for this limited glob syntax. The Node API does not load ignore files.

Legacy commands such as `fileage --watch app.log` and
`fileage --watch --recursive --ignore-preset dev .` keep their original
defaults (explicit paths, no recursion or preset unless requested). Options
go before operands. To inspect the age of a file literally named `watch`,
use `fileage -- watch` or `fileage ./watch`.

### Detect activity

Check for changes over a five-second window by default.

```console
$ fileage --active app.log
app.log: activity observed
```

### Wait for quiet

Wait until files have shown no changes for two seconds by default (30-second timeout).

```console
$ fileage --wait report.csv
report.csv: quiet for 2001 ms
```

### JSON output

Use `--json` with any mode for machine-readable results.

```console
$ fileage --json report.csv
[{"path":"report.csv","status":"ok","modifiedAt":"2026-12-20T18:00:00.000Z","ageMs":7200000}]
```

Watch mode returns newline-delimited JSON for streaming events.

Run `fileage --help` for all options.

## Node.js API

```js
import { getFileAge } from 'fileage-cli';

const results = getFileAge('report.csv');
console.log(results);
```

Also available: `detectActivity()`, `watchFiles()` and `waitForQuiet()`. Supports ES modules, CommonJS and TypeScript.

## Documentation

See the [changelog](CHANGELOG.md) for release history.

See the [technical reference](https://github.com/Tmm0k/fileage/blob/main/docs/reference.md) for options, JSON formats, exit codes, API details and platform behavior.

Fileage uses filesystem modification timestamps and observed metadata changes; it cannot verify actual content edits or guarantee that a quiet file is finished or unlocked.

## Contributing

See [CONTRIBUTING.md](https://github.com/Tmm0k/fileage/blob/main/CONTRIBUTING.md).

## License

[MIT](LICENSE).
