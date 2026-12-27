export type Paths = string | readonly string[];

interface SamplingOptions {
  intervalMs?: number;
  signal?: AbortSignal;
}

export interface WatchOptions extends SamplingOptions {
  directories?: boolean;
  recursive?: boolean;
  exclude?: readonly string[];
  initial?: boolean;
}

export interface ActivityOptions extends SamplingOptions {
  durationMs?: number;
}

export interface WaitOptions extends SamplingOptions {
  quietMs?: number;
  timeoutMs?: number;
}

export type FileageErrorCode =
  | 'NOT_FOUND' | 'DANGLING_SYMLINK' | 'PERMISSION_DENIED' | 'SYMLINK_LOOP'
  | 'INVALID_PATH' | 'IS_DIRECTORY' | 'NOT_REGULAR_FILE' | 'IO_ERROR';

export interface FileageError {
  code: FileageErrorCode;
  message: string;
}

export interface FileageAbortError extends Error {
  name: 'AbortError';
  code: 'ABORT_ERR';
  cause?: unknown;
}

export type AgeResult =
  | { path: string; status: 'ok'; modifiedAt: string; ageMs: number }
  | { path: string; status: 'error'; error: FileageError };

export type ChangeType = 'changed' | 'replaced' | 'created' | 'deleted' | 'recreated';

export type ActivityResult = {
  path: string;
  durationMs: number;
  intervalMs: number;
} & (
  | { status: 'active'; firstChange: ChangeType; error: null }
  | { status: 'quiet'; firstChange: null; error: null }
  | { status: 'unknown'; firstChange: null; error: FileageError }
);

export type WatchEventType = ChangeType | 'initial' | 'missing' | 'error' | 'recovered';

export interface WatchEvent {
  path: string;
  event: WatchEventType;
  observedAt: string;
  modifiedAt: string | null;
  sizeBytes: number | null;
  previousSizeBytes: number | null;
  sizeDeltaBytes: number | null;
  eventCount: number;
  error: FileageError | null;
}

export interface WaitResult {
  path: string;
  observedQuietMs: number | null;
  error: FileageError | null;
}

export interface WaitReport {
  status: 'quiet' | 'timeout' | 'error';
  quietMs: number;
  timeoutMs: number;
  intervalMs: number;
  elapsedMs: number;
  results: WaitResult[];
}

/** Read metadata synchronously, preserving input order and duplicates. */
export function getFileAge(paths: Paths): AgeResult[];
/** Observe all paths for one shared window. */
export function detectActivity(paths: Paths, options?: ActivityOptions): Promise<ActivityResult[]>;
/** Starts on first read. Break out of iteration or call return() to release the watch. */
export function watchFiles(paths: Paths, options?: WatchOptions): AsyncIterableIterator<WatchEvent> & {
  return(): Promise<IteratorResult<WatchEvent>>;
};
/** Resolve with quiet, timeout or error after observing all operands together. */
export function waitForQuiet(paths: Paths, options?: WaitOptions): Promise<WaitReport>;
