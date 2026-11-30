import { runEdit as runFalEdit, runGeometry as runFalGeometry, runMaterial as runFalMaterial, runRetexture as runFalRetexture, runVision as runFalVision, type EditResult } from './fal';
import { probeLocalBackend, runLocalEdit, runLocalRetexture, runLocalVision, type LocalBackend, type ProviderFallback, type ProviderKind, type ProviderOptions } from './local';
import type { EditInput, EditModel, MaterialMap } from './models';
import { configureOpenRouter, runOpenRouterEdit, runOpenRouterVision } from './openrouter';

export type { LocalBackend, ProviderFallback, ProviderKind, ProviderOptions };
export type ResolvedProvider = 'fal' | 'openrouter' | 'local';

/** Common provider interface implemented by cloud (`falProvider`, `openrouterProvider`) and local (`localProvider`) backends. */
export interface ModelProvider {
  readonly id: ResolvedProvider;
  runEdit(model: EditModel, input: EditInput, signal?: AbortSignal, opts?: ProviderOptions): Promise<EditResult>;
  runRetexture?(glb: ArrayBuffer, prompt: string, signal?: AbortSignal, imageUrl?: string, opts?: ProviderOptions): Promise<{ glb: ArrayBuffer; seconds: number }>;
  runMaterial?<M extends MaterialMap>(imageUrl: string, maps: M[], seed: number, signal?: AbortSignal, opts?: ProviderOptions): Promise<{ maps: Record<M, ImageBitmap>; seconds: number }>;
  runVision?(prompt: string, imageUrls: string[], signal?: AbortSignal, opts?: ProviderOptions): Promise<{ text: string; cost: number }>;
  runGeometry?(imageUrl: string, fov: number, signal?: AbortSignal, opts?: ProviderOptions): Promise<{ normals: ImageBitmap; valid: ImageBitmap }>;
}

export const falProvider: ModelProvider = {
  id: 'fal',
  runEdit: (model, input, signal) => runFalEdit(model, input, signal),
  runRetexture: (glb, prompt, signal, imageUrl) => runFalRetexture(glb, prompt, signal, imageUrl),
  runMaterial: (imageUrl, maps, seed, signal) => runFalMaterial(imageUrl, maps, seed, signal),
  runVision: (prompt, imageUrls, signal) => runFalVision(prompt, imageUrls, signal),
  runGeometry: (imageUrl, fov, signal) => runFalGeometry(imageUrl, fov, signal),
};

export const openrouterProvider: ModelProvider = {
  id: 'openrouter',
  runEdit: (model, input, signal, opts) => runOpenRouterEdit(model, input, signal, opts),
  runVision: (prompt, imageUrls, signal, opts) => runOpenRouterVision(prompt, imageUrls, signal, opts),
};

export const localProvider: ModelProvider = {
  id: 'local',
  runEdit: (model, input, signal, opts) => runLocalEdit(model, input, signal, opts),
  runRetexture: (glb, prompt, signal, imageUrl, opts) => runLocalRetexture(glb, prompt, signal, imageUrl, opts),
  runVision: (prompt, imageUrls, signal, opts) => runLocalVision(prompt, imageUrls, signal, opts),
};

function providerById(id: ResolvedProvider): ModelProvider {
  if (id === 'local') return localProvider;
  if (id === 'openrouter') return openrouterProvider;
  return falProvider;
}

let defaults: ProviderOptions = {
  provider: 'fal',
  providerFallback: 'none',
  localBackend: 'auto',
};

export function configureProvider(opts: ProviderOptions = {}): ProviderOptions {
  defaults = { ...defaults, ...opts };
  if ('openrouterKey' in opts) configureOpenRouter(opts.openrouterKey);
  return { ...defaults };
}

export function getProviderConfig(): ProviderOptions {
  return { ...defaults };
}

export function resetProviderConfig(): void {
  defaults = { provider: 'fal', providerFallback: 'none', localBackend: 'auto' };
  configureOpenRouter(undefined);
}

export function mergeProviderOptions(job?: ProviderOptions): ProviderOptions {
  if (!job) return { ...defaults };
  const defined = Object.fromEntries(Object.entries(job).filter(([, v]) => v !== undefined)) as ProviderOptions;
  return { ...defaults, ...defined };
}

export function isLocalModel(model: Pick<EditModel, 'key' | 'price' | 'localBackend'>): boolean {
  return !!model.localBackend || model.price === 0 || model.key.startsWith('local-') || model.key.startsWith('hunyuan3d');
}

/** Whether a call under `opts` + optional `model` routes strictly to local with `$0` paint price. */
export function isLocalRoute(opts?: ProviderOptions, model?: Pick<EditModel, 'key' | 'price' | 'localBackend'>): boolean {
  const eff = mergeProviderOptions(opts);
  if (eff.provider === 'local') return true;
  if (model && isLocalModel(model) && eff.provider !== 'fal' && eff.provider !== 'openrouter') return true;
  return false;
}

/** Whether fal-hosted helper endpoints (MoGe-2 geometry planes, PATINA PBR) are available under `opts`. */
export function hasFalAccess(opts?: ProviderOptions): boolean {
  const eff = mergeProviderOptions(opts);
  if (eff.provider === 'fal') return true;
  if (eff.providerFallback === 'fal') return true;
  if (eff.provider === 'auto' && eff.providerFallback !== 'openrouter') return true;
  return false;
}

export interface RoutedEditResult extends EditResult {
  providerUsed: ResolvedProvider;
}

async function resolvePrimary(opts: ProviderOptions, model?: EditModel, signal?: AbortSignal): Promise<ResolvedProvider> {
  if (opts.provider === 'local') return 'local';
  if (opts.provider === 'openrouter') return model && isLocalModel(model) ? 'local' : 'openrouter';
  if (opts.provider === 'fal') return model && isLocalModel(model) ? 'local' : 'fal';
  if (model && isLocalModel(model)) return 'local';
  // 'auto': prefer a reachable local server, otherwise OpenRouter if explicitly configured as fallback/key, else fal.
  const local = await probeLocalBackend(opts, signal);
  if (local) return 'local';
  return opts.providerFallback === 'openrouter' ? 'openrouter' : 'fal';
}

function resolveFallback(eff: ProviderOptions, primary: ResolvedProvider): ResolvedProvider | undefined {
  if (eff.providerFallback && eff.providerFallback !== 'none' && eff.providerFallback !== primary) {
    return eff.providerFallback;
  }
  if (eff.provider === 'auto' && primary === 'local') {
    return 'fal';
  }
  return undefined;
}

/** Route an image-edit call across local, OpenRouter, and fal providers with per-job overrides and optional fallback. */
export async function routeEdit(model: EditModel, input: EditInput, signal?: AbortSignal, jobOpts?: ProviderOptions): Promise<RoutedEditResult> {
  const eff = mergeProviderOptions(jobOpts);
  const primary = await resolvePrimary(eff, model, signal);
  const primaryImpl = providerById(primary);
  const fallbackKind = resolveFallback(eff, primary);

  try {
    const res = await primaryImpl.runEdit(model, input, signal, eff);
    return { ...res, providerUsed: primary };
  } catch (err) {
    if (signal?.aborted || !fallbackKind) throw err;
    console.warn(`provider '${primary}' failed (${(err as Error)?.message ?? err}); falling back to '${fallbackKind}'`);
    const res = await providerById(fallbackKind).runEdit(model, input, signal, eff);
    return { ...res, providerUsed: fallbackKind };
  }
}

/** Route a part/object mesh retexture call across Hunyuan3D-Paint (local) and Meshy (fal), reporting `providerUsed`. */
export async function routeRetexture(glb: ArrayBuffer, prompt: string, signal?: AbortSignal, imageUrl?: string, jobOpts?: ProviderOptions):
  Promise<{ glb: ArrayBuffer; seconds: number; providerUsed: ResolvedProvider }> {
  const eff = mergeProviderOptions(jobOpts);
  const primary = await resolvePrimary(eff, undefined, signal);
  const fallbackKind = resolveFallback(eff, primary);

  const runOn = async (id: ResolvedProvider) => {
    const impl = providerById(id);
    if (!impl.runRetexture) {
      throw new Error(`3D mesh retexturing is not supported on provider '${id}'; use 'fal' or 'local' (Hunyuan3D-Paint)`);
    }
    const r = await impl.runRetexture(glb, prompt, signal, imageUrl, eff);
    return { ...r, providerUsed: id };
  };

  try {
    return await runOn(primary);
  } catch (err) {
    if (signal?.aborted || !fallbackKind) throw err;
    console.warn(`retexture on '${primary}' failed (${(err as Error)?.message ?? err}); falling back to '${fallbackKind}'`);
    return await runOn(fallbackKind);
  }
}

/** Route a vision-language naming call across local VLM (`/v1/chat/completions`, $0), native OpenRouter, and fal OpenRouter. */
export async function routeVision(prompt: string, imageUrls: string[], signal?: AbortSignal, jobOpts?: ProviderOptions):
  Promise<{ text: string; cost: number; providerUsed: ResolvedProvider }> {
  const eff = mergeProviderOptions(jobOpts);
  const primary = await resolvePrimary(eff, undefined, signal);
  const fallbackKind = resolveFallback(eff, primary);

  const runOn = async (id: ResolvedProvider) => {
    const r = await providerById(id).runVision!(prompt, imageUrls, signal, eff);
    return { ...r, providerUsed: id };
  };

  try {
    return await runOn(primary);
  } catch (err) {
    if (signal?.aborted || !fallbackKind) throw err;
    return await runOn(fallbackKind);
  }
}

export { configureOpenRouter, probeLocalBackend };
