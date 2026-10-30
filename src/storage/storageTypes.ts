import type { DatabaseSync } from 'node:sqlite';

export interface StudioDatabase {
  readonly studioId: string;
  readonly connection: DatabaseSync;
  transaction<T>(work: () => T): T;
  close(): Promise<void>;
}
