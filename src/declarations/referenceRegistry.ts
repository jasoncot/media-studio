import { randomUUID } from 'node:crypto';
import type { SQLOutputValue } from 'node:sqlite';
import { StudioError } from '../errors';
import type { StudioDatabase } from '../storage/storageTypes';
import { parseDisplayName } from '../submissions/validation';
import { actionDigest,readAction,recordAction } from '../imports/actionJournal';
import { referenceKind,stableReference } from './referenceValidation';
import type { MediaReference,ReferenceRegistry } from './declarationTypes';
const record=(r:Record<string,SQLOutputValue>):MediaReference=>({id:String(r.id),seq:Number(r.seq),kind:referenceKind(r.kind),ref:String(r.ref),name:r.name===null?null:String(r.name),createdAt:Number(r.created_at)});
export function createReferenceRegistry(db:StudioDatabase,now:()=>number):ReferenceRegistry{
  const c=db.connection;return{
    register(kind,input,key){kind=referenceKind(kind);const ref=stableReference(input.ref);const name=input.name===undefined?null:parseDisplayName(input.name);const digest=actionDigest('reference',{kind,ref,name});
      return db.transaction(()=>{const replay=readAction<MediaReference>(db,key,'reference',digest);if(replay)return{reference:replay,replayed:true};const existing=c.prepare('SELECT * FROM media_references WHERE kind=? AND ref=?').get(kind,ref);let reference:MediaReference;
        if(existing){reference=record(existing);if(reference.name!==name)throw new StudioError(409,'reference_conflict');}else{const id=randomUUID();c.prepare('INSERT INTO media_references(id,kind,ref,name,created_at) VALUES(?,?,?,?,?)').run(id,kind,ref,name,now());reference=record(c.prepare('SELECT * FROM media_references WHERE id=?').get(id)!);}
        recordAction(db,key,'reference',digest,reference);return{reference,replayed:Boolean(existing)};});
    },
    get(kind,ref){const row=c.prepare('SELECT * FROM media_references WHERE kind=? AND ref=?').get(referenceKind(kind),stableReference(ref));return row?record(row):null;},
    list(kind,after,limit){referenceKind(kind);if(!Number.isSafeInteger(after)||after<0||!Number.isInteger(limit)||limit<1||limit>100)throw new StudioError(400,'invalid_page');const rows=c.prepare('SELECT * FROM media_references WHERE kind=? AND seq>? ORDER BY seq LIMIT ?').all(kind,after,limit+1);const items=rows.slice(0,limit).map(record);return{items,nextAfter:rows.length>limit?items.at(-1)!.seq:null};},
  };
}
