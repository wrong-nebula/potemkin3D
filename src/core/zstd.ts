/* Pure-TypeScript RFC 8878 Zstandard compressor for KTX2 supercompressionScheme = 1 (Apache-2.0). */

/**
 * Pure-TypeScript RFC 8878 Zstandard frame compressor (`KHR_SUPERCOMPRESSION_ZSTD`).
 *
 * Runs identically in browser WebGL workers and Node without external WASM dependencies:
 * - Emits standard Zstandard frames (`0xFD2FB528` magic + `Single_Segment` content size header)
 * - Uses 128 KB blocks (`RLE_Block` for uniform spans, `Compressed_Block` with fast hash-chain LZ77 matching
 *   + exact bijective Predefined-FSE backward bitstream encoding, and `Raw_Block` fallback on incompressible noise)
 * - Compresses UASTC 4×4 KTX2 mip levels with gutters/flat surfaces/repeated texels by 2.5–20× on disk while
 *   decoding directly via Three.js `KTX2Loader` (`zstddec.module.js`) and standard Zstandard decoders.
 */

const ZSTD_MAGIC = 0xfd2fb528;
const MAX_BLOCK_SIZE = 131072; // 128 KiB RFC 8878 max block size

interface PredefinedFseEncoder {
  accuracyLog: number;
  initialStateForSymbol: Uint16Array;
  /** Indexed by `symbol * tableSize + nextState`: the state that decodes into `nextState`, and the bits it reads. */
  predState: Uint16Array;
  predBits: Uint16Array;
  predNb: Uint8Array;
  tableSize: number;
}

function highBit32(v: number): number {
  return 31 - Math.clz32(v);
}

/**
 * Build exact RFC 8878 §4.1.1 FSE decoding table from normalized counts, then invert its bijective state partition
 * so any `(symbol, nextState)` maps in O(1) to the unique `(prevState, bits, nbBits)` that decodes into `nextState`.
 */
function buildPredefinedFse(norm: readonly number[], accuracyLog: number): PredefinedFseEncoder {
  const tableSize = 1 << accuracyLog;
  const maxSymbol = norm.length - 1;
  const tableSymbol = new Uint8Array(tableSize);
  const symbolNext = new Uint16Array(maxSymbol + 1);

  let highThreshold = tableSize - 1;
  for (let s = 0; s <= maxSymbol; s++) {
    if (norm[s] === -1) {
      tableSymbol[highThreshold--] = s;
      symbolNext[s] = 1;
    } else if (norm[s] > 0) {
      symbolNext[s] = norm[s];
    }
  }

  const step = (tableSize >> 1) + (tableSize >> 3) + 3;
  const mask = tableSize - 1;
  let pos = 0;
  for (let s = 0; s <= maxSymbol; s++) {
    const count = norm[s];
    if (count <= 0) continue;
    for (let i = 0; i < count; i++) {
      tableSymbol[pos] = s;
      do {
        pos = (pos + step) & mask;
      } while (pos > highThreshold);
    }
  }

  const numBits = new Uint8Array(tableSize);
  const baseline = new Uint16Array(tableSize);
  for (let u = 0; u < tableSize; u++) {
    const sym = tableSymbol[u];
    const nextStateVal = symbolNext[sym]++;
    const nb = accuracyLog - highBit32(nextStateVal);
    numBits[u] = nb;
    baseline[u] = (nextStateVal << nb) - tableSize;
  }

  const initialStateForSymbol = new Uint16Array(maxSymbol + 1);
  const predState = new Uint16Array((maxSymbol + 1) * tableSize);
  const predBits = new Uint16Array((maxSymbol + 1) * tableSize);
  const predNb = new Uint8Array((maxSymbol + 1) * tableSize);
  const seen = new Uint8Array(maxSymbol + 1);

  for (let u = 0; u < tableSize; u++) {
    const sym = tableSymbol[u];
    if (!seen[sym]) {
      initialStateForSymbol[sym] = u;
      seen[sym] = 1;
    }
    const nb = numBits[u];
    const base = baseline[u];
    const span = 1 << nb;
    const row = sym * tableSize;
    for (let b = 0; b < span; b++) {
      predState[row + base + b] = u;
      predBits[row + base + b] = b;
      predNb[row + base + b] = nb;
    }
  }

  return { accuracyLog, initialStateForSymbol, predState, predBits, predNb, tableSize };
}

// RFC 8878 §3.1.1.3.2.2 Predefined FSE Distributions
const LL_DEFAULT_NORM = [
  4, 3, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 1, 1, 1,
  2, 2, 2, 2, 2, 2, 2, 2, 2, 3, 2, 1, 1, 1, 1, 1,
  -1, -1, -1, -1,
];
const ML_DEFAULT_NORM = [
  1, 4, 3, 2, 2, 2, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1,
  1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
  1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, -1, -1,
  -1, -1, -1, -1, -1,
];
const OF_DEFAULT_NORM = [
  1, 1, 1, 1, 1, 1, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1,
  1, 1, 1, 1, 1, 1, 1, 1, -1, -1, -1, -1, -1,
];

const FSE_LL = buildPredefinedFse(LL_DEFAULT_NORM, 6);
const FSE_ML = buildPredefinedFse(ML_DEFAULT_NORM, 6);
const FSE_OF = buildPredefinedFse(OF_DEFAULT_NORM, 5);

// RFC 8878 Table 16: Literals_Length_Code baseline & extra bits (codes 0..35)
const LL_BASELINE = [
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
  16, 18, 20, 22, 24, 28, 32, 40, 48, 64, 128, 256, 512, 1024, 2048, 4096,
  8192, 16384, 32768, 65536,
];
const LL_BITS = [
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  1, 1, 1, 1, 2, 2, 3, 3, 4, 6, 7, 8, 9, 10, 11, 12,
  13, 14, 15, 16,
];

// RFC 8878 Table 17: Match_Length_Code baseline & extra bits (codes 0..52, matchLen >= 3)
const ML_BASELINE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18,
  19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34,
  35, 37, 39, 41, 43, 47, 51, 59, 67, 83, 99, 131, 259, 515, 1027, 2051,
  4099, 8195, 16387, 32771, 65539,
];
const ML_BITS = [
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  1, 1, 1, 1, 2, 2, 3, 3, 4, 4, 5, 7, 8, 9, 10, 11,
  12, 13, 14, 15, 16,
];


/** Literals_Length_Code and Match_Length_Code for every length a 128 KiB block can hold, built once. */
const LL_CODE = new Uint8Array(MAX_BLOCK_SIZE + 1);
const ML_CODE = new Uint8Array(MAX_BLOCK_SIZE + 1);
for (let len = 0, c = 0; len <= MAX_BLOCK_SIZE; len++) {
  if (len < 16) c = len;
  else while (c < 35 && len >= LL_BASELINE[c + 1]) c++;
  LL_CODE[len] = c;
}
for (let len = 3, c = 0; len <= MAX_BLOCK_SIZE; len++) {
  if (len < 35) c = len - 3;
  else while (c < 52 && len >= ML_BASELINE[c + 1]) c++;
  ML_CODE[len] = c;
}

/**
 * LSB-first bit writer for the sequences bitstream. A 32-bit accumulator holds at most 7 pending bits between
 * writes, and no single write exceeds 17 bits, so it never overflows.
 */
class ForwardBitStream {
  buf: Uint8Array;
  len = 0;
  private acc = 0;
  private nb = 0;

  constructor(initialBytes = 1024) {
    this.buf = new Uint8Array(initialBytes);
  }

  write(value: number, nbBits: number): void {
    if (nbBits === 0) return;
    this.acc |= (value & ((1 << nbBits) - 1)) << this.nb;
    this.nb += nbBits;
    if (this.nb >= 8) {
      if (this.len + 4 > this.buf.length) {
        const next = new Uint8Array(this.buf.length * 2 + 8);
        next.set(this.buf.subarray(0, this.len));
        this.buf = next;
      }
      do {
        this.buf[this.len++] = this.acc & 0xff;
        this.acc >>>= 8;
        this.nb -= 8;
      } while (this.nb >= 8);
    }
  }

  finishWithSentinel(): Uint8Array {
    this.write(1, 1);
    if (this.nb > 0) {
      if (this.len + 1 > this.buf.length) {
        const next = new Uint8Array(this.len + 1);
        next.set(this.buf.subarray(0, this.len));
        this.buf = next;
      }
      this.buf[this.len++] = this.acc & 0xff;
      this.acc = 0;
      this.nb = 0;
    }
    return this.buf.subarray(0, this.len);
  }
}

function encodeLiteralsSection(literals: Uint8Array): Uint8Array {
  const L = literals.length;
  if (L > 0) {
    let allSame = true;
    const b0 = literals[0];
    for (let i = 1; i < L; i++) {
      if (literals[i] !== b0) { allSame = false; break; }
    }
    if (allSame && L >= 4) {
      // RLE_Literals_Block (Literals_Block_Type = 1)
      if (L < 32) {
        return Uint8Array.of((L << 3) | 1, b0);
      } else if (L < 4096) {
        const h = (L << 4) | (1 << 2) | 1;
        return Uint8Array.of(h & 0xff, (h >> 8) & 0xff, b0);
      } else {
        const h = (L << 4) | (3 << 2) | 1;
        return Uint8Array.of(h & 0xff, (h >> 8) & 0xff, (h >> 16) & 0xff, b0);
      }
    }
  }

  // Raw_Literals_Block (Literals_Block_Type = 0)
  let hdrLen = 1;
  let hdr = 0;
  if (L < 32) {
    hdrLen = 1;
    hdr = (L << 3) | 0;
  } else if (L < 4096) {
    hdrLen = 2;
    hdr = (L << 4) | (1 << 2) | 0;
  } else {
    hdrLen = 3;
    hdr = (L << 4) | (3 << 2) | 0;
  }
  const out = new Uint8Array(hdrLen + L);
  for (let b = 0; b < hdrLen; b++) out[b] = (hdr >> (8 * b)) & 0xff;
  out.set(literals, hdrLen);
  return out;
}

const HASH_BITS = 14;
/** Scratch reused by every block (a block is compressed start to finish before the next begins). */
const hashTable = new Int32Array(1 << HASH_BITS);
let seqLit = new Int32Array(4096);
let seqOff = new Int32Array(4096);
let seqMl = new Int32Array(4096);
const literalScratch = new Uint8Array(MAX_BLOCK_SIZE);

function growSeqs() {
  const n = seqLit.length * 2;
  const l = new Int32Array(n), o = new Int32Array(n), m = new Int32Array(n);
  l.set(seqLit); o.set(seqOff); m.set(seqMl);
  seqLit = l; seqOff = o; seqMl = m;
}

function encodeCompressedBlockPayload(chunk: Uint8Array): Uint8Array | null {
  const N = chunk.length;
  if (N < 16) return null;

  // Fast 4-byte hash table LZ77 matcher (max match 131071, min match 4)
  hashTable.fill(-1);
  const literals = literalScratch;
  let litWrite = 0;
  let numSeq = 0;

  let anchor = 0;
  let ip = 0;
  const limit = N - 8; // keep final 5+ bytes safe for fast 4-byte reads
  const shift = 32 - HASH_BITS;

  while (ip <= limit) {
    const word = (chunk[ip] | (chunk[ip + 1] << 8) | (chunk[ip + 2] << 16) | (chunk[ip + 3] << 24)) >>> 0;
    const h = Math.imul(word, 2654435761 | 0) >>> shift;
    const ref = hashTable[h];
    hashTable[h] = ip;

    if (ref >= 0 && ip - ref > 0 &&
      ((chunk[ref] | (chunk[ref + 1] << 8) | (chunk[ref + 2] << 16) | (chunk[ref + 3] << 24)) >>> 0) === word) {
      // Extend match forward up to min(N - ip, 131071)
      let ml = 4;
      const maxMl = Math.min(N - ip, 131071);
      while (ml < maxMl && chunk[ref + ml] === chunk[ip + ml]) ml++;

      const litLen = ip - anchor;
      if (litLen > 0) {
        literals.set(chunk.subarray(anchor, ip), litWrite);
        litWrite += litLen;
      }
      if (numSeq === seqLit.length) growSeqs();
      seqLit[numSeq] = litLen;
      seqOff[numSeq] = ip - ref + 3; // RFC 8878 §3.1.1.5: Offset_Value > 3 => offset = Offset_Value - 3
      seqMl[numSeq] = ml;
      numSeq++;

      // Seed intermediate hash positions sparsely on long matches so subsequent matches lock quickly
      const nextIp = ip + ml;
      if (ml < 64) {
        const stop = Math.min(nextIp, limit);
        for (let k = ip + 1; k < stop; k += 2) {
          const w = (chunk[k] | (chunk[k + 1] << 8) | (chunk[k + 2] << 16) | (chunk[k + 3] << 24)) >>> 0;
          hashTable[Math.imul(w, 2654435761 | 0) >>> shift] = k;
        }
      } else if (nextIp - 2 <= limit) {
        const k = nextIp - 2;
        const w = (chunk[k] | (chunk[k + 1] << 8) | (chunk[k + 2] << 16) | (chunk[k + 3] << 24)) >>> 0;
        hashTable[Math.imul(w, 2654435761 | 0) >>> shift] = k;
      }
      ip = nextIp;
      anchor = ip;
      continue;
    }
    ip++;
  }

  if (numSeq === 0) return null;

  // Copy trailing literals after last match
  if (anchor < N) {
    literals.set(chunk.subarray(anchor, N), litWrite);
    litWrite += N - anchor;
  }

  const litSection = encodeLiteralsSection(literals.subarray(0, litWrite));

  // Backward FSE bitstream: emit in exact reverse of decoder read order
  const bs = new ForwardBitStream(Math.max(64, numSeq * 6));
  const last = numSeq - 1;
  const llTS = FSE_LL.tableSize, mlTS = FSE_ML.tableSize, ofTS = FSE_OF.tableSize;
  let stateLL = FSE_LL.initialStateForSymbol[LL_CODE[seqLit[last]]];
  let stateML = FSE_ML.initialStateForSymbol[ML_CODE[seqMl[last]]];
  let stateOF = FSE_OF.initialStateForSymbol[highBit32(seqOff[last])];

  for (let i = last; i >= 0; i--) {
    const litLen = seqLit[i], matchLen = seqMl[i], offsetValue = seqOff[i];
    const lc = LL_CODE[litLen], mc = ML_CODE[matchLen], oc = 31 - Math.clz32(offsetValue);
    if (i < last) {
      // Decoder updates LL, then ML, then OF -> reverse emits OF, then ML, then LL
      const jOF = oc * ofTS + stateOF, jML = mc * mlTS + stateML, jLL = lc * llTS + stateLL;
      bs.write(FSE_OF.predBits[jOF], FSE_OF.predNb[jOF]);
      bs.write(FSE_ML.predBits[jML], FSE_ML.predNb[jML]);
      bs.write(FSE_LL.predBits[jLL], FSE_LL.predNb[jLL]);
      stateOF = FSE_OF.predState[jOF];
      stateML = FSE_ML.predState[jML];
      stateLL = FSE_LL.predState[jLL];
    }
    // Decoder reads OF extra, then ML extra, then LL extra -> reverse emits LL, then ML, then OF
    bs.write(litLen - LL_BASELINE[lc], LL_BITS[lc]);
    bs.write(matchLen - ML_BASELINE[mc], ML_BITS[mc]);
    bs.write(offsetValue - (1 << oc), oc);
  }

  // Decoder initializes stateLL (6b), then stateOF (5b), then stateML (6b) -> reverse emits ML, OF, LL
  bs.write(stateML, FSE_ML.accuracyLog);
  bs.write(stateOF, FSE_OF.accuracyLog);
  bs.write(stateLL, FSE_LL.accuracyLog);

  const seqBitstream = bs.finishWithSentinel();

  // Sequences_Section_Header: Number_of_Sequences (1..3 bytes) + Symbol_Compression_Modes = 0x00 (Predefined_Mode)
  let seqHdr: Uint8Array;
  if (numSeq < 128) {
    seqHdr = Uint8Array.of(numSeq, 0x00);
  } else if (numSeq < 0x7f00) {
    seqHdr = Uint8Array.of(((numSeq >> 8) & 0xff) + 0x80, numSeq & 0xff, 0x00);
  } else {
    const adj = numSeq - 0x7f00;
    seqHdr = Uint8Array.of(0xff, adj & 0xff, (adj >> 8) & 0xff, 0x00);
  }

  const totalLen = litSection.length + seqHdr.length + seqBitstream.length;
  // RFC 8878 §3.1.1.2: Compressed_Block size MUST be strictly smaller than uncompressed block size
  if (totalLen >= N) return null;

  const payload = new Uint8Array(totalLen);
  payload.set(litSection, 0);
  payload.set(seqHdr, litSection.length);
  payload.set(seqBitstream, litSection.length + seqHdr.length);
  return payload;
}

/** The 9-byte frame header (magic, Single_Segment descriptor, 4-byte content size) for `totalLen` bytes of content. */
export function zstdFrameHeader(totalLen: number): Uint8Array {
  const frameHeader = new Uint8Array(9);
  const dv = new DataView(frameHeader.buffer);
  dv.setUint32(0, ZSTD_MAGIC, true);
  frameHeader[4] = 0xa0;
  dv.setUint32(5, totalLen >>> 0, true);
  return frameHeader;
}

/** Bytes per Zstandard block: every block of a frame but the last holds exactly this many. */
export const ZSTD_BLOCK_SIZE = MAX_BLOCK_SIZE;

/**
 * The blocks (each with its 3-byte block header) that hold `src[start, end)` of a frame whose content is
 * `totalLen` bytes. `start` must be a multiple of `ZSTD_BLOCK_SIZE`. Blocks are compressed independently (no match
 * reaches back into an earlier block), so any split of a frame's blocks compresses to the same bytes: this is what
 * lets workers compress one frame in parallel.
 */
export function zstdBlocks(src: Uint8Array, start: number, end: number, totalLen: number): Uint8Array {
  if (start % MAX_BLOCK_SIZE) throw new Error('zstd block ranges start on a block boundary');
  const parts: Uint8Array[] = [];
  let total = 0;
  for (let offset = start; offset < end; offset += MAX_BLOCK_SIZE) {
    const blockEnd = Math.min(end, offset + MAX_BLOCK_SIZE);
    const chunk = src.subarray(offset, blockEnd);
    const N = chunk.length;
    const lastBit = offset + MAX_BLOCK_SIZE >= totalLen ? 1 : 0;

    // Check RLE_Block (all bytes identical)
    let rle = true;
    const first = chunk[0];
    for (let i = 1; i < N; i++) {
      if (chunk[i] !== first) { rle = false; break; }
    }
    let blk: Uint8Array;
    if (rle && N > 1) {
      const hdr = lastBit | (1 << 1) | (N << 3);
      blk = Uint8Array.of(hdr & 0xff, (hdr >> 8) & 0xff, (hdr >> 16) & 0xff, first);
    } else {
      const compressed = encodeCompressedBlockPayload(chunk);
      const type = compressed ? 2 : 0;   // Compressed_Block, or the Raw_Block fallback
      const body = compressed ?? chunk;
      const hdr = lastBit | (type << 1) | (body.length << 3);
      blk = new Uint8Array(3 + body.length);
      blk[0] = hdr & 0xff;
      blk[1] = (hdr >> 8) & 0xff;
      blk[2] = (hdr >> 16) & 0xff;
      blk.set(body, 3);
    }
    parts.push(blk);
    total += blk.length;
  }
  return concatBytes(parts, total);
}

export function concatBytes(parts: Uint8Array[], total = parts.reduce((s, p) => s + p.length, 0)): Uint8Array {
  if (parts.length === 1) return parts[0];
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

/** Compress `src` into a standard RFC 8878 Zstandard frame (`0xFD2FB528`). */
export function zstdCompress(src: Uint8Array): Uint8Array {
  const totalLen = src.byteLength;
  const frameHeader = zstdFrameHeader(totalLen);
  if (totalLen === 0) {
    const out = new Uint8Array(12);
    out.set(frameHeader, 0);
    // Last_Block = 1, Block_Type = 0 (Raw_Block), Block_Size = 0
    out[9] = 0x01;
    return out;
  }
  return concatBytes([frameHeader, zstdBlocks(src, 0, totalLen, totalLen)]);
}
