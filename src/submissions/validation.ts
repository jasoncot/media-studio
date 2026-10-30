import { StudioError } from '../errors';
import type { CreateSubmissionInput } from './submissionTypes';

export function requireUuid(value: unknown, code: string): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)) throw new StudioError(400, code);
  return value;
}

export function parseDisplayName(value: unknown): string {
  if (typeof value !== 'string' || [...value].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) throw new StudioError(400, 'invalid_display_name');
  const name = value.trim();
  if (!name || [...name].length > 128) throw new StudioError(400, 'invalid_display_name');
  return name;
}

export function parseCreateSubmission(value: unknown): CreateSubmissionInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new StudioError(400, 'invalid_submission');
  const input = value as Record<string, unknown>;
  const allowed = ['projectId', 'photographerId', 'name', 'declaredBytes', 'declaredSha256'];
  if (Object.keys(input).some(key => !allowed.includes(key))) throw new StudioError(400, 'unknown_submission_field');
  const projectId = requireUuid(input.projectId, 'invalid_project_id');
  const photographerId = requireUuid(input.photographerId, 'invalid_photographer_id');
  const name = parseDisplayName(input.name);
  const declaredBytes = input.declaredBytes;
  if (typeof declaredBytes !== 'number' || !Number.isSafeInteger(declaredBytes) || declaredBytes < 1 || declaredBytes > 1_000_000_000) throw new StudioError(400, 'invalid_declared_bytes');
  const declaredSha256 = input.declaredSha256;
  if (declaredSha256 !== undefined && (typeof declaredSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(declaredSha256))) throw new StudioError(400, 'invalid_declared_sha256');
  return { projectId, photographerId, name, declaredBytes, ...(declaredSha256 === undefined ? {} : { declaredSha256 }) };
}
