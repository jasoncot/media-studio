import {spawnSync} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {expect,it} from 'vitest';
import {studioId,temporaryDirectory,testSecret} from './fixtures';

it('carries the Compose image-worker limit into the managed service environment',async()=>{
  const directory=await temporaryDirectory(),output=join(directory,'service.env');
  const entrypoint=await readFile('docker/systemd-entrypoint.sh','utf8');
  const writer=/node -e '([\s\S]+?)'\n/.exec(entrypoint)?.[1];
  if(!writer)throw new Error('docker_environment_writer_missing');
  const result=spawnSync(process.execPath,['-e',writer],{encoding:'utf8',env:{
    STUDIO_MEDIA_ENV_FILE:output,STUDIO_MEDIA_STUDIO_ID:studioId,STUDIO_MEDIA_ADMIN_SECRET:testSecret,
    STUDIO_MEDIA_ANALYSIS_CONCURRENCY:'4',STUDIO_MEDIA_DATA_DIRECTORY:directory,
    STUDIO_MEDIA_UNAPPROVED_TEST_SECRET:'must-not-reach-managed-service',
  }});
  expect(result.status,result.stderr).toBe(0);
  const environment=await readFile(output,'utf8');
  expect(environment).toContain('STUDIO_MEDIA_ANALYSIS_CONCURRENCY="4"\n');
  expect(environment).not.toContain('must-not-reach-managed-service');
});
