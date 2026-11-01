import { randomUUID } from 'node:crypto';
import { describe,expect,it } from 'vitest';
import { workspaceFixture } from '../../__tests__/fixtures';
import { createReferenceRegistry } from '../referenceRegistry';
describe('explicit studio-local references',()=>{
  it('normalizes stable refs but never merges display names or grants purposes',async()=>{
    const f=await workspaceFixture();const registry=createReferenceRegistry(f.db,Date.now);const key=randomUUID();
    const first=registry.register('profile',{ref:' e\u0301 ',name:'Model'},key);
    expect(first.reference.ref).toBe('é');expect(registry.register('profile',{ref:'é',name:'Model'},key).reference.id).toBe(first.reference.id);
    expect(registry.register('profile',{ref:'other',name:'Model'},randomUUID()).reference.id).not.toBe(first.reference.id);
    expect(registry.register('permission',{ref:'declared'},randomUUID()).reference).not.toHaveProperty('approved');
    expect(()=>registry.register('scene',{ref:'é'},key)).toThrow('import_request_conflict');expect(registry.list('profile',0,100).items).toHaveLength(2);
  });
  it.each(['','x\n','x'.repeat(129)])('rejects invalid reference %j',async ref=>{const f=await workspaceFixture();expect(()=>createReferenceRegistry(f.db,Date.now).register('profile',{ref},randomUUID())).toThrow('invalid_reference');});
});
