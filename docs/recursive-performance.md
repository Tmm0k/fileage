# Recursive monitoring performance

## Baseline and design

The first 25,000-file trial on develop 7d3ed6e (macOS ARM64, APFS, Node
22.14.0) used 26% of one core idle and 39% during fixed-cadence edits.
The 23 full passes opened 57,500 directories. The previous #34 validation
recorded 24.8% idle. A single dirty flag sends both named hints and timer
ticks through every root, rebuilding traversal paths and retaining full
BigIntStats objects for unchanged files.

Use a bounded queue of named entries and recheck their parent identity
before sampling. Escalate ambiguous hints, topology changes and overflow
to the existing conservative traversal. Cache directory identity and
membership on traversal. Check directory stamps and uncovered file metadata
each period. Sample covered files less often while idle, periodically
rebuild membership independently of timestamps, and recover failed watches.
A timer tick must retain its place under continuous notifications. Preserve
the 256-handle cap, bounded output and separate explicit-file engine.

## What changed

The queue stores distinct parent paths. A named hint reopens just that
directory, including its immediate child entries. This avoids trusting the
event type or filename for file state. If the child directory set or an
identity changes, rebuild from the roots. Incomplete reads retain prior
observations under inaccessible paths. Each root keeps independent file
history, with only device, inode, modification nanoseconds and size from
the last successful stat.

A pending timer survives bursts and consumer pauses. Check membership
stamps (mtime, ctime and mode) each tick, read uncovered files even if the parent appears unchanged,
and back off covered file audits through one, two and four ticks. Hints reset
the audit interval. Every 30 ticks, rebuild even without a visible change.
This bounds the number of ticks before rediscovery when directory timestamps
are unreliable. A tick may be delayed by backpressure or an unfinished pass. Before sampling cached files, verify directory identity and containment.
The checks apply on the first batch, after a batch boundary and after
delivering a record. They are best effort on a changing filesystem.

## Reproducing the isolated edit

From the PR checkout, use a clean export of the baseline and a host where
native watches work. The probe makes ten files per directory in a temporary
tree, appends to one root file at readiness and reports JSON. A 60-second
timer and a required callback isolate native delivery. The fallback mode
forces EMFILE and leaves the normal one-second timer in place.

```sh
base=$(mktemp -d)
git archive 7d3ed6e | tar -x -C "$base"
for tree in "$base" .; do
  node scripts/profile-reconciliation.js "$tree" 2500
  node scripts/profile-reconciliation.js "$tree" 2500 --poll
  python3 "$tree/scripts/benchmark-project-watch.py"
  python3 "$tree/scripts/benchmark-project-watch.py" --json
done
```

One isolated run on Apple M4 Max, 36 GiB, macOS 15.8.3, APFS and Node
22.14.0 yielded the following JavaScript filesystem calls after readiness.
The observation window ends when metadata reads settle. These are sample
counts, not fixed thresholds. Poll latency depends on timer phase.

| Mode | Revision | lstatSync | realpathSync | opendirSync | Observation ms |
| --- | --- | ---: | ---: | ---: | ---: |
| Native | 7d3ed6e | 35,428 | 7,929 | 2,500 | 477 |
| Native | 3cf7b45 | 2,551 | 42 | 1 | 55 |
| Forced polling | 7d3ed6e | 35,428 | 7,929 | 2,500 | 528 |
| Forced polling | 3cf7b45 | 27,851 | 351 | 0 | 430 |

Both native runs received a hint and closed all 256 handles. The root in
this fixture has 2,499 direct subdirectories. A wide or flat directory
still costs a read of all its direct entries. With ten files per directory,
22,440 of 25,000 files have no native coverage. Polling them each second
preserves same-size write detection where metadata permits, at a measurable
idle CPU cost. Intermediate writes may coalesce.

## Follow-up correctness review

Three regression tests fail on 7fb95fd and pass after the review corrections:
a newly created entry with restored parent mtime is discovered on the next
poll; a cached descendant is not sampled through an ancestor replaced by a
symlink during a sweep; and a same-batch consumer mutation is rechecked
before reading the next child. On macOS arm64 (Node 22.14.0), the full suite
passes 123 tests and installed tarball checks pass.

A separate forced-polling probe on 25,000 files (2,500 directories) confirmed
that targeted reconciliation still avoids directory opens on an isolated
file edit. The extra canonical checks are intentional:

| Revision | lstatSync | realpathSync | opendirSync | Observation ms |
| --- | ---: | ---: | ---: | ---: |
| 7fb95fd | 27,851 | 351 | 0 | 233 |
| Review corrections | 27,852 | 2,852 | 0 | 322 |

In an additional short, sequential forced-polling trial (12 seconds idle
after readiness; one append at the end), average CPU relative to one
logical core rose from 14.55% to 20.20%, while peak RSS was 125.4 and
120.4 MiB respectively. Both builds reported the edit within one second
(534 and 334 ms). This is a single short sandboxed trial, not equivalent
to the earlier 62-second native/polling workloads. Native delivery in this
environment returned EMFILE and was not independently benchmarked.
The extra CPU cost is a trade-off for boundary correctness; a further
profile on a non-sandboxed system is recommended before release. Do not
remove the containment check to obtain a lower benchmark number.

## Idle polling cost (#40)

On macOS ARM64 with Node 22.14.0, warm, synchronous passes over the
25,000-file fixture spent roughly 31–35 ms of CPU reading file metadata,
3–4 ms reading 2,500 directory stamps and 12–14 ms resolving their paths.
These isolated timings exclude scheduling, comparisons and periodic rebuilds.
With 256 native handles, at least 22,440 files still need polling every tick.
Parent timestamps cannot establish whether an existing file was overwritten.

Every cached directory is checked against its canonical path before sampling
children, including siblings in the same synchronous batch. Another process
can move an ancestor and redirect its old name through a symlink while the
directory device and inode still match. Checking only after a changed sample
can miss a transient redirect. The monitor repeats containment checks after
delivery and across batch boundaries. These checks are best effort on a
changing filesystem.

Quiet files use the same BigInt comparison as emitted observations, avoiding
record preparation and a wall-clock read. They still consume one unit of
the 64-step batch budget. The polling interval, covered audit cadence and
30-tick full reconciliation remain unchanged. Frequent topology changes
or persistent errors may reduce the benefit.

## In-tree watch log (#32)

Latest comparison: develop `0744ea7ab56ea4bac48639e14743d9c2cc213c7b`
versus the stderr-collision fix commit `1f8e7d540fd49a4f98dad21321f5c01458e57071` of
PR #47, on macOS 15.8.3 ARM64 / Node 22.14.0 in the isolated workspace,
using `scripts/benchmark-project-watch.py --json --directories 320`.
Three sequential runs per configuration used the same 3,203-file fixture
shape, scripted edits, renames, bursts and quiet period. The log was inside
the monitored root. This supersedes the earlier pre-fix measurements; the
subsequent documentation commit does not change the tested runtime.

| Median across runs | develop | Feature, no log | Feature, in-tree log |
| --- | ---: | ---: | ---: |
| Startup to ready (ms) | 229.80 | 216.04 | 221.69 |
| Per-run median event latency (ms) | 999.88 | 1000.32 | 999.22 |
| Per-run maximum event latency (ms) | 1096.29 | 1133.16 | 1096.37 |
| CPU time (s) | 0.850 | 0.869 | 0.879 |
| Average CPU (% of one core) | 7.70 | 7.87 | 8.09 |
| Peak RSS (MiB) | 86.78 | 90.86 | 89.44 |
| Events | 11 | 11 | 11 |

All three logged runs matched stdout exactly and produced no observations of
the log itself. The workload was sparse (11 observed events per run) and
largely polling-bound in this sandbox; event latency reflects the polling
interval. These short local runs are descriptive, not sustained logging
throughput, a stress test, or a platform-wide performance guarantee. CPU time
increased by 0.029 s (3.4%) and median peak RSS by 2.66 MiB with logging
relative to develop; the no-log control also varied. Process scheduling,
filesystem caching and allocation variance may affect the comparisons.

Reproduce with the feature script and a separate develop checkout:

```sh
python3 scripts/benchmark-project-watch.py --json --cli /path/to/develop/bin/fileage.js
python3 scripts/benchmark-project-watch.py --json
python3 scripts/benchmark-project-watch.py --json --output
```

The regression suite separately tests sustained backpressure and flushing
accepted records on signal shutdown.
