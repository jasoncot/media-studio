import type { MaskOperation } from '../../shared/analysisDtos';
import type { Bounds } from '../../shared/geometry';
import type { Point, Rect } from '../../shared/geometryTypes';
import { validateRect } from '../../shared/geometry';
import { maskPointCount, validateMaskOperations } from '../analysis/maskEdits';

function gridBounds(grid: Bounds): void {
  if (![grid.width, grid.height].every(n => Number.isSafeInteger(n) && n > 0 && n <= 1280)) throw new Error('invalid_mask_grid');
}
function maskPixels(base: Uint8Array, grid: Bounds): Buffer {
  gridBounds(grid);
  if (base.length !== grid.width * grid.height || base.some(value => value !== 0 && value !== 255)) throw new Error('invalid_mask_pixels');
  return Buffer.from(base);
}
export function automaticMargin(grid: Bounds): number { gridBounds(grid); return Math.max(2, Math.ceil(0.01 * Math.max(grid.width, grid.height))); }
export function expandAutomaticMask(base: Uint8Array, grid: Bounds, boxes: Rect[]): Buffer {
  const pixels = maskPixels(base, grid), margin = automaticMargin(grid);
  if (boxes.length > 512) throw new Error('region_limit');
  for (const box of boxes) {
    validateRect(box, grid);
    for (let y = Math.floor(box.y); y < Math.ceil(box.y + box.height); y++) pixels.fill(255, y * grid.width + Math.floor(box.x), y * grid.width + Math.ceil(box.x + box.width));
  }
  // Separable square dilation: each pixel is visited a constant number of times.
  const horizontal = Buffer.alloc(pixels.length), result = Buffer.alloc(pixels.length);
  for (let y = 0; y < grid.height; y++) {
    let count = 0;
    for (let x = -margin; x < grid.width; x++) {
      if (x + margin < grid.width && pixels[y * grid.width + x + margin]) count++;
      if (x - margin - 1 >= 0 && pixels[y * grid.width + x - margin - 1]) count--;
      if (x >= 0) horizontal[y * grid.width + x] = count ? 255 : 0;
    }
  }
  for (let x = 0; x < grid.width; x++) {
    let count = 0;
    for (let y = -margin; y < grid.height; y++) {
      if (y + margin < grid.height && horizontal[(y + margin) * grid.width + x]) count++;
      if (y - margin - 1 >= 0 && horizontal[(y - margin - 1) * grid.width + x]) count--;
      if (y >= 0) result[y * grid.width + x] = count ? 255 : 0;
    }
  }
  return result;
}
function segmentDistanceSquared(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x, dy = b.y - a.y;
  const t = dx || dy ? Math.min(1, Math.max(0, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy))) : 0;
  return (p.x - a.x - t * dx) ** 2 + (p.y - a.y - t * dy) ** 2;
}
export function rasterMask(base: Uint8Array, grid: Bounds, upright: Bounds, operations: MaskOperation[]): Buffer {
  const pixels = maskPixels(base, grid); validateRect({ x: 0, y: 0, ...upright }, upright);
  if (operations.length > 1024) throw new Error('mask_edit_limit');
  let points = 0, work = 0;
  for (const value of operations) {
    const op = validateMaskOperations([value], upright)[0]; points += maskPointCount(op);
    if (points > 32_768) throw new Error('mask_edit_limit');
    const radius = op.kind === 'brush' ? op.radius : 0;
    const box = op.kind === 'rectangle' ? op.box : {
      x: Math.min(...op.points.map(p => p.x)) - radius, y: Math.min(...op.points.map(p => p.y)) - radius,
      width: Math.max(...op.points.map(p => p.x)) - Math.min(...op.points.map(p => p.x)) + 2 * radius,
      height: Math.max(...op.points.map(p => p.y)) - Math.min(...op.points.map(p => p.y)) + 2 * radius,
    };
    const left = Math.max(0, Math.floor(box.x * grid.width / upright.width)), top = Math.max(0, Math.floor(box.y * grid.height / upright.height));
    const right = Math.min(grid.width, Math.ceil((box.x + box.width) * grid.width / upright.width)), bottom = Math.min(grid.height, Math.ceil((box.y + box.height) * grid.height / upright.height));
    work += Math.max(0, right - left) * Math.max(0, bottom - top) * (op.kind === 'rectangle' ? 1 : op.points.length);
    if (work > 32_000_000) throw new Error('mask_edit_too_complex');
    for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) {
      const p = { x: (x + 0.5) * upright.width / grid.width, y: (y + 0.5) * upright.height / grid.height };
      let inside = false;
      if (op.kind === 'rectangle') inside = p.x >= box.x && p.y >= box.y && p.x < box.x + box.width && p.y < box.y + box.height;
      else if (op.kind === 'brush') inside = op.points.some((point, i) => segmentDistanceSquared(p, point, op.points[Math.max(0, i - 1)]) <= op.radius ** 2);
      else for (let i = 0, j = op.points.length - 1; i < op.points.length; j = i++) {
        const a = op.points[i], b = op.points[j];
        if ((a.y > p.y) !== (b.y > p.y) && p.x < (b.x - a.x) * (p.y - a.y) / (b.y - a.y) + a.x) inside = !inside;
      }
      if (inside) pixels[y * grid.width + x] = op.mode === 'exclude' ? 255 : 0;
    }
  }
  return pixels;
}
