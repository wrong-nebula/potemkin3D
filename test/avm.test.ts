import * as THREE from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import { describe, expect, it } from 'vitest';
import {
  autoregressiveBridgeMultiplier,
  bridgeWeakAutoregressiveLinks,
  buildCleanupCandidates,
  buildPartOrientBuckets,
  cameraPoseAffinity,
  cleanAutoregressiveReprojectionState,
  computeHeroToneStats,
  contextAnchorBand,
  findUnpaintedGrazingTargets,
  orderAutoregressiveViews,
  rankAnchorViewsByPose,
  scoreCleanupCandidate,
  shouldUseSingleImageLock,
  stabilizeAutoregressiveTone,
  stabilizeAutoregressiveToneByPart,
  updateHeroToneBank,
} from '../src/core/avm';
import { DEFAULT_PLAN, selectViews, type CellList } from '../src/core/planner';
import { lookAt, type ViewSpec } from '../src/core/views';
import { MODELS } from '../src/providers/models';

const makeSpec = (from: [number, number, number], at: [number, number, number], id: number, fov = 80): ViewSpec =>
  lookAt(new THREE.Vector3(...from), new THREE.Vector3(...at), fov, id);

const makeCells = (indices: number[], qVal = 0.25): CellList => ({
  cells: Int32Array.from(indices),
  q: Float32Array.from(indices, () => qVal),
});

describe('AVM pose affinity & context retrieval (arXiv:2611.23417)', () => {
  it('ranks nearby aligned cameras above distant or opposite-facing cameras', () => {
    const front = makeSpec([0, 1.6, 6], [0, 1.6, 0], 0);
    const frontOblique = makeSpec([2.5, 1.6, 5.5], [0, 1.6, 0], 1);
    const farSameDir = makeSpec([0, 1.6, 22], [0, 1.6, 0], 2);
    const oppositeBack = makeSpec([0, 1.6, 6.5], [0, 1.6, 14], 3); // right behind front, looking the opposite way (+Z)

    const aClose = cameraPoseAffinity(front, frontOblique, 20);
    const aFar = cameraPoseAffinity(front, farSameDir, 20);
    const aBack = cameraPoseAffinity(front, oppositeBack, 20);

    expect(aClose).toBeGreaterThan(0.7);
    expect(aClose).toBeGreaterThan(aFar);
    expect(aFar).toBeGreaterThan(aBack);
    expect(aBack).toBeLessThan(0.35);
  });

  it('down-weights anchor cameras occluded from a target focus by an intervening wall', () => {
    const targetCam = makeSpec([0, 1.5, 4], [0, 1.5, 0], 0);
    const clearAnchor = { id: 'clear', spec: makeSpec([1.5, 1.5, 4], [0, 1.5, 0], 1) };
    const blockedAnchor = { id: 'blocked', spec: makeSpec([-0.5, 1.5, 4], [0, 1.5, 0], 2) };
    // Wall placed directly in front of blockedAnchor (x = -0.5, z = 2) blocking sightline to [0, 1.5, 0]
    const wall = new MeshBVH(new THREE.PlaneGeometry(1.6, 4).translate(-0.7, 1.5, 2.0));

    const ranked = rankAnchorViewsByPose(targetCam, [blockedAnchor, clearAnchor], 2, 16, {
      targetFocus: [0, 1.5, 0],
      bvh: wall,
    });
    expect(ranked[0].view.id).toBe('clear');
    expect(ranked[0].affinity).toBeGreaterThan(ranked[1].affinity * 2);
  });

  it('peaks contextAnchorBand around the ideal 3D-reprojected context ratio', () => {
    expect(contextAnchorBand(0, 0.35)).toBe(0);
    expect(contextAnchorBand(0.35, 0.35)).toBeCloseTo(1, 5);
    expect(contextAnchorBand(0.35, 0.35)).toBeGreaterThan(contextAnchorBand(0.05, 0.35));
    expect(contextAnchorBand(0.35, 0.35)).toBeGreaterThan(contextAnchorBand(0.95, 0.35));
  });
});

describe('AVM autoregressive sequential painting via 3D reprojection', () => {
  // Synthetic 4-wall building surrounded by 6 cameras:
  // v0 (front hero): sees cells 0..39 (overlaps left 0..14 & right 25..39)
  // v1 (front-left): sees cells 5..24 + 40..59 (35% overlap with v0, no clash with v2)
  // v2 (front-right): sees cells 25..39 + 60..79 (37.5% overlap with v0, no clash with v1)
  // v3 (rear-left): sees cells 50..59 + 80..99 (bridges from v1 to rear)
  // v4 (rear-right): sees cells 70..79 + 100..119 (bridges from v2 to rear)
  // v5 (rear center): sees cells 90..115 + 120..129 (bridges from v3 + v4)
  const range = (a: number, b: number) => Array.from({ length: b - a }, (_, i) => a + i);
  const specs: ViewSpec[] = [
    makeSpec([0, 2, 10], [0, 2, 0], 0),       // v0 front hero
    makeSpec([-8, 2, 6], [0, 2, 0], 1),       // v1 front-left
    makeSpec([8, 2, 6], [0, 2, 0], 2),        // v2 front-right
    makeSpec([-8, 2, -6], [0, 2, 0], 3),      // v3 rear-left
    makeSpec([8, 2, -6], [0, 2, 0], 4),       // v4 rear-right
    makeSpec([0, 2, -10], [0, 2, 0], 5),      // v5 rear center
  ];
  const lists: CellList[] = [
    makeCells(range(0, 40)),
    makeCells([...range(5, 20), ...range(40, 60)]),
    makeCells([...range(25, 40), ...range(60, 80)]),
    makeCells([...range(50, 60), ...range(80, 100)]),
    makeCells([...range(70, 80), ...range(100, 120)]),
    makeCells([...range(90, 115), ...range(120, 130)]),
  ];

  it('prefills hero v0 solo and propagates front -> sides -> rear sequentially when maxParallel = 1', () => {
    const ar = orderAutoregressiveViews(lists, specs, [0, 1, 2, 3, 4, 5], {
      grid: 16,
      maxParallel: 1,
    });
    expect(ar.order[0]).toBe(0);                // v0 hero selected as prefill anchor
    expect(ar.waves[0]).toEqual([0]);           // Wave 0 paints v0 alone
    expect(ar.waves).toHaveLength(6);           // strictly sequential 1 view per wave
    // Adjacent front-left & front-right (v1, v2) paint before rear views (v3, v4, v5)
    expect(new Set(ar.order.slice(1, 3))).toEqual(new Set([1, 2]));
    expect(ar.order[5]).toBe(5);                // rear center paints last once rear flanks bridge it
    expect(ar.stats.anchoredViews).toBe(5);     // every follow-up view sees 3D-reprojected paint
    expect(ar.stats.meanContextShare).toBeGreaterThan(0.25);
  });

  it('groups co-visible non-clashing rings when maxParallel > 1 while keeping Wave 0 solo', () => {
    const ar = orderAutoregressiveViews(lists, specs, [0, 1, 2, 3, 4, 5], {
      grid: 16,
      maxParallel: 3,
    });
    expect(ar.waves[0]).toEqual([0]);           // Wave 0 ALWAYS prefills hero alone!
    // Wave 1 can paint front-left and front-right simultaneously because both see v0's 3D projection and don't clash
    expect(ar.waves[1]).toHaveLength(2);
    expect(new Set(ar.waves[1].map((i) => ar.order[i]))).toEqual(new Set([1, 2]));
    // Wave 2 can paint rear-left and rear-right simultaneously from {v0, v1, v2}'s projection
    expect(ar.waves[2]).toHaveLength(2);
    expect(new Set(ar.waves[2].map((i) => ar.order[i]))).toEqual(new Set([3, 4]));
    expect(ar.waves[3].map((i) => ar.order[i])).toEqual([5]);
  });

  it('integrates directly into selectViews when plan.autoregressive is enabled', () => {
    const sel = selectViews(
      lists,
      { ...DEFAULT_PLAN, grid: 16, maxViews: 6, maxParallel: 2, autoregressive: true },
      [],
      undefined,
      undefined,
      undefined,
      undefined,
      specs,
    );
    expect(sel.avm).toBeDefined();
    expect(sel.avm!.heroIndex).toBe(0);
    expect(sel.waves[0]).toEqual([0]);
    expect(sel.avm!.anchoredViews).toBeGreaterThanOrEqual(4);
  });

  it('enforces single-image pixel lock (image_urls.length === 1) on FLUX 3 Klein follow-up views', () => {
    expect(shouldUseSingleImageLock({ singleImageLock: true, isFirst: true, knownShare: 0 })).toBe(false);
    expect(shouldUseSingleImageLock({ singleImageLock: true, isFirst: false, knownShare: 0.02 })).toBe(false);
    expect(shouldUseSingleImageLock({ singleImageLock: true, isFirst: false, knownShare: 0.35 })).toBe(true);
    expect(shouldUseSingleImageLock({ singleImageLock: false, isFirst: false, knownShare: 0.50 })).toBe(false);

    // Verify FLUX 3 Klein receives strictly 1 image URL when locked (no styleUrls / swatchUrl diluting IoU lock)
    const locked = shouldUseSingleImageLock({ singleImageLock: true, isFirst: false, knownShare: 0.35 });
    const payload = MODELS['flux3-klein'].input({
      imageUrl: 'data:image/jpeg;base64,REPROJECTED_3D_MESH',
      styleUrls: locked ? undefined : ['data:image/jpeg;base64,STYLE_REF'],
      swatchUrl: locked ? undefined : 'data:image/jpeg;base64,SWATCH',
      prompt: {
        look: 'weathered red brick courtyard',
        roofLook: 'terracotta',
        parts: 'brick wall',
        mode: 'fill',
        floor: false,
        swatches: !locked,
      },
      seed: 7,
      size: 1024,
    }) as { image_urls: string[] };
    expect(payload.image_urls).toHaveLength(1);
    expect(payload.image_urls[0]).toBe('data:image/jpeg;base64,REPROJECTED_3D_MESH');
  });
});

describe('AVM pose-ranked co-visibility cleanup pass', () => {
  it('clusters both strictly unpainted pockets and shallow grazing surfaces', () => {
    const G = 16;
    const pos = new Float32Array(G * G * 4);
    const nrm = new Float32Array(G * G * 4);
    const quality = new Float32Array(G * G);

    for (let y = 0; y < G; y++) {
      for (let x = 0; x < G; x++) {
        const i = y * G + x;
        pos.set([x * 0.5, 1.2, y < 8 ? 0 : 6, 1], 4 * i);
        nrm.set([0, 0, 1, 1], 4 * i);
        if (y < 4 && x < 6) {
          quality[i] = 0;           // 24 unpainted cells (under stair landing)
        } else if (y >= 8 && y < 12 && x < 5) {
          quality[i] = 0.02;        // 20 shallow grazing-angle cells (recessed reveal)
        } else {
          quality[i] = 0.35;        // cleanly painted head-on surface
        }
      }
    }

    const res = findUnpaintedGrazingTargets(pos, nrm, quality, { grazingAbs: 0.075, cell: 3.0 });
    expect(res.coveredCells).toBe(256);
    expect(res.unpaintedCells).toBe(24);
    expect(res.grazingCells).toBe(20);
    expect(res.targets.length).toBeGreaterThanOrEqual(2);
    // Largest unpainted pocket ranks first ahead of smaller grazing patch
    expect(res.targets[0].unpaintedCells).toBeGreaterThan(0);
    expect(res.targets.some((t) => t.grazingCells > 0)).toBe(true);
  });

  it('builds unobstructed cleanup candidates in both level and object modes', () => {
    const wall = new THREE.PlaneGeometry(8, 4).translate(0, 2, 0);
    wall.computeBoundingBox();
    const bvh = new MeshBVH(wall);
    const target = {
      center: new THREE.Vector3(0, 1.5, 0),
      normal: new THREE.Vector3(0, 0, 1),
      radius: 0.9,
      unpaintedCells: 30,
      grazingCells: 10,
      score: 36,
    };

    const levelCands = buildCleanupCandidates(
      { bvh, bounds: wall.boundingBox!, mode: 'level' },
      [target],
      [new THREE.Vector3(0, 1.65, 3.5), new THREE.Vector3(1.5, 1.65, 3.5)],
      { perTarget: 2 },
    );
    expect(levelCands.length).toBeGreaterThanOrEqual(2);
    expect(levelCands.every((c) => c.kind === 'clean')).toBe(true);

    // Works even with zero player spots (under-stair reveal or discrete object mode)
    const objCands = buildCleanupCandidates(
      { bvh, bounds: wall.boundingBox!, mode: 'object' },
      [target],
      [],
      { perTarget: 2 },
    );
    expect(objCands.length).toBeGreaterThanOrEqual(1);
    expect(objCands[0].position[2]).toBeGreaterThan(0.5);
  });

  it('ranks pose-aligned co-visible cleanup views ahead of steep disconnected views and skips when already clean', () => {
    const anchor = { spec: makeSpec([0, 1.65, 5], [0, 1.65, 0], 0) };
    const alignedCleanup = makeSpec([1.2, 1.5, 4.4], [0, 1.4, 0], 1);
    const steepDisconnected = makeSpec([0, 7.5, -5], [0, 1.4, 0], 2);

    const shape = { sky: 0.1, faces: 5, maxFace: 0.35 };
    const totalPx = 256 * 256;
    const geoPx = Math.round(totalPx * 0.85);
    const deficitPx = Math.round(totalPx * 0.25);

    const goodScore = scoreCleanupCandidate({
      candidate: alignedCleanup,
      paintedAnchors: [anchor],
      deficitPx,
      geoPx,
      totalPx,
      shape,
      sceneDiag: 18,
    });
    const badScore = scoreCleanupCandidate({
      candidate: steepDisconnected,
      paintedAnchors: [anchor],
      deficitPx,
      geoPx,
      totalPx,
      shape,
      sceneDiag: 18,
    });

    expect(goodScore.worthPainting).toBe(true);
    expect(goodScore.poseCoVisibility).toBeGreaterThan(0.75);
    expect(goodScore.score).toBeGreaterThan(badScore.score * 2);

    // When remaining unpainted/grazing pixels are negligible (< 1.5%), do NOT blindly add cameras!
    const cleanScore = scoreCleanupCandidate({
      candidate: alignedCleanup,
      paintedAnchors: [anchor],
      deficitPx: Math.round(totalPx * 0.004),
      geoPx,
      totalPx,
      shape,
      sceneDiag: 18,
    });
    expect(cleanScore.worthPainting).toBe(false);
    expect(cleanScore.score).toBe(0);

    // Head-on anti-grazing shots (high meanDeficitCos) outrank shallow grazing shots at equal deficit area
    const headOn = scoreCleanupCandidate({
      candidate: alignedCleanup,
      paintedAnchors: [anchor],
      deficitPx,
      geoPx,
      totalPx,
      shape,
      sceneDiag: 18,
      meanDeficitCos: 0.92,
    });
    const oblique = scoreCleanupCandidate({
      candidate: alignedCleanup,
      paintedAnchors: [anchor],
      deficitPx,
      geoPx,
      totalPx,
      shape,
      sceneDiag: 18,
      meanDeficitCos: 0.22,
    });
    expect(headOn.score).toBeGreaterThan(oblique.score * 1.4);
  });
});

describe('AVM reprojection state cleaning, tone stabilization & bridge selection', () => {
  it('prunes isolated 1-px painted speckles and grazing boundary fringes back to smooth clay', () => {
    const W = 16, H = 16, N = W * H;
    const clay = new Uint8ClampedArray(N * 4);
    const state = new Uint8ClampedArray(N * 4);
    const known = new Uint8Array(N);
    const geometry = new Uint8Array(N).fill(1);
    const cos = new Float32Array(N).fill(0.85);

    for (let i = 0; i < N; i++) {
      clay[4 * i] = clay[4 * i + 1] = clay[4 * i + 2] = 140; clay[4 * i + 3] = 255;
      state[4 * i] = state[4 * i + 1] = state[4 * i + 2] = 140; state[4 * i + 3] = 255;
    }

    // Solid 6×6 painted interior block (x: 2..7, y: 2..7)
    for (let y = 2; y <= 7; y++) {
      for (let x = 2; x <= 7; x++) {
        const i = y * W + x;
        known[i] = 1;
        state[4 * i] = 210; state[4 * i + 1] = 170; state[4 * i + 2] = 120;
      }
    }
    // Isolated 1-px speckle in the clay region (x=12, y=12)
    const speck = 12 * W + 12;
    known[speck] = 1;
    state[4 * speck] = 230; state[4 * speck + 1] = 40; state[4 * speck + 2] = 40;

    // Shallow grazing boundary pixel along x=7, y=4
    const graze = 4 * W + 7;
    cos[graze] = 0.09;

    const { sentState, cleanedKnown, prunedPixels } = cleanAutoregressiveReprojectionState(
      state, clay, known, geometry, cos, W, H,
    );
    expect(prunedPixels).toBeGreaterThanOrEqual(2);
    expect(cleanedKnown[speck]).toBe(0);
    expect(sentState[4 * speck]).toBe(140);        // speckle reverted cleanly to smooth clay
    expect(cleanedKnown[graze]).toBe(0);           // grazing boundary pixel pruned back to clay
    expect(cleanedKnown[4 * W + 4]).toBe(1);       // deep interior paint untouched
    expect(sentState[4 * (4 * W + 4)]).toBe(210);
    // Painted rim pixel (x=2, y=4) softened smoothly toward clay without affecting interior
    expect(sentState[4 * (4 * W + 2)]).toBeLessThan(210);
    expect(sentState[4 * (4 * W + 2)]).toBeGreaterThan(140);
  });

  it('suppresses multi-hop autoregressive exposure/tint drift relative to hero v0 while preserving known pixels', () => {
    const N = 256;
    const heroRgba = new Uint8ClampedArray(N * 4);
    const maskAll = new Uint8Array(N).fill(1);
    for (let i = 0; i < N; i++) {
      heroRgba[4 * i] = 175; heroRgba[4 * i + 1] = 152; heroRgba[4 * i + 2] = 120; heroRgba[4 * i + 3] = 255;
    }
    const heroStats = computeHeroToneStats(heroRgba, maskAll);

    // Follow-up view whose newly painted half drifted +30 brighter & cooler
    const drifted = new Uint8ClampedArray(N * 4);
    const unknown = new Uint8Array(N);
    for (let i = 0; i < N; i++) {
      if (i < N / 2) {
        drifted[4 * i] = 175; drifted[4 * i + 1] = 152; drifted[4 * i + 2] = 120; drifted[4 * i + 3] = 255;
      } else {
        unknown[i] = 1;
        drifted[4 * i] = 200; drifted[4 * i + 1] = 185; drifted[4 * i + 2] = 165; drifted[4 * i + 3] = 255;
      }
    }

    const res = stabilizeAutoregressiveTone(drifted, unknown, heroStats, { strength: 0.4, maxShift: 12 });
    expect(res.driftLuma).toBeGreaterThan(20);
    expect(res.appliedShiftL).toBeLessThan(-4);
    // Known half stays bit-exact untouched
    expect(res.rgba[0]).toBe(175);
    // Drifted unknown half pulled gently back toward hero exposure without over-clamping
    const afterStats = computeHeroToneStats(res.rgba, unknown);
    expect(afterStats.meanL).toBeLessThan(computeHeroToneStats(drifted, unknown).meanL);
    expect(Math.abs(afterStats.meanL - heroStats.meanL)).toBeLessThan(Math.abs(res.driftLuma));
  });

  it('uses co-visibility bridge multiplier in selectViews to prefer anchored views over disjoint views', () => {
    expect(autoregressiveBridgeMultiplier(0.35)).toBeGreaterThan(autoregressiveBridgeMultiplier(0));
    const range = (a: number, b: number) => Array.from({ length: b - a }, (_, i) => a + i);
    // v0 (hero) covers 0..69 (70 cells).
    // v1 (disjoint) covers 100..151 (52 fresh cells, 0% overlap with v0).
    // v2 (co-visible bridge) covers 54..69 + 100..147 (48 fresh cells + 16 overlap cells = 25% overlap with v0).
    const specs = [
      makeSpec([0, 2, 10], [0, 2, 0], 0),
      makeSpec([0, 2, -10], [0, 2, 0], 1),
      makeSpec([6, 2, 6], [0, 2, 0], 2),
    ];
    const lists = [
      makeCells(range(0, 70)),
      makeCells(range(100, 152)),
      makeCells([...range(54, 70), ...range(100, 148)]),
    ];
    const selLegacy = selectViews(
      lists,
      { ...DEFAULT_PLAN, grid: 16, maxViews: 2, autoregressive: false },
      [], undefined, undefined, undefined, undefined, specs,
    );
    const sel = selectViews(
      lists,
      { ...DEFAULT_PLAN, grid: 16, maxViews: 2, autoregressive: true },
      [], undefined, undefined, undefined, undefined, specs,
    );
    expect(selLegacy.order).toEqual([0, 1]);    // legacy greedy picks disjoint v1 (52 > 48 fresh cells)
    expect(sel.order).toEqual([0, 2]);          // autoregressive picks co-visible bridge v2 (zero weak links!)
    expect(sel.avm?.weakLinks).toEqual([]);
    expect(sel.avm?.anchorLinks[1].parentIndex).toBe(0);
  });

  it('swaps disconnected weak links for spanning-bridge candidates at zero extra view cost', () => {
    const range = (a: number, b: number) => Array.from({ length: b - a }, (_, i) => a + i);
    const specs = [
      makeSpec([0, 2, 10], [0, 2, 0], 0),
      makeSpec([0, 2, -10], [0, 2, 0], 1),   // weak link: only 2% overlap with v0
      makeSpec([5, 2, 4], [0, 2, 0], 2),     // strong bridge: 28% overlap with v0 + retains 90% of v1's unique cells
    ];
    const lists = [
      makeCells(range(0, 60)),
      makeCells([59, ...range(100, 149)]),
      makeCells([...range(42, 60), ...range(100, 145)]),
    ];
    const res = bridgeWeakAutoregressiveLinks(lists, specs, [0, 1], { grid: 16 });
    expect(res.swaps).toBe(1);
    expect(res.chosen).toEqual([0, 2]);
  });

  it('prunes foreground-background depth-silhouette bleed pixels next to unpainted regions', () => {
    const W = 12, H = 12, N = W * H;
    const clay = new Uint8ClampedArray(N * 4);
    const state = new Uint8ClampedArray(N * 4);
    const known = new Uint8Array(N);
    const geometry = new Uint8Array(N).fill(1);
    const cos = new Float32Array(N).fill(0.95);
    const depth = new Float32Array(N).fill(3.0);

    for (let i = 0; i < N; i++) {
      clay[4 * i] = clay[4 * i + 1] = clay[4 * i + 2] = 135; clay[4 * i + 3] = 255;
      state[4 * i] = state[4 * i + 1] = state[4 * i + 2] = 135; state[4 * i + 3] = 255;
    }
    // Painted wall on left half (x <= 5) at depth 3m, unpainted background on right (x >= 6) at depth 9m
    for (let y = 1; y < H - 1; y++) {
      for (let x = 1; x <= 5; x++) {
        const i = y * W + x;
        known[i] = 1;
        state[4 * i] = 205; state[4 * i + 1] = 175; state[4 * i + 2] = 130;
      }
      for (let x = 6; x < W; x++) depth[y * W + x] = 9.0;
    }

    const res = cleanAutoregressiveReprojectionState(state, clay, known, geometry, cos, W, H, { depth, depthJump: 0.08 });
    // Silhouette boundary column x = 5 sits right on the 3m -> 9m depth jump and gets pruned back to clean clay
    expect(res.cleanedKnown[5 * W + 5]).toBe(0);
    expect(res.sentState[4 * (5 * W + 5)]).toBe(135);
    // Interior painted wall column x = 3 stays untouched
    expect(res.cleanedKnown[5 * W + 3]).toBe(1);
  });

  it('stabilizes follow-up views per semantic (part, orientation) bucket without cross-bleeding walls into floors', () => {
    const N = 256;
    const nrm = new Float32Array(N * 4);
    const heroRgba = new Uint8ClampedArray(N * 4);
    const maskAll = new Uint8Array(N).fill(1);
    // First half = dark cobblestone floor (part 0, ny = 1, RGB ~ 95,90,85)
    // Second half = bright warm limestone wall (part 1, ny = 0, RGB ~ 200,175,135)
    for (let i = 0; i < N; i++) {
      if (i < N / 2) {
        nrm.set([0, 1, 0, 1], 4 * i);
        heroRgba.set([95, 90, 85, 255], 4 * i);
      } else {
        nrm.set([0, 0, 1, 2], 4 * i);
        heroRgba.set([200, 175, 135, 255], 4 * i);
      }
    }
    const buckets = buildPartOrientBuckets(nrm, N);
    const bank = updateHeroToneBank(undefined, heroRgba, maskAll, buckets);

    // Follow-up view sees ONLY a limestone wall (part 1, ny = 0) that already matches hero wall RGB ~ 200,175,135!
    const wallNrm = new Float32Array(N * 4);
    const wallRgba = new Uint8ClampedArray(N * 4);
    for (let i = 0; i < N; i++) {
      wallNrm.set([0, 0, 1, 2], 4 * i);
      wallRgba.set([200, 175, 135, 255], 4 * i);
    }
    const wallBuckets = buildPartOrientBuckets(wallNrm, N);
    const res = stabilizeAutoregressiveToneByPart(wallRgba, maskAll, wallBuckets, bank);
    // Because wall compares strictly against hero wall (NOT hero floor!), zero spurious darkening is applied!
    expect(res.bucketsAdjusted).toBe(0);
    expect(Math.abs(res.driftLuma)).toBeLessThan(1);
    expect(res.rgba[0]).toBe(200);
  });
});
