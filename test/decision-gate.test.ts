import { describe, expect, it } from 'vitest';
import type { ProjectedAtlasView } from '../src/core/consolidate';
import {
  buildObliqueCeilingGuard,
  buildSilhouetteEdgeGuardMask,
  composeSideBySideStrip,
  detectViewPartOutliers,
  evaluateViewDecisionGate,
  parseVlmJudgeJson,
  updatePartAppearanceBank,
} from '../src/core/decision-gate';

function fillRect(
  rgba: Uint8ClampedArray,
  w: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  fn: (x: number, y: number) => [number, number, number],
) {
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const [r, g, b] = fn(x, y);
      const o = 4 * (y * w + x);
      rgba[o] = r; rgba[o + 1] = g; rgba[o + 2] = b; rgba[o + 3] = 255;
    }
  }
}

describe('4-Layer Per-View Decision Gate & Multi-View Misprojection Healer', () => {
  it('guards depth-silhouette discontinuities without masking smooth interior geometry', () => {
    const W = 24, H = 24, N = W * H;
    const depth = new Float32Array(N).fill(3.0);
    const geom = new Uint8Array(N).fill(1);
    // Right half is background wall at 8m behind foreground column at 3m
    for (let y = 0; y < H; y++) for (let x = 12; x < W; x++) depth[y * W + x] = 8.0;

    const mask = buildSilhouetteEdgeGuardMask(depth, geom, W, H, { radiusPx: 2, depthJump: 0.08 });
    expect(mask[12 * W + 12]).toBe(1); // far side directly behind silhouette
    expect(mask[12 * W + 13]).toBe(1); // within 2-px far-side guard
    expect(mask[12 * W + 4]).toBe(0);  // clean interior of foreground column
    expect(mask[12 * W + 20]).toBe(0); // clean interior of background wall
  });

  it('rejects shallow oblique projections onto downward-facing ceilings while keeping walls and head-on ceilings', () => {
    const nrm = new Float32Array([
      0, -1, 0, 1, // ceiling oblique -> reject
      0, -1, 0, 1, // ceiling head-on -> keep
      0, 0, 1, 1,  // wall oblique -> keep (handled by minCos)
      0, 1, 0, 1,  // floor -> keep
    ]);
    const cos = new Float32Array([0.18, 0.72, 0.20, 0.25]);
    const geom = new Uint8Array([1, 1, 1, 1]);
    const guard = buildObliqueCeilingGuard(nrm, cos, geom, 0.38);
    expect([...guard]).toEqual([1, 0, 0, 0]);
  });

  it('catches cross-part floor-on-fountain material bleed via PartAppearanceBank and masks ONLY the bad part', async () => {
    const S = 64, N = S * S;
    const clay = new Uint8ClampedArray(N * 4);
    const state = new Uint8ClampedArray(N * 4);
    const depth = new Float32Array(N).fill(6.0);
    const nrm = new Float32Array(N * 4);
    const cos = new Float32Array(N).fill(0.85);
    const geom = new Uint8Array(N).fill(1);
    const unk = new Uint8Array(N).fill(1);
    const labels = ['zellige floor', 'fountain basin'];

    // Background = part 0 (`zellige floor`, depth 6m, normal up [0,1,0])
    // Center 24×24 box = part 1 (`fountain basin`, depth 2.5m, normal front [0,0,1])
    for (let y = 0; y < S; y++) {
      for (let x = 0; x < S; x++) {
        const i = y * S + x;
        clay[4 * i] = clay[4 * i + 1] = clay[4 * i + 2] = 140; clay[4 * i + 3] = 255;
        state[4 * i] = state[4 * i + 1] = state[4 * i + 2] = 140; state[4 * i + 3] = 255;
        const inFountain = x >= 20 && x < 44 && y >= 20 && y < 44;
        depth[i] = inFountain ? 2.5 : 6.0;
        if (inFountain) nrm.set([0, 0, 1, 2], 4 * i); // partId = 1
        else nrm.set([0, 1, 0, 1], 4 * i);            // partId = 0
      }
    }

    const zelligeTile = (x: number, y: number): [number, number, number] =>
      (((x >> 2) + (y >> 2)) & 1) === 0 ? [28, 76, 168] : [220, 175, 42];
    const whiteMarble = (x: number, y: number): [number, number, number] => {
      const v = 212 + ((x + y) % 7);
      return [v, v - 2, v - 5];
    };

    // Hero view v0: clean vivid blue/gold zellige floor + crisp white Carrara marble fountain
    const heroGen = new Uint8ClampedArray(N * 4);
    fillRect(heroGen, S, 0, 0, S, S, zelligeTile);
    fillRect(heroGen, S, 20, 20, 44, 44, whiteMarble);

    const bank = updatePartAppearanceBank(undefined, heroGen, nrm, geom, S, S);
    const goodGate = await evaluateViewDecisionGate({
      clay, state, gen: heroGen, depth, nrm, cos, geometry: geom, unknown: unk, labels, size: S, partBank: bank,
    });
    expect(goodGate.decision).toBe('accept');
    expect(goodGate.badParts).toEqual([]);

    // Rogue view v1: paints the vivid blue/gold zellige floor STRAIGHT ACROSS the vertical marble fountain!
    const rogueGen = new Uint8ClampedArray(N * 4);
    fillRect(rogueGen, S, 0, 0, S, S, zelligeTile);
    const badGate = await evaluateViewDecisionGate({
      clay, state, gen: rogueGen, depth, nrm, cos, geometry: geom, unknown: unk, labels, size: S, partBank: bank,
    });
    expect(badGate.decision).toBe('mask_parts');
    expect(badGate.badParts).toContain('fountain basin');
    expect(badGate.badParts).not.toContain('zellige floor');
    expect(badGate.dropMask[32 * S + 32]).toBe(1); // fountain center masked out!
    expect(badGate.dropMask[8 * S + 8]).toBe(0);   // clean floor kept!
  });

  it('integrates VLM pairwise [Clay/State | Gen] decision judge & parses fenced JSON cleanly', async () => {
    const parsed = parseVlmJudgeJson('```json\n{"decision":"mask_parts","badParts":["horseshoe arches"],"confidence":0.92,"reason":"warped arch"}\n```');
    expect(parsed.decision).toBe('mask_parts');
    expect(parsed.badParts).toEqual(['horseshoe arches']);
    expect(parsed.confidence).toBeCloseTo(0.92);

    const S = 32, N = S * S;
    const rgba = new Uint8ClampedArray(N * 4).fill(180);
    const strip = composeSideBySideStrip(rgba, rgba, S, S, 32);
    expect(strip.width).toBe(68);
    expect(strip.height).toBe(32);

    const nrm = new Float32Array(N * 4);
    for (let i = 0; i < N; i++) nrm.set([0, 0, 1, 1], 4 * i);
    const res = await evaluateViewDecisionGate({
      clay: rgba,
      state: rgba,
      gen: rgba,
      depth: new Float32Array(N).fill(4),
      nrm,
      cos: new Float32Array(N).fill(0.9),
      geometry: new Uint8Array(N).fill(1),
      unknown: new Uint8Array(N).fill(1),
      labels: ['horseshoe arches'],
      size: S,
      opts: {
        vlmJudge: async () => ({
          decision: 'retry',
          badParts: ['horseshoe arches'],
          confidence: 0.9,
          reason: 'perspective shifted on upper arch',
        }),
      },
    });
    expect(res.decision).toBe('retry');
    expect(res.vlmVerdict?.reason).toContain('perspective shifted');
  });

  it('detects surgical per-(view, part) consensus outliers without dropping clean parts of the same view', () => {
    const G = 16, N = G * G;
    const pos = new Float32Array(N * 4);
    const nrm = new Float32Array(N * 4);
    // Top half = part 0 (`fountain basin`, 128 texels); bottom half = part 1 (`tadelakt walls`, 128 texels)
    for (let y = 0; y < G; y++) {
      for (let x = 0; x < G; x++) {
        const i = y * G + x;
        pos.set([x * 0.2, y * 0.2, 0, y < 8 ? 1 : 2], 4 * i);
        nrm.set([0, 0, 1, 1], 4 * i);
      }
    }

    const makeProj = (fountainRgb: [number, number, number], wallRgb: [number, number, number]): ProjectedAtlasView => {
      const rgba = new Uint8ClampedArray(N * 4);
      const weight = new Float32Array(N).fill(0.5);
      for (let y = 0; y < G; y++) {
        const [r, g, b] = y < 8 ? fountainRgb : wallRgb;
        for (let x = 0; x < G; x++) {
          const o = 4 * (y * G + x);
          rgba[o] = r; rgba[o + 1] = g; rgba[o + 2] = b; rgba[o + 3] = 255;
        }
      }
      return { rgba, weight };
    };

    // Views 0, 1, 2 all agree: fountain = white marble [215, 212, 206], wall = rose plaster [190, 130, 110].
    // View 3 agrees on wall [188, 128, 108], BUT paints bright cobalt floor tiles [30, 75, 195] onto fountain!
    const projected = [
      makeProj([215, 212, 206], [190, 130, 110]),
      makeProj([212, 210, 204], [192, 132, 112]),
      makeProj([218, 214, 208], [186, 127, 107]),
      makeProj([30, 75, 195], [188, 128, 108]),
    ];

    const report = detectViewPartOutliers(projected, pos, nrm, ['fountain basin', 'tadelakt walls']);
    expect(report.dropViewParts).toHaveLength(1);
    expect(report.dropViewParts[0].view).toBe(3);
    expect(report.dropViewParts[0].partName).toBe('fountain basin');
    expect(report.dropViewParts[0].rmse).toBeGreaterThan(80);
    // View 3's wall is completely clean, so whole-view dropViews stays empty!
    expect(report.dropViews).toEqual([]);
  });

  it('maintains high silhouette edge recall at stride=2 resolutions (>= 512 px)', async () => {
    const S = 512, N = S * S;
    const clay = new Uint8ClampedArray(N * 4).fill(140);
    const state = new Uint8ClampedArray(N * 4).fill(140);
    const gen = new Uint8ClampedArray(N * 4);
    const depth = new Float32Array(N).fill(6.0);
    const nrm = new Float32Array(N * 4);
    const cos = new Float32Array(N).fill(0.9);
    const geom = new Uint8Array(N).fill(1);
    const unk = new Uint8Array(N).fill(1);
    for (let y = 0; y < S; y++) {
      for (let x = 0; x < S; x++) {
        const i = y * S + x;
        const left = x < S / 2;
        depth[i] = left ? 2.5 : 6.5;
        nrm.set(left ? [0, 0, 1, 1] : [0, 0, 1, 2], 4 * i);
        const o = 4 * i;
        gen[o] = left ? 220 : 40;
        gen[o + 1] = left ? 210 : 80;
        gen[o + 2] = left ? 195 : 170;
        gen[o + 3] = 255;
      }
    }
    const res = await evaluateViewDecisionGate({
      clay, state, gen, depth, nrm, cos, geometry: geom, unknown: unk,
      labels: ['marble column', 'zellige wall'], size: S,
    });
    expect(res.silhouetteRecall).toBeGreaterThan(0.9);
    expect(res.decision).toBe('accept');
  });
});
