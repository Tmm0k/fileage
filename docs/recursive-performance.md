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

## Matched sustained idle CPU follow-up (#40)

This follow-up uses the verified develop baseline
`5c369989cfe01462d861bf1570fa3a312dfd373b`. It retains BigInt file and
directory metadata, including nanosecond mtime comparisons; every
uncovered file is still sampled on each timer tick and the covered audit
and 30-tick rebuild intervals are unchanged.

The initial isolated polling probe (25,000 files / 2,500 directories)
performed 27,852 lstat calls and 2,852 JS realpath calls after one edit,
without opening any directories. In five warm synchronous microbenchmarks
on sandboxed macOS ARM64 / Node 22.14.0, median CPU time for 25,000
BigInt file lstat calls was 77.34 ms; 2,500 directory lstat calls took
7.23 ms, 2,500 JS realpath calls 46.63 ms, and 2,500 native realpath
calls 35.32 ms. These isolated measurements include system-call cost but
exclude the monitor's scheduling, comparisons and full rebuilds.

Two changes reduce avoidable work rather than dropping correctness checks:

- On macOS, resolve the same supplied paths through the public native
  realpath API, including the initial canonical directory names. Leave the
  established resolver on other platforms (in particular, Linux musl has
  additional requirements for native realpath).
- When a quiet small directory fits the 64-step budget but not the
  remainder of the current batch, yield before its first lookup. This
  avoids redundant containment checks caused by splitting small
  directories across batches. Large directories, emitted records and
  resumed batches still require fresh identity and containment checks.

Regression tests check that quiet directories receive one fresh
containment lookup, a changed file is still detected, and a symlink
ancestor/Unicode directory preserves the user-supplied label. Existing
transient/persistent ancestor redirect tests instrument both resolvers;
no timestamp precision, polling cadence, watcher cap, exclusion or
public output contract changes.

### Reproduction

Run the same development-only probe against each checkout on the same
host and filesystem. The sustained mode makes 2,500 directories
(including the root) with ten files each, then measures 32 seconds idle
(including a scheduled full rebuild), 16 edits at roughly 500 ms
intervals, a burst of 100 distinct file edits, and a settling period.
Each target is an existing file, edited once, so final-state coverage is
unambiguous. CPU is process user+system time divided by phase wall time
(relative to one logical core); it includes the small in-process writer
and instrumented filesystem calls. RSS includes fixture setup and
monitoring. P95 is nearest rank across observed edits, classified by
whether a directory had an attached watcher at write time. This is not a
complete write audit. A separate CLI/package regression suite covers
exclusion, logging, containment, and failure cases.

```sh
base=$(mktemp -d)
git archive 5c36998 | tar -x -C "$base"
for trial in 1 2; do
  for mode in "" --poll; do
    node scripts/profile-reconciliation.js "$base" 2500 --sustained $mode
    node scripts/profile-reconciliation.js . 2500 --sustained $mode
  done
done
```

The script counts synchronous watcher attachment failures separately from
asynchronous watcher errors and normal close events. Every returned native
handle must reach a terminal event and receive a cleanup call. A sandboxed
host can return a watcher that immediately reports an asynchronous
`EMFILE`; such a trial has no usable native coverage and must not be used
to claim a native-covered latency result. Run on an unsandboxed host with
working native notifications for that metric.

### Results (two repeated trials per build and mode)

Host: sandboxed macOS 15.8.3 ARM64, Node 22.14.0. The same instrumented
probe was run sequentially, alternating baseline/candidate in each mode.
All native-enabled trials encountered asynchronous watcher errors with
zero attached directories after readiness and zero delivered hints; a
separate direct watcher probe reported `EMFILE`. This is native-enabled
**fallback**, not healthy native monitoring. Forced polling independently
injects synchronous EMFILE. The prior unsandboxed measurements in this
document are not directly comparable.

| Mode / build | Trial | Idle CPU % | Active CPU % | Burst CPU % | Uncovered P95 ms | Peak RSS MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Native-enabled fallback / baseline | 1 | 20.66 | 21.99 | 16.53 | 793.52 | 131.38 |
| Native-enabled fallback / candidate | 1 | 18.11 | 19.72 | 14.69 | 849.42 | 134.17 |
| Native-enabled fallback / baseline | 2 | 20.72 | 22.70 | 15.79 | 741.17 | 130.09 |
| Native-enabled fallback / candidate | 2 | 19.31 | 19.55 | 18.26 | 727.72 | 143.42 |
| Forced polling / baseline | 1 | 16.80 | 16.19 | 15.05 | 616.84 | 119.05 |
| Forced polling / candidate | 1 | 14.87 | 13.63 | 14.08 | 607.44 | 123.61 |
| Forced polling / baseline | 2 | 16.86 | 16.31 | 16.15 | 613.91 | 118.45 |
| Forced polling / candidate | 2 | 15.40 | 14.37 | 14.93 | 654.29 | 128.72 |

| Metric (median of two trials, except peak RSS) | Native-enabled fallback baseline → candidate | Forced polling baseline → candidate |
| --- | ---: | ---: |
| Idle CPU % | 20.69 → 18.71 | 16.83 → 15.13 |
| Active CPU % | 22.35 → 19.64 | 16.25 → 14.00 |
| Burst CPU % | 16.16 → 16.47 | 15.60 → 14.50 |
| Uncovered P95 ms | 767.34 → 788.57 | 615.38 → 630.87 |
| Maximum peak RSS MiB | 131.38 → 143.42 | 119.05 → 128.72 |

All four baseline and four candidate runs observed 116/116 distinct final
edits with zero unexpected records. There were zero usable native
watchers and no native-covered P95 samples. For the native-enabled
runs, each of the 22,500–22,501 returned handles per run emitted an
asynchronous error and received a cleanup call; forced-polling runs
returned no handles. Normal native close events and latency still need
a host with working native delivery. Tests cover the normal closure path.

The 32-second idle phase included one full rebuild in all eight runs.
Operation counts were identical across each build's four trials:

| Idle phase calls | Baseline | Candidate | Change |
| --- | ---: | ---: | ---: |
| lstat | 898,809 | 887,928 | −10,881 |
| canonical path resolution (JS + native) | 96,310 | 85,429 | −10,881 |
| opendir | 2,500 | 2,500 | 0 |

Raw phase measurements, per-edit latency samples and handle accounting
are retained in [recursive-idle-cpu.json](benchmarks/recursive-idle-cpu.json).

### Target disposition

- Idle CPU: improved by about 9.6% (native-enabled fallback) and 10.1%
  (forced polling) relative to the matched baseline, but the **≤5% of a
  core goal was not met**. File metadata and canonical path resolution
  alone exceed 50 ms per tick on this host. Do not reduce polling or
  containment correctness to hit the target.
- Peak RSS: all candidate trials were below 150 MiB, but worst-case
  observed RSS increased by 12.04 MiB in native-enabled fallback.
- Polling-only P95: all candidate runs remained below one second; the
  medians increased slightly. Native-enabled fallback burst CPU varied.
- Native-covered P95 ≤150 ms: **not validated** because the host did
  not deliver native notifications.
- Expected final-state detection: 100% (464/464 candidate edits; 928/928
  across all runs). No extra observations in this workload. The normal
  regression suite separately covers excluded paths, out-of-root
  containment, same-size writes, replacements, cancellation and leaks.

This is a bounded optimization, not evidence that the release target has
been met. Maintainer review and a matched unsandboxed native trial are
recommended before treating #40 as complete.
