import { useCallback, useEffect, useRef, useState } from 'react';
import Problem from '../Problem';
import type { BatchSummary } from '../../../shared/batchDtos';
import { formatBytes } from '../format';
import { describeError, describeReason } from '../messages';
import type { Message } from '../messages';
import { ReviewApiError } from '../request';
import { routeHash } from '../route';
import type { StudioApi } from '../studioApi';
import { startUpload } from '../upload/tusUpload';
import type { UploadHandle, UploadProgress } from '../upload/tusUpload';
import { useSession } from '../useSession';
import type { Stage } from './nextAction';
import { useStepKey } from './stepKeys';
import type { BatchPick } from './WhoStep';

// The File picked for each batch in this page session. A reload loses it, so resuming then asks for
// the ZIP again and compares it with what is kept here (US-100 §4).
const sessionFiles = new Map<string, File>();
const sizeSentence = (actual: number, expected: number): string => `This file is ${actual.toLocaleString('en-US')} bytes but the batch expects ${expected.toLocaleString('en-US')} bytes.`;
const isAuthFailure = (error: unknown): boolean => error instanceof ReviewApiError && (error.status === 401 || error.status === 403);

export type UploadPhase = 'idle' | 'registering' | 'allocating' | 'uploading' | 'pausing' | 'paused' | 'complete';
export interface UploadFlow {
  phase: UploadPhase; progress: UploadProgress | null; error: Message | null; activeBatch: { id: string; name: string } | null;
  start: (pick: BatchPick) => void; resume: (batch: BatchSummary, file: File) => void; pause: () => void; cancel: (submissionId: string) => void;
}

// Register → allocate → send, with one Idempotency-Key per step reused until that step succeeds.
export function useUploadFlow({ api, onRegistered, onChanged, onUnauthorized }: { api: StudioApi; onRegistered: (id: string) => void; onChanged: () => void; onUnauthorized: () => void }): UploadFlow {
  const session = useSession();
  const [phase, setPhase] = useState<UploadPhase>('idle'); const [progress, setProgress] = useState<UploadProgress | null>(null);
  const [error, setError] = useState<Message | null>(null); const [activeBatch, setActiveBatch] = useState<{ id: string; name: string } | null>(null);
  const registration = useStepKey('register'), allocation = useStepKey('allocate');
  const busy = useRef(false), handle = useRef<UploadHandle | null>(null);
  const callbacks = useRef({ onRegistered, onChanged, onUnauthorized }); callbacks.current = { onRegistered, onChanged, onUnauthorized };
  // Leaving the page pauses after the current piece; nothing keeps sending in the background.
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      handle.current?.pause();
    };
  }, []);
  const fail = useCallback((value: unknown): void => { if (isAuthFailure(value)) callbacks.current.onUnauthorized(); else setError(describeError(value)); }, []);

  const nameActiveUpload = useCallback(async (id: string): Promise<void> => {
    try {
      const page = await api.batches();
      const other = page.items.find(item => item.submissionId !== id && ['allocating', 'uploading', 'verifying'].includes(item.upload?.state ?? ''));
      setActiveBatch(other ? { id: other.submissionId, name: other.name } : null);
      setError(other ? { text: `Another batch is still uploading: ${other.name}.`, action: describeReason('studio_upload_active').action } : describeReason('studio_upload_active'));
    } catch { setError(describeReason('studio_upload_active')); }
  }, [api]);

  const send = useCallback(async (id: string, file: File): Promise<void> => {
    setPhase('allocating'); setActiveBatch(null);
    let uploadPath: string;
    try { uploadPath = (await api.allocateUpload(id, allocation.key)).upload.uploadPath; allocation.renew(); }
    catch (value) {
      if (!mounted.current) return;
      busy.current = false; setPhase('idle');
      if (value instanceof ReviewApiError && value.code === 'studio_upload_active') await nameActiveUpload(id); else fail(value);
      callbacks.current.onChanged(); return;
    }
    if (!mounted.current) return;
    const credential = session.credential;
    if (!credential) { busy.current = false; setPhase('idle'); callbacks.current.onUnauthorized(); return; }
    setPhase('uploading');
    const current = startUpload({ file, uploadPath, credential, onProgress: setProgress });
    handle.current = current;
    const end = await current.done;
    if (!mounted.current) return;
    if (handle.current === current) handle.current = null;
    busy.current = false;
    if (end.kind === 'unauthorized') { setPhase('idle'); callbacks.current.onUnauthorized(); return; }
    if (end.kind === 'complete') setPhase('complete');
    else if (end.kind === 'paused') setPhase('paused');
    else { setPhase('idle'); setError(describeReason(end.kind === 'gone' ? 'upload_gone' : end.code)); }
    callbacks.current.onChanged();
  }, [api, allocation, fail, nameActiveUpload, session.credential]);

  const start = useCallback((pick: BatchPick): void => {
    if (busy.current) return; busy.current = true; setError(null); setActiveBatch(null); setPhase('registering');
    void (async () => {
      let id: string;
      try { id = (await api.createSubmission({ projectId: pick.projectId, photographerId: pick.photographerId, name: pick.name, declaredBytes: pick.file.size }, registration.key)).submission.id; registration.renew(); }
      catch (value) { if (!mounted.current) return; busy.current = false; setPhase('idle'); fail(value); return; }
      if (!mounted.current) return;
      sessionFiles.set(id, pick.file); callbacks.current.onRegistered(id);
      await send(id, pick.file);
    })();
  }, [api, registration, fail, send]);

  const resume = useCallback((batch: BatchSummary, file: File): void => {
    setError(null);
    if (file.size !== batch.declaredBytes) { setError({ text: sizeSentence(file.size, batch.declaredBytes), action: 'Choose the original ZIP for this batch' }); return; }
    const earlier = sessionFiles.get(batch.submissionId);
    if (earlier && earlier !== file && (earlier.name !== file.name || earlier.lastModified !== file.lastModified)
      && !window.confirm(`This isn't the file picked earlier for this batch (${earlier.name}). Use ${file.name} anyway?`)) return;
    if (busy.current) return; busy.current = true;
    sessionFiles.set(batch.submissionId, file);
    void send(batch.submissionId, file);
  }, [send]);

  const pause = useCallback((): void => { if (handle.current) { handle.current.pause(); setPhase('pausing'); } }, []);
  const cancel = useCallback((submissionId: string): void => {
    if (!window.confirm('Cancel this upload and delete what was sent?')) return;
    const running = handle.current;
    void (async () => {
      // The piece in flight holds the upload on the server; a DELETE sent before it lands is refused as upload_busy.
      if (running) { running.pause(); await running.done; }
      try { await api.cancelUpload(submissionId); sessionFiles.delete(submissionId); setError(null); setPhase('idle'); setProgress(null); } catch (value) { fail(value); }
      callbacks.current.onChanged();
    })();
  }, [api, fail]);

  return { phase, progress, error, activeBatch, start, resume, pause, cancel };
}

const PHASE_TEXT: Partial<Record<UploadPhase, string>> = { registering: 'Registering the batch…', allocating: 'Preparing the upload…', pausing: 'Pausing after this piece…', paused: 'Paused' };

// Step 2: send the ZIP; progress is what the server has committed, never what was sent.
export default function UploadStep({ flow, batch, stage }: { flow: UploadFlow; batch: BatchSummary | null; stage: Stage }): React.JSX.Element {
  const active = flow.phase === 'uploading' || flow.phase === 'pausing' || flow.phase === 'allocating' || flow.phase === 'registering';
  const committed = flow.progress ?? (batch?.upload ? { committedBytes: batch.upload.committedBytes, totalBytes: batch.declaredBytes } : null);
  const kept = batch ? sessionFiles.get(batch.submissionId) : undefined;
  const failure = batch?.import?.reasonCode ?? batch?.upload?.failureCode ?? (batch?.upload?.state === 'expired' || batch?.upload?.state === 'cancelled' ? 'upload_gone' : null);
  return <div className="step-body">
    {PHASE_TEXT[flow.phase] && <p role="status">{PHASE_TEXT[flow.phase]}</p>}
    {committed && (active || flow.phase === 'paused' || stage === 'upload') && <div className="upload-progress">
      <progress value={committed.committedBytes} max={committed.totalBytes || 1} />
      <span>{formatBytes(committed.committedBytes)} of {formatBytes(committed.totalBytes)} received by the studio</span>
    </div>}
    {flow.error && <Problem message={flow.error}>{flow.activeBatch && <a href={routeHash({ page: 'batch', submissionId: flow.activeBatch.id })}>Open {flow.activeBatch.name}</a>}</Problem>}
    {batch && (flow.phase === 'uploading' || flow.phase === 'pausing') && <div className="actions"><button disabled={flow.phase === 'pausing'} onClick={flow.pause}>Pause</button><button onClick={() => flow.cancel(batch.submissionId)}>Cancel</button></div>}
    {batch && !active && stage === 'upload' && <div className="actions">
      {kept && <button className="primary" onClick={() => flow.resume(batch, kept)}>Resume upload</button>}
      <label>Choose the same ZIP to continue<input type="file" accept=".zip,application/zip" onChange={event => { const file = event.target.files?.[0]; if (file) flow.resume(batch, file); }} /></label>
      <button onClick={() => flow.cancel(batch.submissionId)}>Cancel</button>
    </div>}
    {!active && stage === 'verifying' && <div className="import-phase" role="status">
      <strong>Verifying upload</strong>
      <span>Studio calculates a checksum for the uploaded ZIP so it can detect changes before import. It checks individual images during import.</span>
    </div>}
    {!active && stage === 'upload_failed' && <p>{describeReason(failure).text}. <a className="button-link" href={routeHash({ page: 'batch', submissionId: null })}>Start a new batch with this ZIP</a></p>}
  </div>;
}
