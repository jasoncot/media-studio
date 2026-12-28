import type {StudioDatabase} from '../../storage/storageTypes';
import {StudioError} from '../../errors';
export function canonicalGroupId(db:StudioDatabase,id:string):string {
  const seen=new Set<string>();
  for(;;) {
    if(seen.has(id)||seen.size>=1000)throw new StudioError(409,'invalid_group_redirect');
    seen.add(id);
    const row=db.connection.prepare('SELECT target_id FROM face_group_redirects WHERE source_id=?').get(id);
    if(!row)return id;
    id=String(row.target_id);
  }
}
