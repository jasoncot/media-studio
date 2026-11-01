import { describe,expect,it } from 'vitest';
import { coordinatorFixture } from '../../imports/__tests__/coordinatorFixtures';
import { createImportReports } from '../importReports';
describe('operator report projection',()=>{
  it('pages entries without exposing filesystem or candidate paths',async()=>{
    const f=await coordinatorFixture();f.coordinator.wake();await f.wait(['completed_with_issues']);const reports=createImportReports(f.db);const page=reports.entries(f.job.id,0,1);expect(page.items[0].ordinal).toBe(1);expect(page.nextAfter).toBe(1);expect(reports.entries(f.job.id,1,1).items[0].ordinal).toBe(2);expect(JSON.stringify(page)).not.toContain(f.directory);expect(page.items[0]).not.toHaveProperty('candidateId');
  });
  it('reportsDistinguishIncompleteAndEmptyImports',async()=>{
    const empty=await coordinatorFixture([{name:'notes.txt',bytes:Buffer.from('notes')}]);empty.coordinator.wake();await empty.wait(['completed_with_issues']);expect(createImportReports(empty.db).summary(empty.job.id)).toMatchObject({inventoryComplete:true,counts:{importedImages:0}});
    const partial=await coordinatorFixture();const original=partial.archives.inventory.bind(partial.archives);partial.archives.inventory=async(...args)=>({...await original(...args),inventoryComplete:false,fatalReason:'worker_interrupted'});partial.coordinator.wake();await partial.wait(['interrupted']);expect(createImportReports(partial.db).summary(partial.job.id)).toMatchObject({inventoryComplete:false,counts:{importedImages:0}});
  });
});
