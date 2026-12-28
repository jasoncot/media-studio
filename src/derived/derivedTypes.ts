import type { ArtifactKind, DerivedCapacity, Purpose } from '../../shared/analysisDtos';
import type { Artifact, ArtifactOwner, ArtifactSpec, ArtifactUse, Permit, PilotAuthorizations, PinnedArtifact } from '../analysis/analysisTypes';
import type { StudioConfig } from '../config';
import type { StudioDatabase } from '../storage/storageTypes';

export interface MediaMeta { mime: 'image/webp' | 'image/png'; bytes: number; width: number; height: number }
export interface DerivedStore {
  reserve(owner: ArtifactOwner, bytes: number): Promise<void>;
  stage(owner: ArtifactOwner, kind: ArtifactKind, source: AsyncIterable<Uint8Array>, expected: ArtifactSpec): Promise<Artifact>;
  publish(owner: ArtifactOwner, uses: ArtifactUse[], commit?: () => undefined): Promise<void>;
  finishImage(owner: ArtifactOwner): Promise<void>;
  withRead<T>(refId: string, permit: Permit, work: (reader: AsyncIterable<Uint8Array>, meta: MediaMeta) => Promise<T>): Promise<T>;
  withInput<T>(artifactId: string, owner: ArtifactOwner, purpose: Purpose, work: (input: PinnedArtifact) => Promise<T>): Promise<T>;
  cleanupOwner(jobId: string): Promise<void>;
  recover(): Promise<void>;
  capacity(): DerivedCapacity;
  close(): Promise<void>;
}
export interface DerivedFiles {
  path(jobId: string, artifactId: string, published: boolean): string;
  write(jobId: string, artifactId: string, source: AsyncIterable<Uint8Array>, expected: ArtifactSpec, signal: AbortSignal): Promise<void>;
  promote(jobId: string, artifactId: string): Promise<void>;
  remove(jobId: string, artifactId: string): Promise<void>;
  read(path: string, signal: AbortSignal): AsyncGenerator<Uint8Array>;
  verify(path: string, expected: ArtifactSpec): Promise<void>;
  exists(path: string): Promise<boolean>;
  scan(): Promise<Array<{ jobId: string | null; id: string; published: boolean }>>;
  freeBytes(): Promise<bigint>;
}
export interface DerivedContext {
  activeInputPins: Set<string>;
  db: StudioDatabase; config: StudioConfig; files: DerivedFiles; authorizations: PilotAuthorizations; now: () => number;
  owner(owner: ArtifactOwner, active: boolean): void;
  stopped(jobId: string, attemptId?: string): void;
  artifact(id: string): Artifact & { state: string; committed: boolean };
  permitForRef(row: Record<string, unknown>): { entryId: string; purpose: Purpose; generation: number; grantId: string };
}
