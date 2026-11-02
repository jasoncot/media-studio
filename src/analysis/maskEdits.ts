import type { MaskOperation } from '../../shared/analysisDtos';
import type { Point } from '../../shared/geometryTypes';
import { validateRect } from '../../shared/geometry';
import type { Bounds } from '../../shared/geometry';
import { StudioError } from '../errors';
export function maskPointCount(operation: MaskOperation): number { return operation.kind === 'rectangle' ? 2 : operation.points.length; }
export function validateMaskOperations(value: unknown, bounds: Bounds): MaskOperation[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 32) throw new StudioError(422, 'mask_edit_limit');
  let count = 0;
  const operations: MaskOperation[] = [];
  for (const item of value as unknown[]) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new StudioError(422, 'invalid_mask_geometry');
    const op = item as Record<string, unknown>;
    if (op.mode !== 'exclude' && op.mode !== 'restore') throw new StudioError(422, 'invalid_mask_geometry');
    let operation: MaskOperation;
    try {
      if (op.kind === 'rectangle') {
        if (Object.keys(op).some(key => !['kind', 'mode', 'box'].includes(key))) throw new Error('unknown_mask_field');
        operation = { kind: 'rectangle', mode: op.mode, box: validateRect(op.box, bounds) };
      } else if (op.kind === 'polygon' || op.kind === 'brush') {
        if (Object.keys(op).some(key => !['kind', 'mode', 'points', ...(op.kind === 'brush' ? ['radius'] : [])].includes(key))) throw new Error('unknown_mask_field');
        if (!Array.isArray(op.points) || op.points.length < (op.kind === 'polygon' ? 3 : 1)) throw new Error('invalid_mask_points');
        if (op.points.length > 128) throw new StudioError(422, 'mask_edit_limit');
        const points: Point[] = (op.points as unknown[]).map(point => {
          if (!point || typeof point !== 'object' || Array.isArray(point)) throw new Error('invalid_mask_point');
          const p = point as Record<string, unknown>;
          if (Object.keys(p).some(key => key !== 'x' && key !== 'y') || typeof p.x !== 'number' || typeof p.y !== 'number' || !Number.isFinite(p.x) || !Number.isFinite(p.y) || p.x < 0 || p.y < 0 || p.x > bounds.width || p.y > bounds.height) throw new Error('invalid_mask_point');
          return { x: p.x, y: p.y };
        });
        if (op.kind === 'polygon') operation = { kind: 'polygon', mode: op.mode, points };
        else {
          if (typeof op.radius !== 'number' || !Number.isFinite(op.radius) || op.radius <= 0 || op.radius > Math.max(bounds.width, bounds.height)) throw new Error('invalid_brush_radius');
          operation = { kind: 'brush', mode: op.mode, points, radius: op.radius };
        }
      } else throw new Error('invalid_mask_kind');
    } catch (error) { if (error instanceof StudioError) throw error; throw new StudioError(422, 'invalid_mask_geometry'); }
    count += maskPointCount(operation); if (count > 128) throw new StudioError(422, 'mask_edit_limit');
    operations.push(operation);
  }
  return operations;
}
