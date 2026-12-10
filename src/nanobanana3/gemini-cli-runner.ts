// SPDX-License-Identifier: Apache-2.0
// Orchestrates Gemini API CLI v0.7.0 (`gemini-api`, default model `gemini-nano-banana-3`)
// with automatic `@fal-ai/client` (`google/nano-banana-3`) fallback when AI Studio Prepay returns HTTP 402.

import { fal } from '@fal-ai/client';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { loadEnv } from 'vite';
import {
  DEPTH_PROMPT_SCALES,
  buildDepthPrompt,
  buildNormalPrompt,
  decodeHilbertDepth,
  decodeSurfaceNormals,
  type DepthPromptPreset,
  type DepthSteeringMode,
  type NormalPromptPreset,
  type NormalSteeringMode,
} from './perception.ts';
import { decodePngRgba, encodePngRgba } from './png-codec.ts';
import {
  build25DVideoMesh,
  buildFullPotemkinGeometry,
  consolidatePotemkinUvAtlas,
  deriveIntrinsicPbrAtlases,
  integrateNormalDepth,
  renderNovelDisocclusionView,
  serializePotemkinGlb,
  type CameraPose,
  type PaintedCameraView,
} from './reconstruct.ts';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export const DEFAULT_GEMINI_CLI_BIN = process.env.GEMINI_API_BIN || path.join(os.homedir(), '.local/bin/gemini-api');
export const NANO_BANANA_3_MODEL = 'gemini-nano-banana-3';

export interface NanoBanana3PipelineInput {
  id: string;
  title: string;
  outDir: string;
  photoPath?: string;
  photoPngBytes?: Uint8Array;
  photoPrompt?: string;
  aspectRatio?: string;
  imageSize?: '1K' | '2K';
  fovYDeg?: number;
  gridW?: number;
  gridH?: number;
  atlasW?: number;
  atlasH?: number;
  depthPreset?: DepthPromptPreset;
  depthSteering?: DepthSteeringMode;
  normalPreset?: NormalPromptPreset;
  normalSteering?: NormalSteeringMode;
  thinkingLevel?: 'minimal' | 'medium' | 'high';
  multiViewInpaint?: boolean;
  geminiBin?: string;
  geminiApiKey?: string;
  onProgress?: (stage: string, detail: string) => void;
}

export interface NanoBanana3SceneManifest {
  id: string;
  title: string;
  createdAt: string;
  geminiCliVersion: string;
  providerUsed: string;
  model: string;
  fovYDeg: number;
  gridW: number;
  gridH: number;
  photoWidth: number;
  photoHeight: number;
  atlasWidth: number;
  atlasHeight: number;
  metrics: {
    minDepthMeters: number;
    p95DepthMeters: number;
    maxDepthMeters: number;
    normalUnitFrac: number;
    normalValidFrac: number;
    foregroundFraction: number;
    leftDisoccludedFraction: number;
    rightDisoccludedFraction: number;
    shell25dTriangles: number;
    potemkinFullTriangles: number;
    potemkinParts: string[];
    totalElapsedMs: number;
  };
  files: {
    photo: string;
    depthHilbert: string;
    normalsRgb: string;
    novelLeftGuide: string;
    novelLeftMask: string;
    novelLeftPainted: string;
    novelRightGuide: string;
    novelRightMask: string;
    novelRightPainted: string;
    bakedAtlas: string;
    albedoAtlas: string;
    ormAtlas: string;
    detailNormalAtlas: string;
    shell25dGlb: string;
    potemkinGlb: string;
  };
}

function resolveFalKey(): string | undefined {
  if (!process.env.FAL_KEY) {
    const env = loadEnv('development', REPO_ROOT, 'FAL_');
    if (env.FAL_KEY) process.env.FAL_KEY = env.FAL_KEY;
  }
  return process.env.FAL_KEY?.trim() || undefined;
}

async function resolveGeminiCliVersion(bin: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync(bin, ['--version'], { timeout: 10_000 });
    return stdout.trim().split('\n')[0] || 'gemini-api';
  } catch {
    const { stdout } = await execFileAsync(bin, ['--version'], {
      timeout: 10_000,
      env: { ...process.env, XDG_CONFIG_HOME: '/tmp' },
    });
    return stdout.trim().split('\n')[0] || 'gemini-api';
  }
}

async function ensurePngFile(srcPath: string, dstPngPath: string): Promise<void> {
  const raw = await fs.readFile(srcPath);
  const isPng = raw.length > 8 && raw[0] === 137 && raw[1] === 80 && raw[2] === 78 && raw[3] === 71;
  if (isPng) {
    try {
      const dec = decodePngRgba(new Uint8Array(raw));
      await fs.writeFile(dstPngPath, encodePngRgba(dec.rgba, dec.width, dec.height));
      return;
    } catch {
      // Fall through to ffmpeg normalization
    }
  }
  await execFileAsync('ffmpeg', ['-y', '-i', srcPath, '-frames:v', '1', '-pix_fmt', 'rgba', dstPngPath], {
    timeout: 20_000,
  });
}

async function fileToDataUrl(filePath: string): Promise<string> {
  const buf = await fs.readFile(filePath);
  return `data:image/png;base64,${buf.toString('base64')}`;
}

async function callFalNanoBanana3(
  prompt: string,
  outPath: string,
  opts: {
    inputPath?: string;
    maskPath?: string;
    aspectRatio?: string;
    imageSize?: '1K' | '2K';
    thinkingLevel?: 'minimal' | 'medium' | 'high';
    perceptionTask?: 'metric_depth' | 'surface_normals';
  },
): Promise<void> {
  const key = resolveFalKey();
  if (!key) {
    throw new Error('Gemini CLI returned HTTP 402 (prepay credits depleted) and no FAL_KEY is configured in .env.local.');
  }
  fal.config({ credentials: key });

  let url: string | undefined;
  if (opts.perceptionTask && opts.inputPath) {
    const imgUrl = await fileToDataUrl(opts.inputPath);
    const r = await fal.subscribe('google/nano-banana-3/dense-perception', {
      input: {
        image_url: imgUrl,
        task: opts.perceptionTask,
        prompt,
        resolution: opts.imageSize ?? '1K',
        thinking_level: opts.thinkingLevel ?? 'medium',
      },
      logs: false,
    });
    const d = r.data as { image?: { url?: string }; images?: { url?: string }[] };
    url = d.image?.url ?? d.images?.[0]?.url;
  } else if (opts.inputPath) {
    const imgUrl = await fileToDataUrl(opts.inputPath);
    const maskUrl = opts.maskPath ? await fileToDataUrl(opts.maskPath) : undefined;
    const r = await fal.subscribe('google/nano-banana-3/edit', {
      input: {
        prompt,
        image_urls: [imgUrl],
        ...(maskUrl ? { mask_url: maskUrl } : {}),
        resolution: opts.imageSize ?? '1K',
        output_format: 'png',
        thinking_level: opts.thinkingLevel ?? 'minimal',
        num_images: 1,
      },
      logs: false,
    });
    const d = r.data as { images?: { url?: string }[]; image?: { url?: string } };
    url = d.images?.[0]?.url ?? d.image?.url;
  } else {
    const r = await fal.subscribe('google/nano-banana-3', {
      input: {
        prompt,
        aspect_ratio: opts.aspectRatio ?? '4:3',
        resolution: opts.imageSize ?? '1K',
        output_format: 'png',
        thinking_level: opts.thinkingLevel ?? 'minimal',
        num_images: 1,
      },
      logs: false,
    });
    const d = r.data as { images?: { url?: string }[]; image?: { url?: string } };
    url = d.images?.[0]?.url ?? d.image?.url;
  }

  if (!url) throw new Error('google/nano-banana-3 returned no output image URL');
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to fetch Nano Banana 3 output PNG: HTTP ${res.status}`);
  await fs.writeFile(outPath, Buffer.from(await res.arrayBuffer()));
}

interface RunnerState {
  geminiQuotaDepleted: boolean;
  providerUsed: string;
}

async function callNanoBanana3(
  bin: string,
  state: RunnerState,
  prompt: string,
  outPath: string,
  opts: {
    inputPath?: string;
    maskPath?: string;
    aspectRatio?: string;
    imageSize?: '1K' | '2K';
    thinkingLevel?: 'minimal' | 'medium' | 'high';
    perceptionTask?: 'metric_depth' | 'surface_normals';
    geminiApiKey?: string;
    onFallback?: (msg: string) => void;
  } = {},
): Promise<void> {
  if (!state.geminiQuotaDepleted) {
    const args: string[] = [
      'image',
      prompt,
      '-m',
      NANO_BANANA_3_MODEL,
      '--output-mime-type',
      'image/png',
      '--image-size',
      opts.imageSize ?? '1K',
      '--out',
      outPath,
    ];
    if (opts.geminiApiKey) {
      args.push('--api-key', opts.geminiApiKey);
    }
    if (opts.inputPath) {
      args.push('-i', opts.inputPath, '--input-resolution', 'high');
    }
    if (opts.maskPath) {
      args.push('--mask', opts.maskPath);
    } else if (opts.aspectRatio) {
      args.push('--aspect-ratio', opts.aspectRatio);
    }
    if (opts.thinkingLevel) {
      args.push('--thinking-level', opts.thinkingLevel);
    }

    try {
      await execFileAsync(bin, args, {
        timeout: 180_000,
        maxBuffer: 16 * 1024 * 1024,
      });
      await fs.access(outPath);
      return;
    } catch (err) {
      const msg = String((err as { stderr?: string; message?: string })?.stderr || (err as Error)?.message || err);
      const isBilling402 = /HTTP status:\s*402|payment_required|prepayment credits are depleted/i.test(msg);
      if (isBilling402 && resolveFalKey()) {
        state.geminiQuotaDepleted = true;
        state.providerUsed = 'fal:google/nano-banana-3 (gemini-api v0.7.0 HTTP 402 fallback)';
        opts.onFallback?.('gemini-api v0.7.0 returned HTTP 402 (AI Studio prepay depleted) -> routing Nano Banana 3 via configured FAL_KEY (google/nano-banana-3)');
      } else {
        throw err;
      }
    }
  }

  await callFalNanoBanana3(prompt, outPath, opts);
}

export async function runNanoBanana3PotemkinPipeline(
  input: NanoBanana3PipelineInput,
): Promise<NanoBanana3SceneManifest> {
  const t0 = performance.now();
  const bin = input.geminiBin ?? DEFAULT_GEMINI_CLI_BIN;
  const outDir = input.outDir;
  await fs.mkdir(outDir, { recursive: true });

  const progress = (stage: string, detail: string) => {
    input.onProgress?.(stage, detail);
  };

  const cliVersion = await resolveGeminiCliVersion(bin);
  const state: RunnerState = {
    geminiQuotaDepleted: false,
    providerUsed: cliVersion,
  };
  progress('init', `Using ${cliVersion} (${NANO_BANANA_3_MODEL})`);

  const photoPath = path.join(outDir, 'photo.png');
  const aspectRatio = input.aspectRatio ?? '4:3';
  const imageSize = input.imageSize ?? '1K';
  const thinkingLevel = input.thinkingLevel ?? 'medium';

  // Stage 00: Input Photo
  if (input.photoPngBytes) {
    const tmpIn = path.join(outDir, '_upload_input');
    await fs.writeFile(tmpIn, input.photoPngBytes);
    await ensurePngFile(tmpIn, photoPath);
    await fs.unlink(tmpIn).catch(() => {});
    progress('00_photo', 'Normalized uploaded photograph to lossless PNG');
  } else if (input.photoPath) {
    await ensurePngFile(input.photoPath, photoPath);
    progress('00_photo', `Loaded input photograph ${path.basename(input.photoPath)}`);
  } else if (input.photoPrompt) {
    progress('00_photo', 'Synthesizing 4:3 input photograph with Nano Banana 3…');
    const rawOut = path.join(outDir, '_raw_photo.png');
    await callNanoBanana3(bin, state, input.photoPrompt, rawOut, {
      aspectRatio,
      imageSize,
      thinkingLevel: 'minimal',
      geminiApiKey: input.geminiApiKey,
      onFallback: (m) => progress('fallback', m),
    });
    await ensurePngFile(rawOut, photoPath);
    await fs.unlink(rawOut).catch(() => {});
  } else {
    throw new Error('Must provide photoPath, photoPngBytes, or photoPrompt');
  }

  const photoDec = decodePngRgba(new Uint8Array(await fs.readFile(photoPath)));

  // Stage 01 & 02: Dense Metric Depth (Hilbert RGB) + Camera-Space 3D Surface Normals (9-Anchor OpenGL)
  const depthPreset = input.depthPreset ?? 'scene_calibrated_strict';
  const depthSteering = input.depthSteering ?? 'none';
  const normalPreset = input.normalPreset ?? 'structural_9_anchor';
  const normalSteering = input.normalSteering ?? 'none';

  const depthRawPath = path.join(outDir, '_raw_depth.png');
  const normRawPath = path.join(outDir, '_raw_normals.png');
  const depthPath = path.join(outDir, 'depth_hilbert.png');
  const normPath = path.join(outDir, 'normals_rgb.png');

  progress('01_02_perception', 'Predicting pixel-aligned metric depth + 3D surface normals with Nano Banana 3…');
  await Promise.all([
    callNanoBanana3(bin, state, buildDepthPrompt(depthPreset, depthSteering), depthRawPath, {
      inputPath: photoPath,
      imageSize,
      thinkingLevel,
      perceptionTask: 'metric_depth',
      geminiApiKey: input.geminiApiKey,
      onFallback: (m) => progress('fallback', m),
    }),
    callNanoBanana3(bin, state, buildNormalPrompt(normalPreset, normalSteering), normRawPath, {
      inputPath: photoPath,
      imageSize,
      thinkingLevel,
      perceptionTask: 'surface_normals',
      geminiApiKey: input.geminiApiKey,
      onFallback: (m) => progress('fallback', m),
    }),
  ]);

  await Promise.all([
    ensurePngFile(depthRawPath, depthPath),
    ensurePngFile(normRawPath, normPath),
  ]);
  await Promise.all([
    fs.unlink(depthRawPath).catch(() => {}),
    fs.unlink(normRawPath).catch(() => {}),
  ]);

  const depthPng = decodePngRgba(new Uint8Array(await fs.readFile(depthPath)));
  const normPng = decodePngRgba(new Uint8Array(await fs.readFile(normPath)));

  const depthScale = DEPTH_PROMPT_SCALES[depthPreset] ?? 1.0;
  const decodedDepth = decodeHilbertDepth(depthPng.rgba, depthPng.width, depthPng.height, {
    depthScale,
    clipMaxM: 60.0 * depthScale,
  });
  const decodedNormals = decodeSurfaceNormals(normPng.rgba, normPng.width, normPng.height, 'opengl');

  progress(
    '03_04_integrate',
    `Decoded depth [${decodedDepth.minMeters.toFixed(2)}m .. p95 ${decodedDepth.p95Meters.toFixed(2)}m] & normals (${(decodedNormals.unitNormFrac * 100).toFixed(1)}% unit) -> Screened-Poisson mesh`,
  );

  const fovYDeg = input.fovYDeg ?? 52;
  const gridW = input.gridW ?? 288;
  const gridH = input.gridH ?? 216;

  const integrated = integrateNormalDepth(
    photoDec.rgba, photoDec.width, photoDec.height,
    decodedDepth.depthMeters, depthPng.width, depthPng.height,
    decodedNormals.normals, normPng.width, normPng.height,
    {
      gridW,
      gridH,
      fovYDeg,
      minDepthM: 0.45,
      maxDepthM: Math.max(12.0, Math.min(45.0, decodedDepth.p95Meters * 1.45)),
    },
  );

  const shell25d = build25DVideoMesh(integrated);
  const potemkinGeo = buildFullPotemkinGeometry(integrated);

  // Stage 05: Novel-Camera Disocclusion Rendering + Nano Banana 3 `--mask` Multi-View Fill
  const lookDist = Math.max(2.6, Math.min(8.0, decodedDepth.p95Meters * 0.55));
  const baselineX = Math.max(0.32, Math.min(0.85, lookDist * 0.14));
  const leftPose: CameraPose = {
    pos: [-baselineX, 0.04, -baselineX * 0.35],
    target: [0.05, -0.02, -lookDist],
    fovYDeg: fovYDeg + 4,
  };
  const rightPose: CameraPose = {
    pos: [baselineX, 0.04, -baselineX * 0.35],
    target: [-0.05, -0.02, -lookDist],
    fovYDeg: fovYDeg + 4,
  };

  const novelW = 640;
  const novelH = 480;
  const leftDisocc = renderNovelDisocclusionView(
    potemkinGeo.merged,
    photoDec.rgba,
    photoDec.width,
    photoDec.height,
    integrated,
    leftPose,
    novelW,
    novelH,
  );
  const rightDisocc = renderNovelDisocclusionView(
    potemkinGeo.merged,
    photoDec.rgba,
    photoDec.width,
    photoDec.height,
    integrated,
    rightPose,
    novelW,
    novelH,
  );

  const leftGuidePath = path.join(outDir, 'novel_left_guide.png');
  const leftMaskPath = path.join(outDir, 'novel_left_mask.png');
  const leftPaintedPath = path.join(outDir, 'novel_left_painted.png');
  const rightGuidePath = path.join(outDir, 'novel_right_guide.png');
  const rightMaskPath = path.join(outDir, 'novel_right_mask.png');
  const rightPaintedPath = path.join(outDir, 'novel_right_painted.png');

  await Promise.all([
    fs.writeFile(leftGuidePath, encodePngRgba(leftDisocc.compositeRgba, novelW, novelH)),
    fs.writeFile(leftMaskPath, encodePngRgba(leftDisocc.maskRgba, novelW, novelH)),
    fs.writeFile(rightGuidePath, encodePngRgba(rightDisocc.compositeRgba, novelW, novelH)),
    fs.writeFile(rightMaskPath, encodePngRgba(rightDisocc.maskRgba, novelW, novelH)),
  ]);

  const inpaintPrompt =
    'Seamlessly continue the existing architectural materials, wall surfaces, tiles, stonework, floor paving, and structural edges across the masked disoccluded gaps behind the foreground columns and edges. Match perspective, grain, color palette, and even ambient lighting with zero added foreground objects, people, or text.';

  const doInpaint = input.multiViewInpaint !== false;
  if (doInpaint && (leftDisocc.disoccludedFraction > 0.01 || rightDisocc.disoccludedFraction > 0.01)) {
    progress(
      '05_multiview_mask',
      `Inpainting 3D disocclusion reveals via Nano Banana 3 --mask (L ${(leftDisocc.disoccludedFraction * 100).toFixed(1)}%, R ${(rightDisocc.disoccludedFraction * 100).toFixed(1)}%)…`,
    );
    const leftRawPaint = path.join(outDir, '_raw_left_paint.png');
    const rightRawPaint = path.join(outDir, '_raw_right_paint.png');
    await Promise.all([
      leftDisocc.disoccludedFraction > 0.01
        ? callNanoBanana3(bin, state, inpaintPrompt, leftRawPaint, {
            inputPath: leftGuidePath,
            maskPath: leftMaskPath,
            imageSize: '1K',
            thinkingLevel: 'minimal',
            geminiApiKey: input.geminiApiKey,
            onFallback: (m) => progress('fallback', m),
          }).then(() => ensurePngFile(leftRawPaint, leftPaintedPath))
        : fs.copyFile(leftGuidePath, leftPaintedPath),
      rightDisocc.disoccludedFraction > 0.01
        ? callNanoBanana3(bin, state, inpaintPrompt, rightRawPaint, {
            inputPath: rightGuidePath,
            maskPath: rightMaskPath,
            imageSize: '1K',
            thinkingLevel: 'minimal',
            geminiApiKey: input.geminiApiKey,
            onFallback: (m) => progress('fallback', m),
          }).then(() => ensurePngFile(rightRawPaint, rightPaintedPath))
        : fs.copyFile(rightGuidePath, rightPaintedPath),
    ]);
    await Promise.all([
      fs.unlink(leftRawPaint).catch(() => {}),
      fs.unlink(rightRawPaint).catch(() => {}),
    ]);
  } else {
    await Promise.all([
      fs.copyFile(leftGuidePath, leftPaintedPath),
      fs.copyFile(rightGuidePath, rightPaintedPath),
    ]);
  }

  const leftPaintedPng = decodePngRgba(new Uint8Array(await fs.readFile(leftPaintedPath)));
  const rightPaintedPng = decodePngRgba(new Uint8Array(await fs.readFile(rightPaintedPath)));

  const heroPose: CameraPose = { pos: [0, 0, 0], target: [0, 0, -4], fovYDeg };
  const views: PaintedCameraView[] = [
    {
      pose: heroPose,
      rgba: photoDec.rgba,
      width: photoDec.width,
      height: photoDec.height,
      zBuffer: integrated.refinedDepth,
      zWidth: integrated.gridW,
      zHeight: integrated.gridH,
      weightBoost: 1.35,
    },
    {
      pose: leftPose,
      rgba: leftPaintedPng.rgba,
      width: leftPaintedPng.width,
      height: leftPaintedPng.height,
      zBuffer: leftDisocc.zBuffer,
      zWidth: novelW,
      zHeight: novelH,
      weightBoost: 0.9,
    },
    {
      pose: rightPose,
      rgba: rightPaintedPng.rgba,
      width: rightPaintedPng.width,
      height: rightPaintedPng.height,
      zBuffer: rightDisocc.zBuffer,
      zWidth: novelW,
      zHeight: novelH,
      weightBoost: 0.9,
    },
  ];

  const atlasW = input.atlasW ?? 1536;
  const atlasH = input.atlasH ?? 768;
  progress('05_consolidate', `Consolidating 3 calibrated views into ${atlasW}x${atlasH} Potemkin UV atlas + PBR maps…`);

  const bakedAtlasRgba = consolidatePotemkinUvAtlas(potemkinGeo.merged, views, atlasW, atlasH);
  const pbr = deriveIntrinsicPbrAtlases(bakedAtlasRgba, atlasW, atlasH);

  const bakedAtlasPng = encodePngRgba(bakedAtlasRgba, atlasW, atlasH);
  const albedoPng = encodePngRgba(pbr.albedoRgba, atlasW, atlasH);
  const ormPng = encodePngRgba(pbr.ormRgba, atlasW, atlasH);
  const detailNormPng = encodePngRgba(pbr.detailNormalRgba, atlasW, atlasH);

  const bakedAtlasPath = path.join(outDir, 'potemkin_baked_atlas.png');
  const albedoPath = path.join(outDir, 'potemkin_albedo.png');
  const ormPath = path.join(outDir, 'potemkin_orm.png');
  const detailNormPath = path.join(outDir, 'potemkin_detail_normal.png');

  const photoPngBytes = new Uint8Array(await fs.readFile(photoPath));
  const shell25dGlb = serializePotemkinGlb([shell25d], photoPngBytes);
  const potemkinGlb = serializePotemkinGlb(potemkinGeo.parts, albedoPng, ormPng);

  const shell25dGlbPath = path.join(outDir, 'shell_25d.glb');
  const potemkinGlbPath = path.join(outDir, 'potemkin.glb');

  await Promise.all([
    fs.writeFile(bakedAtlasPath, bakedAtlasPng),
    fs.writeFile(albedoPath, albedoPng),
    fs.writeFile(ormPath, ormPng),
    fs.writeFile(detailNormPath, detailNormPng),
    fs.writeFile(shell25dGlbPath, shell25dGlb),
    fs.writeFile(potemkinGlbPath, potemkinGlb),
  ]);

  const elapsed = Math.round(performance.now() - t0);
  const manifest: NanoBanana3SceneManifest = {
    id: input.id,
    title: input.title,
    createdAt: new Date().toISOString(),
    geminiCliVersion: cliVersion,
    providerUsed: state.providerUsed,
    model: NANO_BANANA_3_MODEL,
    fovYDeg,
    gridW,
    gridH,
    photoWidth: photoDec.width,
    photoHeight: photoDec.height,
    atlasWidth: atlasW,
    atlasHeight: atlasH,
    metrics: {
      minDepthMeters: Number(decodedDepth.minMeters.toFixed(3)),
      p95DepthMeters: Number(decodedDepth.p95Meters.toFixed(3)),
      maxDepthMeters: Number(decodedDepth.maxMeters.toFixed(3)),
      normalUnitFrac: Number(decodedNormals.unitNormFrac.toFixed(4)),
      normalValidFrac: Number(decodedNormals.validFrac.toFixed(4)),
      foregroundFraction: Number(potemkinGeo.decomp.fgFraction.toFixed(4)),
      leftDisoccludedFraction: Number(leftDisocc.disoccludedFraction.toFixed(4)),
      rightDisoccludedFraction: Number(rightDisocc.disoccludedFraction.toFixed(4)),
      shell25dTriangles: shell25d.indices.length / 3,
      potemkinFullTriangles: potemkinGeo.merged.indices.length / 3,
      potemkinParts: potemkinGeo.parts.map((p) => p.name),
      totalElapsedMs: elapsed,
    },
    files: {
      photo: 'photo.png',
      depthHilbert: 'depth_hilbert.png',
      normalsRgb: 'normals_rgb.png',
      novelLeftGuide: 'novel_left_guide.png',
      novelLeftMask: 'novel_left_mask.png',
      novelLeftPainted: 'novel_left_painted.png',
      novelRightGuide: 'novel_right_guide.png',
      novelRightMask: 'novel_right_mask.png',
      novelRightPainted: 'novel_right_painted.png',
      bakedAtlas: 'potemkin_baked_atlas.png',
      albedoAtlas: 'potemkin_albedo.png',
      ormAtlas: 'potemkin_orm.png',
      detailNormalAtlas: 'potemkin_detail_normal.png',
      shell25dGlb: 'shell_25d.glb',
      potemkinGlb: 'potemkin.glb',
    },
  };

  await fs.writeFile(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  progress('done', `Potemkin 3D scene '${input.id}' built in ${(elapsed / 1000).toFixed(1)}s`);
  return manifest;
}

export async function checkGeminiCliStatus(bin = DEFAULT_GEMINI_CLI_BIN): Promise<{
  installed: boolean;
  version: string;
  defaultModel: string;
  authSummary: string;
}> {
  try {
    const version = await resolveGeminiCliVersion(bin);
    const { stdout } = await execFileAsync(bin, ['whoami'], { timeout: 8_000 }).catch(() => ({ stdout: '' }));
    const keyLine = stdout.split('\n').find((l) => l.includes('--api-key'))?.trim() ?? 'configured';
    return {
      installed: true,
      version,
      defaultModel: NANO_BANANA_3_MODEL,
      authSummary: keyLine,
    };
  } catch (err) {
    return {
      installed: false,
      version: 'unavailable',
      defaultModel: NANO_BANANA_3_MODEL,
      authSummary: (err as Error)?.message ?? 'not found',
    };
  }
}

/**
 * Iteratively builds upon an existing Nano Banana 3 Potemkin 3D scene from a user-chosen Three.js camera pose:
 * 1. Projects already-consolidated scene colors into `pose`, locking known surfaces and creating a lossless PNG `--mask`
 *    for newly exposed disocclusions & out-of-frustum reveals.
 * 2. Calls `gemini-api` v0.7.0 (`gemini-nano-banana-3 --mask`) to paint the masked regions.
 * 3. Re-consolidates the multi-view UV atlas + intrinsic PBR maps + `potemkin.glb` in place.
 */
export async function expandPotemkinSceneFromCamera(opts: {
  sceneDir: string;
  pose: CameraPose;
  prompt?: string;
  geminiApiKey?: string;
  geminiBin?: string;
}): Promise<{ manifest: NanoBanana3SceneManifest; disoccludedFraction: number; viewFile: string }> {
  const bin = opts.geminiBin ?? DEFAULT_GEMINI_CLI_BIN;
  const manifestPath = path.join(opts.sceneDir, 'manifest.json');
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as NanoBanana3SceneManifest;

  const [photoBytes, depthBytes, normBytes, leftBytes, rightBytes] = await Promise.all([
    fs.readFile(path.join(opts.sceneDir, manifest.files.photo)),
    fs.readFile(path.join(opts.sceneDir, manifest.files.depthHilbert)),
    fs.readFile(path.join(opts.sceneDir, manifest.files.normalsRgb)),
    fs.readFile(path.join(opts.sceneDir, manifest.files.novelLeftPainted)),
    fs.readFile(path.join(opts.sceneDir, manifest.files.novelRightPainted)),
  ]);

  const photoDec = decodePngRgba(new Uint8Array(photoBytes));
  const depthDec = decodePngRgba(new Uint8Array(depthBytes));
  const normDec = decodePngRgba(new Uint8Array(normBytes));
  const leftDec = decodePngRgba(new Uint8Array(leftBytes));
  const rightDec = decodePngRgba(new Uint8Array(rightBytes));

  const decodedDepth = decodeHilbertDepth(depthDec.rgba, depthDec.width, depthDec.height, { clipMaxM: 60.0 });
  const decodedNormals = decodeSurfaceNormals(normDec.rgba, normDec.width, normDec.height, 'opengl');

  const integrated = integrateNormalDepth(
    photoDec.rgba, photoDec.width, photoDec.height,
    decodedDepth.depthMeters, depthDec.width, depthDec.height,
    decodedNormals.normals, normDec.width, normDec.height,
    {
      gridW: manifest.gridW,
      gridH: manifest.gridH,
      fovYDeg: manifest.fovYDeg,
      minDepthM: 0.45,
      maxDepthM: Math.max(12.0, Math.min(45.0, decodedDepth.p95Meters * 1.45)),
    },
  );
  const potemkinGeo = buildFullPotemkinGeometry(integrated);

  const novelW = 640, novelH = 480;
  const extraDisocc = renderNovelDisocclusionView(
    potemkinGeo.merged,
    photoDec.rgba,
    photoDec.width,
    photoDec.height,
    integrated,
    opts.pose,
    novelW,
    novelH,
  );

  const stamp = Date.now();
  const guideFile = `expand_${stamp}_guide.png`;
  const maskFile = `expand_${stamp}_mask.png`;
  const paintedFile = `expand_${stamp}_painted.png`;
  const guidePath = path.join(opts.sceneDir, guideFile);
  const maskPath = path.join(opts.sceneDir, maskFile);
  const paintedPath = path.join(opts.sceneDir, paintedFile);

  await Promise.all([
    fs.writeFile(guidePath, encodePngRgba(extraDisocc.compositeRgba, novelW, novelH)),
    fs.writeFile(maskPath, encodePngRgba(extraDisocc.maskRgba, novelW, novelH)),
  ]);

  const state: RunnerState = {
    geminiQuotaDepleted: false,
    providerUsed: await resolveGeminiCliVersion(bin),
  };
  const promptText =
    opts.prompt?.trim() ||
    'Seamlessly continue the existing architectural surfaces, materials, floor, and walls across the masked disoccluded regions from this new camera viewpoint under consistent ambient lighting.';

  const rawPaint = path.join(opts.sceneDir, `_raw_${paintedFile}`);
  await callNanoBanana3(bin, state, promptText, rawPaint, {
    inputPath: guidePath,
    maskPath,
    imageSize: '1K',
    thinkingLevel: 'minimal',
    geminiApiKey: opts.geminiApiKey,
  });
  await ensurePngFile(rawPaint, paintedPath);
  await fs.unlink(rawPaint).catch(() => {});

  const extraPainted = decodePngRgba(new Uint8Array(await fs.readFile(paintedPath)));

  const lookDist = Math.max(2.6, Math.min(8.0, decodedDepth.p95Meters * 0.55));
  const baselineX = Math.max(0.32, Math.min(0.85, lookDist * 0.14));
  const leftPose: CameraPose = { pos: [-baselineX, 0.04, -baselineX * 0.35], target: [0.05, -0.02, -lookDist], fovYDeg: manifest.fovYDeg + 4 };
  const rightPose: CameraPose = { pos: [baselineX, 0.04, -baselineX * 0.35], target: [-0.05, -0.02, -lookDist], fovYDeg: manifest.fovYDeg + 4 };
  const leftZ = renderNovelDisocclusionView(potemkinGeo.merged, photoDec.rgba, photoDec.width, photoDec.height, integrated, leftPose, novelW, novelH);
  const rightZ = renderNovelDisocclusionView(potemkinGeo.merged, photoDec.rgba, photoDec.width, photoDec.height, integrated, rightPose, novelW, novelH);

  const views: PaintedCameraView[] = [
    {
      pose: { pos: [0, 0, 0], target: [0, 0, -4], fovYDeg: manifest.fovYDeg },
      rgba: photoDec.rgba, width: photoDec.width, height: photoDec.height,
      zBuffer: integrated.refinedDepth, zWidth: integrated.gridW, zHeight: integrated.gridH, weightBoost: 1.35,
    },
    {
      pose: leftPose, rgba: leftDec.rgba, width: leftDec.width, height: leftDec.height,
      zBuffer: leftZ.zBuffer, zWidth: novelW, zHeight: novelH, weightBoost: 0.85,
    },
    {
      pose: rightPose, rgba: rightDec.rgba, width: rightDec.width, height: rightDec.height,
      zBuffer: rightZ.zBuffer, zWidth: novelW, zHeight: novelH, weightBoost: 0.85,
    },
    {
      pose: opts.pose, rgba: extraPainted.rgba, width: extraPainted.width, height: extraPainted.height,
      zBuffer: extraDisocc.zBuffer, zWidth: novelW, zHeight: novelH, weightBoost: 1.1,
    },
  ];

  const bakedAtlas = consolidatePotemkinUvAtlas(potemkinGeo.merged, views, manifest.atlasWidth, manifest.atlasHeight);
  const pbr = deriveIntrinsicPbrAtlases(bakedAtlas, manifest.atlasWidth, manifest.atlasHeight);
  const albedoPng = encodePngRgba(pbr.albedoRgba, manifest.atlasWidth, manifest.atlasHeight);
  const ormPng = encodePngRgba(pbr.ormRgba, manifest.atlasWidth, manifest.atlasHeight);

  await Promise.all([
    fs.writeFile(path.join(opts.sceneDir, manifest.files.bakedAtlas), encodePngRgba(bakedAtlas, manifest.atlasWidth, manifest.atlasHeight)),
    fs.writeFile(path.join(opts.sceneDir, manifest.files.albedoAtlas), albedoPng),
    fs.writeFile(path.join(opts.sceneDir, manifest.files.ormAtlas), ormPng),
    fs.writeFile(path.join(opts.sceneDir, manifest.files.detailNormalAtlas), encodePngRgba(pbr.detailNormalRgba, manifest.atlasWidth, manifest.atlasHeight)),
    fs.writeFile(path.join(opts.sceneDir, manifest.files.potemkinGlb), serializePotemkinGlb(potemkinGeo.parts, albedoPng, ormPng)),
  ]);

  manifest.providerUsed = state.providerUsed;
  await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2));
  return { manifest, disoccludedFraction: extraDisocc.disoccludedFraction, viewFile: paintedFile };
}
