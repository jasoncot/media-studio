import { createRequire } from 'node:module';
import type * as Sqlite from 'node:sqlite';

export const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof Sqlite;
