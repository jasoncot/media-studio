import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

export const CASE_FOLD_SHA256='ff8d8fefbf123574205085d6714c36149eb946d717a0c585c27f0f4ef58c4183';
export interface CaseFolder { unicodeVersion: '17.0.0'; fold(value: string): string }
export async function loadCaseFold17(path: string): Promise<CaseFolder> {
  const bytes=await readFile(path);
  return parseCaseFold17(bytes);
}
export function parseCaseFold17(bytes: Buffer): CaseFolder {
  if (process.versions.unicode!=='17.0' || createHash('sha256').update(bytes).digest('hex')!==CASE_FOLD_SHA256) throw new Error('unicode_case_fold_mismatch');
  const mappings=new Map<number,string>();
  for (const line of bytes.toString('utf8').split('\n')) {
    const parts=line.split('#')[0].split(';').map(part => part.trim());
    if (parts[1]==='C' || parts[1]==='F') mappings.set(parseInt(parts[0],16),String.fromCodePoint(...parts[2].split(' ').map(hex => parseInt(hex,16))));
  }
  return { unicodeVersion:'17.0.0',fold:value => [...value].map(char => mappings.get(char.codePointAt(0)!) ?? char).join('') };
}
