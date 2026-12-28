import { parseStudioConfig } from '../dist/grouping-backfill.mjs';
import { backfillRecognition } from '../dist/grouping-backfill.mjs';

const args=process.argv.slice(2);
if(args.length!==3 || args[0]!=='--archive-copy' || args[1]!=='--limit' || !/^\d+$/.test(args[2]))
  throw new Error('Usage: node scripts/backfill-recognition.mjs --archive-copy --limit 100 (set STUDIO_MEDIA_DATA_DIRECTORY to the recovered archive copy)');
const controller=new AbortController();
process.once('SIGINT',()=>controller.abort());
process.once('SIGTERM',()=>controller.abort());
console.log(JSON.stringify(await backfillRecognition(parseStudioConfig(process.env),Number(args[2]),controller.signal,
  counts=>console.log(JSON.stringify({event:'recognition_progress',...counts})))));
