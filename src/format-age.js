'use strict';

const units = [
  ['day', 86_400_000],
  ['hour', 3_600_000],
  ['minute', 60_000],
  ['second', 1_000],
];

module.exports = function formatAge(elapsedMs) {
  const duration = Math.abs(elapsedMs);
  let phrase = 'less than a second';
  for (const [unit, size] of units) {
    if (duration >= size) {
      const count = Math.floor(duration / size);
      phrase = `${count} ${unit}${count === 1 ? '' : 's'}`;
      break;
    }
  }
  return elapsedMs < 0 ? `in ${phrase}` : `${phrase} ago`;
};
