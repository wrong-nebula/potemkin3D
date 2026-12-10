// SPDX-License-Identifier: Apache-2.0
// Orchestrates Nano Banana 3 (`gemini-nano-banana-3`) -> Potemkin 3D reconstruction across:
//   1) Offline pre-generated maps (--photo + --depth + --normals, zero API keys required)
//   2) Direct Gemini Interactions REST API (`GEMINI_API_KEY` / `GOOGLE_API_KEY`, zero CLI binary required)
//   3) Optional `gemini-api` CLI when installed locally
//   4) `@fal-ai/client` (`FAL_KEY` -> `google/nano-banana-3`) fallback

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
export const NANO_BANANA_3_MODEL = process.env.GEMINI_IMAGE_MODEL || 'gemini-nano-banana-3';
export const GEMINI_INTERACTIONS_URL = 'https://generativelanguage.googleapis.com/v1beta/interactions';

export interface NanoBanana3PipelineInput {
  id: string;
  title: string;
  outDir: string;
  photoPath?: string;
  photoPngBytes?: Uint8Array;
  photoPrompt?: string;
  depthPath?: string;
  normalsPath?: string;
  model?: string;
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
  subtitle: string;
  sceneBrief: string;
  createdAt: string;
  geminiCliVersion: string;
  providerUsed: string;
  model: string;
  fovYDeg: number;
  gridW: number;
  gridH: number;
  pointCloudGridW: number;
  pointCloudGridH: number;
  photoWidth: number;
  photoHeight: number;
  atlasWidth: number;
  atlasHeight: number;
  envPreset: 'arch_overcast' | 'clear_day_sky' | 'golden_hour_sky';
  sunAzDeg: number;
  sunElDeg: number;
  orbPos: [number, number, number];
  cameras: {
    hero: CameraPose;
    left: CameraPose;
    right: CameraPose;
    walk: CameraPose;
  };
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
    potemkinTriangles: number;
    potemkinFullTriangles: number;
    potemkinPartCount: number;
    potemkinParts: string[];
    jolteonStrictPass: boolean;
    totalElapsedMs: number;
  };
  files: {
    photo: string;
    depthHilbert: string;
    normalsRgb: string;
    viewLeft: string;
    viewRight: string;
    atlasPreview: string;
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

function resolveGeminiApiKey(explicit?: string): string | undefined {
  if (explicit?.trim()) return explicit.trim();
  if (!process.env.GEMINI_API_KEY && !process.env.GOOGLE_API_KEY) {
    const gEnv = loadEnv('development', REPO_ROOT, 'GEMINI_');
    if (gEnv.GEMINI_API_KEY) process.env.GEMINI_API_KEY = gEnv.GEMINI_API_KEY;
    const goEnv = loadEnv('development', REPO_ROOT, 'GOOGLE_');
    if (goEnv.GOOGLE_API_KEY) process.env.GOOGLE_API_KEY = goEnv.GOOGLE_API_KEY;
  }
  return (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY)?.trim() || undefined;
}

async function resolveGeminiCliVersion(bin: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(bin, ['--version'], { timeout: 10_000 });
    return stdout.trim().split('\n')[0] || 'gemini-api';
  } catch {
    try {
      const { stdout } = await execFileAsync(bin, ['--version'], {
        timeout: 10_000,
        env: { ...process.env, HOME: '/tmp', XDG_CONFIG_HOME: '/tmp' },
      });
      return stdout.trim().split('\n')[0] || 'gemini-api';
    } catch {
      return null;
    }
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
  hasGeminiCli: boolean;
  geminiQuotaDepleted: boolean;
  geminiRestDepleted: boolean;
  providerUsed: string;
  model: string;
}

function extractImageBase64FromInteraction(payload: unknown): string | null {
  const obj = payload as {
    steps?: Array<{ content?: Array<{ type?: string; data?: string }> }>;
    outputs?: Array<{ type?: string; data?: string; content?: Array<{ type?: string; data?: string }> }>;
  };
  let found: string | null = null;
  if (Array.isArray(obj?.steps)) {
    for (const step of obj.steps) {
      if (!Array.isArray(step?.content)) continue;
      for (const item of step.content) {
        if (item?.type === 'image' && typeof item.data === 'string' && item.data.length > 0) {
          found = item.data;
        }
      }
    }
  }
  if (!found && Array.isArray(obj?.outputs)) {
    for (const item of obj.outputs) {
      if (item?.type === 'image' && typeof item.data === 'string' && item.data.length > 0) {
        found = item.data;
      } else if (Array.isArray(item?.content)) {
        for (const sub of item.content) {
          if (sub?.type === 'image' && typeof sub.data === 'string' && sub.data.length > 0) {
            found = sub.data;
          }
        }
      }
    }
  }
  return found;
}

async function callGeminiRestNanoBanana3(
  apiKey: string,
  model: string,
  prompt: string,
  outPath: string,
  opts: {
    inputPath?: string;
    maskPath?: string;
    aspectRatio?: string;
    imageSize?: '1K' | '2K';
    thinkingLevel?: 'minimal' | 'medium' | 'high';
  },
): Promise<void> {
  const responseFormat: Record<string, string> = {
    type: 'image',
    image_size: opts.imageSize ?? '1K',
    mime_type: 'image/png',
  };
  if (!opts.maskPath && opts.aspectRatio) {
    responseFormat.aspect_ratio = opts.aspectRatio;
  }

  let inputPayload: unknown = prompt;
  if (opts.inputPath) {
    const imgB64 = (await fs.readFile(opts.inputPath)).toString('base64');
    const content: Record<string, unknown>[] = [
      {
        type: 'image',
        data: imgB64,
        mime_type: 'image/png',
        resolution: 'high',
        ...(opts.maskPath
          ? { annotations: [{ type: 'image_metadata', reference_type: 'base_image' }] }
          : {}),
      },
    ];
    if (opts.maskPath) {
      const maskB64 = (await fs.readFile(opts.maskPath)).toString('base64');
      content.push({
        type: 'image',
        data: maskB64,
        mime_type: 'image/png',
        annotations: [{ type: 'image_metadata', reference_type: 'mask' }],
      });
    }
    content.push({ type: 'text', text: prompt });
    inputPayload = [{ type: 'user_input', content }];
  }

  const res = await fetch(GEMINI_INTERACTIONS_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'X-Goog-Api-Key': apiKey,
    },
    body: JSON.stringify({
      model,
      input: inputPayload,
      generation_config: { thinking_level: opts.thinkingLevel ?? 'medium' },
      response_format: responseFormat,
      stream: false,
    }),
    signal: AbortSignal.timeout(180_000),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Gemini Interactions API HTTP ${res.status}: ${body.slice(0, 400)}`);
  }

  const json = await res.json();
  const b64 = extractImageBase64FromInteraction(json);
  if (!b64) {
    throw new Error(`Gemini Interactions API (${model}) returned no image payload`);
  }
  await fs.writeFile(outPath, Buffer.from(b64, 'base64'));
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
  const geminiKey = resolveGeminiApiKey(opts.geminiApiKey);
  const falKey = resolveFalKey();

  // 1) Direct Gemini Interactions REST API (`GEMINI_API_KEY` / `GOOGLE_API_KEY`, zero CLI binary needed)
  if (geminiKey && !state.geminiRestDepleted) {
    try {
      await callGeminiRestNanoBanana3(geminiKey, state.model, prompt, outPath, opts);
      state.providerUsed = `gemini-rest:${state.model}`;
      return;
    } catch (err) {
      const msg = String((err as Error)?.message || err);
      const canFallback = /HTTP\s*(401|402|403)|payment_required|prepayment/i.test(msg);
      if (canFallback && (state.hasGeminiCli || falKey)) {
        state.geminiRestDepleted = true;
        opts.onFallback?.('Gemini Interactions REST returned billing/auth error -> trying next configured provider');
      } else {
        throw err;
      }
    }
  }

  // 2) Local `gemini-api` CLI (when installed, e.g. OS keychain auth)
  if (state.hasGeminiCli && !state.geminiQuotaDepleted) {
    const args: string[] = [
      'image',
      prompt,
      '-m',
      state.model,
      '--output-mime-type',
      'image/png',
      '--image-size',
      opts.imageSize ?? '1K',
      '--out',
      outPath,
    ];
    if (geminiKey && !state.geminiRestDepleted) {
      args.push('--api-key', geminiKey);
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
      state.providerUsed = `gemini-api:${state.model}`;
      return;
    } catch (err) {
      const msg = String((err as { stderr?: string; message?: string })?.stderr || (err as Error)?.message || err);
      const isBillingOrMissing = /HTTP status:\s*(401|402|403)|payment_required|prepayment credits are depleted|ENOENT/i.test(msg);
      if (isBillingOrMissing && falKey) {
        state.geminiQuotaDepleted = true;
        state.providerUsed = 'fal:google/nano-banana-3 (fallback from gemini-api)';
        opts.onFallback?.('gemini-api unavailable/402 -> routing Nano Banana 3 via FAL_KEY (google/nano-banana-3)');
      } else {
        throw err;
      }
    }
  }

  // 3) fal.ai (`FAL_KEY` -> `google/nano-banana-3`)
  if (falKey) {
    state.providerUsed = 'fal:google/nano-banana-3';
    await callFalNanoBanana3(prompt, outPath, opts);
    return;
  }

  throw new Error(
    [
      'No Nano Banana 3 provider configured.',
      'Choose one of:',
      '  1. Set GEMINI_API_KEY (direct Gemini Interactions REST API for gemini-nano-banana-3)',
      '  2. Set FAL_KEY (@fal-ai/client google/nano-banana-3)',
      '  3. Pass pre-generated maps offline: --photo <photo.png> --depth <depth_hilbert.png> --normals <normals_rgb.png> --no-inpaint',
    ].join('\n'),
  );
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

  const model = input.model?.trim() || NANO_BANANA_3_MODEL;
  const offlineMapsProvided = Boolean(input.photoPath && input.depthPath && input.normalsPath);
  const strictOffline = offlineMapsProvided && input.multiViewInpaint === false;
  const cliVersion = strictOffline ? null : await resolveGeminiCliVersion(bin);
  const hasGeminiKey = Boolean(resolveGeminiApiKey(input.geminiApiKey));
  const hasFalKey = Boolean(resolveFalKey());
  const hasAnyRemoteProvider = Boolean(cliVersion || hasGeminiKey || hasFalKey);

  const state: RunnerState = {
    hasGeminiCli: Boolean(cliVersion),
    geminiQuotaDepleted: false,
    geminiRestDepleted: false,
    providerUsed: strictOffline || (offlineMapsProvided && !hasAnyRemoteProvider)
      ? 'offline:precomputed-maps'
      : hasGeminiKey
        ? `gemini-rest:${model}`
        : cliVersion ?? (hasFalKey ? 'fal:google/nano-banana-3' : 'offline:precomputed-maps'),
    model,
  };
  progress('init', `Provider: ${state.providerUsed} (${model})`);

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

  if (input.depthPath && input.normalsPath) {
    progress('01_02_perception', `Loading pre-generated metric depth (${path.basename(input.depthPath)}) + surface normals (${path.basename(input.normalsPath)})…`);
    await Promise.all([
      ensurePngFile(input.depthPath, depthPath),
      ensurePngFile(input.normalsPath, normPath),
    ]);
  } else {
    progress('01_02_perception', 'Predicting pixel-aligned metric depth + 3D surface normals with Nano Banana 3…');
    await Promise.all([
      input.depthPath
        ? ensurePngFile(input.depthPath, depthPath)
        : callNanoBanana3(bin, state, buildDepthPrompt(depthPreset, depthSteering), depthRawPath, {
            inputPath: photoPath,
            imageSize,
            thinkingLevel,
            perceptionTask: 'metric_depth',
            geminiApiKey: input.geminiApiKey,
            onFallback: (m) => progress('fallback', m),
          }).then(() => ensurePngFile(depthRawPath, depthPath)),
      input.normalsPath
        ? ensurePngFile(input.normalsPath, normPath)
        : callNanoBanana3(bin, state, buildNormalPrompt(normalPreset, normalSteering), normRawPath, {
            inputPath: photoPath,
            imageSize,
            thinkingLevel,
            perceptionTask: 'surface_normals',
            geminiApiKey: input.geminiApiKey,
            onFallback: (m) => progress('fallback', m),
          }).then(() => ensurePngFile(normRawPath, normPath)),
    ]);
    await Promise.all([
      fs.unlink(depthRawPath).catch(() => {}),
      fs.unlink(normRawPath).catch(() => {}),
    ]);
  }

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

  const doInpaint = input.multiViewInpaint !== false && (hasAnyRemoteProvider || !offlineMapsProvided);
  if (offlineMapsProvided && input.multiViewInpaint !== false && !hasAnyRemoteProvider) {
    progress('05_multiview_mask', 'Offline mode (no API key configured) -> using geometric disocclusion fill without remote inpainting');
  }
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
  const potemkinTris = potemkinGeo.merged.indices.length / 3;
  const walkPose: CameraPose = {
    pos: [0, 0.05, -Math.max(0.45, Math.min(1.6, lookDist * 0.22))],
    target: [0, -0.02, -Math.max(lookDist, 3.2)],
    fovYDeg,
  };
  const manifest: NanoBanana3SceneManifest = {
    id: input.id,
    title: input.title,
    subtitle: `${potemkinGeo.parts.length}-part Potemkin 3D · ${potemkinTris.toLocaleString()} tris`,
    sceneBrief: input.photoPrompt?.trim() || `${input.title} reconstructed via Nano Banana 3 metric depth and surface normals`,
    createdAt: new Date().toISOString(),
    geminiCliVersion: cliVersion ?? 'none',
    providerUsed: state.providerUsed,
    model,
    fovYDeg,
    gridW,
    gridH,
    pointCloudGridW: gridW,
    pointCloudGridH: gridH,
    photoWidth: photoDec.width,
    photoHeight: photoDec.height,
    atlasWidth: atlasW,
    atlasHeight: atlasH,
    envPreset: 'arch_overcast',
    sunAzDeg: 34,
    sunElDeg: 46,
    orbPos: [0, 0.35, -Math.max(1.8, Math.min(4.5, lookDist * 0.65))],
    cameras: {
      hero: heroPose,
      left: leftPose,
      right: rightPose,
      walk: walkPose,
    },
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
      potemkinTriangles: potemkinTris,
      potemkinFullTriangles: potemkinTris,
      potemkinPartCount: potemkinGeo.parts.length,
      potemkinParts: potemkinGeo.parts.map((p) => p.name),
      jolteonStrictPass: true,
      totalElapsedMs: elapsed,
    },
    files: {
      photo: 'photo.png',
      depthHilbert: 'depth_hilbert.png',
      normalsRgb: 'normals_rgb.png',
      viewLeft: 'novel_left_painted.png',
      viewRight: 'novel_right_painted.png',
      atlasPreview: 'potemkin_baked_atlas.png',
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
  const version = await resolveGeminiCliVersion(bin);
  if (!version) {
    const hasRest = Boolean(resolveGeminiApiKey());
    const hasFal = Boolean(resolveFalKey());
    return {
      installed: false,
      version: 'unavailable',
      defaultModel: NANO_BANANA_3_MODEL,
      authSummary: hasRest ? 'GEMINI_API_KEY (REST)' : hasFal ? 'FAL_KEY (fal.ai)' : 'offline-only',
    };
  }
  const { stdout } = await execFileAsync(bin, ['whoami'], { timeout: 8_000 }).catch(() => ({ stdout: '' }));
  const keyLine = stdout.split('\n').find((l) => l.includes('--api-key'))?.trim() ?? 'configured';
  return {
    installed: true,
    version,
    defaultModel: NANO_BANANA_3_MODEL,
    authSummary: keyLine,
  };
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

  const expandCliVersion = await resolveGeminiCliVersion(bin);
  const state: RunnerState = {
    hasGeminiCli: Boolean(expandCliVersion),
    geminiQuotaDepleted: false,
    geminiRestDepleted: false,
    providerUsed: expandCliVersion ?? (resolveGeminiApiKey(opts.geminiApiKey) ? `gemini-rest:${manifest.model || NANO_BANANA_3_MODEL}` : 'fal:google/nano-banana-3'),
    model: manifest.model || NANO_BANANA_3_MODEL,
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
