import {DatabaseSync} from 'node:sqlite';
import {applyStudioMigrations} from '../../src/storage/migrations';
import {reviewQueue} from '../../src/analysis/reviewQueue';
const c=new DatabaseSync(process.argv[2],{readOnly:process.argv[3]!=='create'});
if(process.argv[3]==='create'){
applyStudioMigrations(c); c.exec('PRAGMA foreign_keys=OFF; BEGIN');
c.exec(`INSERT INTO submissions(id,project_id,photographer_id,name,declared_bytes,source_kind,created_at) VALUES('submission','project','photographer','Synthetic scale archive',1,'studio_contribution',1);
INSERT INTO import_jobs(id,upload_id,submission_id,settings_json,settings_hash,importer_id,state,created_at,updated_at,counts_json) VALUES('import','upload','submission','{}','','','completed',1,1,'{}');
INSERT INTO media_blobs VALUES('sha',1,'image','{}','live',NULL,NULL);
INSERT INTO pilot_grants VALUES('grant','submission','Synthetic scale test','synthetic',NULL,1,1,'studio');
INSERT INTO analysis_jobs(id,kind,submission_id,request_json,selection_json,settings_json,fingerprint,state,counts_json,created_at,updated_at) VALUES('analysis','analysis','submission','{}','[]','{}','','completed','{}',1,1);`);
const prefix="WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<20000) ";
for(const query of [
"INSERT INTO import_entries(id,job_id,ordinal,data_json) SELECT printf('entry-%036d',i),'import',i,json_object('displayPath',printf('%0500d.jpg',i)) FROM n",
"INSERT INTO media_refs SELECT printf('media-%036d',i),id,'import','sha','image','{}',1 FROM import_entries e JOIN n ON e.ordinal=i",
"INSERT INTO pilot_purposes SELECT id,'crop_review','grant',1,'active' FROM import_entries e JOIN n ON e.ordinal=i",
"INSERT INTO prepared_images SELECT printf('prepared-%036d',i),id,'{}',1 FROM import_entries e JOIN n ON e.ordinal=i",
"INSERT INTO prepared_uses SELECT printf('prepared-%036d',i),id,'crop_review',1,'grant',1 FROM import_entries e JOIN n ON e.ordinal=i",
"INSERT INTO analysis_machine_runs SELECT printf('run-%036d',i),id,printf('prepared-%036d',i),'',json_object('id',printf('run-%036d',i),'faceRegions',json('[{\"id\":\"face\"}]'),'completeness','proposed','reasonCodes',json('[]')),1 FROM import_entries e JOIN n ON e.ordinal=i",
"INSERT INTO machine_run_uses SELECT printf('run-%036d',i),'crop_review',1,'grant' FROM n",
"INSERT INTO analysis_work_items SELECT printf('work-%036d',i),'analysis',id,i,json_array(json_object('purpose','crop_review','grantId','grant','generation',1)),'complete',json_object('completeness','proposed'),NULL FROM import_entries e JOIN n ON e.ordinal=i",
"INSERT INTO derived_artifacts SELECT printf('preview-%036d',i),'analysis','attempt',id,'preview','published',1,1,'{}',1 FROM import_entries e JOIN n ON e.ordinal=i",
"INSERT INTO derived_refs SELECT printf('ref-%036d',i),printf('preview-%036d',i),id,'crop_review',1,'grant',printf('prepared-%036d',i),NULL,NULL FROM import_entries e JOIN n ON e.ordinal=i"
])c.exec(prefix+query);
c.exec('COMMIT');console.log('Synthetic 20,000-image fixture created');
}else{
const began=performance.now();const page=reviewQueue({connection:c} as never,{queue:'ready'},'crop_review',Date.now(),["m.kind='image'"],[],0,100);
if(page.progress.total!==20000||page.matching!==20000||page.matches.length!==101||page.matches[0].seq!==1||page.matches[100].seq!==101)throw new Error('incorrect collection page');
const next=reviewQueue({connection:c} as never,{queue:'ready'},'crop_review',Date.now(),["m.kind='image'"],[],100,100);
if(next.matches[0].seq!==101||next.matches[100].seq!==201||next.matching!==20000)throw new Error('incorrect next collection page');
console.log(JSON.stringify({progress:page.progress,matching:page.matching,page:page.matches.length,ms:performance.now()-began,rss:process.memoryUsage().rss}));
}c.close();
