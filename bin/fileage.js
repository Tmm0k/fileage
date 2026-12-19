#!/usr/bin/env node
'use strict';

const { version } = require('../package.json');

const usage = `Usage: fileage [--] <path>
       fileage --help
       fileage --version

Show the age of a file's modification timestamp.
Use -- before a path that starts with a dash.`;

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--help') {
  console.log(usage);
} else if (args.length === 1 && args[0] === '--version') {
  console.log(version);
} else {
  console.error(usage);
  process.exitCode = 1;
}
