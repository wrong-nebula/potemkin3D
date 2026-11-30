import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import {
  backProjectView,
  carveSilhouetteBleed,
  consolidateProjectedViews,
  type ProjectedAtlasView,
} from '../src/core/consolidate';
import {
  buildSilhouetteBleedUnassignedMask,
  buildSilhouetteEdgeGuardMask,
  evaluateViewDecisionGate,
} from '../src/core/decision-gate';
import { lookAt, makeCamera } from '../src/core/views';

function flatWallAtlas(size: number, halfExtent = 2, partId = 1) {
  const N = size * size;
  const pos = new Float32Array(N * 4);
  const nrm = new Float32Array(N * 4);
  const covered: number[] = [];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      const u = (x + 0.5) / size;
      const v = (y + 0.5) / size;
      pos[4 * i] = (u * 2 - 1) * halfExtent;
      pos[4 * i + 1] = (v * 2 - 1) * halfExtent;
      pos[4 * i + 2] = 0;
      pos[4 * i + 3] = partId;
      nrm[4 * i] = 0;
      nrm[4 * i + 1] = 0;
      nrm[4 * i + 2] = 1;
      nrm[4 * i + 3] = 1;
      covered.push(i);
    }
  }
  return { pos, nrm, covered: Int32Array.from(covered) };
}

function rgbRmse(rgba: Uint8ClampedArray, indices: number[], target: [number, number, number]): number {
  let sumSq = 0;
  for (const i of indices) {
    const p4 = 4 * i;
    const dr = rgba[p4] - target[0];
    const dg = rgba[p4 + 1] - target[1];
    const db = rgba[p4 + 2] - target[2];
    sumSq += (dr * dr + dg * dg + db * db) / 3;
  }
  return Math.sqrt(sumSq / Math.max(1, indices.length));
}

describe('InstanceRecon-inspired silhouette bleed unassigned mask (decision-gate)', () => {
  it('flags 6px outward foreground halo bleed + transition rim while keeping 0% interior false positives', () => {
    const W = 64, H = 64, N = W * H;
    const depth = new Float32Array(N);
    const geom = new Uint8Array(N).fill(1);
    const nrm = new Float32Array(N * 4);
    const gen = new Uint8ClampedArray(N * 4);

    // Foreground orange pillar (x < 24, depth 2.0m, part 0) occluding cool slate background wall (x >= 24, depth 6.0m, part 1).
    // Generated image drifts the pillar silhouette 6px outward (x in [24..29]) + 1px anti-aliased rim at x = 30.
    const fg: [number, number, number] = [230, 105, 30];
    const bg: [number, number, number] = [70, 95, 130];
    const bleedWidth = 6;

    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        const isFg = x < 24;
        depth[i] = isFg ? 2.0 : 6.0;
        nrm[4 * i + 2] = 1;
        nrm[4 * i + 3] = isFg ? 1 : 2;

        let r = bg[0], g = bg[1], b = bg[2];
        if (x < 24 + bleedWidth) {
          r = fg[0]; g = fg[1]; b = fg[2];
        } else if (x === 24 + bleedWidth) {
          // 50/50 anti-aliased shifted silhouette transition rim
          r = Math.round((fg[0] + bg[0]) * 0.5);
          g = Math.round((fg[1] + bg[1]) * 0.5);
          b = Math.round((fg[2] + bg[2]) * 0.5);
        }
        gen[4 * i] = r; gen[4 * i + 1] = g; gen[4 * i + 2] = b; gen[4 * i + 3] = 255;
      }
    }

    const legacyGuard = buildSilhouetteEdgeGuardMask(depth, geom, W, H, { radiusPx: 4, depthJump: 0.07, nrm });
    const bleedMask = buildSilhouetteBleedUnassignedMask(gen, depth, geom, W, H, { maxBandPx: 8, depthJump: 0.07, nrm });

    let bleedTotal = 0, legacyCaught = 0, bleedCaught = 0;
    let fgFalsePos = 0, bgCleanFalsePos = 0;
    for (let y = 2; y < H - 2; y++) {
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        if (x < 24) {
          if (bleedMask[i]) fgFalsePos++;
        } else if (x <= 24 + bleedWidth) {
          bleedTotal++;
          if (legacyGuard[i]) legacyCaught++;
          if (bleedMask[i]) bleedCaught++;
        } else {
          if (bleedMask[i]) bgCleanFalsePos++;
        }
      }
    }

    // Legacy 4px blind guard (seed + 4 rings = 5/7 = 71.4%) misses outer bleed + rim; adaptive band catches 100% with 0 FP.
    expect(legacyCaught / bleedTotal).toBeLessThan(0.75);
    expect(bleedCaught / bleedTotal).toBe(1);
    expect(fgFalsePos).toBe(0);
    expect(bgCleanFalsePos).toBe(0);
  });

  it('produces zero false positives on clean drift-free silhouettes even with textured brick backgrounds', () => {
    const W = 64, H = 64, N = W * H;
    const depth = new Float32Array(N);
    const geom = new Uint8Array(N).fill(1);
    const nrm = new Float32Array(N * 4);
    const gen = new Uint8ClampedArray(N * 4);

    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        const isFg = x < 24;
        depth[i] = isFg ? 2.0 : 6.0;
        nrm[4 * i + 2] = 1;
        nrm[4 * i + 3] = isFg ? 1 : 2;
        if (isFg) {
          gen[4 * i] = 225; gen[4 * i + 1] = 100; gen[4 * i + 2] = 35; gen[4 * i + 3] = 255;
        } else {
          // Textured background brick oscillation (+/- 12 RGB) cleanly aligned to x = 24
          const grain = ((x + y) & 1) ? 12 : -12;
          gen[4 * i] = 85 + grain;
          gen[4 * i + 1] = 105 + grain;
          gen[4 * i + 2] = 135 + grain;
          gen[4 * i + 3] = 255;
        }
      }
    }

    const bleedMask = buildSilhouetteBleedUnassignedMask(gen, depth, geom, W, H, { maxBandPx: 8, depthJump: 0.07, nrm });
    let flagged = 0;
    for (let i = 0; i < N; i++) if (bleedMask[i]) flagged++;
    expect(flagged).toBe(0);
  });

  it('catches shallow part-ID protrusion bleed (e.g. 4cm bolt over brass flange)', () => {
    const W = 64, H = 64, N = W * H;
    const depth = new Float32Array(N);
    const geom = new Uint8Array(N).fill(1);
    const nrm = new Float32Array(N * 4);
    const gen = new Uint8ClampedArray(N * 4);

    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        const isBolt = x >= 16 && x < 28 && y >= 16 && y < 48;
        const inHalo = x >= 28 && x < 33 && y >= 16 && y < 48;
        depth[i] = isBolt ? 1.0 : 1.04; // only 4cm step (< 0.18m architectural jump)
        nrm[4 * i + 2] = 1;
        nrm[4 * i + 3] = isBolt ? 2 : 1; // distinct part IDs
        const col = (isBolt || inHalo) ? [45, 50, 55] : [195, 165, 85];
        gen[4 * i] = col[0]; gen[4 * i + 1] = col[1]; gen[4 * i + 2] = col[2]; gen[4 * i + 3] = 255;
      }
    }

    const bleedMask = buildSilhouetteBleedUnassignedMask(gen, depth, geom, W, H, {
      maxBandPx: 8,
      depthJump: 0.07,
      minDepthStep: 0.02,
      nrm,
    });
    let haloHits = 0, haloTotal = 0;
    for (let y = 18; y < 46; y++) {
      for (let x = 28; x < 33; x++) {
        haloTotal++;
        if (bleedMask[y * W + x]) haloHits++;
      }
    }
    expect(haloHits / haloTotal).toBeGreaterThan(0.95);
  });

  it('integrates unassigned bleed band into evaluateViewDecisionGate dropMask', async () => {
    const S = 128, N = S * S;
    const state = new Uint8ClampedArray(N * 4);
    const gen = new Uint8ClampedArray(N * 4);
    const depth = new Float32Array(N);
    const nrm = new Float32Array(N * 4);
    const cos = new Float32Array(N).fill(0.9);
    const geometry = new Uint8Array(N).fill(1);
    const unknown = new Uint8Array(N).fill(1);

    // 5px outward bleed at 128px (which is ~40px scaled, so pass explicit silhouetteBleedBandPx scaled to 1024 -> 64)
    for (let y = 0; y < S; y++) {
      for (let x = 0; x < S; x++) {
        const i = y * S + x;
        const isFg = x < 48;
        depth[i] = isFg ? 2.0 : 6.0;
        nrm[4 * i + 2] = 1;
        nrm[4 * i + 3] = isFg ? 1 : 2;
        const sc = isFg ? [210, 90, 30] : [75, 100, 140];
        const gc = x < 53 ? [210, 90, 30] : [75, 100, 140];
        state[4 * i] = sc[0]; state[4 * i + 1] = sc[1]; state[4 * i + 2] = sc[2]; state[4 * i + 3] = 255;
        gen[4 * i] = gc[0]; gen[4 * i + 1] = gc[1]; gen[4 * i + 2] = gc[2]; gen[4 * i + 3] = 255;
      }
    }

    const withBleed = await evaluateViewDecisionGate({
      clay: state, state, gen, depth, nrm, cos, geometry, unknown, labels: ['pillar', 'wall'], size: S,
      opts: { silhouetteGuardPx: 8, silhouetteBleedBandPx: 64, minSilhouetteRecall: 0 },
    });
    const withoutBleed = await evaluateViewDecisionGate({
      clay: state, state, gen, depth, nrm, cos, geometry, unknown, labels: ['pillar', 'wall'], size: S,
      opts: { silhouetteGuardPx: 8, silhouetteBleedBandPx: 0, minSilhouetteRecall: 0 },
    });

    expect(withBleed.decision).toBe('accept');
    expect(withBleed.bleedUnassignedPixels).toBeGreaterThan(400);
    expect(withoutBleed.bleedUnassignedPixels).toBe(0);
    // Legacy 1px guard at 128px leaves 3+ columns (x = 50..52) leaked; adaptive unassigned band drops all 5 columns.
    let leakedWith = 0, leakedWithout = 0;
    for (let y = 4; y < S - 4; y++) {
      for (let x = 48; x < 53; x++) {
        if (!withBleed.dropMask[y * S + x]) leakedWith++;
        if (!withoutBleed.dropMask[y * S + x]) leakedWithout++;
      }
    }
    expect(leakedWithout).toBeGreaterThan(300);
    expect(leakedWith).toBe(0);
  });
});

describe('InstanceRecon-inspired cross-view silhouette bleed carving (consolidate)', () => {
  it('carves high-weight near-silhouette bleed when a clean interior view observes the true background color', () => {
    const size = 64, N = size * size;
    const { pos, nrm } = flatWallAtlas(size);

    const wallCol: [number, number, number] = [90, 110, 145];
    const haloCol: [number, number, number] = [235, 95, 25];

    // View 0: closer camera (higher weight = 2.0) with a 6-texel foreground halo bleed near a silhouette (x in [24..29]).
    const rgba0 = new Uint8ClampedArray(N * 4);
    const w0 = new Float32Array(N);
    const c0 = new Float32Array(N).fill(1);

    // View 1: clean unoccluded view (lower weight = 1.0, continuity = 1.0) observing the true wall everywhere.
    const rgba1 = new Uint8ClampedArray(N * 4);
    const w1 = new Float32Array(N).fill(1.0);
    const c1 = new Float32Array(N).fill(1);

    const bleedIdx: number[] = [];
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const i = y * size + x;
        const p4 = 4 * i;
        const inBleed = x >= 24 && x < 30;
        const col0 = inBleed ? haloCol : wallCol;
        rgba0[p4] = col0[0]; rgba0[p4 + 1] = col0[1]; rgba0[p4 + 2] = col0[2]; rgba0[p4 + 3] = 255;
        w0[i] = 2.0;
        if (inBleed) {
          c0[i] = 0.2 + 0.08 * (x - 24); // near-silhouette continuity (< 0.85)
          bleedIdx.push(i);
        }
        rgba1[p4] = wallCol[0]; rgba1[p4 + 1] = wallCol[1]; rgba1[p4 + 2] = wallCol[2]; rgba1[p4 + 3] = 255;
      }
    }

    const views: ProjectedAtlasView[] = [
      { rgba: rgba0, weight: w0, continuity: c0 },
      { rgba: rgba1, weight: w1, continuity: c1 },
    ];

    const baseline = consolidateProjectedViews(views, pos, nrm, size, { flow: false, carveBleed: false, lambda: 0.05 });
    const carved = consolidateProjectedViews(views, pos, nrm, size, { flow: false, carveBleed: true, lambda: 0.05 });

    const rmseBefore = rgbRmse(baseline.stitched, bleedIdx, wallCol);
    const rmseAfter = rgbRmse(carved.stitched, bleedIdx, wallCol);

    expect(carved.carvedTexels).toBe(bleedIdx.length);
    expect(rmseBefore).toBeGreaterThan(55);
    expect(rmseAfter).toBeLessThan(1.5);
  });

  it('end-to-end 3D backProjectView + consolidateProjectedViews removes hallucinated silhouette overhang', () => {
    const atlasSize = 64;
    const viewSize = 128;
    const { pos, nrm, covered } = flatWallAtlas(atlasSize, 2.0, 1);
    const wallCol: [number, number, number] = [85, 115, 140];
    const overhangCol: [number, number, number] = [235, 90, 30];

    // View 0: centered at (0, 0, 4.5) looking at (0, 0, 0), with a foreground pillar occluding x in [0..56) of the image
    // AND hallucinating a 4px orange overhang onto the background wall at x in [56..59].
    const spec0 = lookAt(new THREE.Vector3(0, 0, 4.5), new THREE.Vector3(0, 0, 0), 50, 0);
    // View 1: clean oblique view at (2.8, 0, 5.2) looking at (0, 0, 0) with NO foreground pillar occluding the wall.
    const spec1 = lookAt(new THREE.Vector3(2.8, 0, 5.2), new THREE.Vector3(0, 0, 0), 50, 1);

    const renderSyntheticView = (spec: ReturnType<typeof lookAt>, withPillarBleed: boolean) => {
      const cam = makeCamera(spec);
      const invVp = new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse).invert();
      const gPos = new Float32Array(viewSize * viewSize * 4);
      const gNrm = new Float32Array(viewSize * viewSize * 4);
      const comp = new Uint8ClampedArray(viewSize * viewSize * 4);
      const origin = new THREE.Vector3(...spec.position);

      for (let y = 0; y < viewSize; y++) {
        for (let x = 0; x < viewSize; x++) {
          const i = y * viewSize + x;
          const ndcX = ((x + 0.5) / viewSize) * 2 - 1;
          const ndcY = 1 - ((y + 0.5) / viewSize) * 2;
          const pFar = new THREE.Vector3(ndcX, ndcY, 0.5).applyMatrix4(invVp);
          const dir = pFar.sub(origin).normalize();
          const tWall = -origin.z / dir.z;
          const wx = origin.x + dir.x * tWall;
          const wy = origin.y + dir.y * tWall;

          const hitPillar = withPillarBleed && x < 56;
          if (hitPillar) {
            const tPil = (1.8 - origin.z) / dir.z;
            gPos[4 * i] = origin.x + dir.x * tPil;
            gPos[4 * i + 1] = origin.y + dir.y * tPil;
            gPos[4 * i + 2] = 1.8;
            gPos[4 * i + 3] = tPil;
            gNrm[4 * i + 2] = 1;
            gNrm[4 * i + 3] = 2; // part 2 (pillar)
            comp[4 * i] = overhangCol[0]; comp[4 * i + 1] = overhangCol[1]; comp[4 * i + 2] = overhangCol[2]; comp[4 * i + 3] = 255;
          } else {
            gPos[4 * i] = wx;
            gPos[4 * i + 1] = wy;
            gPos[4 * i + 2] = 0;
            gPos[4 * i + 3] = tWall;
            gNrm[4 * i + 2] = 1;
            gNrm[4 * i + 3] = 1; // part 1 (wall)
            const inBleed = withPillarBleed && x >= 56 && x < 60;
            const col = inBleed ? overhangCol : wallCol;
            comp[4 * i] = col[0]; comp[4 * i + 1] = col[1]; comp[4 * i + 2] = col[2]; comp[4 * i + 3] = 255;
          }
        }
      }
      return { gPos, gNrm, comp };
    };

    const v0 = renderSyntheticView(spec0, true);
    const v1 = renderSyntheticView(spec1, false);

    const pv0 = backProjectView(pos, nrm, atlasSize, covered, spec0, v0.gPos, viewSize, v0.comp, viewSize, {
      gNrm: v0.gNrm,
      silhouetteBandPx: 6,
    });
    const pv1 = backProjectView(pos, nrm, atlasSize, covered, spec1, v1.gPos, viewSize, v1.comp, viewSize, {
      gNrm: v1.gNrm,
      silhouetteBandPx: 6,
    });

    // Identify wall texels contaminated by View 0's hallucinated overhang
    const contaminated: number[] = [];
    for (let i = 0; i < atlasSize * atlasSize; i++) {
      if (pv0.weight[i] > 0 && pv1.weight[i] > 0 && pv0.rgba[4 * i] > 180) {
        contaminated.push(i);
      }
    }
    expect(contaminated.length).toBeGreaterThan(20);

    const off = consolidateProjectedViews([pv0, pv1], pos, nrm, atlasSize, { flow: false, carveBleed: false, lambda: 0.05 });
    const on = consolidateProjectedViews([pv0, pv1], pos, nrm, atlasSize, { flow: false, carveBleed: true, lambda: 0.05 });

    const rmseOff = rgbRmse(off.stitched, contaminated, wallCol);
    const rmseOn = rgbRmse(on.stitched, contaminated, wallCol);

    expect(on.carvedTexels).toBeGreaterThanOrEqual(contaminated.length);
    expect(rmseOff).toBeGreaterThan(45);
    expect(rmseOn).toBeLessThan(2.0);
  });

  it('does not falsely carve mild exposure differences or sole-observer silhouette texels', () => {
    const size = 32, N = size * size;
    const covered = Int32Array.from({ length: N }, (_, i) => i);

    const rgba0 = new Uint8ClampedArray(N * 4);
    const w0 = new Float32Array(N).fill(1.5);
    const c0 = new Float32Array(N).fill(0.3); // near silhouette everywhere

    const rgba1 = new Uint8ClampedArray(N * 4);
    const w1 = new Float32Array(N);
    const c1 = new Float32Array(N).fill(1.0);

    for (let i = 0; i < N; i++) {
      const p4 = 4 * i;
      const x = i % size;
      if (x < 16) {
        // Left half: View 0 is 15% darker exposure of exact same warm stone chromaticity (clean for Poisson)
        rgba0[p4] = 136; rgba0[p4 + 1] = 111; rgba0[p4 + 2] = 81; rgba0[p4 + 3] = 255;
        rgba1[p4] = 160; rgba1[p4 + 1] = 131; rgba1[p4 + 2] = 96; rgba1[p4 + 3] = 255;
        w1[i] = 1.0;
      } else {
        // Right half: View 0 is the ONLY observer (w1 = 0) — must NEVER be carved even near a silhouette!
        rgba0[p4] = 230; rgba0[p4 + 1] = 50; rgba0[p4 + 2] = 30; rgba0[p4 + 3] = 255;
        w1[i] = 0;
      }
    }

    const res = carveSilhouetteBleed(
      [
        { rgba: rgba0, weight: w0, continuity: c0 },
        { rgba: rgba1, weight: w1, continuity: c1 },
      ],
      covered,
      size,
    );
    expect(res.carvedTexels).toBe(0);
    expect(res.carvedObservations).toBe(0);
  });
});
