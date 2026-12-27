import api = require('fileage-cli');

const paths = ['sample.txt', 'missing.txt'] as const;
const ages: api.AgeResult[] = api.getFileAge(paths);
for (const age of ages) {
  if (age.status === 'ok') age.ageMs.toFixed(2);
  else age.error.code.toLowerCase();
}
const signal = new AbortController().signal;
const activity: Promise<api.ActivityResult[]> = api.detectActivity(paths, { durationMs: 50, signal });
const report: Promise<api.WaitReport> = api.waitForQuiet(paths[0], { quietMs: 50, signal });
const events: AsyncIterableIterator<api.WatchEvent> = api.watchFiles(paths, { signal });

// @ts-expect-error Timing options must be numbers.
api.waitForQuiet(paths, { timeoutMs: '5000' });
// @ts-expect-error Only watch, activity and wait accept asynchronous options.
api.getFileAge(paths, { signal });

const directoryEvents: AsyncIterableIterator<api.WatchEvent> = api.watchFiles('.', {
  directories: true, recursive: true, exclude: ['node_modules'], initial: false, signal
});
// @ts-expect-error Exclusions are literal strings.
api.watchFiles('.', { exclude: [42] });
