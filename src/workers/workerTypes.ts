import type { WorkerKind, WorkerRun } from '../imports/importTypes';

export interface WorkerIdentity { protocol: 1; jobId: string | null; attemptId: string | null; runId: string }
export type ControlType = 'hello' | 'init' | 'inventory' | 'peek' | 'read' | 'finish' | 'entry' | 'inventory_end' | 'prefix' | 'entry_begin' | 'entry_end' | 'entry_error' | 'decode_result' | 'failure';
export interface WorkerControl extends WorkerIdentity { type: ControlType; payload?: unknown }
export type WorkerCommand = WorkerControl;
export type WorkerMessage = WorkerControl | { type: 'data'; data: Buffer };
export interface WorkerInput { kind: WorkerKind; inputPath: string | null; importerId: string; remainingMs: number }
export interface WorkerCapabilities { available: boolean; reasonCode: string | null; importerId: string }
export interface WorkerExit { code: number | null; signal: NodeJS.Signals | null; reasonCode: string | null; confirmedStopped: boolean; diagnostic?:unknown }
export interface WorkerRecovery { stoppedRunIds: string[]; blockedRunIds: string[] }
export interface WorkerSession {
  readonly clientPid: number;
  messages: AsyncIterable<WorkerMessage>;
  send(command: WorkerCommand): Promise<void>;
  exited: Promise<WorkerExit>;
  stop(): Promise<WorkerExit>;
}
export interface WorkerRunner {
  capabilities(): Promise<WorkerCapabilities>;
  start(run: WorkerRun, input: WorkerInput): Promise<WorkerSession>;
  stop(run: WorkerRun): Promise<WorkerExit>;
  recover(runs: readonly WorkerRun[]): Promise<WorkerRecovery>;
}
