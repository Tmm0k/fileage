import { getFileAge, detectActivity, waitForQuiet, watchFiles } from 'fileage-cli';
import type { FileageErrorCode, WatchEvent, WaitReport } from 'fileage-cli';

const age = getFileAge('sample.txt')[0];
if (age.status === 'ok') age.modifiedAt.toUpperCase();
const results = await detectActivity(['sample.txt'], { durationMs: 100, intervalMs: 50 });
for (const result of results) {
  if (result.status === 'unknown') {
    const code: FileageErrorCode = result.error.code;
  } else if (result.status === 'active') {
    result.firstChange.toUpperCase();
  }
}
const report: WaitReport = await waitForQuiet('sample.txt', { quietMs: 50 });
const events = watchFiles('sample.txt');
for await (const event of events) {
  const observed: WatchEvent = event;
  break;
}
await events.return();

// @ts-expect-error Watch has no duration setting.
watchFiles('sample.txt', { durationMs: 500 });
// @ts-expect-error An unsuccessful query has no age.
if (age.status === 'error') age.ageMs.toFixed();

const directoryEvents = watchFiles('.', {
  directories: true, recursive: true, exclude: ['.git'], initial: false
});
await directoryEvents.return();
// @ts-expect-error Recursive must be boolean.
watchFiles('.', { recursive: 'yes' });
