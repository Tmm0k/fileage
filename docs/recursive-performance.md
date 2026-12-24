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
