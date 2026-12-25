'use strict';

const fs = require('node:fs');
const { dirname, sep } = require('node:path');

const star = Symbol('*');
const any = Symbol('?');
class IgnoreError extends Error {}

// Match either code points within a name or whole segments within a path.
// Only the most recent star needs a retry point. Avoid recursive backtracking.
function matches(pattern, input, equal) {
  let i = 0, j = 0, retry = -1, start = 0;
  while (j < input.length) {
    if (pattern[i] === star) {
      retry = ++i;
      start = j;
    } else if (i < pattern.length && equal(pattern[i], input[j])) {
      i++;
      j++;
    } else if (retry !== -1) {
      i = retry;
      j = ++start;
    } else return false;
  }
  while (pattern[i] === star) i++;
  return i === pattern.length;
}

function segmentMatches(pattern, name) {
  return typeof pattern === 'string' ? pattern === name :
    matches(pattern, Array.from(name), (token, char) => token === any || token === char);
}

function compile(text) {
  const rules = [];
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    function invalid(reason) { throw new Error(`line ${index + 1}: ${reason}`); }
    if (/[\0\r]/.test(line)) invalid('unexpected control character');
    if (!line.trim() || line.startsWith('#')) continue;
    if (line.startsWith('!')) invalid('negation is unsupported');
    const directory = line.endsWith('/');
    const body = directory ? line.slice(0, -1) : line;
    const anchored = body.includes('/');
    const parts = body.replace(/^\//, '').split('/').map(part => {
      if (!part || part === '.' || part === '..') invalid('invalid path component');
      if (part === '**') return star;
      const tokens = [];
      let escape = false;
      const chars = Array.from(part);
      for (const [i, char] of chars.entries()) {
        if (escape) {
          if (!'\\#!*?[]{}@+'.includes(char)) invalid('invalid escape, use / between names');
          tokens.push(char);
          escape = false;
        } else if ('@+?!*'.includes(char) && chars[i + 1] === '(') invalid('extended globs are unsupported');
        else if (char === '\\') escape = true;
        else if (char === '*') {
          if (tokens.at(-1) === star) invalid('** must occupy a whole component');
          tokens.push(star);
        } else if (char === '?') tokens.push(any);
        else if ('[]{}'.includes(char)) invalid('classes and braces are unsupported');
        else tokens.push(char);
      }
      if (escape) invalid('unfinished escape');
      return tokens.includes(star) || tokens.includes(any) ? tokens : tokens.join('');
    });
    rules.push({ directory, anchored, parts });
  }
  if (!rules.length) return null;
  return (relative, isDirectory) => {
    const names = relative.split(sep);
    return rules.some(({ directory, anchored, parts }) =>
      (!directory || isDirectory) && (anchored ? matches(parts, names, segmentMatches) :
        parts[0] === star || segmentMatches(parts[0], names.at(-1))));
  };
}

function loadIgnore(filename, rootIsCurrent) {
  try {
    const before = fs.lstatSync(filename, { bigint: true, throwIfNoEntry: false });
    if (!before) return null;
    if (!before.isFile()) throw new Error('expected a regular file, not a link or directory');
    const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
    const fd = fs.openSync(filename, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    try {
      const opened = fs.fstatSync(fd, { bigint: true });
      if (!opened.isFile() || before.dev !== opened.dev || before.ino !== opened.ino) {
        throw new Error('file changed while opening');
      }
      if (!rootIsCurrent()) throw new Error('root changed while opening');
      const bytes = fs.readFileSync(fd);
      return compile(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    // A POSIX directory can be readable without permitting child lookups.
    // Let the monitor retry an inaccessible root without caching any rules.
    // If search works, the configuration failure itself remains fatal.
    if (process.platform !== 'win32' && (error.code === 'EACCES' || error.code === 'EPERM')) {
      fs.accessSync(dirname(filename), fs.constants.X_OK);
    }
    throw new IgnoreError(`${JSON.stringify(filename)}: ${error.message}`);
  }
}

function devPreset() {
  return compile([
    '.git/', '.svn/', '.hg/', 'node_modules/', '.venv/', '__pycache__/',
    '.pytest_cache/', '.mypy_cache/', '.ruff_cache/', '.gradle/', '.next/', '.nuxt/', '.turbo/',
  ].join('\n'));
}

module.exports = { loadIgnore, IgnoreError, devPreset };
