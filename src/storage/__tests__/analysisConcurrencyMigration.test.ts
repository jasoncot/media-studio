import {expect,it} from 'vitest';
import {DatabaseSync} from '../sqliteRuntime';
import {applyStudioMigrations,studioMigrations} from '../migrations';

it('adopts a legacy active attempt and retains worker accounting before recovery invalidates its lease',()=>{
  const c=new DatabaseSync(':memory:');
  try{
    applyStudioMigrations(c,studioMigrations.filter(step=>step.version<=26));
    c.exec(`
      INSERT INTO photographers VALUES('ph','Synthetic',0);
      INSERT INTO projects VALUES('pr','Synthetic',0);
      INSERT INTO submissions(id,project_id,photographer_id,name,declared_bytes,source_kind,created_at)
        VALUES('s','pr','ph','Synthetic',1,'studio_contribution',0);
      INSERT INTO studio_uploads(id,submission_id,state,declared_bytes,committed_bytes,created_at,expires_at)
        VALUES('u','s','bytes_verified',1,1,0,1);
      INSERT INTO import_jobs(id,upload_id,submission_id,settings_json,settings_hash,importer_id,state,created_at,updated_at,counts_json)
        VALUES('j','u','s','{}','hash','v1','completed',0,0,'{}');
      INSERT INTO import_entries VALUES('e','j',1,'{}');
      INSERT INTO analysis_jobs(id,kind,submission_id,request_json,selection_json,settings_json,fingerprint,state,active_attempt_id,counts_json,elapsed_ms,created_at,updated_at)
        VALUES('a','analysis','s','{}','[]','{}','fp','processing','t','{}',1234,0,0);
      INSERT INTO analysis_work_items VALUES('w','a','e',1,'[]','prepared','{"preparedId":"kept"}',NULL);
      INSERT INTO analysis_attempts VALUES('t','a','w','e',1,'fp','[]',120000,3598766,42);
      INSERT INTO analysis_worker_runs(id,job_id,attempt_id,entry_id,studio_id,kind,unit_name,state,started_at)
        VALUES('r','a','t','e','studio','vision','synthetic.service','running',43);
    `);
    applyStudioMigrations(c);
    expect(c.prepare('SELECT * FROM analysis_active_attempts').all()).toEqual([{attempt_id:'t',job_id:'a',work_item_id:'w',entry_id:'e',created_at:42}]);
    expect(c.prepare('SELECT allocated_ms,state,started_at FROM analysis_worker_runs').get()).toEqual({allocated_ms:null,state:'running',started_at:43});
    expect(c.prepare('SELECT elapsed_ms FROM analysis_jobs').get()?.elapsed_ms).toBe(1234);
    expect(c.prepare('SELECT checkpoint_json FROM analysis_work_items').get()?.checkpoint_json).toBe('{"preparedId":"kept"}');
    c.exec("UPDATE analysis_jobs SET state='interrupted' WHERE id='a'");
    expect(c.prepare('SELECT * FROM analysis_active_attempts').all()).toEqual([]);
    expect(c.prepare('SELECT active_attempt_id FROM analysis_jobs').get()?.active_attempt_id).toBeNull();
    expect(c.prepare('SELECT state FROM analysis_worker_runs').get()?.state).toBe('running');
    expect(c.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  }finally{c.close();}
});
