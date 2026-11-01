import { createHash } from 'node:crypto';
import { StudioError } from '../errors';
import type { StudioDatabase } from '../storage/storageTypes';
import { requireUuid } from '../submissions/validation';
export function actionDigest(operation:string,value:unknown):string{return createHash('sha256').update(operation+'\0'+JSON.stringify(value)).digest('hex');}
export function readAction<T>(db:StudioDatabase,key:string,operation:string,digest:string):T|undefined{
  requireUuid(key,'invalid_idempotency_key');const row=db.connection.prepare('SELECT * FROM import_requests WHERE key=?').get(key);if(!row)return undefined;
  if(row.operation!==operation||row.digest!==digest)throw new StudioError(409,'import_request_conflict');if(row.result_json===null)throw new Error('action_result_missing');return JSON.parse(String(row.result_json)) as T;
}
export function recordAction(db:StudioDatabase,key:string,operation:string,digest:string,result:unknown,jobId:string|null=null):void{db.connection.prepare('INSERT INTO import_requests(key,operation,digest,job_id,result_json) VALUES(?,?,?,?,?)').run(key,operation,digest,jobId,JSON.stringify(result));}
