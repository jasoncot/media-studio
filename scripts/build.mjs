import { cp, lstat, mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import sharp from 'sharp';
import { build } from 'esbuild';

await build({
  entryPoints: { main: 'src/main.ts', 'analysis-runtime': 'src/analysis/runtimeInventory.ts', 'analysis-evaluation': 'src/analysis/evaluationExecution.ts', 'grouping-backfill': 'src/analysis/grouping/groupingBackfill.ts' },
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
sourceHash.update(await readFile('shared/archiveLimits.ts')).update(await readFile('package-lock.json')).update(await readFile('resources/unicode-17.0.0/CaseFolding.txt'));
await writeFile('dist/workers/runtime.json',JSON.stringify({protocol:1,importerVersion:1,sourceSha256:sourceHash.digest('hex'),nativeVersions:sharp.versions}));

const analysisEntries = { probe: 'src/workers/analysisProbe.ts' };
try { if ((await lstat('src/workers/derivativeWorker.ts')).isFile()) analysisEntries.derivative = 'src/workers/derivativeWorker.ts'; } catch (error) { if (error.code !== 'ENOENT') throw error; }
await build({ entryPoints: analysisEntries, outdir: 'dist/analysis-staging', outExtension: { '.js': '.mjs' }, bundle: true, packages: 'external', platform: 'node', format: 'esm', target: 'node24' });
const analysisHash = createHash('sha256').update(JSON.stringify(process.versions));
for (const directory of ['src/analysis', 'src/workers', 'shared', 'python/studio_vision', 'runtime']) {
  for (const name of (await readdir(directory)).filter(name => /\.(ts|py|json|lock)$/.test(name)).sort()) analysisHash.update(directory + '/' + name).update(await readFile(join(directory, name)));
}
analysisHash.update(await readFile('package-lock.json'));
for (const role of Object.keys(analysisEntries).sort()) analysisHash.update(role).update(await readFile(`dist/analysis-staging/${role}.mjs`));
const sourceSha256 = analysisHash.digest('hex'), version = `analysis/${sourceSha256}`;
await mkdir(join('dist/workers', version), { recursive: true, mode: 0o700 });
const programs = {};
for (const role of Object.keys(analysisEntries).sort()) {
  const bytes = await readFile(`dist/analysis-staging/${role}.mjs`), sha256 = createHash('sha256').update(bytes).digest('hex');
  const file = version + '/' + role + '.mjs', destination = join('dist/workers', file);
  try {
    if (createHash('sha256').update(await readFile(destination)).digest('hex') !== sha256) throw new Error('immutable_node_worker_version_conflict');
  } catch (error) { if (error.code !== 'ENOENT') throw error; await writeFile(destination, bytes, { flag: 'wx', mode: 0o600 }); }
  programs[role] = { file, sha256, bytes: bytes.length };
}
await writeFile('dist/workers/analysis-runtime.json.part', JSON.stringify({ schema: 1, protocol: 2, sourceSha256, nodeVersion: process.versions.node, nativeVersions: sharp.versions, programs }));
await rename('dist/workers/analysis-runtime.json.part', 'dist/workers/analysis-runtime.json');
