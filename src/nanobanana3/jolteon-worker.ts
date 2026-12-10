// SPDX-License-Identifier: Apache-2.0
// Dedicated off-main-thread Web Worker hosting `wrong-nebula/jolteon` (`jolteon_wasm.wasm`).

import {
  JolteonWasmRuntime,
  buildJolteonPipeScript,
  type JolteonOracleMetrics,
  type JolteonRenderRequest,
} from './jolteon-runtime.ts';

export type JolteonWorkerInMsg =
  | { id: number; type: 'init'; wasmUrl: string }
  | { id: number; type: 'load_glb'; glbBytes: Uint8Array }
  | { id: number; type: 'render'; req: JolteonRenderRequest; customPipe?: string };

export type JolteonWorkerOutMsg =
  | { id: number; ok: true; type: 'init' }
  | { id: number; ok: true; type: 'load_glb'; info: string }
  | {
      id: number;
      ok: true;
      type: 'render';
      pipeCode: string;
      summary: string;
      oracle: JolteonOracleMetrics;
      pngBytes: Uint8Array;
    }
  | { id: number; ok: false; error: string };

let runtime: JolteonWasmRuntime | null = null;

self.onmessage = async (ev: MessageEvent<JolteonWorkerInMsg>) => {
  const msg = ev.data;
  try {
    if (msg.type === 'init') {
      runtime = await JolteonWasmRuntime.createFromUrl(msg.wasmUrl);
      const reply: JolteonWorkerOutMsg = { id: msg.id, ok: true, type: 'init' };
      self.postMessage(reply);
      return;
    }
    if (!runtime) throw new Error('Jolteon WASM runtime not initialized');

    if (msg.type === 'load_glb') {
      const info = runtime.resetAndLoadGlb(msg.glbBytes, 'potemkin');
      const reply: JolteonWorkerOutMsg = { id: msg.id, ok: true, type: 'load_glb', info };
      self.postMessage(reply);
      return;
    }

    if (msg.type === 'render') {
      const pipeCode = msg.customPipe?.trim() ? msg.customPipe : buildJolteonPipeScript(msg.req);
      const res = runtime.renderAndExport(pipeCode, msg.req.exportFormat ?? 'png', false);
      const reply: JolteonWorkerOutMsg = {
        id: msg.id,
        ok: true,
        type: 'render',
        pipeCode,
        summary: res.summary,
        oracle: res.oracle,
        pngBytes: res.pngBytes,
      };
      (self as unknown as Worker).postMessage(reply, [res.pngBytes.buffer]);
    }
  } catch (err) {
    const reply: JolteonWorkerOutMsg = {
      id: msg.id,
      ok: false,
      error: (err as Error)?.message || String(err),
    };
    self.postMessage(reply);
  }
};
