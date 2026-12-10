// SPDX-License-Identifier: Apache-2.0
// Browser client for `wrong-nebula/jolteon` (supports both in-browser `jolteon_wasm.wasm` Worker
// and optional native Apple Metal 3 `/api/nanobanana3/jolteon` dev-server acceleration).

import type { JolteonOracleMetrics, JolteonRenderRequest } from './jolteon-runtime.ts';
import { buildJolteonPipeScript, parseJolteonOracleSummary } from './jolteon-runtime.ts';
import type { JolteonWorkerInMsg, JolteonWorkerOutMsg } from './jolteon-worker.ts';

export class JolteonBrowserClient {
  private worker: Worker;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  public ready: Promise<void>;

  constructor(wasmUrl: string) {
    this.worker = new Worker(new URL('./jolteon-worker.ts', import.meta.url), { type: 'module' });
    this.worker.onmessage = (ev: MessageEvent<JolteonWorkerOutMsg>) => {
      const msg = ev.data;
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      if (msg.ok) entry.resolve(msg);
      else entry.reject(new Error(msg.error));
    };
    this.ready = this.send({ id: this.nextId++, type: 'init', wasmUrl }).then(() => undefined);
  }

  private send<T extends JolteonWorkerOutMsg>(msg: JolteonWorkerInMsg, transfer?: Transferable[]): Promise<T> {
    return new Promise((resolve, reject) => {
      this.pending.set(msg.id, { resolve, reject });
      if (transfer) this.worker.postMessage(msg, transfer);
      else this.worker.postMessage(msg);
    });
  }

  async loadGlb(glbBytes: Uint8Array): Promise<string> {
    await this.ready;
    const copy = new Uint8Array(glbBytes);
    const res = await this.send<Extract<JolteonWorkerOutMsg, { ok: true; type: 'load_glb' }>>(
      { id: this.nextId++, type: 'load_glb', glbBytes: copy },
      [copy.buffer],
    );
    return res.info;
  }

  async renderWasm(
    req: JolteonRenderRequest,
    customPipe?: string,
  ): Promise<{ pipeCode: string; summary: string; oracle: JolteonOracleMetrics; pngBytes: Uint8Array }> {
    await this.ready;
    const res = await this.send<Extract<JolteonWorkerOutMsg, { ok: true; type: 'render' }>>({
      id: this.nextId++,
      type: 'render',
      req,
      customPipe,
    });
    return {
      pipeCode: res.pipeCode,
      summary: res.summary,
      oracle: res.oracle,
      pngBytes: res.pngBytes,
    };
  }

  /** Optional native CLI render via local Vite server (`/api/nanobanana3/jolteon`), falling back cleanly to WASM. */
  async renderNativeOrWasm(
    sceneId: string,
    req: JolteonRenderRequest,
    preferNative = false,
  ): Promise<{ backend: 'wasm' | 'native'; pipeCode: string; summary: string; oracle: JolteonOracleMetrics; pngBytes: Uint8Array }> {
    const pipeCode = buildJolteonPipeScript(req);
    if (preferNative) {
      try {
        const res = await fetch('/api/nanobanana3/jolteon', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sceneId, pipeCode, exportFormat: req.exportFormat ?? 'png' }),
        });
        if (res.ok) {
          const data = (await res.json()) as { summary: string; pngBase64: string };
          const binStr = atob(data.pngBase64);
          const pngBytes = new Uint8Array(binStr.length);
          for (let i = 0; i < binStr.length; i++) pngBytes[i] = binStr.charCodeAt(i);
          return {
            backend: 'native',
            pipeCode,
            summary: data.summary,
            oracle: parseJolteonOracleSummary(data.summary),
            pngBytes,
          };
        }
      } catch {
        // Fall through to in-browser Jolteon WASM
      }
    }
    const w = await this.renderWasm(req, pipeCode);
    return { backend: 'wasm', ...w };
  }
}
