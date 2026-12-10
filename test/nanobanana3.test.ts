// SPDX-License-Identifier: Apache-2.0
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import * as THREE from 'three/webgpu';
import { describe, expect, it } from 'vitest';
import { bakeSceneFastSdfTexture } from '../src/nanobanana3/fast-sdf-ao-tsl.ts';
import { runNanoBanana3PotemkinPipeline } from '../src/nanobanana3/gemini-cli-runner.ts';
import {
  JolteonWasmRuntime,
  buildJolteonPipeScript,
  threeToJolteonVec3,
} from '../src/nanobanana3/jolteon-runtime.ts';
import {
  buildDepthPrompt,
  buildNormalPrompt,
  decodeHilbertDepth,
  decodeSurfaceNormals,
  encodeHilbertDepthRgb,
} from '../src/nanobanana3/perception.ts';
import { decodePngRgba, encodePngRgba } from '../src/nanobanana3/png-codec.ts';
import { RadiantComputeEngine } from '../src/nanobanana3/radiant/RadiantComputeEngine.ts';
import { TOKEN_STRIDE } from '../src/nanobanana3/radiant/shMath.ts';
import {
  build25DVideoMesh,
  buildFullPotemkinGeometry,
  buildPointCloudData,
  consolidatePotemkinUvAtlas,
  deriveIntrinsicPbrAtlases,
  integrateNormalDepth,
  renderNovelDisocclusionView,
  serializePotemkinGlb,
} from '../src/nanobanana3/reconstruct.ts';

describe('Nano Banana 3 dense perception contract', () => {
  it('round-trips Hilbert RGB metric depth within millimeter-to-centimeter precision', () => {
    const samples = new Float32Array([0.45, 0.8, 1.28, 1.83, 2.47, 3.23, 5.28, 8.71, 11.6, 16.5, 27.4]);
    const rgba = encodeHilbertDepthRgb(samples);
    const decoded = decodeHilbertDepth(rgba, samples.length, 1, { clipMaxM: 50 });

    for (let i = 0; i < samples.length; i++) {
      expect(decoded.curveError[i]).toBeLessThan(0.02);
      const relErr = Math.abs(decoded.depthMeters[i] - samples[i]) / samples[i];
      expect(relErr).toBeLessThan(0.025);
    }

    const scaled10x = decodeHilbertDepth(rgba, samples.length, 1, { depthScale: 10, clipMaxM: 500 });
    expect(scaled10x.depthMeters[6]).toBeCloseTo(decoded.depthMeters[6] * 10, 2);
  });

  it('decodes 9-anchor OpenGL camera-space surface normals accurately', () => {
    const anchors = new Uint8Array([
      128, 128, 255, 255, // +Z (camera-facing light blue)
      255, 128, 128, 255, // -X (left-facing pinkish red)
      0, 128, 128, 255,   // +X (right-facing teal)
      128, 255, 128, 255, // +Y (upward floor light green)
      128, 0, 128, 255,   // -Y (downward ceiling purple)
    ]);
    const out = decodeSurfaceNormals(anchors, 5, 1, 'opengl');
    expect(out.isDegenerate).toBe(false);
    expect(out.unitNormFrac).toBe(1);

    // +Z
    expect(out.normals[0]).toBeCloseTo(0, 2);
    expect(out.normals[1]).toBeCloseTo(0, 2);
    expect(out.normals[2]).toBeCloseTo(1, 2);
    // -X
    expect(out.normals[3]).toBeCloseTo(-1, 2);
    expect(out.normals[5]).toBeGreaterThanOrEqual(0);
    // +X
    expect(out.normals[6]).toBeCloseTo(1, 2);
    // +Y
    expect(out.normals[10]).toBeCloseTo(1, 2);
    // -Y
    expect(out.normals[13]).toBeCloseTo(-1, 2);

    expect(buildDepthPrompt('scene_calibrated_strict')).toContain('[TASK: MONOCULAR_METRIC_DEPTH]');
    expect(buildNormalPrompt('structural_9_anchor')).toContain('[TASK: SURFACE_NORMAL_ESTIMATION]');
  });
});

describe('Full Potemkin 3D normal-depth reconstruction & disocclusion pipeline', () => {
  it('completes occluded room background behind foreground columns and exports a valid GLB', () => {
    const W = 48;
    const H = 36;
    const photo = new Uint8Array(W * H * 4);
    const depth = new Float32Array(W * H);
    const normals = new Float32Array(W * H * 3);

    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        const isPillar = x >= 19 && x <= 26 && y >= 4 && y <= 31;
        const isFloor = y > 27 && !isPillar;
        if (isPillar) {
          depth[i] = 2.1;
          normals[i * 3] = (x - 22.5) * 0.12;
          normals[i * 3 + 1] = 0;
          normals[i * 3 + 2] = 0.96;
          photo[i * 4] = 205; photo[i * 4 + 1] = 175; photo[i * 4 + 2] = 135; photo[i * 4 + 3] = 255;
        } else if (isFloor) {
          const t = (y - 27) / (H - 1 - 27);
          depth[i] = 5.4 - t * 2.6;
          normals[i * 3] = 0; normals[i * 3 + 1] = 0.92; normals[i * 3 + 2] = 0.39;
          photo[i * 4] = 115; photo[i * 4 + 1] = 108; photo[i * 4 + 2] = 96; photo[i * 4 + 3] = 255;
        } else {
          depth[i] = 5.4 + (x / W) * 0.4;
          normals[i * 3] = -0.08; normals[i * 3 + 1] = 0; normals[i * 3 + 2] = 0.996;
          photo[i * 4] = 162; photo[i * 4 + 1] = 168; photo[i * 4 + 2] = 176; photo[i * 4 + 3] = 255;
        }
        const nl = Math.hypot(normals[i * 3], normals[i * 3 + 1], normals[i * 3 + 2]) || 1;
        normals[i * 3] /= nl; normals[i * 3 + 1] /= nl; normals[i * 3 + 2] /= nl;
      }
    }

    const grid = integrateNormalDepth(photo, W, H, depth, W, H, normals, W, H, {
      gridW: W,
      gridH: H,
      fovYDeg: 52,
      iterations: 28,
    });

    // Preserves sharp depth jump between pillar (2.1m) and adjacent back wall (~5.5m)
    const pillarCenter = grid.refinedDepth[16 * W + 22];
    const wallAdjacent = grid.refinedDepth[16 * W + 16];
    expect(pillarCenter).toBeLessThan(2.4);
    expect(wallAdjacent).toBeGreaterThan(5.0);

    const pc = buildPointCloudData(grid, true);
    expect(pc.count).toBe(W * H);

    const shell25d = build25DVideoMesh(grid);
    const fullPotemkin = buildFullPotemkinGeometry(grid);
    expect(fullPotemkin.merged.indices.length).toBeGreaterThan(shell25d.indices.length);
    expect(fullPotemkin.parts.some((p) => p.name === 'fg_structures')).toBe(true);

    // Harmonic background envelope behind the pillar must sit near the ~5.5m wall, not pulled to 2.1m!
    expect(fullPotemkin.decomp.bgDepth[16 * W + 22]).toBeGreaterThan(4.7);

    // Displaced novel camera reveals disoccluded pixels behind the foreground pillar
    const novelPose = { pos: [-1.25, 0.05, -0.25] as [number, number, number], target: [0, 0, -4.2] as [number, number, number], fovYDeg: 54 };
    const disocc = renderNovelDisocclusionView(fullPotemkin.merged, photo, W, H, grid, novelPose, 64, 48);
    expect(disocc.disoccludedFraction).toBeGreaterThan(0.02);
    for (let p = 0; p < 64 * 48; p++) {
      const m = disocc.maskRgba[p * 4];
      expect(m === 0 || m === 255).toBe(true);
    }

    // Consolidate multi-view UV atlas + delight intrinsic PBR + serialize binary GLB
    const heroRender = renderNovelDisocclusionView(
      fullPotemkin.merged,
      photo,
      W,
      H,
      grid,
      { pos: [0, 0, 0], target: [0, 0, -4.2], fovYDeg: 52 },
      64,
      48,
    );
    const consolidated = consolidatePotemkinUvAtlas(
      fullPotemkin.merged,
      [
        { pose: { pos: [0, 0, 0], target: [0, 0, -4.2], fovYDeg: 52 }, rgba: photo, width: W, height: H, zBuffer: heroRender.zBuffer, zWidth: 64, zHeight: 48, weightBoost: 1.0 },
        { pose: novelPose, rgba: disocc.compositeRgba, width: 64, height: 48, zBuffer: disocc.zBuffer, zWidth: 64, zHeight: 48, weightBoost: 0.85 },
      ],
      128,
      64,
    );
    const pbr = deriveIntrinsicPbrAtlases(consolidated, 128, 64);
    const albedoPng = encodePngRgba(pbr.albedoRgba, 128, 64);
    const ormPng = encodePngRgba(pbr.ormRgba, 128, 64);
    const glb = serializePotemkinGlb(fullPotemkin.parts, albedoPng, ormPng);
    expect(new DataView(glb.buffer).getUint32(0, true)).toBe(0x46546c67); // 'glTF'

    // Fast-SDF-AO 1-Lipschitz FP16 3D distance field bake
    const threeGeo = new THREE.BufferGeometry();
    threeGeo.setAttribute('position', new THREE.BufferAttribute(fullPotemkin.merged.positions, 3));
    threeGeo.setIndex(new THREE.BufferAttribute(fullPotemkin.merged.indices, 1));
    const sdf = bakeSceneFastSdfTexture(threeGeo, { maxRes: 32, reach: 1.2, signed: false });
    const [rx, ry, rz] = sdf.volume.dims;
    expect(sdf.volume.f16.length).toBe(rx * ry * rz);
  });
});

describe('RADIANT multi-bounce GI & Jolteon WASM renderer integration', () => {
  it('evaluates 1/2/3-bounce Order-1 SH GI via RADIANT Q8 weights without NaNs', async () => {
    const weightsPath = resolve(process.cwd(), 'public/nanobanana3/weights/radiant_gi_q8.bin');
    const buf = readFileSync(weightsPath);
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);

    const engine = new RadiantComputeEngine(null, true, null);
    engine.loadWeightsFromBuffer(ab);
    expect(engine.isWeightsLoaded).toBe(true);

    // Two facing patches: 1 warm emitter patch + 1 diffuse receiver patch
    const tokens = new Float32Array(2 * TOKEN_STRIDE);
    // Patch 0: emitter at (0, 0, -2.5) facing +Z
    tokens.set([0, 0, -2.5, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0.6, 0.9, 0.85, 0.8, 8.0, 5.0, 2.5, 0.5, 0], 0);
    // Patch 1: receiver at (0, 0, -1.0) facing -Z
    tokens.set([0, 0, -1.0, -1, 0, 0, 0, 1, 0, 0, 0, -1, 0.8, 0.75, 0.72, 0.68, 0, 0, 0, 0.75, 0], TOKEN_STRIDE);

    const sh1 = await engine.inferTokens(tokens, true, true, null, 1);
    const sh3 = await engine.setBounceCount(3, true, null, true);
    expect(sh1.length).toBe(24);
    expect(sh3.length).toBe(24);
    for (let i = 0; i < sh3.length; i++) {
      expect(Number.isFinite(sh3[i])).toBe(true);
    }
    // Receiver diffuse L0 irradiance (patch 1, offsets 12..14) is positive and 3-bounce >= 1-bounce
    expect(sh1[12]).toBeGreaterThan(0);
    expect(sh3[12]).toBeGreaterThanOrEqual(sh1[12] * 0.99);
  });

  it('renders pre-baked Sento Bathhouse Potemkin 3D GLB in Jolteon WASM with strict=PASS oracle and baked-only 5-step HTML', async () => {
    expect(threeToJolteonVec3([1.5, 2.0, -3.5])).toEqual([1.5, 3.5, 2.0]);

    const html = readFileSync(resolve(process.cwd(), 'nanobanana3.html'), 'utf8');
    const stageButtons = html.match(/class="stage-step"/g) ?? [];
    expect(stageButtons.length).toBe(5);
    expect(html).toContain('gen-intro-active');
    expect(html).toContain('id="nb3-gen-stage"');
    expect(html).toContain('Creating your image with Nano Banana 3');
    expect(html).toContain('Describe your image');
    expect(html).toContain('id="story-pill"');
    expect(html).not.toContain('gemini-key-input');
    expect(html).not.toContain('btn-generate-scene');
    expect(html).not.toContain('<textarea');
    expect(html).not.toContain('btn-quick-wipe');
    expect(html).not.toContain('Split Wipe');
    expect(html).not.toContain('new_york_loft');
    expect(html).toContain('sento_bathhouse');

    const wasmBytes = readFileSync(resolve(process.cwd(), 'public/nanobanana3/weights/jolteon_wasm.wasm'));
    const glbBytes = readFileSync(resolve(process.cwd(), 'public/nanobanana3/sento_bathhouse/potemkin.glb'));

    const runtime = await JolteonWasmRuntime.createFromBytes(wasmBytes);
    const loadInfo = runtime.resetAndLoadGlb(glbBytes, 'sento');
    expect(loadInfo).toContain('sento');

    const pipe = buildJolteonPipeScript({
      engine: 'fast',
      width: 320,
      height: 240,
      spp: 2,
      camThreePos: [2.35, 1.68, 3.65],
      camThreeTarget: [-0.55, 1.45, -3.50],
      fovYDeg: 54,
      keyLightThreePos: [0.35, 1.55, -1.25],
      keyLightPower: 95,
      framing: 'walkthrough',
      strict: true,
    });
    const res = runtime.renderAndExport(pipe, 'png', false);
    expect(res.oracle.nanCount).toBe(0);
    expect(res.oracle.blackPct).toBe(0);
    expect(res.oracle.strictPass).toBe(true);

    const decodedPng = decodePngRgba(res.pngBytes);
    expect(decodedPng.width).toBe(320);
    expect(decodedPng.height).toBe(240);
  });

  it('runs the offline Nano Banana 3 CLI pipeline with precomputed maps and emits a viewer-compatible manifest + GLB', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'potemkin-nb3-offline-'));
    try {
      const base = resolve(process.cwd(), 'public/nanobanana3/sento_bathhouse');
      const manifest = await runNanoBanana3PotemkinPipeline({
        id: 'offline_smoke',
        title: 'Offline Smoke Scene',
        outDir: tmpDir,
        photoPath: join(base, 'photo.png'),
        depthPath: join(base, 'depth_hilbert.png'),
        normalsPath: join(base, 'normals_rgb.png'),
        gridW: 64,
        gridH: 48,
        atlasW: 256,
        atlasH: 128,
        multiViewInpaint: false,
        geminiBin: '/nonexistent/gemini-api',
      });

      expect(manifest.id).toBe('offline_smoke');
      expect(manifest.pointCloudGridW).toBe(64);
      expect(manifest.pointCloudGridH).toBe(48);
      expect(manifest.cameras.hero.pos).toHaveLength(3);
      expect(manifest.cameras.left.pos).toHaveLength(3);
      expect(manifest.cameras.right.pos).toHaveLength(3);
      expect(manifest.cameras.walk.pos).toHaveLength(3);
      expect(manifest.orbPos).toHaveLength(3);
      expect(manifest.metrics.potemkinTriangles).toBeGreaterThan(1000);
      expect(manifest.files.viewLeft).toBe('novel_left_painted.png');
      expect(manifest.files.potemkinGlb).toBe('potemkin.glb');

      const glbBytes = readFileSync(join(tmpDir, manifest.files.potemkinGlb));
      expect(new DataView(glbBytes.buffer, glbBytes.byteOffset, glbBytes.byteLength).getUint32(0, true)).toBe(0x46546c67);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
