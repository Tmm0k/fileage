# Changelog

## 0.2.0

### Added

- Project-friendly `fileage watch` command: watches the current directory recursively by default, using the development ignore preset. Explicit file or directory operands replace the default root.
- Immediate and recursive directory monitoring, with optional initial events, literal exclusions, and directory-root support in the Node.js watch API.
- Per-root `.fileageignore` files with a documented subset of glob patterns, plus independent controls for the development preset, ignore files and recursion.
- Persistent watch logs via `--output` (or `-o` with the subcommand), in human-readable text or NDJSON. With an output destination specified, the default creates a new log and refuses an existing log (exit 1, unchanged). Explicit `--append` preserves existing bytes and adds a newline if needed; `--overwrite` truncates only after safety checks. Both options create missing logs and are mutually exclusive. Events continue to stream to stdout.

### Improved

- Recursive reconciliation, native watcher reuse, polling fallback and metadata sampling reduce work while preserving containment, isolated roots and the 256-watcher cap.
- Watch logging protects against self-monitoring and unsafe destination aliases, and handles output failures and cleanup.
- CLI help and technical reference now describe project watching, overrides, logging and platform limitations. The README includes a reproducible animated terminal demo.

### Compatibility

- Existing flag-based commands, explicit file monitoring, output schemas, exit codes and Node.js exports remain supported.
- A leading bare `watch` is now reserved for the subcommand. To check the age of a file named `watch`, use `fileage -- watch` or `fileage ./watch`.
- Node.js 18 or newer; no runtime dependencies.

See the [v0.2.0 release notes](https://github.com/Tmm0k/fileage/blob/main/docs/releases/v0.2.0.md) and [technical reference](https://github.com/Tmm0k/fileage/blob/main/docs/reference.md).

## 0.1.0

- First npm release of `fileage-cli`, with file age, activity detection, watch and wait-for-quiet commands, JSON output, and a CommonJS, ESM and TypeScript-compatible Node.js API.
