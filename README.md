# Fileage

Find out how long ago a file was modified, detect activity, monitor changes, or wait for files to become quiet.

A lightweight CLI and Node.js library for developers, scripts and AI agents. Works locally with Node.js 18+ and zero runtime dependencies.

## Installation

The following npm commands will be available once Fileage is published.

Install globally:

```bash
npm install -g fileage
```

Run without a global installation:

```bash
npx fileage report.csv
```

For development or pre-release testing, install from source:

```bash
git clone --branch develop https://github.com/Tmm0k/fileage.git
cd fileage
npm pack
npm install -g ./fileage-0.1.0.tgz
```

Or run it directly from the checkout with `node bin/fileage.js README.md`.

## Usage

Check one or more files:

```console
$ fileage report.csv
2 hours ago

$ fileage report.csv app.log
report.csv: 2 hours ago
app.log: 12 seconds ago
```

Use quotes for paths containing spaces, such as `fileage "project notes.txt"`.

### Monitor changes

```console
$ fileage --watch app.log
2026-12-19T12:00:00.000Z "app.log" initial #0: mtime 2026-12-19T11:59:00.000Z, 100 B
2026-12-19T12:00:02.100Z "app.log" changed #1: mtime 2026-12-19T12:00:02.080Z, 120 B, previous 100 B, delta +20 B
```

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

Once published, install the library in your Node.js project:

```bash
npm install fileage
```

```js
import { getFileAge } from 'fileage';

const results = getFileAge('report.csv');
console.log(results);
```

Also available: `detectActivity()`, `watchFiles()` and `waitForQuiet()`. Supports ES modules, CommonJS and TypeScript.

## Documentation

See the [technical reference](https://github.com/Tmm0k/fileage/blob/main/docs/reference.md) for options, JSON formats, exit codes, API details and platform behavior.

Fileage uses filesystem modification timestamps and observed metadata changes; it cannot verify actual content edits or guarantee that a quiet file is finished or unlocked.

## Contributing

See [CONTRIBUTING.md](https://github.com/Tmm0k/fileage/blob/main/CONTRIBUTING.md).

## License

[MIT](LICENSE).
