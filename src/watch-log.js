'use strict';

const fs = require('node:fs');
const path = require('node:path');

class LogError extends Error {}
// Reporting this error on stderr would itself corrupt the requested log.
class StderrCollisionError extends LogError {}
const identity = (a, b) => a && b && a.dev === b.dev && a.ino === b.ino;
const samePath = (a, b) => a === b;

function fail(filename, message) {
  return new LogError(`${JSON.stringify(filename)}: ${message}`);
}

// Resolve the existing parent through the filesystem, not lexical '..'
// normalization (which can cross a symlink incorrectly on POSIX).
function canonicalName(filename) {
  const parent = fs.realpathSync.native(path.dirname(filename));
  return path.join(parent, path.basename(filename));
}

// POSIX descriptor files can duplicate an open stream even when stat reports
// a different inode (for example macOS devfs). Identify them without opening
// them, including leaf symlink chains and Linux's process-specific fd paths.
function stderrDescriptorAlias(canonical, stderr) {
  if (process.platform === 'win32') return false;
  const seen = new Set();
  const procFd = new RegExp(`^/proc/(?:self|thread-self|${process.pid}(?:/task/\\d+)?)/fd/(\\d+)$`);
  let current = canonical;
  for (let i = 0; i < 40 && !seen.has(current); i++) {
    seen.add(current);
    if (current === '/dev/stderr') return true;
    const match = /^\/dev\/fd\/(\d+)$/.exec(current) ||
      procFd.exec(current);
    if (match) {
      const descriptor = Number(match[1]);
      if (descriptor === 2) return true;
      if (stderr?.isFile() && Number.isSafeInteger(descriptor) && descriptor <= 0x7fffffff) {
        try { return identity(stderr, fs.fstatSync(descriptor, { bigint: true })); }
        catch (error) { if (error.code !== 'EBADF') throw error; }
      }
      return false;
    }
    const named = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!named?.isSymbolicLink()) return false;
    const target = fs.readlinkSync(current);
    // Do not lexically simplify '..' across a symlink in a relative target.
    try {
      current = canonicalName(path.isAbsolute(target) ? target : path.dirname(current) + '/' + target);
    } catch (error) {
      if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) return false;
      throw error;
    }
  }
  return false;
}

function checkOperands(paths, filename, canonical, stats) {
  for (const operand of paths) {
    let actual;
    let current;
    try {
      actual = fs.realpathSync.native(operand);
      current = fs.statSync(operand, { bigint: true });
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      try {
        if (fs.lstatSync(operand).isSymbolicLink()) {
          throw fail(filename, `ambiguous dangling watched symlink ${JSON.stringify(operand)}`);
        }
      } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      }
      try { actual = canonicalName(operand); } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      }
    }
    // A not-yet-created file can have an ambiguous spelling on a
    // case-insensitive volume. Reject this before creating the log.
    const ambiguous = !stats && actual && (process.platform === 'win32' || process.platform === 'darwin') &&
      actual.normalize('NFC').toLowerCase() === canonical.normalize('NFC').toLowerCase();
    if ((actual && samePath(actual, canonical)) || identity(current, stats) || ambiguous) {
      throw fail(filename, `conflicts with watched operand ${JSON.stringify(operand)}`);
    }
  }
}

function openLog(filename, paths, { append, overwrite }) {
  let fd;
  try {
    // NTFS alternate data streams share a base file's metadata; they are
    // not safe independent log destinations. Also reject device namespaces.
    if (process.platform === 'win32' &&
        (filename.slice(path.parse(filename).root.length).includes(':') || /^\\\\[?.]\\/.test(filename))) {
      throw fail(filename, 'alternate data streams and device paths are unsupported');
    }
    const canonical = canonicalName(filename);
    // Check stderr before other destination validation can report an error to
    // the same file. Follow an existing symlink for this check only.
    let stderr;
    try { stderr = fs.fstatSync(2, { bigint: true }); } catch (error) {
      // A closed stderr descriptor cannot alias an existing log.
      if (error.code !== 'EBADF') throw error;
    }
    if (stderrDescriptorAlias(canonical, stderr) ||
        (stderr?.isFile() && identity(stderr, fs.statSync(canonical, { bigint: true, throwIfNoEntry: false })))) {
      throw new StderrCollisionError(`${JSON.stringify(filename)}: log also receives redirected stderr`);
    }
    if (/[\\/]$/.test(filename) && (process.platform === 'win32' || filename.endsWith('/'))) {
      throw fail(filename, 'expected a file path, not a directory');
    }
    if (path.basename(canonical).toLowerCase() === '.fileageignore') {
      throw fail(filename, 'the ignore configuration cannot be used as a log');
    }
    const before = fs.lstatSync(canonical, { bigint: true, throwIfNoEntry: false });
    if (before && (!before.isFile() || before.nlink !== 1n)) {
      throw fail(filename, 'log must be a regular file without symbolic or hard links');
    }
    checkOperands(paths, filename, before ? fs.realpathSync.native(canonical) : canonical, before);
    const { O_CREAT, O_EXCL, O_RDWR, O_WRONLY, O_APPEND, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
    // Never truncate in open: validate the opened identity and all operands
    // before any destructive operation. New files always use exclusive create.
    const flags = (append ? O_RDWR | O_APPEND : O_WRONLY) | O_NOFOLLOW | O_NONBLOCK |
      (before && (append || overwrite) ? 0 : O_CREAT | O_EXCL);
    fd = fs.openSync(canonical, flags, 0o666);
    const stats = fs.fstatSync(fd, { bigint: true });
    // Recheck the opened descriptor before either stream can be mutated.
    // Stderr takes priority if both redirected streams alias the log.
    if (identity(stats, stderr)) {
      throw new StderrCollisionError(`${JSON.stringify(filename)}: log also receives redirected stderr`);
    }
    const actual = fs.realpathSync.native(canonical);
    const named = fs.lstatSync(canonical, { bigint: true });
    if (!stats.isFile() || stats.ino === 0n || stats.nlink !== 1n || !identity(stats, named) ||
        (before && !identity(before, stats))) {
      throw fail(filename, 'log changed while opening');
    }
    if (path.basename(actual).toLowerCase() === '.fileageignore') {
      throw fail(filename, 'the ignore configuration cannot be used as a log');
    }
    checkOperands(paths, filename, actual, stats);
    if (identity(stats, fs.fstatSync(1, { bigint: true }))) {
      throw fail(filename, 'log also receives redirected stdout');
    }
    if (overwrite) fs.ftruncateSync(fd, 0);
    if (append && stats.size > 0n) {
      const byte = Buffer.alloc(1);
      if (fs.readSync(fd, byte, 0, 1, stats.size - 1n) !== 1) {
        throw fail(filename, 'could not read final log byte');
      }
      if (byte[0] !== 10 && fs.writeSync(fd, '\n') !== 1) {
        throw fail(filename, 'could not write log line separator');
      }
    }
    const stream = fs.createWriteStream(null, { fd, autoClose: true, ...(append ? { flags: 'a' } : {}) });
    fd = undefined;
    return {
      stream,
      // The descriptor remains authoritative even if the log is renamed.
      // The canonical name is also reserved for the duration of this watch.
      excludes(name, candidate) {
        return identity(stats, candidate) || (name && samePath(name, actual));
      },
    };
  } catch (error) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (closeError) {
        if (!(error instanceof StderrCollisionError)) throw closeError;
      }
    }
    if (error instanceof LogError) throw error;
    throw fail(filename, error.code === 'EEXIST'
      ? 'already exists; use --append or --overwrite' : error.message);
  }
}

module.exports = { openLog, LogError, StderrCollisionError };
