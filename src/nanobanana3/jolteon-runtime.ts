// SPDX-License-Identifier: Apache-2.0
// Zero-import WebAssembly C-ABI driver for `wrong-nebula/jolteon` (`jolteon_wasm.wasm`).
// Runs off-main-thread inside a Web Worker (and directly importable in Node Vitest tests).

export interface JolteonWasmExports {
  memory: WebAssembly.Memory;
  jolteon_alloc(len: number): number;
  jolteon_dealloc(ptr: number, len: number): void;
  jolteon_result_ptr(): number;
  jolteon_result_len(): number;
  jolteon_result_is_err(): number;
  jolteon_spec(gbnf: number): number;
  jolteon_session_new(): number;
  jolteon_session_free(id: number): void;
  jolteon_session_load(
    id: number,
    namePtr: number,
    nameLen: number,
    extPtr: number,
    extLen: number,
    dataPtr: number,
    dataLen: number,
  ): number;
  jolteon_session_eval(id: number, ptr: number, len: number, strict: number): number;
  jolteon_session_inspect(id: number): number;
  jolteon_session_tx(id: number, actPtr: number, actLen: number, tagPtr: number, tagLen: number): number;
  jolteon_session_export(id: number, fmtPtr: number, fmtLen: number): number;
}

export interface JolteonOracleMetrics {
  rawSummary: string;
  strictPass: boolean;
  engineLabel: string;
  elapsedMs: number;
  clearMeters?: number;
  clipFrac?: number;
  yP50?: number;
  blackPct?: number;
  blownPct?: number;
  convPct?: number;
  nanCount?: number;
}

export function parseJolteonOracleSummary(summary: string): JolteonOracleMetrics {
  const strictPass = /strict=PASS\b/.test(summary);
  const hdrMatch = summary.match(/\[([\d.]+)ms\s+([^\]]+)\]/);
  const elapsedMs = hdrMatch ? Number(hdrMatch[1]) : 0;
  const engineLabel = hdrMatch ? hdrMatch[2] : 'wasm';

  const clearM = summary.match(/clear=([\d.]+)m/);
  const clipM = summary.match(/clip=([\d.]+)/);
  const nanM = summary.match(/nan=(\d+)/);
  const p50M = summary.match(/\bp50=([\d.]+)/);
  const blackM = summary.match(/black=([\d.]+)%/);
  const blownM = summary.match(/blown=([\d.]+)%/);
  const convM = summary.match(/\(([\d.]+)%\s*conv\)/);

  return {
    rawSummary: summary,
    strictPass,
    engineLabel,
    elapsedMs,
    clearMeters: clearM ? Number(clearM[1]) : undefined,
    clipFrac: clipM ? Number(clipM[1]) : undefined,
    nanCount: nanM ? Number(nanM[1]) : undefined,
    yP50: p50M ? Number(p50M[1]) : undefined,
    blackPct: blackM ? Number(blackM[1]) : undefined,
    blownPct: blownM ? Number(blownM[1]) : undefined,
    convPct: convM ? Number(convM[1]) : undefined,
  };
}

/** Convert Three.js Y-up `(x, y, z)` to Jolteon Z-up `(x, -z, y)` matching `Mat4::yup_to_zup()`. */
export function threeToJolteonVec3(v: readonly [number, number, number]): [number, number, number] {
  return [
    Number(v[0].toFixed(4)),
    Number((-v[2]).toFixed(4)),
    Number(v[1].toFixed(4)),
  ];
}

export interface JolteonRenderRequest {
  engine: 'realtime' | 'fast' | 'pt';
  width: number;
  height: number;
  spp?: number;
  tone?: 'agx' | 'agx_punchy' | 'pbr_neutral' | 'aces';
  envPreset?: 'arch_overcast' | 'studio_3point' | 'clear_day_sky' | 'golden_hour_sky';
  envEv?: number;
  sunAzDeg?: number;
  sunElDeg?: number;
  sunPower?: number;
  keyLightThreePos?: [number, number, number];
  keyLightPower?: number;
  camThreePos: [number, number, number];
  camThreeTarget: [number, number, number];
  fovYDeg: number;
  /** 'walkthrough' matches the active Three.js camera 1:1; 'diorama' frames the full 3D mesh from outside for `strict=PASS` audit. */
  framing?: 'walkthrough' | 'diorama';
  exportFormat?: 'png' | '4view';
  strict?: boolean;
}

export function buildJolteonPipeScript(req: JolteonRenderRequest): string {
  const [cx, cy, cz] = threeToJolteonVec3(req.camThreePos);
  const [tx, ty, tz] = threeToJolteonVec3(req.camThreeTarget);
  const envName = req.envPreset ?? 'arch_overcast';
  const envEv = (req.envEv ?? 0.35).toFixed(2);
  const sunAz = (req.sunAzDeg ?? 38).toFixed(1);
  const sunEl = (req.sunElDeg ?? 44).toFixed(1);
  const sunPwr = (req.sunPower ?? 3.2).toFixed(2);
  const tone = req.tone ?? 'agx';
  const spp = Math.max(1, Math.round(req.spp ?? (req.engine === 'pt' ? 8 : 4)));
  const strictStr = req.strict === false ? 'false' : 'true';

  const lights: string[] = [
    `env("${envName}", ev=${envEv}, sun_az=${sunAz}, sun_el=${sunEl})`,
    `sun_light("sun", az=${sunAz}, el=${sunEl}, power=${sunPwr}, temp=5600)`,
  ];
  if (req.keyLightThreePos && (req.keyLightPower ?? 0) > 0) {
    const [lx, ly, lz] = threeToJolteonVec3(req.keyLightThreePos);
    lights.push(`point_light("orb", pos=(${lx}, ${ly}, ${lz}), power=${(req.keyLightPower ?? 85).toFixed(1)}, temp=4200, radius=0.18)`);
  }

  const camLine =
    req.framing === 'diorama'
      ? `cam = camera(fov=42) | frame(fill=0.70, az=26, el=20)`
      : `cam = camera(fov=${req.fovYDeg.toFixed(1)}, pos=(${cx}, ${cy}, ${cz}), target=(${tx}, ${ty}, ${tz}))`;

  return [
    'clear_lights()',
    `rig = ${lights.join(' + ')}`,
    camLine,
    `render(engine="${req.engine}", res=(${Math.round(req.width)}, ${Math.round(req.height)}), spp=${spp}, tone="${tone}", denoise="atrous", auto_ev=true, ssilvb=true, ssr=true, strict=${strictStr})`,
  ].join('\n');
}

export class JolteonWasmRuntime {
  private exp: JolteonWasmExports;
  private sessionId = 0;
  private enc = new TextEncoder();
  private dec = new TextDecoder();

  constructor(instance: WebAssembly.Instance) {
    this.exp = instance.exports as unknown as JolteonWasmExports;
    this.sessionId = this.exp.jolteon_session_new();
  }

  static async createFromBytes(wasmBytes: BufferSource): Promise<JolteonWasmRuntime> {
    const { instance } = await WebAssembly.instantiate(wasmBytes, {});
    return new JolteonWasmRuntime(instance);
  }

  static async createFromUrl(url: string): Promise<JolteonWasmRuntime> {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Failed to load jolteon_wasm.wasm (${res.status})`);
    const bytes = await res.arrayBuffer();
    return JolteonWasmRuntime.createFromBytes(bytes);
  }

  private allocBytes(bytes: Uint8Array): [number, number] {
    const len = bytes.byteLength;
    const ptr = this.exp.jolteon_alloc(Math.max(1, len));
    new Uint8Array(this.exp.memory.buffer, ptr, len).set(bytes);
    return [ptr, len];
  }

  private allocStr(s: string): [number, number] {
    return this.allocBytes(this.enc.encode(s));
  }

  private readResultBytes(): { isErr: boolean; bytes: Uint8Array } {
    const ptr = this.exp.jolteon_result_ptr();
    const len = this.exp.jolteon_result_len();
    const isErr = this.exp.jolteon_result_is_err() !== 0;
    const copy = new Uint8Array(len);
    if (len > 0) {
      copy.set(new Uint8Array(this.exp.memory.buffer, ptr, len));
    }
    return { isErr, bytes: copy };
  }

  private readResultText(): { isErr: boolean; text: string } {
    const { isErr, bytes } = this.readResultBytes();
    return { isErr, text: this.dec.decode(bytes) };
  }

  resetAndLoadGlb(glbBytes: Uint8Array, alias = 'potemkin'): string {
    const [aPtr, aLen] = this.allocStr('reset');
    const [tPtr, tLen] = this.allocStr('');
    try {
      this.exp.jolteon_session_tx(this.sessionId, aPtr, aLen, tPtr, tLen);
    } finally {
      this.exp.jolteon_dealloc(aPtr, aLen);
      this.exp.jolteon_dealloc(tPtr, tLen);
    }

    const [nPtr, nLen] = this.allocStr(alias);
    const [ePtr, eLen] = this.allocStr('glb');
    const [dPtr, dLen] = this.allocBytes(glbBytes);
    try {
      this.exp.jolteon_session_load(this.sessionId, nPtr, nLen, ePtr, eLen, dPtr, dLen);
      const { isErr, text } = this.readResultText();
      if (isErr) throw new Error(`Jolteon load_bytes failed: ${text}`);
      return text;
    } finally {
      this.exp.jolteon_dealloc(nPtr, nLen);
      this.exp.jolteon_dealloc(ePtr, eLen);
      this.exp.jolteon_dealloc(dPtr, dLen);
    }
  }

  renderAndExport(
    pipeCode: string,
    exportFormat: 'png' | '4view' = 'png',
    strict = false,
  ): { summary: string; oracle: JolteonOracleMetrics; pngBytes: Uint8Array } {
    const [cPtr, cLen] = this.allocStr(pipeCode);
    let summary = '';
    try {
      // Pass strict=0 so WASM still commits the rendered framebuffer even if an indoor camera triggers a strict warning,
      // while the evaluation summary itself still reports every oracle metric (`strict=PASS` or diagnostic flags)!
      this.exp.jolteon_session_eval(this.sessionId, cPtr, cLen, strict ? 1 : 0);
      const res = this.readResultText();
      summary = res.text;
      if (res.isErr && !summary.includes('cam:')) {
        throw new Error(`Jolteon eval failed: ${summary}`);
      }
    } finally {
      this.exp.jolteon_dealloc(cPtr, cLen);
    }

    const [fPtr, fLen] = this.allocStr(exportFormat);
    try {
      this.exp.jolteon_session_export(this.sessionId, fPtr, fLen);
      const out = this.readResultBytes();
      if (out.isErr) throw new Error(`Jolteon export(${exportFormat}) failed: ${this.dec.decode(out.bytes)}`);
      return {
        summary,
        oracle: parseJolteonOracleSummary(summary),
        pngBytes: out.bytes,
      };
    } finally {
      this.exp.jolteon_dealloc(fPtr, fLen);
    }
  }
}
