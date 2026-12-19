'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const formatAge = require('../src/format-age');

for (const [ms, expected] of [
  [0, 'less than a second ago'],
  [999.9, 'less than a second ago'],
  [1000, '1 second ago'],
  [59999, '59 seconds ago'],
  [60000, '1 minute ago'],
  [3599999, '59 minutes ago'],
  [3600000, '1 hour ago'],
  [86399999, '23 hours ago'],
  [86400000, '1 day ago'],
  [216000000, '2 days ago'],
  [-500, 'in less than a second'],
  [-120000, 'in 2 minutes'],
]) {
  test(`formats ${ms} ms`, () => assert.equal(formatAge(ms), expected));
}
