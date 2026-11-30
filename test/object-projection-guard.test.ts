import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { projectionDepthConfig } from '../src/core/atlas';
import { cleanAutoregressiveReprojectionState } from '../src/core/avm';
import { backProjectView, depthContinuity } from '../src/core/consolidate';
import { buildSilhouetteEdgeGuardMask } from '../src/core/decision-gate';
import { lookAt } from '../src/core/views';

describe('Scale-aware & semantic part-ID projection guards (anti-ghost bolt)', () => {
  it('tightens depth tolerances for object-mode mechanical props while preserving architectural defaults', () => {
    const archBounds = new THREE.Box3(new THREE.Vector3(-12, 0, -12), new THREE.Vector3(12, 10, 12));
    const arch = projectionDepthConfig({ bounds: archBounds, mode: 'level' });
    expect(arch.isObject).toBe(false);
    expect(arch.zBiasAbs).toBeCloseTo(0.02, 5);
    expect(arch.zBiasRel).toBeCloseTo(0.01, 5);
    expect(arch.gateMinDepthStep).toBeCloseTo(0.18, 5);

    // 2.74 m gate valve prop (bounding radius ~1.45 m) with 4 cm protruding hex bolts
    const valveBounds = new THREE.Box3(new THREE.Vector3(-0.7, 0, -0.7), new THREE.Vector3(0.7, 2.74, 0.7));
    const prop = projectionDepthConfig({ bounds: valveBounds, mode: 'object' });
    expect(prop.isObject).toBe(true);
    // At camera distance 2.2 m, total Z-bias must be well below a 4 cm protruding hex bolt
    const totalZBiasAt2_2m = prop.zBiasAbs + prop.zBiasRel * 2.2;
    expect(totalZBiasAt2_2m).toBeLessThan(0.012);
    expect(prop.gateMinDepthStep).toBeLessThan(0.03);
    expect(prop.avmMinDepthStep).toBeLessThan(0.03);
  });

  it('guards background flange halo behind a 4 cm protruding bolt without eroding the bolt face', () => {
    const W = 32, H = 32;
    const depth = new Float32Array(W * H).fill(2.20); // flange face at 2.20 m
    const geom = new Uint8Array(W * H).fill(1);
    const nrm = new Float32Array(W * H * 4);
    for (let i = 0; i < W * H; i++) {
      nrm[4 * i + 2] = 1;
      nrm[4 * i + 3] = 2; // part 1 (flange, encoded as label + 1)
    }
    // 6x6 hex bolt patch protruding 4 cm nearer (2.16 m) belonging to part 2 (encoded as 3)
    for (let y = 13; y <= 18; y++) {
      for (let x = 13; x <= 18; x++) {
        const i = y * W + x;
        depth[i] = 2.16;
        nrm[4 * i + 3] = 3;
      }
    }

    // Legacy architectural threshold (0.18 m, no nrm) misses a 4 cm bolt completely
    const legacy = buildSilhouetteEdgeGuardMask(depth, geom, W, H, { radiusPx: 3 });
    expect(legacy[15 * W + 12]).toBe(0);

    // Fixed object-mode threshold + part labels flags the flange halo right behind the bolt
    const fixed = buildSilhouetteEdgeGuardMask(depth, geom, W, H, {
      radiusPx: 3,
      depthJump: 0.02,
      minDepthStep: 0.018,
      nrm,
    });
    expect(fixed[15 * W + 12]).toBe(1); // 1 px outside bolt on flange (far side) -> guarded!
    expect(fixed[15 * W + 10]).toBe(1); // 3 px outside bolt on flange -> guarded!
    expect(fixed[15 * W + 15]).toBe(0); // bolt center itself -> NOT eroded!
    expect(fixed[15 * W + 5]).toBe(0);  // distant flange -> untouched!
  });

  it('prunes 4 cm protruding cross-part bleed pixels in cleanAutoregressiveReprojectionState', () => {
    const W = 16, H = 16;
    const state = new Uint8ClampedArray(W * H * 4).fill(200);
    const clay = new Uint8ClampedArray(W * H * 4).fill(80);
    const known = new Uint8Array(W * H);
    const geom = new Uint8Array(W * H).fill(1);
    const cos = new Float32Array(W * H).fill(0.9);
    const depth = new Float32Array(W * H).fill(2.20);
    const nrm = new Float32Array(W * H * 4);
    for (let i = 0; i < W * H; i++) {
      nrm[4 * i + 2] = 1;
      nrm[4 * i + 3] = 2; // flange
      if ((i % W) < 8) known[i] = 1;
    }
    // Right half (x >= 8) is an unpainted 4 cm protruding bolt (part 2)
    for (let y = 0; y < H; y++) {
      for (let x = 8; x < W; x++) {
        const i = y * W + x;
        depth[i] = 2.16;
        nrm[4 * i + 3] = 3;
      }
    }
    const res = cleanAutoregressiveReprojectionState(state, clay, known, geom, cos, W, H, {
      depth,
      nrm,
      depthJump: 0.02,
      minDepthStep: 0.018,
      softenBoundary: false,
    });
    expect(res.prunedPixels).toBeGreaterThan(0);
    expect(res.cleanedKnown[8 * W + 7]).toBe(0); // flange boundary pixel directly touching 4 cm bolt pruned
  });

  it('blocks cross-part & 4 cm occluded flange texels in depthContinuity and backProjectView', () => {
    const G = 16;
    const gPos = new Float32Array(G * G * 4);
    const gNrm = new Float32Array(G * G * 4);
    for (let i = 0; i < G * G; i++) {
      gPos[4 * i + 3] = 2.20;
      gNrm[4 * i + 2] = 1;
      gNrm[4 * i + 3] = 2; // flange (part 1)
    }
    // Center bolt pixel at 2.16 m (part 2)
    const ci = 8 * G + 8;
    gPos[4 * ci + 3] = 2.16;
    gNrm[4 * ci + 3] = 3;

    const cont = depthContinuity(gPos, G, G, { depthRel: 0.012, depthAbs: 0.006, gNrm });
    expect(cont[8 * G + 7]).toBeCloseTo(0.08, 4); // flange pixel beside 4 cm bolt strongly attenuated

    // Single flange texel sitting directly behind the bolt pixel at (0, 0, 0) seen from (0, 0, 2.20)
    const spec = lookAt(new THREE.Vector3(0, 0, 2.20), new THREE.Vector3(0, 0, 0), 60, 0);
    const texelPos = new Float32Array([0, 0, 0, 2]); // part 1 (flange), distance = 2.20 m
    const texelNrm = new Float32Array([0, 0, 1, 1]);
    const comp = new Uint8ClampedArray(G * G * 4).fill(255);
    const pv = backProjectView(texelPos, texelNrm, 1, new Int32Array([0]), spec, gPos, G, comp, G, {
      gNrm,
      depthRel: 0.012,
      depthAbs: 0.006,
      zBiasAbs: 0.004,
      zBiasRel: 0.003,
    });
    expect(pv.weight[0]).toBe(0); // occluded behind 4 cm bolt & wrong part label -> rejected!
  });

  it('blocks same-part protruding ribs & perpendicular bore rims via normal discontinuity (#3)', () => {
    const W = 32, H = 32;
    const depth = new Float32Array(W * H).fill(2.20); // cast-iron body at 2.20 m
    const geom = new Uint8Array(W * H).fill(1);
    const nrm = new Float32Array(W * H * 4);
    for (let i = 0; i < W * H; i++) {
      nrm[4 * i + 2] = 1; // body normal +Z
      nrm[4 * i + 3] = 2; // SAME part 1 everywhere!
    }
    // Thin 1.5 cm protruding rib side-wall of the SAME part 1 facing +X (`dot(+Z, +X) = 0 < 0.45`)
    for (let y = 12; y <= 20; y++) {
      for (let x = 14; x <= 17; x++) {
        const i = y * W + x;
        depth[i] = 2.185; // only 1.5 cm nearer (below 1.8 cm depth floor!)
        nrm[4 * i] = 1;
        nrm[4 * i + 2] = 0;
        nrm[4 * i + 3] = 2; // SAME part 1!
      }
    }

    const guard = buildSilhouetteEdgeGuardMask(depth, geom, W, H, {
      radiusPx: 3,
      depthJump: 0.02,
      minDepthStep: 0.018,
      nrm,
    });
    expect(guard[16 * W + 13]).toBe(1); // body pixel directly behind 1.5 cm same-part rib -> guarded!
    expect(guard[16 * W + 11]).toBe(1); // 3 px behind rib on body -> guarded!
    expect(guard[16 * W + 15]).toBe(0); // protruding rib itself -> NOT eroded!

    // Back-projection onto same-part body texel (+Z normal) behind perpendicular bore lip (+X normal) at same depth
    const G = 16;
    const gPos = new Float32Array(G * G * 4);
    const gNrm = new Float32Array(G * G * 4);
    for (let i = 0; i < G * G; i++) {
      gPos[4 * i + 3] = 2.20;
      gNrm[4 * i] = 1; gNrm[4 * i + 2] = 0; gNrm[4 * i + 3] = 2; // perpendicular +X lip, SAME part 1!
    }
    const spec = lookAt(new THREE.Vector3(0, 0, 2.20), new THREE.Vector3(0, 0, 0), 60, 0);
    const texelPos = new Float32Array([0, 0, 0, 2]); // SAME part 1, exact same depth 2.20 m!
    const texelNrm = new Float32Array([0, 0, 1, 1]); // +Z normal (90° from view pixel's +X normal)
    const comp = new Uint8ClampedArray(G * G * 4).fill(255);
    const pv = backProjectView(texelPos, texelNrm, 1, new Int32Array([0]), spec, gPos, G, comp, G, { gNrm });
    expect(pv.weight[0]).toBe(0); // 90° normal mismatch rejected even with 0 mm depth difference & same part ID!

    // Smooth curved same-part bevel/chamfer (4 mm depth delta, 50° normal bend) must NOT trigger silhouette erosion
    const depthBevel = new Float32Array(W * H).fill(2.20);
    const nrmBevel = new Float32Array(W * H * 4);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        const onBevel = x >= 14 && x <= 18;
        depthBevel[i] = onBevel ? 2.196 : 2.200; // 4 mm gentle fillet/bevel, NOT a 1.5 cm occluding rib
        nrmBevel[4 * i] = onBevel ? Math.sin(0.85) : 0;
        nrmBevel[4 * i + 2] = onBevel ? Math.cos(0.85) : 1; // dot ≈ 0.66
        nrmBevel[4 * i + 3] = 2; // SAME part 1
      }
    }
    const bevelGuard = buildSilhouetteEdgeGuardMask(depthBevel, geom, W, H, {
      radiusPx: 3,
      depthJump: 0.02,
      minDepthStep: 0.018,
      nrm: nrmBevel,
    });
    expect(bevelGuard[16 * W + 13]).toBe(0); // smooth bevel does not lose projection coverage
  });
});
