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
$ fileage --version
0.1.0
```

Pass one relative or absolute path. Use `--` before a name starting with a dash. Run `fileage --help` for usage.

The command compares the system clock with the file's modification time. It rounds down to whole days (24 hours), hours, minutes or seconds, using the largest applicable unit. A future timestamp produces output such as `in 2 minutes`.

Symbolic links use the target's timestamp. The command reads metadata only. A file with unreadable contents can still have accessible metadata.

Success writes to stdout and exits with 0. Invalid arguments, missing paths, broken links, directories, other nonregular files and inaccessible metadata produce an error on stderr and exit with 1.

## What the timestamp tells you

The filesystem modification timestamp (`mtime`) is a proxy for the last content edit. A command such as `touch` can update it without changing any bytes. A copy or restore operation can replace the contents while preserving an old timestamp. Fileage cannot verify whether or when the contents changed.

See [Contributing](CONTRIBUTING.md) for tests and the branch workflow.
