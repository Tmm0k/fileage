# Issue #31 engineering review

## Scope and architecture

The initial implementation was reviewed at `02317b84abdd6b708838e886bc41c9c37f863476`,
two commits ahead of `develop` (`410516fc156ac0538dbaba5cbaef828ae23e67ad`) with
no divergent changes. Its 105 tests passed locally. The directory engine
extends the existing file monitor instead of changing the file-only public
API and observation schema. Explicit filters, symlink skipping, polling
reconciliation, the 256 directory-handle cap, one unread API event, and
backpressure across mixed file/directory engines are appropriate foundations.

Review changes:
- Native notifications mark work dirty rather than queueing records; named
  hints wholly excluded by the applicable roots are ignored. Full scans have
  a short adaptive cooldown proportional to the last scan, bounded by the
  configured polling interval. A failed native handle is retried with a
  bounded cooldown while periodic polling continues.
- A queued directory's identity and the open directory's identity and real
  path are checked at scan batch boundaries. If a directory changes during
  a scan, defer uncertain deletions and reconcile rather than sampling
  through a stale handle. This is best effort, not race-free containment.
- A one-time CLI readiness message on stderr distinguishes the quiet initial
  baseline from inactivity. Human lines and all nine NDJSON fields remain
  compatible. No library console output or new runtime dependencies.
- The five added tests exercise readiness, failed/unnamed notifications,
  stale paused handles, 1,100 files across 275 directories beyond the cap,
  and coalescing/exclusion under continuous hints. Packaged CJS/ESM
  compile/runtime consumers also exercise directory options.

## Coding-agent simulation

Run from the repository root using Python 3 on a POSIX test host:

```sh
python3 scripts/benchmark-project-watch.py
python3 scripts/benchmark-project-watch.py --json
```

The harness creates independent temporary projects with 320 packages, each
with a nested source directory and ten files (3,203 observed files initially,
excluding build and VCS artifacts). It starts Fileage in a child process,
waits for readiness, creates and edits modules, adds tests, updates config,
adds nested folders, renames and deletes files, atomically replaces config,
writes excluded artifacts and performs a 100-write burst. It awaits each
expected observation before proceeding, except the burst, for which event
counts are deliberately not treated as write counts. Both modes complete
all ten expected observations and emit 11 records including one coalesced
burst observation. No excluded records appeared.

Environment: macOS 15.8.3 arm64, Node 22.14.0, npm 11.6.2, isolated sandbox
and temporary filesystem; the two modes ran concurrently with local tests.
A separate native `fs.watch` probe failed asynchronously with `EMFILE`, so
these measurements characterize the polling fallback, **not native latency**.
Startup includes child process launch and initial scan; latency is measured
with the harness's monotonic clock from operation initiation to line receipt.
A benchmark-only preload records process CPU usage and peak RSS on graceful
exit. CPU percentage is CPU-seconds divided by measured wall duration and
expressed relative to one core. Results are illustrative, not a guarantee.

| Metric | Human | NDJSON |
|---|---:|---:|
| Startup to ready (ms) | 231.35 | 230.45 |
| Median observation latency (ms) | 994.84 | 997.74 |
| Maximum observation latency (ms) | 1016.54 | 1015.68 |
| Elapsed (s) | 10.06 | 10.05 |
| CPU time (s) | 1.348 | 1.355 |
| Average CPU (% of one core) | 13.4 | 13.48 |
| Peak RSS (MiB) | 84.23 | 84.89 |
| Observed events | 11 | 11 |
| Excluded observations | 0 | 0 |

Representative captured human output (UTC):

```text
2026-12-24T02:01:50.650Z "src/auth.ts" created #0: mtime 2026-12-24T02:01:49.841Z, 8 B
2026-12-24T02:01:51.653Z "src/middleware.ts" changed #1: mtime 2026-12-24T02:01:50.650Z, 17 B, previous 3 B, delta +14 B
2026-12-24T02:01:52.650Z "tests/auth.test.ts" created #0: mtime 2026-12-24T02:01:51.653Z, 9 B
2026-12-24T02:01:53.651Z "package.json" changed #1: mtime 2026-12-24T02:01:52.650Z, 15 B, previous 2 B, delta +13 B
2026-12-24T02:01:53.759Z "src/features/deep/new.ts" created #0: mtime 2026-12-24T02:01:53.652Z, 6 B
2026-12-24T02:01:54.657Z "src/session.ts" created #0: mtime 2026-12-24T02:01:49.841Z, 8 B
2026-12-24T02:01:54.763Z "src/auth.ts" deleted #1: file not found, previous 8 B
2026-12-24T02:01:55.780Z "src/legacy.ts" deleted #1: file not found, previous 6 B
2026-12-24T02:01:56.654Z "package.json" replaced #2: mtime 2026-12-24T02:01:55.780Z, 11 B, previous 15 B, delta -4 B
```

Representative captured NDJSON:

```json
{"path":"src/middleware.ts","event":"changed","observedAt":"2026-12-24T02:01:51.652Z","modifiedAt":"2026-12-24T02:01:50.650Z","sizeBytes":17,"previousSizeBytes":3,"sizeDeltaBytes":14,"eventCount":1,"error":null}
{"path":"src/auth.ts","event":"deleted","observedAt":"2026-12-24T02:01:54.762Z","modifiedAt":null,"sizeBytes":null,"previousSizeBytes":8,"sizeDeltaBytes":null,"eventCount":1,"error":{"code":"NOT_FOUND","message":"file not found"}}
{"path":"package.json","event":"replaced","observedAt":"2026-12-24T02:01:56.650Z","modifiedAt":"2026-12-24T02:01:55.778Z","sizeBytes":11,"previousSizeBytes":15,"sizeDeltaBytes":-4,"eventCount":2,"error":null}
```

## Validation and limitations

- `npm ci --ignore-scripts --no-audit --no-fund`: passed.
- `npm test`: 110 passed, zero failed or skipped on this host.
- `npm run check:package`: passed with an isolated writable npm cache after
  the host default cache denied writes. Tarball remains fileage-cli 0.1.0.
  The check installs locally, validates contents, types and runtime exports,
  CLI reports, quiet/wait/watch behavior and closed output pipes.
- The existing 9-job CI matrix is unchanged (Ubuntu/macOS/Windows ×
  Node 18/22/24); see the draft PR checks for actual remote status.

Full-tree polling still costs CPU proportional to the directory tree; 13%
of one core for this project is not negligible. Native notification latency,
performance on much larger trees, network filesystems and non-sandboxed
platforms remain review concerns. Targeted invalidation may be worthwhile
in a later issue based on profiling; it is not needed to preserve the
fallback's correctness here. Filesystem calls are synchronous within
64-operation batches, so unusually slow storage can delay responsiveness.
A single native cap applies to the directory engine, separate from explicitly
named file handles. Overlapping roots can produce independent observations;
a missing directory needs a trailing separator, and changes during the
baseline, backpressure, inaccessible paths or between samples may be missed.
No process attribution, content diff or complete write audit is claimed.
