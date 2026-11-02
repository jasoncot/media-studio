import type { Matrix3, Point, Rect } from './geometryTypes';
export interface Bounds { width: number; height: number }
function bounds(value: Bounds): void {
  if (!Number.isSafeInteger(value.width) || !Number.isSafeInteger(value.height) || value.width < 1 || value.height < 1 || value.width * value.height > 64_000_000) throw new Error('invalid_geometry_bounds');
}
function finiteRect(value: unknown): Rect {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !['x', 'y', 'width', 'height'].includes(key))) throw new Error('invalid_rect');
  const rect = value as Rect;
  if (![rect.x, rect.y, rect.width, rect.height].every(n => typeof n === 'number' && Number.isFinite(n)) || rect.width <= 0 || rect.height <= 0) throw new Error('invalid_rect');
  return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
}
export function validateRect(value: unknown, limit: Bounds): Rect {
  bounds(limit); const rect = finiteRect(value);
  if (rect.x < 0 || rect.y < 0 || rect.x + rect.width > limit.width || rect.y + rect.height > limit.height) throw new Error('invalid_rect');
  return rect;
}
export function rasterCrop(value: Rect, limit: Bounds): Rect {
  bounds(limit); const rect = finiteRect(value);
  const x = Math.max(0, Math.floor(rect.x)), y = Math.max(0, Math.floor(rect.y));
  const right = Math.min(limit.width, Math.ceil(rect.x + rect.width)), bottom = Math.min(limit.height, Math.ceil(rect.y + rect.height));
  if (right <= x || bottom <= y) throw new Error('empty_crop');
  return { x, y, width: right - x, height: bottom - y };
}
export function defaultCrop(value: Rect, limit: Bounds): Rect {
  const box = validateRect(value, limit), dx = box.width * 0.15, dy = box.height * 0.15;
  const x = Math.max(0, box.x - dx), y = Math.max(0, box.y - dy);
  return { x, y, width: Math.min(limit.width, box.x + box.width + dx) - x, height: Math.min(limit.height, box.y + box.height + dy) - y };
}
function validateMatrix(matrix: Matrix3): void {
  if (matrix.length !== 9 || !matrix.every(Number.isFinite) || matrix[6] !== 0 || matrix[7] !== 0 || matrix[8] !== 1) throw new Error('invalid_transform');
}
export function mapPoint(matrix: Matrix3, point: Point): Point {
  validateMatrix(matrix);
  const x = matrix[0] * point.x + matrix[1] * point.y + matrix[2], y = matrix[3] * point.x + matrix[4] * point.y + matrix[5];
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('invalid_point');
  return { x, y };
}
export function invertMatrix(matrix: Matrix3): Matrix3 {
  validateMatrix(matrix); const [a, b, c, d, e, f] = matrix, det = a * e - b * d;
  if (!Number.isFinite(det) || det === 0) throw new Error('singular_transform');
  return [e / det, -b / det, (b * f - e * c) / det, -d / det, a / det, (d * c - a * f) / det, 0, 0, 1];
}
export function multiplyMatrices(left: Matrix3, right: Matrix3): Matrix3 {
  validateMatrix(left); validateMatrix(right);
  return [left[0] * right[0] + left[1] * right[3], left[0] * right[1] + left[1] * right[4], left[0] * right[2] + left[1] * right[5] + left[2], left[3] * right[0] + left[4] * right[3], left[3] * right[1] + left[4] * right[4], left[3] * right[2] + left[4] * right[5] + left[5], 0, 0, 1];
}
export function orientationTransform(width: number, height: number, exif: number): { matrix: Matrix3; width: number; height: number } {
  bounds({ width, height });
  const matrices: Matrix3[] = [[1, 0, 0, 0, 1, 0, 0, 0, 1], [-1, 0, width, 0, 1, 0, 0, 0, 1], [-1, 0, width, 0, -1, height, 0, 0, 1], [1, 0, 0, 0, -1, height, 0, 0, 1], [0, 1, 0, 1, 0, 0, 0, 0, 1], [0, -1, height, 1, 0, 0, 0, 0, 1], [0, -1, height, -1, 0, width, 0, 0, 1], [0, 1, 0, -1, 0, width, 0, 0, 1]];
  if (!Number.isInteger(exif) || exif < 1 || exif > 8) throw new Error('invalid_orientation');
  return { matrix: matrices[exif - 1], width: exif >= 5 ? height : width, height: exif >= 5 ? width : height };
}
