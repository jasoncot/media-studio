import { cp } from 'node:fs/promises';
import { build } from 'esbuild';

await build({
  entryPoints: { main: 'src/main.ts' },
  outdir: 'dist', outExtension: { '.js': '.mjs' },
  bundle: true, packages: 'external', platform: 'node', format: 'esm', target: 'node24',
});

await build({ entryPoints: { probe: 'src/workers/workerProbe.ts', archive: 'src/workers/archiveWorker.ts' }, outdir: 'dist/workers', outExtension: { '.js': '.mjs' }, bundle: true, packages: 'external', platform: 'node', format: 'esm', target: 'node24' });

await cp('resources', 'dist/resources', {recursive:true});
