import type { DatabaseSync } from 'node:sqlite';

export interface StudioMigration { version: number; sql: string; rebuildsReferencedTables?: boolean }
// A review is an image snapshot. Keep unchanged per-face evidence and corrections
// while invalidating any appearance whose geometry, disposition or label changed.
const preserveGroupingAppearances=['grouping_embeddings','grouping_abstentions'].map(table=>`
CREATE TRIGGER grouping_correct_${table==='grouping_embeddings'?'embeddings':'abstentions'} AFTER INSERT ON crop_reviews BEGIN
 DELETE FROM ${table} WHERE entry_id=NEW.entry_id AND (
  json_extract(basis_json,'$.preparedId') IS NOT NEW.prepared_id OR json_extract(basis_json,'$.runId') IS NOT NEW.basis_run_id
  OR EXISTS(SELECT 1 FROM json_each(NEW.data_json,'$.crops') crop WHERE json_extract(crop.value,'$.proposalId')=region_id AND (
    json_extract(crop.value,'$.disposition')!='accepted' OR json_extract(basis_json,'$.reviewed')!=1
    OR json_extract(crop.value,'$.profileRef') IS NOT json_extract(basis_json,'$.profileRef')
    OR ${['x','y','width','height'].map(key=>`json_extract(crop.value,'$.box.${key}') IS NOT json_extract(basis_json,'$.box.${key}')`).join(' OR ')}))
  OR (NOT EXISTS(SELECT 1 FROM json_each(NEW.data_json,'$.crops') crop WHERE json_extract(crop.value,'$.proposalId')=region_id)
    AND (json_extract(basis_json,'$.cropId') IS NOT NULL OR json_extract(basis_json,'$.reviewed')!=0))
 );
 UPDATE ${table} SET basis_json=json_set(basis_json,'$.reviewId',NEW.id,'$.cropId',
   (SELECT json_extract(crop.value,'$.id') FROM json_each(NEW.data_json,'$.crops') crop WHERE json_extract(crop.value,'$.proposalId')=region_id))${table==='grouping_embeddings'?',review_id=NEW.id':''}
 WHERE entry_id=NEW.entry_id;
END;
`).join('\n');
export const studioMigrations: readonly StudioMigration[] = [{ version: 1, sql: `
CREATE TABLE workspace_meta(singleton INTEGER PRIMARY KEY CHECK(singleton=1), studio_id TEXT NOT NULL);
` }, { version: 2, sql: `
CREATE TABLE photographers(id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE projects(id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE submissions(
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  project_id TEXT NOT NULL REFERENCES projects(id),
  photographer_id TEXT NOT NULL REFERENCES photographers(id),
  name TEXT NOT NULL,
  declared_bytes INTEGER NOT NULL CHECK(declared_bytes BETWEEN 1 AND 1000000000),
  declared_sha256 TEXT,
  source_kind TEXT NOT NULL CHECK(source_kind='studio_contribution'),
  state TEXT NOT NULL CHECK(state='awaiting_upload'),
  created_at INTEGER NOT NULL
);
CREATE TABLE submission_idempotency(
  key TEXT PRIMARY KEY,
  digest TEXT NOT NULL,
  submission_id TEXT NOT NULL REFERENCES submissions(id)
);
` }, { version: 3, sql: `
ALTER TABLE submissions DROP COLUMN state;
CREATE TABLE studio_uploads(
  id TEXT PRIMARY KEY,
  submission_id TEXT NOT NULL UNIQUE REFERENCES submissions(id),
  state TEXT NOT NULL CHECK(state IN ('allocating','uploading','verifying','bytes_verified','rejected','failed','deleting','cancelled','expired')),
  declared_bytes INTEGER NOT NULL CHECK(declared_bytes BETWEEN 1 AND 1000000000),
  committed_bytes INTEGER NOT NULL CHECK(committed_bytes BETWEEN 0 AND declared_bytes),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  actual_sha256 TEXT,
  failure_code TEXT,
  delete_reason TEXT CHECK(delete_reason IN ('cancelled','expired'))
);
CREATE UNIQUE INDEX studio_single_active_upload ON studio_uploads((1)) WHERE state IN ('allocating','uploading','verifying');
` }, { version: 4, sql: `
CREATE TABLE studio_uploads_v4(
 id TEXT PRIMARY KEY, submission_id TEXT NOT NULL UNIQUE REFERENCES submissions(id),
 state TEXT NOT NULL CHECK(state IN ('allocating','uploading','verifying','bytes_verified','rejected','failed','deleting','cancelled','expired','retired')),
 declared_bytes INTEGER NOT NULL CHECK(declared_bytes BETWEEN 1 AND 1000000000),
 committed_bytes INTEGER NOT NULL CHECK(committed_bytes BETWEEN 0 AND declared_bytes),
 created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, actual_sha256 TEXT, failure_code TEXT,
 delete_reason TEXT CHECK(delete_reason IN ('cancelled','expired','retired'))
);
INSERT INTO studio_uploads_v4 SELECT * FROM studio_uploads;
DROP TABLE studio_uploads;
ALTER TABLE studio_uploads_v4 RENAME TO studio_uploads;
CREATE UNIQUE INDEX studio_single_active_upload ON studio_uploads((1)) WHERE state IN ('allocating','uploading','verifying');
CREATE TABLE import_jobs(
 id TEXT PRIMARY KEY, upload_id TEXT NOT NULL UNIQUE REFERENCES studio_uploads(id),
 submission_id TEXT NOT NULL REFERENCES submissions(id), settings_json TEXT NOT NULL, settings_hash TEXT NOT NULL,
 importer_id TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('queued','hashing','inventory','waiting_capacity','streaming','validating','publishing','interrupted','cancel_requested','completed','completed_with_issues','rejected','cancelled','withdrawn')),
 active_attempt_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
 inventory_complete INTEGER NOT NULL DEFAULT 0, report_revision INTEGER NOT NULL DEFAULT 0,
 counts_json TEXT NOT NULL, elapsed_ms INTEGER NOT NULL DEFAULT 0 CHECK(elapsed_ms>=0), retry_count INTEGER NOT NULL DEFAULT 0,
 cleanup_pending INTEGER NOT NULL DEFAULT 0, acknowledged_at INTEGER, retire_at INTEGER, reason_code TEXT
);
CREATE TABLE import_requests(key TEXT PRIMARY KEY, operation TEXT NOT NULL, digest TEXT NOT NULL, job_id TEXT REFERENCES import_jobs(id), result_json TEXT);
CREATE TABLE import_attempts(id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES import_jobs(id), number INTEGER NOT NULL, importer_id TEXT NOT NULL, started_at INTEGER NOT NULL, remaining_ms INTEGER NOT NULL, UNIQUE(job_id,number));
CREATE TABLE import_entries(id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES import_jobs(id), ordinal INTEGER NOT NULL CHECK(ordinal BETWEEN 1 AND 10000), data_json TEXT NOT NULL, UNIQUE(job_id,ordinal));
CREATE TABLE import_worker_runs(id TEXT PRIMARY KEY, job_id TEXT REFERENCES import_jobs(id), attempt_id TEXT REFERENCES import_attempts(id), studio_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('inventory','archive','decode','probe')), entry_id TEXT REFERENCES import_entries(id), unit_name TEXT NOT NULL UNIQUE, cgroup_path TEXT, state TEXT NOT NULL CHECK(state IN ('prepared','running','stopped')), CHECK((kind='probe' AND job_id IS NULL AND attempt_id IS NULL AND entry_id IS NULL) OR (kind!='probe' AND job_id IS NOT NULL AND attempt_id IS NOT NULL)));
CREATE TABLE archive_leases(upload_id TEXT NOT NULL REFERENCES studio_uploads(id), job_id TEXT NOT NULL REFERENCES import_jobs(id), PRIMARY KEY(upload_id,job_id));
` }, { version: 5, sql: `
CREATE TABLE media_reservations(job_id TEXT PRIMARY KEY REFERENCES import_jobs(id),bytes INTEGER NOT NULL CHECK(bytes>=0),admitted_bytes INTEGER NOT NULL CHECK(admitted_bytes BETWEEN 0 AND 8589934592));
CREATE TABLE media_candidates(id TEXT PRIMARY KEY,entry_id TEXT NOT NULL UNIQUE REFERENCES import_entries(id),job_id TEXT NOT NULL REFERENCES import_jobs(id),attempt_id TEXT NOT NULL REFERENCES import_attempts(id),kind TEXT NOT NULL CHECK(kind IN ('image','manifest')),expected_bytes INTEGER NOT NULL CHECK(expected_bytes BETWEEN 0 AND 67108864),bytes INTEGER NOT NULL DEFAULT 0,crc32 INTEGER,sha256 TEXT,metadata_json TEXT,state TEXT NOT NULL CHECK(state IN ('writing','staged','validated','promoting','object','deleting')));
CREATE TABLE media_blobs(sha256 TEXT PRIMARY KEY,bytes INTEGER NOT NULL CHECK(bytes>=0),kind TEXT NOT NULL,metadata_json TEXT,physical_state TEXT NOT NULL CHECK(physical_state IN ('unpublished','live','deleting','corrupt')),owner_job_id TEXT REFERENCES import_jobs(id),owner_entry_id TEXT REFERENCES import_entries(id),CHECK((owner_job_id IS NULL)=(owner_entry_id IS NULL)));
CREATE TABLE media_publications(job_id TEXT NOT NULL REFERENCES import_jobs(id),entry_id TEXT PRIMARY KEY REFERENCES import_entries(id),sha256 TEXT NOT NULL REFERENCES media_blobs(sha256),state TEXT NOT NULL CHECK(state IN ('prepared','promoted')));
CREATE TABLE media_refs(id TEXT PRIMARY KEY,entry_id TEXT NOT NULL UNIQUE REFERENCES import_entries(id),job_id TEXT NOT NULL REFERENCES import_jobs(id),sha256 TEXT NOT NULL REFERENCES media_blobs(sha256),kind TEXT NOT NULL,metadata_json TEXT,created_at INTEGER NOT NULL);
CREATE TABLE media_deletions(sha256 TEXT PRIMARY KEY REFERENCES media_blobs(sha256),created_at INTEGER NOT NULL);
CREATE TABLE media_read_pins(id TEXT PRIMARY KEY,candidate_id TEXT NOT NULL REFERENCES media_candidates(id),job_id TEXT NOT NULL REFERENCES import_jobs(id),created_at INTEGER NOT NULL);
` }, { version: 6, sql: `
CREATE TABLE media_references(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL UNIQUE,kind TEXT NOT NULL CHECK(kind IN ('profile','permission','scene')),ref TEXT NOT NULL,name TEXT,created_at INTEGER NOT NULL,UNIQUE(kind,ref));
CREATE TABLE declaration_documents(job_id TEXT PRIMARY KEY REFERENCES import_jobs(id),entry_id TEXT REFERENCES import_entries(id),sha256 TEXT,result_json TEXT NOT NULL);
CREATE TABLE entry_claims(entry_id TEXT PRIMARY KEY REFERENCES import_entries(id),job_id TEXT NOT NULL REFERENCES import_jobs(id),claims_json TEXT NOT NULL);
CREATE TABLE entry_reviews(entry_id TEXT NOT NULL REFERENCES import_entries(id),revision INTEGER NOT NULL,review_json TEXT NOT NULL,created_at INTEGER NOT NULL,PRIMARY KEY(entry_id,revision));
CREATE TABLE media_actions(key TEXT PRIMARY KEY REFERENCES import_requests(key),job_id TEXT REFERENCES import_jobs(id),entry_id TEXT REFERENCES import_entries(id),kind TEXT NOT NULL,revision INTEGER,created_at INTEGER NOT NULL);
CREATE INDEX media_candidate_jobs ON media_candidates(job_id);
CREATE INDEX media_blob_owners ON media_blobs(owner_job_id);
CREATE INDEX media_ref_hashes ON media_refs(sha256);
CREATE INDEX media_ref_jobs ON media_refs(job_id);
CREATE INDEX media_publication_hashes ON media_publications(sha256);
CREATE INDEX media_read_candidates ON media_read_pins(candidate_id);
CREATE INDEX entry_claim_jobs ON entry_claims(job_id);
` }, { version: 7, sql: `
CREATE TABLE media_withdrawals(submission_id TEXT PRIMARY KEY REFERENCES submissions(id),job_id TEXT REFERENCES import_jobs(id),state TEXT NOT NULL CHECK(state IN ('pending','complete')),created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL);
` }, { version: 8, sql: `
CREATE TABLE pilot_grants(
 id TEXT PRIMARY KEY,submission_id TEXT NOT NULL REFERENCES submissions(id),evidence_ref TEXT NOT NULL,
 material_kind TEXT NOT NULL CHECK(material_kind IN ('synthetic','authorized_pilot')),expires_at INTEGER,
 revision INTEGER NOT NULL CHECK(revision>=1),created_at INTEGER NOT NULL,studio_id TEXT NOT NULL
);
CREATE TABLE pilot_grant_revisions(
 grant_id TEXT NOT NULL REFERENCES pilot_grants(id),revision INTEGER NOT NULL CHECK(revision>=1),
 operation TEXT NOT NULL,scope_json TEXT NOT NULL,created_at INTEGER NOT NULL,PRIMARY KEY(grant_id,revision)
);
CREATE TABLE pilot_purposes(
 entry_id TEXT NOT NULL REFERENCES import_entries(id),purpose TEXT NOT NULL CHECK(purpose IN ('crop_review','exclusion_review')),
 grant_id TEXT NOT NULL REFERENCES pilot_grants(id),generation INTEGER NOT NULL CHECK(generation>=1),
 state TEXT NOT NULL CHECK(state IN ('active','ended')),PRIMARY KEY(entry_id,purpose)
);
CREATE INDEX pilot_active_grants ON pilot_purposes(grant_id,state);
CREATE TABLE analysis_invalidation_groups(id TEXT PRIMARY KEY,grant_id TEXT REFERENCES pilot_grants(id),created_at INTEGER NOT NULL);
CREATE TABLE analysis_invalidations(
 id TEXT PRIMARY KEY,group_id TEXT NOT NULL REFERENCES analysis_invalidation_groups(id),entry_id TEXT NOT NULL REFERENCES import_entries(id),
 purpose TEXT NOT NULL CHECK(purpose IN ('crop_review','exclusion_review')),generation INTEGER NOT NULL CHECK(generation>=1),
 reason TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('pending','complete')),created_at INTEGER NOT NULL
);
CREATE INDEX analysis_pending_invalidations ON analysis_invalidations(state);
CREATE TABLE analysis_jobs(
 id TEXT PRIMARY KEY,kind TEXT NOT NULL CHECK(kind IN ('analysis','render','evaluation')),
 submission_id TEXT NOT NULL REFERENCES submissions(id),request_json TEXT NOT NULL,selection_json TEXT NOT NULL,settings_json TEXT NOT NULL,
 fingerprint TEXT NOT NULL,parent_continuation_id TEXT REFERENCES analysis_jobs(id),
 state TEXT NOT NULL CHECK(state IN ('queued','processing','publishing','waiting_capacity','interrupted','cancel_requested','cancelled','completed','completed_with_issues','withdrawn')),
 active_attempt_id TEXT,elapsed_ms INTEGER NOT NULL DEFAULT 0 CHECK(elapsed_ms>=0),counts_json TEXT NOT NULL,
 cleanup_pending INTEGER NOT NULL DEFAULT 0 CHECK(cleanup_pending IN (0,1)),created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,reason_code TEXT
);
CREATE UNIQUE INDEX analysis_single_active_job ON analysis_jobs((1)) WHERE state IN ('processing','publishing');
CREATE TABLE analysis_entry_checkpoints(
 entry_id TEXT NOT NULL REFERENCES import_entries(id),fingerprint TEXT NOT NULL,
 elapsed_ms INTEGER NOT NULL DEFAULT 0 CHECK(elapsed_ms>=0),retry_count INTEGER NOT NULL DEFAULT 0 CHECK(retry_count BETWEEN 0 AND 2),
 PRIMARY KEY(entry_id,fingerprint)
);
CREATE TABLE analysis_work_items(
 id TEXT PRIMARY KEY,job_id TEXT NOT NULL REFERENCES analysis_jobs(id),entry_id TEXT NOT NULL REFERENCES import_entries(id),
 ordinal INTEGER NOT NULL CHECK(ordinal BETWEEN 1 AND 10000),permits_json TEXT NOT NULL,state TEXT NOT NULL,
 checkpoint_json TEXT NOT NULL DEFAULT '{}',reason_code TEXT,UNIQUE(job_id,entry_id),UNIQUE(job_id,ordinal)
);
CREATE TABLE analysis_attempts(
 id TEXT PRIMARY KEY,job_id TEXT NOT NULL REFERENCES analysis_jobs(id),work_item_id TEXT NOT NULL REFERENCES analysis_work_items(id),
 entry_id TEXT NOT NULL REFERENCES import_entries(id),number INTEGER NOT NULL CHECK(number>=1),fingerprint TEXT NOT NULL,
 permits_json TEXT NOT NULL,remaining_image_ms INTEGER NOT NULL CHECK(remaining_image_ms>=0),remaining_job_ms INTEGER NOT NULL CHECK(remaining_job_ms>=0),
 started_at INTEGER NOT NULL,UNIQUE(work_item_id,number)
);
CREATE TABLE analysis_worker_runs(
 id TEXT PRIMARY KEY,job_id TEXT REFERENCES analysis_jobs(id),attempt_id TEXT REFERENCES analysis_attempts(id),
 entry_id TEXT REFERENCES import_entries(id),studio_id TEXT NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN ('prepare','vision','render','raster','probe')),unit_name TEXT NOT NULL UNIQUE,cgroup_path TEXT,
 state TEXT NOT NULL CHECK(state IN ('prepared','running','stopped')),started_at INTEGER,stopped_at INTEGER,charged_ms INTEGER NOT NULL DEFAULT 0 CHECK(charged_ms>=0),
 CHECK((kind='probe' AND job_id IS NULL AND attempt_id IS NULL AND entry_id IS NULL) OR (kind!='probe' AND job_id IS NOT NULL AND attempt_id IS NOT NULL AND entry_id IS NOT NULL))
);
CREATE TABLE analysis_actions(
 key TEXT PRIMARY KEY REFERENCES import_requests(key),job_id TEXT REFERENCES analysis_jobs(id),entry_id TEXT REFERENCES import_entries(id),
 purpose TEXT CHECK(purpose IN ('crop_review','exclusion_review')),generation INTEGER CHECK(generation>=1),operation TEXT NOT NULL
);
` }, { version: 9, sql: `
CREATE TABLE source_pins(
 id TEXT PRIMARY KEY,entry_id TEXT NOT NULL REFERENCES import_entries(id),sha256 TEXT NOT NULL REFERENCES media_blobs(sha256),
 import_job_id TEXT NOT NULL REFERENCES import_jobs(id),kind TEXT NOT NULL CHECK(kind IN ('analysis','media_read')),
 owner_id TEXT NOT NULL,created_at INTEGER NOT NULL
);
CREATE INDEX source_pin_hashes ON source_pins(sha256);
CREATE INDEX source_pin_jobs ON source_pins(import_job_id);
CREATE TABLE derived_reservations(
 attempt_id TEXT PRIMARY KEY REFERENCES analysis_attempts(id),job_id TEXT NOT NULL REFERENCES analysis_jobs(id),
 entry_id TEXT NOT NULL REFERENCES import_entries(id),bytes INTEGER NOT NULL CHECK(bytes BETWEEN 0 AND 67108864)
);
CREATE TABLE derived_artifacts(
 id TEXT PRIMARY KEY,job_id TEXT NOT NULL REFERENCES analysis_jobs(id),attempt_id TEXT NOT NULL REFERENCES analysis_attempts(id),
 entry_id TEXT NOT NULL REFERENCES import_entries(id),kind TEXT NOT NULL CHECK(kind IN ('rgb','mask_work','preview','thumbnail','auto_mask','effective_mask','crop_preview')),
 state TEXT NOT NULL CHECK(state IN ('writing','staged','promoting','published','deleting')),
 committed INTEGER NOT NULL DEFAULT 0 CHECK(committed IN (0,1)),written_bytes INTEGER NOT NULL DEFAULT 0 CHECK(written_bytes>=0),metadata_json TEXT NOT NULL,created_at INTEGER NOT NULL
);
CREATE INDEX derived_artifact_jobs ON derived_artifacts(job_id);
CREATE TABLE derived_refs(
 id TEXT PRIMARY KEY,artifact_id TEXT NOT NULL REFERENCES derived_artifacts(id),entry_id TEXT NOT NULL REFERENCES import_entries(id),
 purpose TEXT NOT NULL CHECK(purpose IN ('crop_review','exclusion_review')),generation INTEGER NOT NULL CHECK(generation>=1),
 grant_id TEXT NOT NULL REFERENCES pilot_grants(id),prepared_id TEXT,review_id TEXT,review_revision INTEGER,
 UNIQUE(artifact_id,purpose,generation,review_id)
);
CREATE INDEX derived_use_artifacts ON derived_refs(artifact_id);
CREATE TABLE derived_read_pins(id TEXT PRIMARY KEY,artifact_id TEXT NOT NULL REFERENCES derived_artifacts(id),ref_id TEXT NOT NULL,created_at INTEGER NOT NULL);
CREATE TABLE derived_job_pins(id TEXT PRIMARY KEY,artifact_id TEXT NOT NULL REFERENCES derived_artifacts(id),job_id TEXT NOT NULL REFERENCES analysis_jobs(id),attempt_id TEXT NOT NULL REFERENCES analysis_attempts(id),entry_id TEXT NOT NULL REFERENCES import_entries(id),created_at INTEGER NOT NULL);
CREATE INDEX derived_input_artifacts ON derived_job_pins(artifact_id);
CREATE TABLE derived_publications(attempt_id TEXT PRIMARY KEY REFERENCES analysis_attempts(id),uses_json TEXT NOT NULL,created_at INTEGER NOT NULL);
` }, { version: 10, sql: `
CREATE TABLE prepared_images(id TEXT PRIMARY KEY,entry_id TEXT NOT NULL REFERENCES import_entries(id),data_json TEXT NOT NULL,created_at INTEGER NOT NULL);
CREATE TABLE prepared_uses(prepared_id TEXT NOT NULL REFERENCES prepared_images(id),entry_id TEXT NOT NULL REFERENCES import_entries(id),purpose TEXT NOT NULL CHECK(purpose IN ('crop_review','exclusion_review')),generation INTEGER NOT NULL,grant_id TEXT NOT NULL REFERENCES pilot_grants(id),created_at INTEGER NOT NULL,PRIMARY KEY(prepared_id,purpose,generation));
CREATE INDEX prepared_image_entries ON prepared_images(entry_id);
CREATE TABLE analysis_machine_runs(id TEXT PRIMARY KEY,entry_id TEXT NOT NULL REFERENCES import_entries(id),prepared_id TEXT NOT NULL REFERENCES prepared_images(id),fingerprint TEXT NOT NULL,data_json TEXT NOT NULL,created_at INTEGER NOT NULL);
CREATE TABLE machine_run_uses(run_id TEXT NOT NULL REFERENCES analysis_machine_runs(id),purpose TEXT NOT NULL CHECK(purpose IN ('crop_review','exclusion_review')),generation INTEGER NOT NULL,grant_id TEXT NOT NULL REFERENCES pilot_grants(id),PRIMARY KEY(run_id,purpose,generation));
CREATE INDEX analysis_run_entries ON analysis_machine_runs(entry_id);
CREATE TABLE crop_reviews(id TEXT PRIMARY KEY,entry_id TEXT NOT NULL REFERENCES import_entries(id),revision INTEGER NOT NULL CHECK(revision>=1),prepared_id TEXT NOT NULL REFERENCES prepared_images(id),basis_run_id TEXT REFERENCES analysis_machine_runs(id),generation INTEGER NOT NULL,grant_id TEXT NOT NULL REFERENCES pilot_grants(id),data_json TEXT NOT NULL,created_at INTEGER NOT NULL,UNIQUE(entry_id,revision));
CREATE TABLE exclusion_reviews(id TEXT PRIMARY KEY,entry_id TEXT NOT NULL REFERENCES import_entries(id),revision INTEGER NOT NULL CHECK(revision>=1),prepared_id TEXT NOT NULL REFERENCES prepared_images(id),basis_run_id TEXT REFERENCES analysis_machine_runs(id),generation INTEGER NOT NULL,grant_id TEXT NOT NULL REFERENCES pilot_grants(id),data_json TEXT NOT NULL,created_at INTEGER NOT NULL,UNIQUE(entry_id,revision));
CREATE TABLE mask_drafts(id TEXT PRIMARY KEY,entry_id TEXT NOT NULL REFERENCES import_entries(id),prepared_id TEXT NOT NULL REFERENCES prepared_images(id),basis_run_id TEXT REFERENCES analysis_machine_runs(id),base_revision INTEGER NOT NULL CHECK(base_revision>=0),generation INTEGER NOT NULL,grant_id TEXT NOT NULL REFERENCES pilot_grants(id),created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,state TEXT NOT NULL CHECK(state IN ('open','saved','expired','invalid')));
CREATE TABLE mask_draft_chunks(draft_id TEXT NOT NULL REFERENCES mask_drafts(id),chunk_index INTEGER NOT NULL CHECK(chunk_index BETWEEN 0 AND 255),operations_json TEXT NOT NULL,digest TEXT NOT NULL,operation_count INTEGER NOT NULL,point_count INTEGER NOT NULL,PRIMARY KEY(draft_id,chunk_index));
CREATE TABLE desired_renders(entry_id TEXT NOT NULL REFERENCES import_entries(id),purpose TEXT NOT NULL CHECK(purpose IN ('crop_review','exclusion_review')),generation INTEGER NOT NULL,grant_id TEXT NOT NULL REFERENCES pilot_grants(id),review_id TEXT NOT NULL,revision INTEGER NOT NULL,request_key TEXT NOT NULL UNIQUE,state TEXT NOT NULL CHECK(state IN ('pending','queued','ready','failed')),job_id TEXT REFERENCES analysis_jobs(id),PRIMARY KEY(entry_id,purpose));
CREATE TABLE render_generations(id TEXT PRIMARY KEY,entry_id TEXT NOT NULL REFERENCES import_entries(id),purpose TEXT NOT NULL CHECK(purpose IN ('crop_review','exclusion_review')),generation INTEGER NOT NULL,grant_id TEXT NOT NULL REFERENCES pilot_grants(id),review_id TEXT NOT NULL,revision INTEGER NOT NULL,job_id TEXT NOT NULL REFERENCES analysis_jobs(id),state TEXT NOT NULL CHECK(state IN ('pending','ready','superseded','failed')),created_at INTEGER NOT NULL);
` }, { version: 11, sql: `
CREATE TABLE render_generation_outputs(
 generation_id TEXT NOT NULL REFERENCES render_generations(id) ON DELETE CASCADE,
 artifact_id TEXT NOT NULL REFERENCES derived_artifacts(id) ON DELETE CASCADE,crop_id TEXT,
 PRIMARY KEY(generation_id,artifact_id),UNIQUE(generation_id,crop_id)
);
` }, { version: 12, rebuildsReferencedTables: true, sql: `
CREATE TABLE import_entries_v12(
 id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES import_jobs(id),
 ordinal INTEGER NOT NULL CHECK(ordinal BETWEEN 1 AND 100000), data_json TEXT NOT NULL, UNIQUE(job_id,ordinal)
);
INSERT INTO import_entries_v12 SELECT id,job_id,ordinal,data_json FROM import_entries;
DROP TABLE import_entries;
ALTER TABLE import_entries_v12 RENAME TO import_entries;
CREATE TABLE analysis_work_items_v12(
 id TEXT PRIMARY KEY,job_id TEXT NOT NULL REFERENCES analysis_jobs(id),entry_id TEXT NOT NULL REFERENCES import_entries(id),
 ordinal INTEGER NOT NULL CHECK(ordinal BETWEEN 1 AND 100000),permits_json TEXT NOT NULL,state TEXT NOT NULL,
 checkpoint_json TEXT NOT NULL DEFAULT '{}',reason_code TEXT,UNIQUE(job_id,entry_id),UNIQUE(job_id,ordinal)
);
INSERT INTO analysis_work_items_v12 SELECT id,job_id,entry_id,ordinal,permits_json,state,checkpoint_json,reason_code FROM analysis_work_items;
DROP TABLE analysis_work_items;
ALTER TABLE analysis_work_items_v12 RENAME TO analysis_work_items;
` }, { version: 13, sql: `
ALTER TABLE import_attempts RENAME COLUMN remaining_ms TO elapsed_before_ms;
UPDATE import_attempts SET elapsed_before_ms=MAX(0,3600000-elapsed_before_ms);
-- Interrupted jobs keep validated candidates even when their publication outcome is not_processed.
ALTER TABLE import_entries ADD COLUMN progress_outcome TEXT GENERATED ALWAYS AS (
  CASE WHEN json_valid(data_json) THEN
    CASE WHEN json_extract(data_json,'$.validation')='valid' THEN 'validated'
         ELSE json_extract(data_json,'$.outcome') END
  END
) VIRTUAL;
CREATE INDEX import_progress ON import_entries(job_id,progress_outcome);
` }, { version: 14, sql: `
CREATE TABLE grouping_grants(
 id TEXT PRIMARY KEY, entry_id TEXT NOT NULL REFERENCES import_entries(id),
 generation INTEGER NOT NULL CHECK(generation>=1), evidence_ref TEXT NOT NULL,
 scope TEXT NOT NULL CHECK(scope IN ('selected_faces','all_visible_faces')),
 state TEXT NOT NULL CHECK(state IN ('active','ended')), created_at INTEGER NOT NULL,
 UNIQUE(entry_id,generation)
);
CREATE UNIQUE INDEX grouping_active_grant ON grouping_grants(entry_id) WHERE state='active';
CREATE TABLE grouping_face_decisions(
 id TEXT PRIMARY KEY,
 grant_id TEXT NOT NULL REFERENCES grouping_grants(id), run_id TEXT NOT NULL REFERENCES analysis_machine_runs(id),
 region_id TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('eligible','ineligible')),
 evidence_ref TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE INDEX grouping_face_decision_lookup ON grouping_face_decisions(grant_id,run_id,region_id,created_at);
` }, { version: 15, sql: `
ALTER TABLE grouping_grants ADD COLUMN submission_action_key TEXT;
CREATE INDEX grouping_submission_action ON grouping_grants(submission_action_key);
CREATE TABLE grouping_pair_reviews(
 id TEXT PRIMARY KEY, first_entry_id TEXT NOT NULL REFERENCES import_entries(id),
 first_region_id TEXT NOT NULL, first_run_id TEXT NOT NULL REFERENCES analysis_machine_runs(id),
 first_grant_id TEXT NOT NULL REFERENCES grouping_grants(id),
 first_review_id TEXT NOT NULL REFERENCES crop_reviews(id), first_crop_id TEXT NOT NULL,
 second_entry_id TEXT NOT NULL REFERENCES import_entries(id),
 second_region_id TEXT NOT NULL, second_run_id TEXT NOT NULL REFERENCES analysis_machine_runs(id),
 second_grant_id TEXT NOT NULL REFERENCES grouping_grants(id),
 second_review_id TEXT NOT NULL REFERENCES crop_reviews(id), second_crop_id TEXT NOT NULL,
 decision TEXT NOT NULL CHECK(decision IN ('same','different','unsure')),
 created_at INTEGER NOT NULL
);
CREATE INDEX grouping_pair_lookup ON grouping_pair_reviews(first_entry_id,first_region_id,second_entry_id,second_region_id,created_at);
` }, { version: 16, sql: `
CREATE TABLE face_groups(
 id TEXT PRIMARY KEY, profile_ref TEXT UNIQUE, created_at INTEGER NOT NULL
);
CREATE TABLE grouping_embeddings(
 id TEXT PRIMARY KEY, entry_id TEXT NOT NULL REFERENCES import_entries(id),
 region_id TEXT NOT NULL, run_id TEXT NOT NULL REFERENCES analysis_machine_runs(id) ON DELETE CASCADE,
 grant_id TEXT NOT NULL REFERENCES grouping_grants(id) ON DELETE CASCADE,
 review_id TEXT REFERENCES crop_reviews(id) ON DELETE CASCADE,
 model_digest TEXT NOT NULL, basis_json TEXT NOT NULL, observation_json TEXT NOT NULL,
 created_at INTEGER NOT NULL, UNIQUE(entry_id,region_id,model_digest)
);
CREATE TABLE face_memberships(
 embedding_id TEXT PRIMARY KEY REFERENCES grouping_embeddings(id) ON DELETE CASCADE,
 group_id TEXT NOT NULL REFERENCES face_groups(id),
 source TEXT NOT NULL CHECK(source IN ('reviewed','provisional')), created_at INTEGER NOT NULL
);
CREATE INDEX face_membership_group ON face_memberships(group_id);
CREATE TABLE grouping_abstentions(
 entry_id TEXT NOT NULL REFERENCES import_entries(id),region_id TEXT NOT NULL,model_digest TEXT NOT NULL,
 grant_id TEXT NOT NULL REFERENCES grouping_grants(id) ON DELETE CASCADE,
 run_id TEXT NOT NULL REFERENCES analysis_machine_runs(id) ON DELETE CASCADE,
 basis_json TEXT NOT NULL,reason TEXT NOT NULL,created_at INTEGER NOT NULL,
 PRIMARY KEY(entry_id,region_id,model_digest)
);
CREATE TRIGGER grouping_revoke_abstentions AFTER UPDATE OF state ON grouping_grants
 WHEN NEW.state!='active' BEGIN DELETE FROM grouping_abstentions WHERE grant_id=NEW.id; END;
CREATE TRIGGER grouping_correct_abstentions AFTER INSERT ON crop_reviews
 BEGIN DELETE FROM grouping_abstentions WHERE entry_id=NEW.entry_id; END;
CREATE TRIGGER grouping_face_permission_abstentions AFTER INSERT ON grouping_face_decisions
 BEGIN DELETE FROM grouping_abstentions WHERE grant_id=NEW.grant_id AND region_id=NEW.region_id; END;
CREATE TRIGGER grouping_withdraw_abstentions AFTER INSERT ON media_withdrawals
 BEGIN DELETE FROM grouping_abstentions WHERE entry_id IN (
   SELECT m.entry_id FROM media_refs m JOIN import_jobs j ON j.id=m.job_id WHERE j.submission_id=NEW.submission_id
 ); END;
CREATE TRIGGER grouping_revoke_embeddings AFTER UPDATE OF state ON grouping_grants
 WHEN NEW.state!='active' BEGIN DELETE FROM grouping_embeddings WHERE grant_id=NEW.id; END;
CREATE TRIGGER grouping_correct_embeddings AFTER INSERT ON crop_reviews
 BEGIN DELETE FROM grouping_embeddings WHERE entry_id=NEW.entry_id; END;
CREATE TRIGGER grouping_face_permission_embeddings AFTER INSERT ON grouping_face_decisions
 BEGIN DELETE FROM grouping_embeddings WHERE grant_id=NEW.grant_id AND region_id=NEW.region_id; END;
CREATE TRIGGER grouping_withdraw_embeddings AFTER INSERT ON media_withdrawals
 BEGIN DELETE FROM grouping_embeddings WHERE entry_id IN (
   SELECT m.entry_id FROM media_refs m JOIN import_jobs j ON j.id=m.job_id WHERE j.submission_id=NEW.submission_id
 ); END;
` }, { version: 17, sql: `
CREATE TABLE grouping_match_proposals(
 id TEXT PRIMARY KEY,
 embedding_id TEXT NOT NULL REFERENCES grouping_embeddings(id) ON DELETE CASCADE,
 reference_id TEXT REFERENCES grouping_embeddings(id) ON DELETE CASCADE,
 candidate_digest TEXT NOT NULL, gallery_digest TEXT NOT NULL, candidate_json TEXT NOT NULL,
 decision_json TEXT NOT NULL, created_at INTEGER NOT NULL,
 UNIQUE(embedding_id,candidate_digest,gallery_digest)
);
CREATE INDEX grouping_proposal_query ON grouping_match_proposals(embedding_id,created_at);
` }, { version: 18, sql: `
CREATE TABLE grouping_membership_reviews(
 id TEXT PRIMARY KEY, embedding_id TEXT NOT NULL REFERENCES grouping_embeddings(id) ON DELETE CASCADE,
 revision INTEGER NOT NULL CHECK(revision>=1), decision TEXT NOT NULL CHECK(decision IN ('accept','reject','detach')),
 proposal_id TEXT REFERENCES grouping_match_proposals(id) ON DELETE SET NULL,
 anchor_id TEXT REFERENCES grouping_embeddings(id) ON DELETE SET NULL,
 group_id TEXT REFERENCES face_groups(id), created_at INTEGER NOT NULL,
 UNIQUE(embedding_id,revision)
);
ALTER TABLE face_groups ADD COLUMN label_revision INTEGER NOT NULL DEFAULT 0;
` }, { version: 19, sql: `
CREATE TABLE grouping_policies(
 id TEXT PRIMARY KEY,model_digest TEXT NOT NULL,candidate_json TEXT NOT NULL,report_json TEXT NOT NULL,
 inputs_json TEXT NOT NULL,inputs_digest TEXT NOT NULL,revision INTEGER NOT NULL DEFAULT 0,
 active INTEGER NOT NULL DEFAULT 0 CHECK(active IN (0,1)),approval_evidence TEXT,created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX grouping_active_policy ON grouping_policies(model_digest) WHERE active=1;
CREATE TABLE grouping_auto_memberships(
 embedding_id TEXT PRIMARY KEY REFERENCES grouping_embeddings(id) ON DELETE CASCADE,
 proposal_id TEXT NOT NULL REFERENCES grouping_match_proposals(id) ON DELETE CASCADE,
 anchor_id TEXT NOT NULL REFERENCES grouping_embeddings(id) ON DELETE CASCADE,
 reference_id TEXT NOT NULL REFERENCES grouping_embeddings(id) ON DELETE CASCADE,
 policy_id TEXT NOT NULL REFERENCES grouping_policies(id),
 group_id TEXT NOT NULL REFERENCES face_groups(id),score REAL NOT NULL,created_at INTEGER NOT NULL
);
` }, { version: 20, sql: `
CREATE TABLE face_group_redirects(
 source_id TEXT PRIMARY KEY REFERENCES face_groups(id),target_id TEXT NOT NULL REFERENCES face_groups(id),
 created_at INTEGER NOT NULL,CHECK(source_id!=target_id)
);
` }, { version: 21, sql: `
CREATE TABLE grouping_match_jobs(
 id TEXT PRIMARY KEY,model_digest TEXT NOT NULL,policy_id TEXT NOT NULL REFERENCES grouping_policies(id),
 state TEXT NOT NULL CHECK(state IN ('queued','running','complete','failed','cancelled')),
 cursor INTEGER NOT NULL DEFAULT 0,counts_json TEXT NOT NULL,rerun INTEGER NOT NULL DEFAULT 0,
 pass INTEGER NOT NULL DEFAULT 1,reason_code TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX grouping_one_match_job ON grouping_match_jobs(model_digest) WHERE state IN ('queued','running');
` }, { version: 22, sql: `
CREATE TABLE grouping_recognition_queue(
 id INTEGER PRIMARY KEY CHECK(id=1),enabled INTEGER NOT NULL DEFAULT 0,
 state TEXT NOT NULL DEFAULT 'stopped',cursor INTEGER NOT NULL DEFAULT 0,
 pending_cursor INTEGER NOT NULL DEFAULT 0,pending_checked INTEGER NOT NULL DEFAULT 0,
 checked INTEGER NOT NULL DEFAULT 0,pass INTEGER NOT NULL DEFAULT 0,rerun INTEGER NOT NULL DEFAULT 0,
 job_id TEXT REFERENCES analysis_jobs(id),reason_code TEXT
);
INSERT INTO grouping_recognition_queue(id) VALUES(1);
` }, { version: 23, sql: `
ALTER TABLE grouping_face_decisions ADD COLUMN target_json TEXT;
DROP TRIGGER grouping_correct_embeddings;
DROP TRIGGER grouping_correct_abstentions;
${preserveGroupingAppearances}
` }, { version: 24, sql: `
ALTER TABLE grouping_auto_memberships ADD COLUMN kind TEXT NOT NULL DEFAULT 'match'
 CHECK(kind IN ('match','seed','provisional_match'));
` }, { version: 25, sql: `
CREATE TABLE grouping_separations(
 first_group_id TEXT NOT NULL REFERENCES face_groups(id),second_group_id TEXT NOT NULL REFERENCES face_groups(id),
 created_at INTEGER NOT NULL,PRIMARY KEY(first_group_id,second_group_id),CHECK(first_group_id!=second_group_id)
);
` }, { version: 26, sql: `
CREATE INDEX analysis_active_worker_lookup ON analysis_worker_runs(job_id,id) WHERE state!='stopped';
` }, { version: 27, sql: `
DROP INDEX analysis_single_active_job;
CREATE TABLE analysis_active_attempts(
 attempt_id TEXT PRIMARY KEY REFERENCES analysis_attempts(id) ON DELETE CASCADE,
 job_id TEXT NOT NULL REFERENCES analysis_jobs(id) ON DELETE CASCADE,
 work_item_id TEXT NOT NULL UNIQUE REFERENCES analysis_work_items(id) ON DELETE CASCADE,
 entry_id TEXT NOT NULL UNIQUE REFERENCES import_entries(id),created_at INTEGER NOT NULL
);
CREATE INDEX analysis_active_attempt_jobs ON analysis_active_attempts(job_id);
INSERT INTO analysis_active_attempts SELECT a.id,j.id,a.work_item_id,a.entry_id,a.started_at
 FROM analysis_jobs j JOIN analysis_attempts a ON a.id=j.active_attempt_id
 WHERE j.state IN ('processing','publishing');
CREATE TRIGGER analysis_active_pointer_insert AFTER INSERT ON analysis_active_attempts BEGIN
 UPDATE analysis_jobs SET active_attempt_id=(SELECT attempt_id FROM analysis_active_attempts
  WHERE job_id=NEW.job_id ORDER BY created_at,attempt_id LIMIT 1) WHERE id=NEW.job_id;
END;
CREATE TRIGGER analysis_active_pointer_delete AFTER DELETE ON analysis_active_attempts BEGIN
 UPDATE analysis_jobs SET active_attempt_id=(SELECT attempt_id FROM analysis_active_attempts
  WHERE job_id=OLD.job_id ORDER BY created_at,attempt_id LIMIT 1) WHERE id=OLD.job_id;
END;
CREATE TRIGGER analysis_end_job_attempts AFTER UPDATE OF state ON analysis_jobs
 WHEN NEW.state NOT IN ('processing','publishing') BEGIN
 DELETE FROM analysis_active_attempts WHERE job_id=NEW.id;
 UPDATE analysis_jobs SET active_attempt_id=NULL WHERE id=NEW.id;
END;
ALTER TABLE analysis_worker_runs ADD COLUMN allocated_ms INTEGER CHECK(allocated_ms>0 AND allocated_ms<=120000);
CREATE TABLE analysis_attempt_cleanup(
 attempt_id TEXT PRIMARY KEY REFERENCES analysis_attempts(id) ON DELETE CASCADE,
 job_id TEXT NOT NULL REFERENCES analysis_jobs(id) ON DELETE CASCADE,
 created_at INTEGER NOT NULL,reason_code TEXT
);
CREATE INDEX analysis_cleanup_jobs ON analysis_attempt_cleanup(job_id);
` }];

export function applyStudioMigrations(
  connection: DatabaseSync, steps: readonly StudioMigration[] = studioMigrations, studioId?: string,
): void {
  const existing = connection.prepare("SELECT 1 FROM sqlite_master WHERE name='studio_migrations'").get();
  const current = existing ? Number(connection.prepare('SELECT MAX(version) AS version FROM studio_migrations').get()?.version ?? 0) : 0;
  if (current > Math.max(0, ...steps.map(step => step.version))) throw new Error('unsupported_studio_schema');
  const pending = steps.filter(step => step.version > current);
  // SQLite requires changing foreign_keys outside the transaction for parent table rebuilds.
  const rebuild = pending.some(step => step.rebuildsReferencedTables);
  if (rebuild) connection.exec('PRAGMA foreign_keys=OFF');
  try {
    connection.exec('BEGIN IMMEDIATE');
    try {
      connection.exec('CREATE TABLE IF NOT EXISTS studio_migrations(version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)');
      for (const step of pending) {
        connection.exec(step.sql);
        connection.prepare('INSERT INTO studio_migrations VALUES(?,?)').run(step.version, Date.now());
      }
      if (studioId !== undefined) connection.prepare('INSERT OR IGNORE INTO workspace_meta VALUES(1,?)').run(studioId);
      if (rebuild && connection.prepare('PRAGMA foreign_key_check').get()) throw new Error('studio_migration_foreign_key_violation');
      connection.exec('COMMIT');
    } catch (error) {
      connection.exec('ROLLBACK');
      throw error;
    }
  } finally {
    if (rebuild) connection.exec('PRAGMA foreign_keys=ON');
  }
}
