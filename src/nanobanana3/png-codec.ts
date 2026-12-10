// SPDX-License-Identifier: Apache-2.0
// Zero-dependency lossless 8-bit PNG reader/writer backed by node:zlib (for Gemini CLI v0.7.0 --mask & Hilbert RGB maps).

import { deflateSync, inflateSync } from 'node:zlib';

const PNG_SIG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(typeBytes: Uint8Array, dataBytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < typeBytes.length; i++) c = CRC_TABLE[(c ^ typeBytes[i]) & 0xff] ^ (c >>> 8);
  for (let i = 0; i < dataBytes.length; i++) c = CRC_TABLE[(c ^ dataBytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type: string, data: Uint8Array): Uint8Array {
  const typeBytes = new TextEncoder().encode(type);
  const out = new Uint8Array(12 + data.byteLength);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.byteLength, false);
  out.set(typeBytes, 4);
  out.set(data, 8);
  dv.setUint32(8 + data.byteLength, crc32(typeBytes, data), false);
  return out;
}

export function encodePngRgba(rgba: Uint8Array | Uint8ClampedArray, width: number, height: number): Uint8Array {
  const rowBytes = width * 4;
  const raw = new Uint8Array((rowBytes + 1) * height);
  for (let y = 0; y < height; y++) {
    const dstOff = y * (rowBytes + 1);
    raw[dstOff] = 0; // Filter type 0 (None)
    const srcOff = y * rowBytes;
    raw.set(rgba.subarray(srcOff, srcOff + rowBytes), dstOff + 1);
  }
  const compressed = deflateSync(raw, { level: 6 });

  const ihdr = new Uint8Array(13);
  const ihdrDv = new DataView(ihdr.buffer);
  ihdrDv.setUint32(0, width, false);
  ihdrDv.setUint32(4, height, false);
  ihdr[8] = 8; // 8-bit
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const cIhdr = makeChunk('IHDR', ihdr);
  const cIdat = makeChunk('IDAT', new Uint8Array(compressed.buffer, compressed.byteOffset, compressed.byteLength));
  const cIend = makeChunk('IEND', new Uint8Array(0));

  const out = new Uint8Array(PNG_SIG.byteLength + cIhdr.byteLength + cIdat.byteLength + cIend.byteLength);
  let off = 0;
  out.set(PNG_SIG, off); off += PNG_SIG.byteLength;
  out.set(cIhdr, off); off += cIhdr.byteLength;
  out.set(cIdat, off); off += cIdat.byteLength;
  out.set(cIend, off);
  return out;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export interface DecodedPng {
  width: number;
  height: number;
  rgba: Uint8Array;
}

export function decodePngRgba(pngBytes: Uint8Array): DecodedPng {
  for (let i = 0; i < 8; i++) {
    if (pngBytes[i] !== PNG_SIG[i]) throw new Error('Not a valid PNG signature');
  }
  const dv = new DataView(pngBytes.buffer, pngBytes.byteOffset, pngBytes.byteLength);
  let offset = 8;
  let width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
  let palette: Uint8Array | null = null;
  const idatParts: Uint8Array[] = [];

  while (offset + 8 <= pngBytes.byteLength) {
    const length = dv.getUint32(offset, false);
    const type = String.fromCharCode(
      pngBytes[offset + 4],
      pngBytes[offset + 5],
      pngBytes[offset + 6],
      pngBytes[offset + 7],
    );
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > pngBytes.byteLength) break;

    if (type === 'IHDR') {
      width = dv.getUint32(dataStart, false);
      height = dv.getUint32(dataStart + 4, false);
      bitDepth = pngBytes[dataStart + 8];
      colorType = pngBytes[dataStart + 9];
      interlace = pngBytes[dataStart + 12];
    } else if (type === 'PLTE') {
      palette = pngBytes.subarray(dataStart, dataEnd);
    } else if (type === 'IDAT') {
      idatParts.push(pngBytes.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }

  if (width <= 0 || height <= 0) throw new Error('Invalid PNG dimensions');
  if (interlace !== 0) throw new Error('Interlaced PNG unsupported; re-encode non-interlaced');
  if (bitDepth !== 8 && bitDepth !== 16) throw new Error(`Unsupported PNG bitDepth=${bitDepth}`);

  const totalIdat = idatParts.reduce((s, p) => s + p.byteLength, 0);
  const idatBuf = new Uint8Array(totalIdat);
  let cur = 0;
  for (const p of idatParts) { idatBuf.set(p, cur); cur += p.byteLength; }
  const inflated = inflateSync(idatBuf);

  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 0 ? 1 : colorType === 3 ? 1 : 0;
  if (channels === 0) throw new Error(`Unsupported PNG colorType=${colorType}`);

  const bytesPerSample = bitDepth === 16 ? 2 : 1;
  const bpp = channels * bytesPerSample;
  const stride = width * bpp;
  const recon = new Uint8Array(height * stride);

  for (let y = 0; y < height; y++) {
    const filter = inflated[y * (stride + 1)];
    const srcBase = y * (stride + 1) + 1;
    const dstBase = y * stride;
    const prevBase = (y - 1) * stride;

    for (let x = 0; x < stride; x++) {
      const raw = inflated[srcBase + x];
      const a = x >= bpp ? recon[dstBase + x - bpp] : 0;
      const b = y > 0 ? recon[prevBase + x] : 0;
      const c = (x >= bpp && y > 0) ? recon[prevBase + x - bpp] : 0;
      let val = raw;
      if (filter === 1) val = (raw + a) & 0xff;
      else if (filter === 2) val = (raw + b) & 0xff;
      else if (filter === 3) val = (raw + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) val = (raw + paethPredictor(a, b, c)) & 0xff;
      recon[dstBase + x] = val;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const s = i * bpp;
    if (colorType === 6) {
      rgba[i * 4] = recon[s];
      rgba[i * 4 + 1] = recon[s + bytesPerSample];
      rgba[i * 4 + 2] = recon[s + 2 * bytesPerSample];
      rgba[i * 4 + 3] = recon[s + 3 * bytesPerSample];
    } else if (colorType === 2) {
      rgba[i * 4] = recon[s];
      rgba[i * 4 + 1] = recon[s + bytesPerSample];
      rgba[i * 4 + 2] = recon[s + 2 * bytesPerSample];
      rgba[i * 4 + 3] = 255;
    } else if (colorType === 0) {
      const g = recon[s];
      rgba[i * 4] = g; rgba[i * 4 + 1] = g; rgba[i * 4 + 2] = g; rgba[i * 4 + 3] = 255;
    } else if (colorType === 4) {
      const g = recon[s];
      rgba[i * 4] = g; rgba[i * 4 + 1] = g; rgba[i * 4 + 2] = g; rgba[i * 4 + 3] = recon[s + bytesPerSample];
    } else if (colorType === 3 && palette) {
      const idx = recon[s] * 3;
      rgba[i * 4] = palette[idx] ?? 0;
      rgba[i * 4 + 1] = palette[idx + 1] ?? 0;
      rgba[i * 4 + 2] = palette[idx + 2] ?? 0;
      rgba[i * 4 + 3] = 255;
    }
  }

  return { width, height, rgba };
}
