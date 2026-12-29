import type { SQLOutputValue } from 'node:sqlite';
import type { EntryFilter, Purpose } from '../../shared/analysisDtos';
import type { StudioDatabase } from '../storage/storageTypes';
import { StudioError } from '../errors';
import { reviewTable } from './reviewScope';
import type {GroupedFaceIdentity,MachineRun,CropReviewDTO} from '../../shared/analysisDtos';

// Compute the authorized scope once. Only page members need a full report with
// history and geometry. The saved basis takes precedence over newer proposals.
export function reviewQueue(
  db: StudioDatabase,
  filter: EntryFilter,
  purpose: Purpose,
  now: number,
  clauses: string[],
  params: (number | string)[],
  after: number,
  limit: number,
  grouped?:Map<string,GroupedFaceIdentity[]>
) {
  const queue = filter.queue ?? 'all',
    search = filter.search ?? '';
  if (
    !['ready', 'all', 'awaiting', 'reviewed', 'attention', 'confirmed', 'unassigned'].includes(queue) ||
    ((queue === 'confirmed' || queue === 'unassigned') && purpose !== 'crop_review') ||
    typeof search !== 'string' ||
    search.length > 1024
  )
    throw new StudioError(400, 'invalid_entry_filter');
  const table = reviewTable(purpose);
  const c = db.connection;
  // Stream narrow metadata instead of asking SQLite to materialize and sort
  // every historical outcome and the full collection on its small temp volume.
  const scopeKey = (entryId: unknown, grantId: unknown, generation: unknown) =>
    JSON.stringify([entryId, grantId, Number(generation)]);
  const mediaKey = (entryId: unknown, preparedId: unknown, grantId: unknown, generation: unknown) =>
    JSON.stringify([entryId, preparedId, grantId, Number(generation)]);
  const prepared = new Set<string>();
  for (const row of c.prepare(`SELECT r.entry_id,r.prepared_id,r.grant_id,r.generation
    FROM derived_refs r JOIN derived_artifacts a ON a.id=r.artifact_id
    WHERE a.kind IN ('preview','thumbnail') AND a.state='published' AND a.committed=1 AND r.purpose=?`).iterate(purpose)) {
    prepared.add(mediaKey(row.entry_id, row.prepared_id, row.grant_id, row.generation));
  }
  const outcomes = new Map<string, { createdAt: number; seq: number; attention: boolean }>();
  for (const row of c.prepare(`SELECT w.entry_id,w.state,json_extract(w.checkpoint_json,'$.completeness') completeness,
    json_extract(p.value,'$.grantId') grant_id,json_extract(p.value,'$.generation') generation,
    j.created_at,j.rowid job_seq
    FROM analysis_work_items w JOIN analysis_jobs j ON j.id=w.job_id JOIN json_each(w.permits_json) p
    WHERE j.kind='analysis' AND w.state IN ('failed','complete','skipped') AND json_extract(p.value,'$.purpose')=?`).iterate(purpose)) {
    const key = scopeKey(row.entry_id, row.grant_id, row.generation), previous = outcomes.get(key);
    const createdAt = Number(row.created_at), seq = Number(row.job_seq);
    if (!previous || createdAt > previous.createdAt || createdAt === previous.createdAt && seq > previous.seq) {
      outcomes.set(key, { createdAt, seq, attention: row.state === 'failed' || row.state === 'skipped' || row.completeness === 'incomplete' });
    }
  }
  const rows = c
    .prepare(
      `
    WITH scope AS NOT MATERIALIZED (
      SELECT e.rowid seq, e.id, j.submission_id, s.project_id, s.photographer_id,
        coalesce(json_extract(e.data_json,'$.displayPath'),json_extract(e.data_json,'$.header.name'),'Image') name,
        pp.generation, pp.grant_id, pp.purpose,
        v.data_json review_data,
        v.basis_run_id reviewed_run,
        coalesce(v.prepared_id, (
          SELECT p.id FROM prepared_images p JOIN prepared_uses u ON u.prepared_id=p.id
          WHERE p.entry_id=e.id AND u.purpose=pp.purpose AND u.generation=pp.generation AND u.grant_id=pp.grant_id
          ORDER BY p.created_at DESC,p.rowid DESC LIMIT 1
        )) basis,
        (v.id IS NOT NULL AND ${purpose === 'crop_review' ? '1' : "json_extract(v.data_json,'$.decision')='reviewed'"}) reviewed,
        ${queue === 'confirmed' || queue === 'unassigned' ? `EXISTS (
          SELECT 1 FROM json_each(v.data_json,'$.crops') crop
          WHERE json_extract(crop.value,'$.disposition')='accepted'
          ${queue === 'unassigned' ? "AND json_extract(crop.value,'$.profileRef') IS NULL" : ''}
        )` : '0'} assignable
      FROM import_entries e JOIN media_refs m ON m.entry_id=e.id JOIN media_blobs b ON b.sha256=m.sha256
      JOIN import_jobs j ON j.id=m.job_id JOIN submissions s ON s.id=j.submission_id
      JOIN pilot_purposes pp ON pp.entry_id=e.id JOIN pilot_grants g ON g.id=pp.grant_id
      LEFT JOIN ${table} v ON v.id=(SELECT id FROM ${table} WHERE entry_id=e.id AND generation=pp.generation
        AND grant_id=pp.grant_id ORDER BY revision DESC LIMIT 1)
      WHERE pp.purpose=? AND pp.state='active' AND (g.expires_at IS NULL OR g.expires_at>?)
        AND b.physical_state='live' AND j.state IN ('completed','completed_with_issues')
        AND NOT EXISTS(SELECT 1 FROM media_withdrawals w WHERE w.submission_id=j.submission_id)
        AND ${clauses.join(' AND ')}
    )
    SELECT s.*,
      (SELECT r.data_json FROM analysis_machine_runs r JOIN machine_run_uses u ON u.run_id=r.id
        WHERE r.entry_id=s.id AND r.prepared_id=s.basis AND u.purpose=s.purpose
          AND (s.reviewed_run IS NULL OR r.id=s.reviewed_run)
          AND u.generation=s.generation AND u.grant_id=s.grant_id ORDER BY r.created_at DESC,r.rowid DESC LIMIT 1) machine_data,
      (s.purpose='crop_review' AND NOT s.reviewed AND COALESCE((
        SELECT json_extract(r.data_json,'$.completeness')='proposed'
          AND json_array_length(r.data_json,'$.faceRegions')=0
          AND json_array_length(r.data_json,'$.reasonCodes')=0
        FROM analysis_machine_runs r JOIN machine_run_uses u ON u.run_id=r.id
        WHERE r.entry_id=s.id AND r.prepared_id=s.basis AND u.purpose=s.purpose
          AND u.generation=s.generation AND u.grant_id=s.grant_id
        ORDER BY r.created_at DESC,r.rowid DESC LIMIT 1
      ),0)) auto_confirmed,
      ((
        SELECT json_extract(r.data_json,'$.completeness')='incomplete'
        FROM analysis_machine_runs r JOIN machine_run_uses u ON u.run_id=r.id
        WHERE r.entry_id=s.id AND r.prepared_id=s.basis AND u.purpose=s.purpose
          AND u.generation=s.generation AND u.grant_id=s.grant_id
        ORDER BY r.created_at DESC,r.rowid DESC LIMIT 1
      )) attention
    FROM scope s
  `
    )
    .iterate(purpose, now, ...params);
  const progress = { total: 0, prepared: 0 };
  const matches: Array<Record<string, SQLOutputValue>> = [];
  let matching = 0;
  const needle = search.toLowerCase();
  for (const row of rows) {
    row.prepared = row.basis !== null && prepared.has(mediaKey(row.id, row.basis, row.grant_id, row.generation)) ? 1 : 0;
    if (outcomes.get(scopeKey(row.id, row.grant_id, row.generation))?.attention) row.attention = 1;
    const machine=row.machine_data?JSON.parse(String(row.machine_data)) as MachineRun:null;
    const identities=(grouped?.get(String(row.id))??[]).filter(face=>face.runId===machine?.id&&face.preparedId===row.basis);
    const groupedConfirmed=!row.reviewed&&purpose==='crop_review'&&machine?.completeness==='proposed'&&!machine.reasonCodes.length&&
      machine.faceRegions.every(face=>identities.some(identity=>identity.regionId===face.id));
    if(groupedConfirmed)row.auto_confirmed=1;
    if(queue==='unassigned'&&grouped) {
      const review=row.review_data?JSON.parse(String(row.review_data)) as {crops:CropReviewDTO['crops']}:null;
      row.assignable=review?.crops.some(crop=>crop.disposition==='accepted'&&crop.profileRef===null&&
        !identities.some(identity=>identity.regionId===crop.proposalId&&identity.profileRef!==null))||
        groupedConfirmed&&identities.some(identity=>identity.profileRef===null)?1:0;
    } else if(queue==='confirmed'&&groupedConfirmed&&identities.length)row.assignable=1;
    const reviewed = Boolean(row.reviewed || row.auto_confirmed);
    progress.total++;
    if (row.prepared) progress.prepared++;
    if (!String(row.name).toLowerCase().includes(needle))
      continue;
    if (filter.reviewState && filter.reviewState !== (reviewed ? 'reviewed' : 'pending')) continue;
    if (
      (queue === 'ready' && (!row.prepared || reviewed)) ||
      (queue === 'awaiting' && row.prepared) ||
      (queue === 'attention' && !row.attention) ||
      (queue === 'reviewed' && !reviewed) ||
      ((queue === 'confirmed' || queue === 'unassigned') && !row.assignable)
    )
      continue;
    matching++;
    // SQLite may visit rows in any order. Retain only the first page plus its
    // lookahead, sorted by the public cursor, without sorting wide rows on disk.
    if (Number(row.seq) > after && (matches.length <= limit || Number(row.seq) < Number(matches.at(-1)!.seq))) {
      matches.push(row);
      matches.sort((left, right) => Number(left.seq) - Number(right.seq));
      if (matches.length > limit + 1) matches.pop();
    }
  }
  return { progress, matches, matching };
}
