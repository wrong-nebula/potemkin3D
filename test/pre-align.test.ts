import { describe, expect, it } from 'vitest';
import { preAlignGeneratedView } from '../src/core/pre-align';

/** Render synthetic circular hex-bolt + flange groove test pattern into RGBA8 & 3D G-buffers. */
function makeBoltScene(size: number, shiftFn: (x: number, y: number) => [number, number], recolor = false) {
  const rgba = new Uint8ClampedArray(size * size * 4);
  const geometry = new Uint8Array(size * size);
  const depth = new Float32Array(size * size);
  const nrm = new Float32Array(size * size * 4);

  const cx = size * 0.5, cy = size * 0.5;
  const rOuter = size * 0.42;
  const rInner = size * 0.24;
  const bolts: [number, number][] = [];
  for (let k = 0; k < 8; k++) {
    const a = (k * Math.PI * 2) / 8;
    bolts.push([cx + Math.cos(a) * size * 0.33, cy + Math.sin(a) * size * 0.33]);
  }
  const boltR = size * 0.045;

  const sampleFeature = (x: number, y: number) => {
    const dist = Math.hypot(x - cx, y - cy);
    if (dist > rOuter || dist < rInner * 0.7) return { geo: 0, bolt: false, groove: false };
    for (const [bx, by] of bolts) {
      if (Math.hypot(x - bx, y - by) <= boltR) return { geo: 1, bolt: true, groove: false };
    }
    const groove = dist >= rInner && dist <= rInner + size * 0.06 && Math.floor((dist - rInner) / 3) % 2 === 0;
    return { geo: 1, bolt: false, groove };
  };

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      const o = 4 * i;
      const fGeo = sampleFeature(x, y);
      geometry[i] = fGeo.geo;
      depth[i] = fGeo.geo ? (fGeo.bolt ? 2.16 : 2.20) : 0;
      nrm[o] = 0; nrm[o + 1] = 0; nrm[o + 2] = fGeo.geo ? 1 : 0;
      nrm[o + 3] = fGeo.geo ? (fGeo.bolt ? 3 : 2) : 0;

      const [sx, sy] = shiftFn(x, y);
      const fImg = sampleFeature(x - sx, y - sy);
      if (!fImg.geo) {
        rgba[o] = 195; rgba[o + 1] = 200; rgba[o + 2] = 208; rgba[o + 3] = 255;
      } else if (fImg.bolt) {
        // Different weathered steel color vs clean grey guide when `recolor = true`
        rgba[o] = recolor ? 132 : 175;
        rgba[o + 1] = recolor ? 118 : 178;
        rgba[o + 2] = recolor ? 105 : 182;
        rgba[o + 3] = 255;
      } else if (fImg.groove) {
        rgba[o] = recolor ? 115 : 145;
        rgba[o + 1] = recolor ? 108 : 148;
        rgba[o + 2] = recolor ? 100 : 150;
        rgba[o + 3] = 255;
      } else {
        rgba[o] = recolor ? 46 : 62;
        rgba[o + 1] = recolor ? 54 : 68;
        rgba[o + 2] = recolor ? 52 : 70;
        rgba[o + 3] = 255;
      }
    }
  }
  return { rgba, geometry, depth, nrm, bolts, boltR };
}

describe('Per-view local edge-guided pre-alignment (#2)', () => {
  it('snaps a shifted weathered bolt/flange image back onto 3D geometry and raises edge NCC', () => {
    const S = 256;
    const clayScene = makeBoltScene(S, () => [0, 0], false);
    // Simulate generator shifting the bolts/flange (+3px X, -2px Y) AND completely changing weathered color
    const genScene = makeBoltScene(S, () => [3, -2], true);

    const res = preAlignGeneratedView({
      gen: genScene.rgba,
      clay: clayScene.rgba,
      geometry: clayScene.geometry,
      depth: clayScene.depth,
      nrm: clayScene.nrm,
      size: S,
      opts: { maxShiftPx: 16, workSize: 256, grid: 16, minGain: 0.015 },
    });

    expect(res.applied).toBe(true);
    expect(res.activeCells).toBeGreaterThan(4);
    expect(res.edgeCorrAfter).toBeGreaterThan(res.edgeCorrBefore + 0.05);
    expect(res.meanShiftPx).toBeGreaterThan(1.0);
    expect(res.maxShiftPx).toBeLessThanOrEqual(4.5);
  });

  it('handles opposing local shifts across left and right halves of the image', () => {
    const S = 256;
    const clayScene = makeBoltScene(S, () => [0, 0], false);
    // Left side shifted -3px, right side shifted +3px (simulates generator expanding flange diameter!)
    const genScene = makeBoltScene(S, (x) => [x < S / 2 ? -3 : 3, 0], true);

    const res = preAlignGeneratedView({
      gen: genScene.rgba,
      clay: clayScene.rgba,
      geometry: clayScene.geometry,
      depth: clayScene.depth,
      nrm: clayScene.nrm,
      size: S,
      opts: { maxShiftPx: 16, workSize: 256, grid: 16, minGain: 0.015 },
    });

    expect(res.applied).toBe(true);
    expect(res.edgeCorrAfter).toBeGreaterThan(res.edgeCorrBefore + 0.05);
  });

  it('leaves an already-aligned view untouched (zero distortion)', () => {
    const S = 256;
    const clayScene = makeBoltScene(S, () => [0, 0], false);
    const alignedGen = makeBoltScene(S, () => [0, 0], true);

    const res = preAlignGeneratedView({
      gen: alignedGen.rgba,
      clay: clayScene.rgba,
      geometry: clayScene.geometry,
      depth: clayScene.depth,
      nrm: clayScene.nrm,
      size: S,
      opts: { maxShiftPx: 12, workSize: 256, grid: 16 },
    });

    expect(res.applied).toBe(false);
    expect(res.meanShiftPx).toBe(0);
    expect(res.rgba).toEqual(alignedGen.rgba);
  });

  it('preserves already-known reprojected pixels bit-for-bit', () => {
    const S = 256;
    const clayScene = makeBoltScene(S, () => [0, 0], false);
    const genScene = makeBoltScene(S, () => [3, -2], true);
    const known = new Uint8Array(S * S);
    for (let y = 0; y < S; y++) {
      for (let x = 0; x < S / 2; x++) {
        if (clayScene.geometry[y * S + x]) known[y * S + x] = 1;
      }
    }

    const res = preAlignGeneratedView({
      gen: genScene.rgba,
      clay: clayScene.rgba,
      geometry: clayScene.geometry,
      known,
      depth: clayScene.depth,
      nrm: clayScene.nrm,
      size: S,
      opts: { maxShiftPx: 16, workSize: 256, grid: 16, minGain: 0.015 },
    });

    // Every single known pixel on the left half must stay 100% bit-for-bit identical!
    for (let i = 0; i < known.length; i++) {
      if (!known[i]) continue;
      const o = 4 * i;
      expect(res.rgba[o]).toBe(genScene.rgba[o]);
      expect(res.rgba[o + 1]).toBe(genScene.rgba[o + 1]);
      expect(res.rgba[o + 2]).toBe(genScene.rgba[o + 2]);
    }
  });
});
