// Resumable browser upload over tus core HEAD/PATCH (US-100 §4). Progress always comes from the
// server's Upload-Offset, never from bytes sent, so a lost response can never skip or double a piece.
export const PIECE_BYTES = 4_194_304;
const MAX_FAILURES = 8;
const backoff = (failures: number): number => Math.min(1000 * 2 ** (failures - 1), 30_000);

export interface UploadProgress { committedBytes: number; totalBytes: number }
export type UploadEnd = { kind: 'complete' } | { kind: 'paused' } | { kind: 'gone' } | { kind: 'unauthorized' } | { kind: 'failed'; code: string };
export interface UploadHandle { pause(): void; done: Promise<UploadEnd> }
export interface UploadOptions {
  file: Blob; uploadPath: string; credential: string;
  onProgress(progress: UploadProgress): void;
  /** Test seams. */
  fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void>;
}

async function errorCode(response: Response): Promise<string> {
  try { const data = await response.json() as { error?: unknown }; return typeof data.error === 'string' ? data.error : 'request_failed'; } catch { return 'request_failed'; }
}

export function startUpload(options: UploadOptions): UploadHandle {
  const fetchImpl = options.fetchImpl ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => { window.setTimeout(resolve, ms); }));
  const total = options.file.size, base = { 'Tus-Resumable': '1.0.0', Authorization: `Bearer ${options.credential}` };
  let pauseRequested = false, wakeFromBackoff: () => void = () => undefined;
  const pauseSignal = new Promise<void>(resolve => { wakeFromBackoff = resolve; });
  const readOffset = (response: Response): number | null => {
    const value = response.headers.get('Upload-Offset');
    if (value === null || !/^\d{1,16}$/.test(value)) return null;
    const offset = Number(value); return offset <= total ? offset : null;
  };
  const report = (offset: number): void => options.onProgress({ committedBytes: offset, totalBytes: total });

  // One request. 'retry' means re-read the offset with HEAD after a backoff; an UploadEnd stops the upload.
  async function step(offset: number | null): Promise<{ offset: number } | { retry: string } | UploadEnd> {
    let response: Response;
    try {
      response = offset === null
        ? await fetchImpl(options.uploadPath, { method: 'HEAD', headers: { ...base }, cache: 'no-store' })
        : await fetchImpl(options.uploadPath, { method: 'PATCH', headers: { ...base, 'Content-Type': 'application/offset+octet-stream', 'Upload-Offset': String(offset) }, body: options.file.slice(offset, offset + PIECE_BYTES) });
    } catch { return { retry: 'request_failed' }; }
    if (response.status === 410) return { kind: 'gone' };
    if (response.status === 401 || response.status === 403) return { kind: 'unauthorized' };
    if (response.status === 409 || response.status >= 500) return { retry: await errorCode(response) };
    if (!response.ok) return { kind: 'failed', code: await errorCode(response) };
    if (offset === null) {
      const length = response.headers.get('Upload-Length');
      if (length !== null && Number(length) !== total) return { kind: 'failed', code: 'upload_length_mismatch' };
    }
    const next = readOffset(response);
    return next === null || (offset !== null && next <= offset) ? { retry: 'invalid_upload_offset' } : { offset: next };
  }

  async function run(): Promise<UploadEnd> {
    let offset: number | null = null, failures = 0;
    for (;;) {
      if (pauseRequested) return { kind: 'paused' };
      const result = await step(offset);
      if ('kind' in result) return result;
      if ('offset' in result) {
        if (offset !== null) failures = 0;
        offset = result.offset; report(offset);
        if (offset === total) return { kind: 'complete' };
        continue;
      }
      offset = null; failures += 1;
      if (failures >= MAX_FAILURES) return { kind: 'failed', code: result.retry };
      await Promise.race([sleep(backoff(failures)), pauseSignal]);
    }
  }

  return { pause() { pauseRequested = true; wakeFromBackoff(); }, done: run() };
}
