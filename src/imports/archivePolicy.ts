import { MAX_ARCHIVE_ENTRIES } from '../../shared/archiveLimits';
import { StudioError } from '../errors';
import type { EntryHeader, ImportEntry, ImportSettings } from './importTypes';
import type { CaseFolder } from './unicodeCaseFold';

export interface InventoryDecision { entries: Array<{ header:EntryHeader; displayPath:string; key:string; kind:ImportEntry['kind']; reasonCode:string|null }>; candidateReservationBytes:number; complete:boolean; fatalReason:string|null }
export interface ArchivePolicy {
  path(value:string,directory:boolean): { displayPath:string; key:string };
  inventory(headers:readonly EntryHeader[],settings:ImportSettings): InventoryDecision;
}
export function isArchivePrefix(prefix: Uint8Array): boolean {
  const b=Buffer.from(prefix);
  return ['504b0304','504b0506','504b0708','526172211a0700','377abcaf271c','1f8b','425a68','fd377a585a00','28b52ffd'].some(hex => b.length>=hex.length/2 && b.subarray(0,hex.length/2).equals(Buffer.from(hex,'hex'))) || b.length>=262 && b.toString('ascii',257,262)==='ustar' || b.length>=4 && (b.readUInt32LE(0) & 0xfffffff0)===0x184d2a50;
}
export function validateEntryHeader(value: unknown): EntryHeader {
  if (!value || typeof value!=='object' || Array.isArray(value)) throw new StudioError(422,'worker_protocol_error');
  const h=value as Record<string,unknown>;
  const integers=['ordinal','flags','method','crc32','compressedBytes','uncompressedBytes','externalAttributes','versionMadeBy','localHeaderOffset','dataStart','dataEnd'];
  if (Object.keys(h).length!==integers.length+4 || integers.some(key => !Number.isSafeInteger(h[key]) || Number(h[key])<0) || typeof h.name!=='string' || Buffer.byteLength(h.name)>1024 || typeof h.rawName!=='string' || h.rawName.length>1368 || typeof h.directory!=='boolean' || typeof h.special!=='boolean' || ['flags','method','versionMadeBy'].some(key=>Number(h[key])>65535) || ['crc32','externalAttributes'].some(key=>Number(h[key])>4294967295) || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(h.rawName) || Number(h.ordinal)<1 || Number(h.ordinal)>MAX_ARCHIVE_ENTRIES) throw new StudioError(422,'worker_protocol_error');
  return value as EntryHeader;
}
export function createArchivePolicy(folder: CaseFolder): ArchivePolicy {
  const path = (value: string,directory: boolean): { displayPath:string; key:string } => {
    const invalid=(): never => { throw new StudioError(422,'unsafe_archive_path'); };
    if (!value || Buffer.byteLength(value)>1024 || /[\\:\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(value)) return invalid();
    const source=directory && value.endsWith('/') ? value.slice(0,-1) : value;
    const parts=source.split('/');
    if (parts.length>32 || parts.some(part => !part || part==='.' || part==='..' || /[. ]$/.test(part) || Buffer.byteLength(part)>255)) return invalid();
    const displayPath=source.normalize('NFC'); if (Buffer.byteLength(displayPath)>1024 || displayPath.split('/').some(part => Buffer.byteLength(part)>255)) return invalid();
    const key=folder.fold(displayPath).normalize('NFC');if(Buffer.byteLength(key)>1024||key.split('/').some(part=>Buffer.byteLength(part)>255))return invalid();
    return { displayPath,key };
  };
  return {
    path,
    inventory(headers,settings) {
      const result: InventoryDecision={ entries:[],candidateReservationBytes:0,complete:false,fatalReason:null };
      const fail=(reason: string): InventoryDecision => ({...result,fatalReason:reason});
      if (headers.length>MAX_ARCHIVE_ENTRIES) return fail('archive_entry_limit');
      const names=new Map<string,boolean>(); const parents=new Set<string>(); let expanded=0; const ranges: Array<[number,number]>=[];
      let manifest: string|null;
      try { manifest=settings.manifestPath===null ? null : path(settings.manifestPath,false).key; } catch { return fail('unsafe_manifest_path'); }
      for (const h of headers) {
        if (h.ordinal!==result.entries.length+1 || [h.uncompressedBytes,h.compressedBytes,h.localHeaderOffset,h.dataStart,h.dataEnd].some(n => !Number.isSafeInteger(n) || n<0) || h.compressedBytes>1_000_000_000 || h.dataStart<h.localHeaderOffset+30 || h.dataEnd!==h.dataStart+h.compressedBytes || h.dataEnd>1_000_000_000) return fail('invalid_zip_structure');
        expanded+=h.uncompressedBytes; if (!Number.isSafeInteger(expanded) || expanded>8_589_934_592) return fail('archive_expansion_limit');
        if (h.flags & 1 || h.flags & 0x40) return fail('archive_encrypted');
        if (![0,8].includes(h.method)) return fail('archive_compression_unsupported');
        const mode=h.externalAttributes>>>16; const type=mode&0xf000;
        if (h.special || h.externalAttributes&0x400 || h.versionMadeBy>>>8===3 && (type!==0 && type!==(h.directory ? 0x4000 : 0x8000))) return fail('archive_special_entry');
        if (h.directory && h.uncompressedBytes!==0) return fail('invalid_zip_structure');
        let canonical: {displayPath:string;key:string}; try { canonical=path(h.name,h.directory); } catch { return fail('unsafe_archive_path'); }
        const { key,displayPath }=canonical; const segments=key.split('/');
        if (names.has(key) || !h.directory && parents.has(key)) return fail('archive_path_collision');
        for (let length=1;length<segments.length;length++) { const parent=segments.slice(0,length).join('/'); if (names.get(parent)===false) return fail('archive_path_collision'); parents.add(parent); }
        names.set(key,h.directory); ranges.push([h.localHeaderOffset,h.dataEnd]);
        if (!h.directory && /\.(zipx?|rar|7z|tar|gz|tgz|bz2|tbz2?|xz|txz|zst|zstd)$/i.test(key)) return fail('nested_archive');
        const kind: ImportEntry['kind']=h.directory ? 'directory' : key===manifest ? 'manifest' : /\.(jpe?g|png|webp)$/.test(key) ? 'image' : 'other';
        const reasonCode=kind==='image' && h.uncompressedBytes>67_108_864 ? 'image_byte_limit' : kind==='manifest' && h.uncompressedBytes>1_048_576 ? 'manifest_byte_limit' : null;
        if ((kind==='image' || kind==='manifest') && !reasonCode) result.candidateReservationBytes+=h.uncompressedBytes;
        result.entries.push({header:h,displayPath,key,kind,reasonCode});
      }
      ranges.sort((a,b)=>a[0]-b[0]);
      if (ranges.some((range,index)=>index>0 && range[0]<ranges[index-1][1])) return fail('invalid_zip_structure');
      return {...result,complete:true};
    },
  };
}
