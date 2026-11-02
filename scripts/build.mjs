import { cp, readFile, readdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import sharp from 'sharp';
import { build } from 'esbuild';

await build({
  entryPoints: { main: 'src/main.ts', 'analysis-runtime': 'src/analysis/runtimeInventory.ts' },
  outdir: 'dist', outExtension: { '.js': '.mjs' },
  bundle: true, packages: 'external', platform: 'node', format: 'esm', target: 'node24',
  loader: { '.txt': 'text' },
});

await build({ entryPoints: { probe: 'src/workers/workerProbe.ts', archive: 'src/workers/archiveWorker.ts', image: 'src/workers/imageWorker.ts' }, outdir: 'dist/workers', outExtension: { '.js': '.mjs' }, bundle: true, packages: 'external', platform: 'node', format: 'esm', target: 'node24' });

await cp('resources', 'dist/resources', {recursive:true});

const sourceHash=createHash('sha256');
for(const directory of ['src/imports','src/originals','src/declarations','src/workers']) {
  let names=[];try{names=await readdir(directory);}catch(error){if(error.code!=='ENOENT')throw error;}
  for(const name of names.filter(name=>name.endsWith('.ts')).sort())sourceHash.update(directory+'/'+name).update(await readFile(join(directory,name)));
}
sourceHash.update(await readFile('package-lock.json')).update(await readFile('resources/unicode-17.0.0/CaseFolding.txt'));
await writeFile('dist/workers/runtime.json',JSON.stringify({protocol:1,importerVersion:1,sourceSha256:sourceHash.digest('hex'),nativeVersions:sharp.versions}));
