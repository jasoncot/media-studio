import { invertMatrix, mapPoint } from '../../shared/geometry';
import type { Matrix3, Point } from '../../shared/geometryTypes';
export function screenToUpright(matrix: Matrix3, point: Point): Point { return mapPoint(invertMatrix(matrix), point); }
export function normalizedPointer(point: Point, bounds: { width: number; height: number }): Point {
  return { x: Math.max(0, Math.min(bounds.width, point.x)), y: Math.max(0, Math.min(bounds.height, point.y)) };
}
