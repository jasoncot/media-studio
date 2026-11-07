import { runEvaluationFromFiles } from '../dist/analysis-evaluation.mjs';
const args=process.argv.slice(2);
if(args.length!==4||args[0]!=='--manifest'||args[2]!=='--output')throw new Error('usage: evaluate-detection --manifest <private-json> --output <new-private-json>');
try{const result=await runEvaluationFromFiles(args[1],args[3]);console.log(JSON.stringify({event:'evaluation_finished',...result}));}
catch(error){console.error(JSON.stringify({error:typeof error?.code==='string'&&/^[a-z_]{1,80}$/.test(error.code)?error.code:'evaluation_failed'}));process.exitCode=1;}
