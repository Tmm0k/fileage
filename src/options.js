'use strict';

function normalizePaths(input) {
  if (typeof input !== 'string' && !Array.isArray(input)) {
    throw new TypeError('Expected a path string or an array of paths');
  }
  const paths = typeof input === 'string' ? [input] : Array.from(input);
  if (!paths.length || paths.some(path => typeof path !== 'string' || !path || path.includes('\0'))) {
    throw new TypeError('Expected one or more nonempty paths without null bytes');
  }
  return paths;
}

const timingKeys = {
  active: ['durationMs', 'intervalMs'],
  wait: ['quietMs', 'timeoutMs', 'intervalMs'],
  watch: ['intervalMs'],
};

function validExclude(value) {
  return typeof value === 'string' && value.length > 0 && !value.includes('\0') &&
    !value.includes('\\') && value.split('/').every(part => part && part !== '.' && part !== '..');
}

function normalizeOptions(mode, options = {}) {
  if (!options || typeof options !== 'object' ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(options))) {
    throw new TypeError('Expected an options object');
  }
  const values = {};
  for (const key of Reflect.ownKeys(options)) {
    if (key !== 'signal' && !timingKeys[mode].includes(key) &&
        !(mode === 'watch' && ['directories', 'recursive', 'exclude', 'initial'].includes(key))) {
      throw new TypeError(`Unknown ${mode} option: ${String(key)}`);
    }
    const value = options[key];
    if (value === undefined) continue;
    if (key === 'signal') {
      if (!(value instanceof AbortSignal)) throw new TypeError('Expected an AbortSignal');
    } else if (['directories', 'recursive', 'initial'].includes(key)) {
      if (typeof value !== 'boolean') throw new TypeError(`${key} must be a boolean`);
    } else if (key === 'exclude') {
      if (!Array.isArray(value) || !Array.from(value).every(validExclude)) throw new TypeError('Invalid exclusion rules');
      values[key] = Array.from(value);
      continue;
    } else {
      if (typeof value !== 'number') throw new TypeError(`${key} must be a number`);
      if (!Number.isInteger(value) || value < 50 || value > 2147483647) {
        throw new RangeError(`${key} must be an integer from 50 to 2147483647`);
      }
    }
    values[key] = value;
  }
  if (mode === 'watch') {
    values.intervalMs ??= 1000;
    values.directories ??= Boolean(values.recursive || values.initial || values.exclude?.length);
    if (!values.directories && (values.recursive || values.initial || values.exclude?.length)) {
      throw new TypeError('Directory options require directory monitoring');
    }
    return values;
  }
  if (mode === 'active') {
    values.durationMs ??= 5000;
  } else {
    values.quietMs ??= 2000;
    values.timeoutMs ??= 30000;
    if (values.quietMs >= values.timeoutMs) throw new RangeError('quietMs must be less than timeoutMs');
  }
  const windowMs = values.durationMs ?? values.quietMs;
  values.intervalMs ??= Math.min(250, windowMs);
  if (values.intervalMs > windowMs) throw new RangeError('intervalMs exceeds the observation window');
  return values;
}

module.exports = { normalizePaths, normalizeOptions, validExclude };
