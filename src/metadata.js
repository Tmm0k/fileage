'use strict';

const { statSync, lstatSync } = require('node:fs');

function describeError(error, path) {
  switch (error.code) {
    case 'ENOENT':
      try {
        if (lstatSync(path).isSymbolicLink()) {
          return { code: 'DANGLING_SYMLINK', message: 'symlink target not found' };
        }
      } catch {
        // The path itself may be missing or inaccessible on the second lookup.
      }
      return { code: 'NOT_FOUND', message: 'file not found' };
    case 'EACCES':
    case 'EPERM':
      return { code: 'PERMISSION_DENIED', message: 'permission denied' };
    case 'ELOOP':
      return { code: 'SYMLINK_LOOP', message: 'too many symbolic links' };
    case 'ENOTDIR':
    case 'ENAMETOOLONG':
    case 'EINVAL':
      return { code: 'INVALID_PATH', message: 'invalid path' };
    default:
      return { code: 'IO_ERROR', message: error.message };
  }
}

function readMetadata(path, options) {
  let stats;
  try {
    stats = statSync(path, options);
  } catch (error) {
    return { error: describeError(error, path) };
  }
  if (!stats.isFile()) {
    const error = stats.isDirectory()
      ? { code: 'IS_DIRECTORY', message: 'is a directory' }
      : { code: 'NOT_REGULAR_FILE', message: 'not a regular file' };
    return { error };
  }
  return { stats };
}

module.exports = readMetadata;
module.exports.describeError = describeError;
