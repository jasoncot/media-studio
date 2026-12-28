import { readFile } from 'node:fs/promises';
import { parseStudioConfig, suggestStoredFaces } from '../dist/grouping-backfill.mjs';

const args=process.argv.slice(2);
if(args.length!==3||args[0]!=='--archive-copy'||args[1]!=='--candidate')
  throw new Error('Usage: node scripts/suggest-grouping.mjs --archive-copy --candidate /path/to/candidate.json');
const raw=await readFile(args[2]);
if(raw.length>65536)throw new Error('candidate_file_too_large');
console.log(JSON.stringify(await suggestStoredFaces(parseStudioConfig(process.env),JSON.parse(raw.toString('utf8')))));
