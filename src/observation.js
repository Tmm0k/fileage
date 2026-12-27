'use strict';

function unavailable(error) {
  return error.code === 'NOT_FOUND' || error.code === 'DANGLING_SYMLINK';
}

function transition(previous, current, seenFile) {
  if (current.error) {
    if (previous?.error?.code === current.error.code) return null;
    if (!unavailable(current.error)) return 'error';
    return previous?.stats ? 'deleted' : 'missing';
  }
  if (!previous) return 'initial';
  if (previous.error) {
    if (!unavailable(previous.error)) return 'recovered';
    return seenFile ? 'recreated' : 'created';
  }
  return compareStats(previous.stats, current.stats);
}

function compareStats(before, after) {
  if (before.dev !== after.dev || before.ino !== after.ino) return 'replaced';
  if (before.mtimeNs !== after.mtimeNs || before.size !== after.size) return 'changed';
  return null;
}

// Each supplied operand owns its history, even when its spelling is repeated.
module.exports = function observe(state, metadata, now) {
  const event = transition(state.previous, metadata, state.seenFile);
  if (!event) return null;
  const previous = state.previous?.stats;
  const current = metadata.stats;
  state.eventCount = state.previous ? state.eventCount + 1 : 0;
  state.previous = metadata;
  if (current) state.seenFile = true;
  return {
    path: state.path, event, observedAt: new Date(now).toISOString(),
    modifiedAt: current ? current.mtime.toISOString() : null,
    sizeBytes: current ? Number(current.size) : null,
    previousSizeBytes: previous ? Number(previous.size) : null,
    sizeDeltaBytes: current && previous ? Number(current.size - previous.size) : null,
    eventCount: state.eventCount, error: metadata.error ? { ...metadata.error } : null,
  };
};

module.exports.compareStats = compareStats;
