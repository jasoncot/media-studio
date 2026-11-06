import { describe, expect, it } from 'vitest';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { workspaceFixture, testSecret } from '../../__tests__/fixtures';
import { startStudioService } from '../../service';

describe('complete studio media service composition', () => {
  it('serves a public empty UI shell and authenticated explicit unavailable capabilities without a staged runtime', async () => {
    const f=await workspaceFixture();await f.db.close();await mkdir(f.config.reviewUiDirectory);await writeFile(join(f.config.reviewUiDirectory,'index.html'),'<!doctype html><html><body><div id="root"></div></body></html>');
    const service=await startStudioService(f.config);
    try {
      const shell=await fetch(new URL('/review/',service.address));expect(shell.status).toBe(200);expect(shell.headers.get('content-security-policy')).toContain("script-src 'self'");expect(await shell.text()).not.toContain(testSecret);
      expect((await fetch(new URL('/api/v1/analysis/capacity',service.address))).status).toBe(401);
      const capacity=await fetch(new URL('/api/v1/analysis/capacity',service.address),{headers:{Authorization:`Bearer ${testSecret}`}});expect(capacity.status).toBe(200);
      const body=await capacity.json() as {workers:{stages:Record<string,{available:boolean;reasonCode:string|null}>}};
      expect(Object.values(body.workers.stages).every(stage=>!stage.available && typeof stage.reasonCode === 'string')).toBe(true);
    } finally { await service.close(); }
    const reopened=await f.reopen();expect(reopened.connection.prepare("SELECT COUNT(*) AS n FROM analysis_worker_runs WHERE state!='stopped'").get()?.n).toBe(0);
  });
});
