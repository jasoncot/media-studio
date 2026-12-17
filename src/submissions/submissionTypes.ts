export interface Photographer { id: string; name: string; createdAt: number }
export interface StudioProject { id: string; name: string; createdAt: number }
export interface CreateSubmissionInput {
  projectId: string;
  photographerId: string;
  name: string;
  declaredBytes: number;
  declaredSha256?: string;
}
export interface Submission {
  id: string;
  seq: number;
  projectId: string;
  photographerId: string;
  name: string;
  declaredBytes: number;
  declaredSha256: string | null;
  sourceKind: 'studio_contribution';
  state: 'awaiting_upload' | UploadState;
  createdAt: number;
}
export interface StudioRegistry {
  createPhotographer(name: string): Photographer;
  createProject(name: string): StudioProject;
  createSubmission(input: CreateSubmissionInput, idempotencyKey: string): { submission: Submission; replayed: boolean };
  getSubmission(id: string): Submission | null;
  listSubmissions(after: number, limit: number): { items: Submission[]; nextAfter: number | null };
  listPhotographers(after: number, limit: number): NamedRecordPage;
  listProjects(after: number, limit: number): NamedRecordPage;
}
import type { UploadState } from '../intake/intakeTypes';
import type { NamedRecordPage } from '../../shared/batchDtos';

