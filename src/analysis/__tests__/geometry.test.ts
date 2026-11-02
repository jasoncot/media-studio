import { describe, expect, it } from 'vitest';
import { defaultCrop, invertMatrix, mapPoint, multiplyMatrices, orientationTransform, rasterCrop, validateRect } from '../../../shared/geometry';

describe('upright source geometry', () => {
  it('allEightOrientationsRoundTrip', () => {
    const expected = [[20, 10], [80, 10], [80, 50], [20, 50], [10, 20], [50, 20], [50, 80], [10, 80]];
    for (let exif = 1; exif <= 8; exif++) {
      const transform = orientationTransform(100, 60, exif);
      expect([transform.width, transform.height]).toEqual(exif >= 5 ? [60, 100] : [100, 60]);
      expect(mapPoint(transform.matrix, { x: 20, y: 10 })).toEqual({ x: expected[exif - 1][0], y: expected[exif - 1][1] });
      const point = mapPoint(invertMatrix(transform.matrix), { x: expected[exif - 1][0], y: expected[exif - 1][1] });
      expect(point.x).toBeCloseTo(20); expect(point.y).toBeCloseTo(10);
    }
  });
  it('mirroredPreviewSelectionHitsTheSource', () => {
    const orientation = orientationTransform(100, 60, 2);
    const display = multiplyMatrices([2, 0, 10, 0, 2, 20, 0, 0, 1], orientation.matrix);
    expect(mapPoint(display, { x: 20, y: 10 })).toEqual({ x: 170, y: 40 });
    expect(mapPoint(invertMatrix(display), { x: 170, y: 40 })).toEqual({ x: 20, y: 10 });
    expect(mapPoint(invertMatrix([0.5, 0, 0, 0, 0.5, 50, 0, 0, 1]), { x: 100, y: 100 })).toEqual({ x: 200, y: 100 });
  });
  it('usesThePinnedCropMarginAndHalfOpenRasterEdges', () => {
    expect(defaultCrop({ x: 100, y: 100, width: 100, height: 100 }, { width: 1000, height: 1000 })).toEqual({ x: 85, y: 85, width: 130, height: 130 });
    expect(rasterCrop({ x: 99.8, y: 1.2, width: 0.4, height: 2.6 }, { width: 100, height: 10 })).toEqual({ x: 99, y: 1, width: 1, height: 3 });
    expect(rasterCrop(defaultCrop({ x: 0, y: 0, width: 10, height: 10 }, { width: 100, height: 100 }), { width: 100, height: 100 })).toEqual({ x: 0, y: 0, width: 12, height: 12 });
  });
  it('rejectsNonfiniteUnboundedAndEmptyGeometry', () => {
    for (const box of [{ x: NaN, y: 0, width: 1, height: 1 }, { x: 0, y: 0, width: Infinity, height: 1 }, { x: -1, y: 0, width: 1, height: 1 }, { x: 0, y: 0, width: 0, height: 1 }, { x: 1e20, y: 0, width: 1, height: 1 }]) expect(() => validateRect(box, { width: 100, height: 100 })).toThrow();
    expect(() => rasterCrop({ x: 101, y: 0, width: 2, height: 2 }, { width: 100, height: 100 })).toThrow();
    expect(() => invertMatrix([0, 0, 0, 0, 0, 0, 0, 0, 1])).toThrow();
    expect(() => orientationTransform(100, 60, 9)).toThrow();
  });
  it('rejectsUnknownRectangleFieldsBeforeTheyEnterAReview', () => {
    expect(() => validateRect({ x: 0, y: 0, width: 1, height: 1, profileRef: 'untrusted-extra-field' }, { width: 10, height: 10 })).toThrow('invalid_rect');
  });
});
