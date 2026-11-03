import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import golden from '../../../python/tests/mask-golden.json';
import { automaticMargin, expandAutomaticMask, rasterMask } from '../../workers/maskRasterizer';
import type { MaskOperation } from '../../../shared/analysisDtos';

describe('canonical source-coordinate masks', () => {
  it('matchesSharedPythonAutomaticMaskChecksums', () => {
    for (const vector of golden) {
      const raw = new Uint8Array(vector.width * vector.height);
      for (const index of vector.foregroundIndices) raw[index] = 255;
      const pixels = expandAutomaticMask(raw, vector, vector.boxes);
      expect(pixels.toString('hex'), vector.name).toBe(vector.expectedHex);
      expect(createHash('sha256').update(pixels).digest('hex')).toBe(vector.sha256);
    }
  });
  it('maskRasterizationIsCanonical', () => {
    const grid = { width: 4, height: 2 }, upright = { width: 40, height: 20 };
    const operations: MaskOperation[] = [
      { kind: 'rectangle', mode: 'exclude', box: { x: 0, y: 0, width: 20, height: 20 } },
      { kind: 'rectangle', mode: 'restore', box: { x: 0, y: 10, width: 10, height: 10 } },
    ];
    expect([...rasterMask(new Uint8Array(8), grid, upright, operations)]).toEqual([255, 255, 0, 0, 0, 255, 0, 0]);
  });
  it('usesRoundBrushesAndEvenOddPolygons', () => {
    const size = { width: 5, height: 5 };
    const brush = rasterMask(new Uint8Array(25), size, size, [{ kind: 'brush', mode: 'exclude', points: [{ x: 2.5, y: 2.5 }], radius: 1 }]);
    expect([...brush].filter(Boolean)).toHaveLength(5);
    const polygon = rasterMask(new Uint8Array(25), size, size, [{ kind: 'polygon', mode: 'exclude', points: [{ x: 0, y: 0 }, { x: 5, y: 5 }, { x: 0, y: 5 }, { x: 5, y: 0 }] }]);
    expect(polygon[2]).toBe(255); expect(polygon[10]).toBe(0);
  });
  it('expandsAutomaticMasksOnceBeforeManualRestore', () => {
    expect(automaticMargin({ width: 1280, height: 720 })).toBe(13);
    const size = { width: 7, height: 3 }, raw = new Uint8Array(21); raw[10] = 255;
    const automatic = expandAutomaticMask(raw, size, []);
    expect([...automatic]).toEqual([0, 255, 255, 255, 255, 255, 0, 0, 255, 255, 255, 255, 255, 0, 0, 255, 255, 255, 255, 255, 0]);
    const restored = rasterMask(automatic, size, size, [{ kind: 'rectangle', mode: 'restore', box: { x: 3, y: 0, width: 1, height: 3 } }]);
    expect(restored[10]).toBe(0); expect(restored[0]).toBe(0);
  });
  it('rejectsNonBinaryMasksAndExcessiveRasterWork', () => {
    expect(() => rasterMask(Uint8Array.from([3]), { width: 1, height: 1 }, { width: 1, height: 1 }, [])).toThrow('invalid_mask_pixels');
    const size = { width: 1280, height: 1280 };
    const operations: MaskOperation[] = Array.from({ length: 20 }, () => ({ kind: 'rectangle', mode: 'exclude', box: { x: 0, y: 0, width: 1280, height: 1280 } }));
    expect(() => rasterMask(new Uint8Array(1280 * 1280), size, size, operations)).toThrow('mask_edit_too_complex');
  });
});
