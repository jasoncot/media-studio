import {open} from 'node:fs/promises';
import {constants} from 'node:fs';
import {parseStudioConfig,recordStoredEvaluation} from '../dist/grouping-backfill.mjs';
const args=process.argv.slice(2);
if(args.length!==3||args[0]!=='--archive-copy'||args[1]!=='--manifest')
  throw new Error('Usage: node scripts/evaluate-grouping.mjs --archive-copy --manifest /path/to/validation.json');
const file=await open(args[2],constants.O_RDONLY|constants.O_NOFOLLOW);
let input;
try {const stat=await file.stat();if(!stat.isFile()||stat.size>16777216)throw new Error('invalid_evaluation_manifest');input=JSON.parse(await file.readFile('utf8'));}
finally{await file.close();}
const result=await recordStoredEvaluation(parseStudioConfig(process.env),input);
console.log(JSON.stringify({id:result.id,revision:result.revision,active:result.active,report:result.report}));
