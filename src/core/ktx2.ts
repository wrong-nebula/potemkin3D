/* Modified from Patch Trompe by the Potemkin contributors; see NOTICE and PROVENANCE.md. */
import * as THREE from 'three';
import type { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js';
import {
  createDefaultContainer,
  KHR_DF_MODEL_UASTC,
  KHR_DF_PRIMARIES_BT709,
  KHR_DF_PRIMARIES_UNSPECIFIED,
  KHR_DF_TRANSFER_LINEAR,
  KHR_DF_TRANSFER_SRGB,
  KHR_SUPERCOMPRESSION_NONE,
  KHR_SUPERCOMPRESSION_ZSTD,
  write,
} from 'three/examples/jsm/libs/ktx-parse.module.js';
import { stage } from './profile';
import { zstdCompress } from './zstd';

export { zstdCompress };

/**
 * Pure-TypeScript Khronos KTX 2.0 UASTC 4×4 block encoder & glTF 2.0 `KHR_texture_basisu` container rewriter.
 *
 * Encodes RGBA8 images at 8 bits/pixel (16 bytes per 4×4 block — 4× smaller GPU VRAM than RGBA8) using:
 * - UASTC Mode 8 (5-bit prefix `0b10111`, exact 32-bit RGBA8 solid-color blocks)
 * - UASTC Mode 5 (4-bit prefix `0b1011`, full 24-bit RGB888 endpoints + 16 × 3-bit ASTC/BC7 interpolation weights
 *   fitted via power-iteration PCA + closed-form linear least-squares endpoint refinement)
 *
 * Verified against Three.js's Khronos/Binomial `basis_transcoder.wasm` across BC7, ASTC 4×4, ETC2 and RGBA32 targets.
 */

const WEIGHTS_3BIT = [0, 9, 18, 27, 37, 46, 55, 64]; // exact ASTC/BC7 3-bit weight ramp in 0..64
const KHR_DF_CHANNEL_UASTC_RGB = 0;
const KHR_DF_CHANNEL_UASTC_RGBA = 3;

export interface UastcEncodeOptions {
  /** True for base-color/albedo maps (`KHR_DF_TRANSFER_SRGB`); false for linear Normal/ORM/AO maps. */
  srgb?: boolean;
  /** Generate a box-filtered mipmap pyramid down to 1×1 (default false). */
  mipmaps?: boolean;
  /** Apply RFC 8878 Zstandard per-level supercompression (`KHR_SUPERCOMPRESSION_ZSTD = 1`, default true). */
  supercompress?: boolean;
}

function srgbToLinear(c: number): number {
  const x = c / 255;
  return x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
}

function linearToSrgbByte(l: number): number {
  const c = Math.max(0, Math.min(1, l));
  const s = c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  return Math.max(0, Math.min(255, Math.round(s * 255)));
}

/** `srgbToLinear` of every byte, exactly as it computes them. */
const SRGB_TO_LINEAR = new Float64Array(256);
for (let c = 0; c < 256; c++) SRGB_TO_LINEAR[c] = srgbToLinear(c);

/**
 * `linearToSrgbByte` through a table: 4096 buckets over [0, 1], each with the byte at its two ends. Where both ends
 * agree the byte is that one (the function never decreases); a bucket that straddles a step falls back to the
 * function itself, so the table gives the very bytes the function does.
 */
const L2S_BUCKETS = 4096;
const L2S_LO = new Uint8Array(L2S_BUCKETS);
const L2S_HI = new Uint8Array(L2S_BUCKETS);
for (let b = 0; b < L2S_BUCKETS; b++) {
  L2S_LO[b] = linearToSrgbByte(b / L2S_BUCKETS);
  L2S_HI[b] = linearToSrgbByte((b + 1) / L2S_BUCKETS);
}
function linearToSrgbByteFast(l: number): number {
  if (!(l > 0)) return linearToSrgbByte(l);
  if (l >= 1) return 255;
  const b = (l * L2S_BUCKETS) | 0;
  const lo = L2S_LO[b];
  return lo === L2S_HI[b] ? lo : linearToSrgbByte(l);
}

export function downsampleMip2x(
  src: Uint8ClampedArray | Uint8Array,
  w: number,
  h: number,
  srgb: boolean,
): { data: Uint8Array; width: number; height: number } {
  const nw = Math.max(1, w >> 1);
  const nh = Math.max(1, h >> 1);
  const dst = new Uint8Array(nw * nh * 4);
  const lin = SRGB_TO_LINEAR;
  for (let y = 0; y < nh; y++) {
    const sy0 = Math.min(h - 1, y * 2);
    const sy1 = Math.min(h - 1, y * 2 + 1);
    const r0 = 4 * sy0 * w, r1 = 4 * sy1 * w;
    let outIdx = 4 * y * nw;
    for (let x = 0; x < nw; x++, outIdx += 4) {
      const sx0 = 4 * Math.min(w - 1, x * 2);
      const sx1 = 4 * Math.min(w - 1, x * 2 + 1);
      const i0 = r0 + sx0, i1 = r0 + sx1, i2 = r1 + sx0, i3 = r1 + sx1;
      if (srgb) {
        // the same sums, in the same order, as averaging srgbToLinear of each sample
        dst[outIdx] = linearToSrgbByteFast((lin[src[i0]] + lin[src[i1]] + lin[src[i2]] + lin[src[i3]]) * 0.25);
        dst[outIdx + 1] = linearToSrgbByteFast((lin[src[i0 + 1]] + lin[src[i1 + 1]] + lin[src[i2 + 1]] + lin[src[i3 + 1]]) * 0.25);
        dst[outIdx + 2] = linearToSrgbByteFast((lin[src[i0 + 2]] + lin[src[i1 + 2]] + lin[src[i2 + 2]] + lin[src[i3 + 2]]) * 0.25);
        dst[outIdx + 3] = Math.round((src[i0 + 3] + src[i1 + 3] + src[i2 + 3] + src[i3 + 3]) * 0.25);
      } else {
        dst[outIdx] = Math.round((src[i0] + src[i1] + src[i2] + src[i3]) * 0.25);
        dst[outIdx + 1] = Math.round((src[i0 + 1] + src[i1 + 1] + src[i2 + 1] + src[i3 + 1]) * 0.25);
        dst[outIdx + 2] = Math.round((src[i0 + 2] + src[i1 + 2] + src[i2 + 2] + src[i3 + 2]) * 0.25);
        dst[outIdx + 3] = Math.round((src[i0 + 3] + src[i1 + 3] + src[i2 + 3] + src[i3 + 3]) * 0.25);
      }
    }
  }
  return { data: dst, width: nw, height: nh };
}

/** Scratch for one block: its weights, written by `assignWeights`. */
const blockWeights = new Uint8Array(16);

/** Nearest 3-bit ramp weight to each texel's position along the endpoint line (ties to the lower weight). */
function assignWeights(block: Uint8Array, e0r: number, e0g: number, e0b: number, e1r: number, e1g: number, e1b: number) {
  const weights = blockWeights;
  const dx = e1r - e0r, dy = e1g - e0g, dz = e1b - e0b;
  const denom = dx * dx + dy * dy + dz * dz;
  if (denom < 1) {
    weights.fill(0);
    return;
  }
  for (let p = 0; p < 16; p++) {
    const i = 4 * p;
    const t64 = ((block[i] - e0r) * dx + (block[i + 1] - e0g) * dy + (block[i + 2] - e0b) * dz) * 64 / denom;
    // the first weight closest to t64, as a scan over WEIGHTS_3BIT keeping strict improvements finds it: distances
    // fall to the nearest weight, then rise, so the scan can stop at the first one that is no nearer
    let bestW = 0, bestDist = t64 < 0 ? -t64 : t64;
    for (let w = 1; w < 8; w++) {
      const e = t64 - WEIGHTS_3BIT[w];
      const d = e < 0 ? -e : e;
      if (d < bestDist) { bestDist = d; bestW = w; }
      else break;
    }
    weights[p] = bestW;
  }
}

const clampByte = (v: number) => {
  const r = Math.round(v);
  return r < 0 ? 0 : r > 255 ? 255 : r;
};

/** Write 128 bits held as four little-endian 32-bit words into `out[o .. o + 15]`. */
function putWords(out: Uint8Array, o: number, w0: number, w1: number, w2: number, w3: number) {
  out[o] = w0 & 255; out[o + 1] = (w0 >>> 8) & 255; out[o + 2] = (w0 >>> 16) & 255; out[o + 3] = w0 >>> 24;
  out[o + 4] = w1 & 255; out[o + 5] = (w1 >>> 8) & 255; out[o + 6] = (w1 >>> 16) & 255; out[o + 7] = w1 >>> 24;
  out[o + 8] = w2 & 255; out[o + 9] = (w2 >>> 8) & 255; out[o + 10] = (w2 >>> 16) & 255; out[o + 11] = w2 >>> 24;
  out[o + 12] = w3 & 255; out[o + 13] = (w3 >>> 8) & 255; out[o + 14] = (w3 >>> 16) & 255; out[o + 15] = w3 >>> 24;
}

/** Encode a single 4×4 RGBA8 block (64 bytes) into 16 bytes of Khronos UASTC at `out[byteOffset .. byteOffset + 15]`. */
export function encodeUastcBlock(block: Uint8Array, out: Uint8Array, byteOffset: number): void {
  const r0 = block[0], g0 = block[1], b0 = block[2], a0 = block[3];
  let solid = true;
  for (let i = 4; i < 64; i += 4) {
    if (block[i] !== r0 || block[i + 1] !== g0 || block[i + 2] !== b0 || block[i + 3] !== a0) {
      solid = false;
      break;
    }
  }
  if (solid) {
    // UASTC Mode 8 (void-extent solid RGBA8): 5-bit mode code 0b10111 (23), followed by R8, G8, B8, A8 at bits 5..36.
    putWords(out, byteOffset, (0b10111 | (r0 << 5) | (g0 << 13) | (b0 << 21) | (a0 << 29)) >>> 0, a0 >>> 3, 0, 0);
    return;
  }

  // Compute mean & principal color axis across the 16 RGB texels
  let mr = 0, mg = 0, mb = 0;
  for (let i = 0; i < 64; i += 4) {
    mr += block[i];
    mg += block[i + 1];
    mb += block[i + 2];
  }
  mr *= 0.0625;
  mg *= 0.0625;
  mb *= 0.0625;

  let crr = 0, crg = 0, crb = 0, cgg = 0, cgb = 0, cbb = 0;
  for (let i = 0; i < 64; i += 4) {
    const dr = block[i] - mr, dg = block[i + 1] - mg, db = block[i + 2] - mb;
    crr += dr * dr; crg += dr * dg; crb += dr * db;
    cgg += dg * dg; cgb += dg * db; cbb += db * db;
  }

  // 4-step power iteration for dominant eigenvector (seeded along largest-variance channel)
  let ar = crr >= cgg && crr >= cbb ? 1 : 0;
  let ag = ar === 0 && cgg >= cbb ? 1 : 0;
  let ab = ar === 0 && ag === 0 ? 1 : 0;
  for (let it = 0; it < 4; it++) {
    const nr = crr * ar + crg * ag + crb * ab;
    const ng = crg * ar + cgg * ag + cgb * ab;
    const nb = crb * ar + cgb * ag + cbb * ab;
    const len = Math.sqrt(nr * nr + ng * ng + nb * nb);
    if (len < 1e-8) break;
    ar = nr / len; ag = ng / len; ab = nb / len;
  }

  let minProj = Infinity, maxProj = -Infinity;
  for (let i = 0; i < 64; i += 4) {
    const p = (block[i] - mr) * ar + (block[i + 1] - mg) * ag + (block[i + 2] - mb) * ab;
    if (p < minProj) minProj = p;
    if (p > maxProj) maxProj = p;
  }

  let e0r = clampByte(mr + ar * minProj);
  let e0g = clampByte(mg + ag * minProj);
  let e0b = clampByte(mb + ab * minProj);
  let e1r = clampByte(mr + ar * maxProj);
  let e1g = clampByte(mg + ag * maxProj);
  let e1b = clampByte(mb + ab * maxProj);

  const weights = blockWeights;
  assignWeights(block, e0r, e0g, e0b, e1r, e1g, e1b);

  // Closed-form linear least-squares endpoint refinement given quantized 3-bit weights
  let saa = 0, sab = 0, sbb = 0;
  let sar = 0, sbr = 0, sag = 0, sbg = 0, sabCh = 0, sbbCh = 0;
  for (let p = 0; p < 16; p++) {
    const b = WEIGHTS_3BIT[weights[p]] / 64;
    const a = 1 - b;
    saa += a * a; sab += a * b; sbb += b * b;
    const i = 4 * p;
    sar += a * block[i]; sbr += b * block[i];
    sag += a * block[i + 1]; sbg += b * block[i + 1];
    sabCh += a * block[i + 2]; sbbCh += b * block[i + 2];
  }
  const det = saa * sbb - sab * sab;
  if (det > 1e-4) {
    const inv = 1 / det;
    e0r = clampByte((sbb * sar - sab * sbr) * inv);
    e1r = clampByte((saa * sbr - sab * sar) * inv);
    e0g = clampByte((sbb * sag - sab * sbg) * inv);
    e1g = clampByte((saa * sbg - sab * sag) * inv);
    e0b = clampByte((sbb * sabCh - sab * sbbCh) * inv);
    e1b = clampByte((saa * sbbCh - sab * sabCh) * inv);
    assignWeights(block, e0r, e0g, e0b, e1r, e1g, e1b);
  }

  // Anchor weight w[0] is encoded in 2 bits (MSB implicitly 0 -> 0..3); swap endpoints if w[0] >= 4.
  if (weights[0] >= 4) {
    let t = e0r; e0r = e1r; e1r = t;
    t = e0g; e0g = e1g; e1g = t;
    t = e0b; e0b = e1b; e1b = t;
    for (let p = 0; p < 16; p++) weights[p] = 7 - weights[p];
  }

  // UASTC Mode 5: 4-bit mode code 0b1011 (11) at bits 0..3, 16 hint bits (zero) at 4..19, R0,R1,G0,G1,B0,B1 at
  // 20..67, 2-bit w[0] at 68..69, then 15 x 3-bit w[1..15] at 70..114.
  const w0 = (0b1011 | (e0r << 20) | ((e1r & 0xf) << 28)) >>> 0;
  const w1 = ((e1r >>> 4) | (e0g << 4) | (e1g << 12) | (e0b << 20) | ((e1b & 0xf) << 28)) >>> 0;
  // bits 64.. : e1b high nibble (64..67), w[0] (68..69), w[1..15] from bit 70 on
  let lo = (e1b >>> 4) | ((weights[0] & 3) << 4);   // bits 64..69 of the block
  let hi = 0;                                          // bits 96..127
  let bit = 6;                                         // next bit within the 64..127 half
  for (let p = 1; p < 16; p++) {
    const v = weights[p] & 7;
    if (bit + 3 <= 32) lo |= v << bit;
    else if (bit >= 32) hi |= v << (bit - 32);
    else { lo |= v << bit; hi |= v >>> (32 - bit); }
    bit += 3;
  }
  putWords(out, byteOffset, w0, w1, lo >>> 0, hi >>> 0);
}

export function encodeUastcLevel(rgba: Uint8ClampedArray | Uint8Array, width: number, height: number): Uint8Array {
  const bx = Math.max(1, Math.ceil(width / 4));
  const by = Math.max(1, Math.ceil(height / 4));
  const out = new Uint8Array(bx * by * 16);
  encodeUastcRows(rgba, width, height, 0, by, out, 0);
  return out;
}

/**
 * UASTC blocks of block rows `[gy0, gy1)` of a `width` x `height` RGBA8 image, written to `out` from `outOffset`
 * (16 bytes a block, row by row). Blocks are encoded independently, so bands of rows can be encoded apart (in
 * workers) and laid side by side: the bytes are the same as `encodeUastcLevel`'s.
 */
export function encodeUastcRows(rgba: Uint8ClampedArray | Uint8Array, width: number, height: number, gy0: number, gy1: number,
  out: Uint8Array, outOffset: number): void {
  const bx = Math.max(1, Math.ceil(width / 4));
  const block = new Uint8Array(64);
  let dst = outOffset;
  for (let gy = gy0; gy < gy1; gy++) {
    const fullRows = gy * 4 + 3 < height;
    for (let gx = 0; gx < bx; gx++, dst += 16) {
      if (fullRows && gx * 4 + 3 < width) {
        // interior block: four runs of 16 bytes
        let d = 0;
        for (let py = 0; py < 4; py++) {
          let sOff = 4 * ((gy * 4 + py) * width + gx * 4);
          for (let k = 0; k < 16; k++) block[d++] = rgba[sOff++];
        }
      } else {
        for (let py = 0; py < 4; py++) {
          const sy = Math.min(height - 1, gy * 4 + py);
          for (let px = 0; px < 4; px++) {
            const sx = Math.min(width - 1, gx * 4 + px);
            const sOff = 4 * (sy * width + sx);
            const dOff = 4 * (py * 4 + px);
            block[dOff] = rgba[sOff];
            block[dOff + 1] = rgba[sOff + 1];
            block[dOff + 2] = rgba[sOff + 2];
            block[dOff + 3] = rgba[sOff + 3];
          }
        }
      }
      encodeUastcBlock(block, out, dst);
    }
  }
}

/** Encode an RGBA8 buffer into a Khronos KTX 2.0 UASTC container (`image/ktx2`). */
export function encodeUastcKtx2(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  opts: UastcEncodeOptions = {},
): Uint8Array {
  const srgb = opts.srgb ?? false;
  const mipmaps = opts.mipmaps ?? false;
  const supercompress = opts.supercompress ?? true;

  let hasAlpha = false;
  for (let i = 3; i < rgba.length; i += 4) {
    if (rgba[i] < 255) { hasAlpha = true; break; }
  }

  const levels: { levelData: Uint8Array; uncompressedByteLength: number }[] = [];
  let curData: Uint8ClampedArray | Uint8Array = rgba;
  let cw = width, ch = height;
  while (true) {
    const encoded = stage('ktx2.uastc', () => encodeUastcLevel(curData, cw, ch));
    levels.push({
      levelData: supercompress ? stage('ktx2.zstd', () => zstdCompress(encoded)) : encoded,
      uncompressedByteLength: encoded.byteLength,
    });
    if (!mipmaps || (cw === 1 && ch === 1)) break;
    const next = stage('ktx2.mip', () => downsampleMip2x(curData, cw, ch, srgb));
    curData = next.data;
    cw = next.width;
    ch = next.height;
  }

  const container = createDefaultContainer();
  container.vkFormat = 0; // VK_FORMAT_UNDEFINED for UASTC block-compressed payloads
  container.typeSize = 1;
  container.pixelWidth = width;
  container.pixelHeight = height;
  container.pixelDepth = 0;
  container.layerCount = 0;
  container.faceCount = 1;
  container.levelCount = levels.length;
  container.supercompressionScheme = supercompress ? KHR_SUPERCOMPRESSION_ZSTD : KHR_SUPERCOMPRESSION_NONE;
  container.levels = levels;
  container.dataFormatDescriptor = [
    {
      vendorId: 0,
      descriptorType: 0,
      versionNumber: 2,
      colorModel: KHR_DF_MODEL_UASTC,
      colorPrimaries: srgb ? KHR_DF_PRIMARIES_BT709 : KHR_DF_PRIMARIES_UNSPECIFIED,
      transferFunction: srgb ? KHR_DF_TRANSFER_SRGB : KHR_DF_TRANSFER_LINEAR,
      flags: 0,
      texelBlockDimension: [3, 3, 0, 0],
      bytesPlane: [16, 0, 0, 0, 0, 0, 0, 0],
      samples: [
        {
          bitOffset: 0,
          bitLength: 127,
          channelType: hasAlpha ? KHR_DF_CHANNEL_UASTC_RGBA : KHR_DF_CHANNEL_UASTC_RGB,
          samplePosition: [0, 0, 0, 0],
          sampleLower: 0,
          sampleUpper: 255,
        },
      ],
    },
  ];
  container.keyValue = { KTXwriter: 'Potemkin3D UASTC' };
  return write(container);
}

const GLB_MAGIC = 0x46546c67;
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;

function align4(n: number): number {
  return (n + 3) & ~3;
}

/**
 * Replace embedded PNG/JPEG texture bufferViews in a binary glTF 2.0 (`ArrayBuffer`) with `image/ktx2` UASTC payloads
 * keyed by `THREE.Texture.name` (`textureByName`), wiring the standard `KHR_texture_basisu` extension.
 */
export function rewriteGlbWithKtx2(glbBuffer: ArrayBuffer, textureByName: Map<string, Uint8Array>): ArrayBuffer {
  if (!textureByName.size) return glbBuffer;
  const view = new DataView(glbBuffer);
  if (view.getUint32(0, true) !== GLB_MAGIC || view.getUint32(4, true) !== 2) {
    throw new Error('Invalid glTF 2.0 binary header');
  }
  const jsonLen = view.getUint32(12, true);
  if (view.getUint32(16, true) !== CHUNK_JSON) throw new Error('Expected JSON chunk first in GLB');
  const jsonBytes = new Uint8Array(glbBuffer, 20, jsonLen);
  const gltf = JSON.parse(new TextDecoder().decode(jsonBytes)) as {
    extensionsUsed?: string[];
    extensionsRequired?: string[];
    images?: { name?: string; mimeType?: string; bufferView?: number }[];
    textures?: { name?: string; source?: number; sampler?: number; extensions?: Record<string, unknown> }[];
    bufferViews?: { buffer: number; byteOffset?: number; byteLength: number; byteStride?: number; target?: number }[];
    buffers?: { byteLength: number }[];
  };

  const binChunkStart = 20 + jsonLen;
  if (binChunkStart + 8 > glbBuffer.byteLength || view.getUint32(binChunkStart + 4, true) !== CHUNK_BIN) {
    return glbBuffer;
  }
  const binLen = view.getUint32(binChunkStart, true);
  const oldBin = new Uint8Array(glbBuffer, binChunkStart + 8, binLen);

  const images = gltf.images ?? [];
  const textures = gltf.textures ?? [];
  const bufferViews = gltf.bufferViews ?? [];

  // Map imageIndex -> KTX2 payload via texture.name or image.name
  const imageReplacement = new Map<number, Uint8Array>();
  for (const tex of textures) {
    const srcIdx = tex.source;
    if (typeof srcIdx !== 'number') continue;
    const key = tex.name ?? images[srcIdx]?.name ?? '';
    const ktx2 = textureByName.get(key);
    if (ktx2) imageReplacement.set(srcIdx, ktx2);
  }
  if (!imageReplacement.size) return glbBuffer;

  const replacedBv = new Map<number, Uint8Array>();
  for (const [imgIdx, ktx2] of imageReplacement) {
    const bvIdx = images[imgIdx]?.bufferView;
    if (typeof bvIdx === 'number') {
      replacedBv.set(bvIdx, ktx2);
      images[imgIdx].mimeType = 'image/ktx2';
    }
  }

  for (const tex of textures) {
    if (typeof tex.source === 'number' && imageReplacement.has(tex.source)) {
      tex.extensions = { ...(tex.extensions ?? {}), KHR_texture_basisu: { source: tex.source } };
      delete tex.source;
    }
  }

  const extUsed = new Set(gltf.extensionsUsed ?? []);
  extUsed.add('KHR_texture_basisu');
  gltf.extensionsUsed = [...extUsed];
  const extReq = new Set(gltf.extensionsRequired ?? []);
  extReq.add('KHR_texture_basisu');
  gltf.extensionsRequired = [...extReq];

  // Rebuild BIN buffer with 4-byte aligned bufferViews
  const chunks: Uint8Array[] = [];
  let offset = 0;
  for (let i = 0; i < bufferViews.length; i++) {
    const bv = bufferViews[i];
    const replacement = replacedBv.get(i);
    const data = replacement ?? oldBin.subarray(bv.byteOffset ?? 0, (bv.byteOffset ?? 0) + bv.byteLength);
    const alignedLen = align4(data.byteLength);
    bv.byteOffset = offset;
    bv.byteLength = data.byteLength;
    chunks.push(data);
    if (alignedLen > data.byteLength) chunks.push(new Uint8Array(alignedLen - data.byteLength));
    offset += alignedLen;
  }
  if (gltf.buffers?.[0]) gltf.buffers[0].byteLength = offset;

  const newJsonRaw = new TextEncoder().encode(JSON.stringify(gltf));
  const newJsonLen = align4(newJsonRaw.byteLength);
  const totalLen = 12 + 8 + newJsonLen + 8 + offset;
  const outBuf = new ArrayBuffer(totalLen);
  const outU8 = new Uint8Array(outBuf);
  const outView = new DataView(outBuf);

  outView.setUint32(0, GLB_MAGIC, true);
  outView.setUint32(4, 2, true);
  outView.setUint32(8, totalLen, true);

  outView.setUint32(12, newJsonLen, true);
  outView.setUint32(16, CHUNK_JSON, true);
  outU8.set(newJsonRaw, 20);
  for (let i = newJsonRaw.byteLength; i < newJsonLen; i++) outU8[20 + i] = 0x20; // space pad JSON

  const newBinHeader = 20 + newJsonLen;
  outView.setUint32(newBinHeader, offset, true);
  outView.setUint32(newBinHeader + 4, CHUNK_BIN, true);
  let cursor = newBinHeader + 8;
  for (const ch of chunks) {
    outU8.set(ch, cursor);
    cursor += ch.byteLength;
  }
  return outBuf;
}

let sharedKtx2Loader: KTX2Loader | null = null;
let sharedKtx2Detected = false;

/**
 * Attach a shared `KTX2Loader` (`KHR_texture_basisu` + `zstddec`) to a `GLTFLoader` when running in a browser Worker-capable
 * environment, using `renderer` for hardware BC7 / ASTC 4×4 / ETC2 detection (or safe RGBA32 transcoding when omitted).
 */
export function attachKtx2Loader(gltfLoader: GLTFLoader, renderer?: THREE.WebGLRenderer | null): GLTFLoader {
  if (typeof Worker === 'undefined' || typeof Blob === 'undefined') return gltfLoader;
  if (!sharedKtx2Loader) {
    sharedKtx2Loader = new KTX2Loader();
    sharedKtx2Loader.setWorkerLimit(2);
    // Safe RGBA32 fallback config before a WebGLRenderer is supplied
    (sharedKtx2Loader as unknown as { workerConfig: Record<string, boolean> }).workerConfig = {
      astcSupported: false,
      astcHDRSupported: false,
      etc1Supported: false,
      etc2Supported: false,
      dxtSupported: false,
      bptcSupported: false,
      pvrtcSupported: false,
    };
  }
  if (renderer && !sharedKtx2Detected) {
    sharedKtx2Loader.detectSupport(renderer);
    sharedKtx2Detected = true;
  }
  gltfLoader.setKTX2Loader(sharedKtx2Loader);
  return gltfLoader;
}
