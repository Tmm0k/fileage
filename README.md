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

## What the timestamp tells you

The filesystem modification timestamp (`mtime`) is a proxy for the last content edit. A command such as `touch` can update it without changing any bytes. A copy or restore operation can replace the contents while preserving an old timestamp. Fileage cannot verify whether or when the contents changed.

See [Contributing](CONTRIBUTING.md) for tests and the branch workflow.
