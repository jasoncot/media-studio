import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';

// Match the deployment's temporary storage, with synthetic metadata only.
const directory = await mkdtemp(join(tmpdir(), 'studio-review-collection-'));
try {
  const program = join(directory, 'check.mjs'), database = join(directory, 'fixture.sqlite');
  await build({entryPoints:['scripts/fixtures/reviewCollectionScale.ts'],bundle:true,platform:'node',format:'esm',target:'node24',outfile:program});
  execFileSync(process.execPath, [program,database,'create'], {stdio:'inherit'});
  execFileSync('docker', ['run','--rm','--network','none','--read-only','--memory','512m','--cpus','1',
    '--tmpfs','/var/tmp:size=16m,mode=1777','--tmpfs','/tmp:size=64m,mode=1777',
    '--mount',`type=bind,src=${directory},dst=/fixture,readonly`,
    '--entrypoint','/opt/node/bin/node',process.env.STUDIO_MEDIA_TEST_IMAGE ?? 'studio-media:local',
    '/fixture/check.mjs','/fixture/fixture.sqlite'], {stdio:'inherit'});
} finally {
  await rm(directory, {recursive:true,force:true});
}
