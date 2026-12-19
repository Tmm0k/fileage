# fileage

Show how long ago a file's modification timestamp was recorded. Requires Node.js 18 or later and has no runtime dependencies.

## Try it from a checkout

Run `node bin/fileage.js README.md` from the repository root. To try the installed command, run `npm pack` here, then install the resulting archive in a temporary npm project with `npm install /path/to/fileage-0.1.0.tgz`. Run `npx --no-install fileage --help` there.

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

## Monitor files continuously

`fileage --watch [--json] [--] <path>...` follows each supplied pathname through changes, rotation and recreation. Put the flags before the paths in either order. Use `--` for leading dashes. For example:

```console
$ fileage --watch -- "app log" worker.log
2026-12-19T12:00:00.000Z "app log" initial #0: mtime 2026-12-19T11:59:00.000Z, 100 B
2026-12-19T12:00:00.001Z "worker.log" missing #0: file not found
2026-12-19T12:00:02.100Z "app log" changed #1: mtime 2026-12-19T12:00:02.080Z, 120 B, previous 100 B, delta +20 B
```

### Streaming JSON

`fileage --watch --json -- "app log" worker.log` writes one JSON object per line (NDJSON) to stdout. Scripts and AI agents can read each line as it arrives, even if some files are missing. For example, this pipeline selects size changes as a tab-separated stream:

```sh
fileage --watch --json -- app.log | jq --unbuffered -r 'select(.event == "changed") | [.path, .sizeDeltaBytes] | @tsv'
```

Example event:

```json
{"path":"app log","event":"changed","observedAt":"2026-12-19T12:00:02.100Z","modifiedAt":"2026-12-19T12:00:02.080Z","sizeBytes":120,"previousSizeBytes":100,"sizeDeltaBytes":20,"eventCount":1,"error":null}
```

Every line has all nine fields. `path` is the original operand and `event` is one of the values below. `observedAt` is the UTC observation time. `modifiedAt` is the target's UTC modification time, formatted with millisecond precision. Sizes are JSON numbers in bytes. The signed delta equals current minus previous size. Values beyond JavaScript's safe integer range may be rounded in JSON.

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

Structured errors have the same `code` and `message` fields and codes as one-shot JSON. A dangling symlink counts as an absent target. Each operand gets its first record in argument order, including duplicates. Its `eventCount` starts at 0 and increments for each subsequent emitted observation. Identical operands have independent histories and share the same path label. An unchanged observation or repeated error code produces no line.

### Timing, recovery and exit codes

Fileage watches parent directories for low-latency hints and rechecks metadata once per second, including after a missing parent or native watcher failure. Symlinks follow the target. The filesystem determines the available timestamp precision and reliability of file identity. Fileage compares available nanosecond mtime and device/inode values before formatting output. A same-size overwrite can be visible through mtime alone. If the identity is indistinguishable and size and mtime match, a change may be invisible.

Native notifications can be merged or missed, especially on network or virtual filesystems. A rotation can appear as a replacement or as deletion followed by recreation, depending on which states fileage observes. When output is slow, fileage pauses emission and keeps at most one pending check per operand. This coalescing can suppress intermediate transitions. The count measures emitted observations and cannot tell you how many writes occurred or whether a process is actively writing.

Watch mode keeps running through per-path errors. Invalid usage exits 1 with empty stdout and usage on stderr. Fatal monitor or output failures exit 1. A handled Ctrl-C (`SIGINT`) exits 130 and a handled `SIGTERM` exits 143. Forced termination by the OS, including Windows process termination, can bypass signal handlers. A detected closed output pipe exits 0; detection can require another write. Shutdown closes watchers and timers and allows up to 250 ms for buffered output before exit. A stalled consumer can lose the final buffered data.

## What the timestamp tells you

The filesystem modification timestamp (`mtime`) is a proxy for the last content edit. A command such as `touch` can update it without changing any bytes. A copy or restore operation can replace the contents while preserving an old timestamp. Fileage cannot verify whether or when the contents changed.

See [Contributing](CONTRIBUTING.md) for tests and the branch workflow.
