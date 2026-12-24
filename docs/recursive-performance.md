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
stamps each tick, read uncovered files even if the parent appears unchanged,
and back off covered file audits through one, two and four ticks. Hints reset
the audit interval. Every 30 ticks, rebuild even without a visible change.
This bounds the number of ticks before rediscovery when directory timestamps
are unreliable. A tick may be delayed by backpressure or an unfinished pass.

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
