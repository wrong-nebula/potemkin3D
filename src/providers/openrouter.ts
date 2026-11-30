// SPDX-License-Identifier: Apache-2.0
/**
 * Native OpenRouter inference provider for Potemkin3D.
 *
 * - Image editing / retexturing: `POST https://openrouter.ai/api/v1/images`
 *   (supports `bytedance-seed/seedream-5-5`, `black-forest-labs/flux-3-image-klein`,
 *   `black-forest-labs/flux-3-image`, `google/gemini-3.1-flash-image-preview`, or any
 *   explicit `vendor/model` slug via `openrouterModel`).
 * - Vision-language part naming: `POST https://openrouter.ai/api/v1/chat/completions`.
 * - Browser security: when no bring-your-own key is supplied, requests route through the
 *   dev server's `/api/openrouter/*` middleware so `OPENROUTER_API_KEY` stays server-side.
 */
import type { EditResult } from './fal';
import type { ProviderOptions } from './local';
import { MODELS, prompts, type EditInput, type EditModel } from './models';

export const DEFAULT_OPENROUTER_URL = 'https://openrouter.ai/api/v1';
export const DEFAULT_OPENROUTER_VISION_MODEL = 'google/gemini-2.5-flash';

export type OpenRouterResolution = '1K' | '2K' | '4K';

const RES_RANK: Record<OpenRouterResolution, number> = { '1K': 1, '2K': 2, '4K': 3 };
const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);

let browserKey: string | undefined;

/** Set or clear a bring-your-own OpenRouter API key in the browser (blank uses `/api/openrouter/*` proxy). */
export function configureOpenRouter(key?: string): void {
  const trimmed = key?.trim();
  browserKey = trimmed ? trimmed : undefined;
}

export function hasOpenRouterKey(): boolean {
  return Boolean(browserKey);
}

function trimSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

function promptForModel(model: EditModel, input: EditInput): string {
  return model.text?.(input.prompt) ?? (model.mask === null ? prompts.caption(input.prompt) : prompts.instruction(input.prompt));
}

export interface ResolvedOpenRouterModel {
  slug: string;
  maxResolution: OpenRouterResolution;
  supportsSeed: boolean;
  supportsOutputFormat: boolean;
}

/** Map a Potemkin model entry (or explicit `opts.openrouterModel` slug) to OpenRouter `/images` capabilities. */
export function resolveOpenRouterModel(model: EditModel, opts?: ProviderOptions): ResolvedOpenRouterModel {
  const override = opts?.openrouterModel?.trim();
  if (override) {
    const known = Object.values(MODELS).find((m) => m.openrouterModel === override);
    return {
      slug: override,
      maxResolution: known?.openrouterMaxResolution ?? '2K',
      supportsSeed: known?.openrouterSupportsSeed ?? !/(seedream|flux-3-image$)/i.test(override),
      supportsOutputFormat: known?.openrouterSupportsOutputFormat ?? !/flux-3-image$/i.test(override),
    };
  }
  if (model.openrouterModel) {
    return {
      slug: model.openrouterModel,
      maxResolution: model.openrouterMaxResolution ?? '2K',
      supportsSeed: model.openrouterSupportsSeed ?? true,
      supportsOutputFormat: model.openrouterSupportsOutputFormat ?? true,
    };
  }
  if (model.key.includes('/')) {
    return {
      slug: model.key,
      maxResolution: '2K',
      supportsSeed: !/(seedream|flux-3-image$)/i.test(model.key),
      supportsOutputFormat: !/flux-3-image$/i.test(model.key),
    };
  }
  const supported = Object.values(MODELS).filter((m) => m.openrouterModel).map((m) => m.key).join(', ');
  throw new Error(
    `Model '${model.key}' has no OpenRouter slug mapping. Choose one of (${supported}) or set openrouterModel (e.g. 'bytedance-seed/seedream-5-5').`,
  );
}

/** Map requested square pixel size to an OpenRouter resolution tier clamped by the model's maximum. */
export function resolutionForSize(size: number, maxResolution: OpenRouterResolution = '2K'): OpenRouterResolution {
  const desired: OpenRouterResolution = size > 2048 ? '4K' : size > 1024 ? '2K' : '1K';
  return RES_RANK[desired] <= RES_RANK[maxResolution] ? desired : maxResolution;
}

/** Build the JSON request body for `POST /api/v1/images` with ordered multi-image `input_references`. */
export function buildOpenRouterImageRequest(
  model: EditModel,
  input: EditInput,
  opts?: ProviderOptions,
): { slug: string; resolution: OpenRouterResolution; body: Record<string, unknown> } {
  const resolved = resolveOpenRouterModel(model, opts);
  const resolution = resolutionForSize(input.size, resolved.maxResolution);
  const prompt = promptForModel(model, input);
  const imageUrls = [
    input.imageUrl,
    ...(input.styleUrls ?? []),
    ...((input.prompt.swatches || input.prompt.reference) && input.swatchUrl ? [input.swatchUrl] : []),
    ...(input.refUrls ?? []),
  ].filter((u): u is string => typeof u === 'string' && u.length > 0);

  const body: Record<string, unknown> = {
    model: resolved.slug,
    prompt,
    resolution,
    aspect_ratio: '1:1',
    n: 1,
    input_references: imageUrls.map((url) => ({ type: 'image_url', image_url: { url } })),
  };
  if (resolved.supportsOutputFormat) {
    body.output_format = 'png';
  }
  if (resolved.supportsSeed && Number.isFinite(input.seed)) {
    body.seed = Math.max(0, Math.floor(input.seed));
  }
  return { slug: resolved.slug, resolution, body };
}

function resolveApiKey(opts?: ProviderOptions): string | undefined {
  const fromOpts = opts?.openrouterKey?.trim();
  if (fromOpts) return fromOpts;
  if (browserKey) return browserKey;
  if (typeof process !== 'undefined' && process.env?.OPENROUTER_API_KEY) {
    const envKey = process.env.OPENROUTER_API_KEY.trim();
    if (envKey) return envKey;
  }
  return undefined;
}

function isBrowserProxyMode(baseUrl: string, apiKey: string | undefined, customFetch?: typeof fetch): boolean {
  if (customFetch) return false;
  if (apiKey) return false;
  if (typeof window === 'undefined' || !window.location?.origin) return false;
  return baseUrl === DEFAULT_OPENROUTER_URL;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function openRouterPostJson(
  endpointPath: '/images' | '/chat/completions',
  payload: Record<string, unknown>,
  signal?: AbortSignal,
  opts?: ProviderOptions,
): Promise<{ json: Record<string, unknown>; requestId: string }> {
  const fn = opts?.fetchImpl ?? fetch;
  const baseUrl = trimSlash(opts?.openrouterUrl ?? DEFAULT_OPENROUTER_URL);
  const apiKey = resolveApiKey(opts);
  const useProxy = isBrowserProxyMode(baseUrl, apiKey, opts?.fetchImpl);
  const url = useProxy ? `/api/openrouter${endpointPath}` : `${baseUrl}${endpointPath}`;

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'HTTP-Referer': opts?.openrouterReferer ?? 'https://potemkin3d.local',
    'X-Title': opts?.openrouterTitle ?? 'Potemkin3D',
  };
  if (!useProxy && apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const maxAttempts = Math.max(1, Math.min(6, Math.round(opts?.openrouterRetries ?? 3)));
  const baseDelayMs = Math.max(0, opts?.openrouterRetryDelayMs ?? 1500);
  const bodyStr = JSON.stringify(payload);

  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    try {
      const res = await fn(url, { method: 'POST', headers, body: bodyStr, signal });
      const text = await res.text();
      if (!res.ok) {
        const err = new Error(`OpenRouter ${endpointPath} HTTP ${res.status}: ${text.slice(0, 350)}`);
        if (RETRYABLE_STATUS.has(res.status) && attempt < maxAttempts) {
          lastErr = err;
          await sleepAbortable(baseDelayMs * attempt, signal);
          continue;
        }
        throw err;
      }
      const json = JSON.parse(text) as Record<string, unknown>;
      if (json.error) {
        const msg = typeof json.error === 'string'
          ? json.error
          : String((json.error as { message?: string }).message ?? JSON.stringify(json.error));
        const code = Number((json.error as { code?: number }).code ?? 0);
        const err = new Error(`OpenRouter ${endpointPath} error: ${msg.slice(0, 350)}`);
        if (RETRYABLE_STATUS.has(code) && attempt < maxAttempts) {
          lastErr = err;
          await sleepAbortable(baseDelayMs * attempt, signal);
          continue;
        }
        throw err;
      }
      const requestId = String(json.id ?? res.headers.get('x-request-id') ?? `openrouter-${Date.now().toString(36)}`);
      return { json, requestId };
    } catch (err) {
      if (signal?.aborted) throw err;
      lastErr = err;
      // Retry only network/fetch transport errors (non-HTTP errors); HTTP errors that were non-retryable already threw above unless caught here.
      const msg = (err as Error)?.message ?? '';
      const isNonRetryableHttp = /^OpenRouter \/.* HTTP (\d+):/.exec(msg);
      if (isNonRetryableHttp && !RETRYABLE_STATUS.has(Number(isNonRetryableHttp[1]))) throw err;
      const isNonRetryableApi = /^OpenRouter \/.* error:/.test(msg);
      if (isNonRetryableApi) throw err;
      if (attempt >= maxAttempts) throw err;
      await sleepAbortable(baseDelayMs * attempt, signal);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

async function decodeImageBlob(blob: Blob): Promise<ImageBitmap> {
  if (typeof createImageBitmap === 'function') return createImageBitmap(blob);
  throw new Error('createImageBitmap is unavailable in this runtime');
}

function base64ToBlob(raw: string): Blob {
  const dataMatch = /^data:(image\/[a-zA-Z0-9+.-]+);base64,([\s\S]+)$/.exec(raw);
  const mimeHint = dataMatch?.[1];
  const b64 = dataMatch ? dataMatch[2] : raw;
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const isPng = bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  const isWebp = bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[8] === 0x57 && bytes[9] === 0x45;
  const type = mimeHint ?? (isPng ? 'image/png' : isWebp ? 'image/webp' : 'image/jpeg');
  return new Blob([bytes], { type });
}

async function fetchImageBitmapFromUrl(url: string, signal?: AbortSignal, opts?: ProviderOptions): Promise<ImageBitmap> {
  if (url.startsWith('data:image/')) {
    return decodeImageBlob(base64ToBlob(url));
  }
  const fn = opts?.fetchImpl ?? fetch;
  const inBrowser = !opts?.fetchImpl && typeof window !== 'undefined' && Boolean(window.location?.origin);
  const baseUrl = trimSlash(opts?.openrouterUrl ?? DEFAULT_OPENROUTER_URL);
  const target = inBrowser && baseUrl === DEFAULT_OPENROUTER_URL && /^https:\/\//i.test(url)
    ? `/api/openrouter/media?url=${encodeURIComponent(url)}`
    : url;
  const res = await fn(target, { signal });
  if (!res.ok) throw new Error(`fetching OpenRouter output image failed: HTTP ${res.status}`);
  return decodeImageBlob(await res.blob());
}

/** Run an image edit / retexture view through OpenRouter's native `/api/v1/images` endpoint. */
export async function runOpenRouterEdit(
  model: EditModel,
  input: EditInput,
  signal?: AbortSignal,
  opts?: ProviderOptions,
): Promise<EditResult> {
  const t0 = performance.now();
  const { slug, resolution, body } = buildOpenRouterImageRequest(model, input, opts);
  const { json, requestId } = await openRouterPostJson('/images', body, signal, opts);

  const data = json.data as Array<{ b64_json?: string; url?: string; revised_prompt?: string }> | undefined;
  const item = data?.[0];
  let image: ImageBitmap;
  if (item?.b64_json) {
    image = await decodeImageBlob(base64ToBlob(item.b64_json));
  } else if (item?.url) {
    image = await fetchImageBitmapFromUrl(item.url, signal, opts);
  } else {
    throw new Error(`OpenRouter (${slug}) returned no image payload`);
  }

  const usage = json.usage as { cost?: number } | undefined;
  const rawCost = usage?.cost;
  const cost = typeof rawCost === 'number' && Number.isFinite(rawCost) && rawCost >= 0 ? rawCost : undefined;

  return {
    image,
    seconds: (performance.now() - t0) / 1000,
    requestId,
    ...(cost !== undefined ? { cost } : {}),
    expanded: {
      model: slug,
      resolution,
      ...(usage ? { usage } : {}),
      ...(item.revised_prompt ? { prompt: item.revised_prompt } : {}),
    },
  };
}

/** Run a vision-language naming / critique prompt natively through OpenRouter `/api/v1/chat/completions`. */
export async function runOpenRouterVision(
  prompt: string,
  imageUrls: string[],
  signal?: AbortSignal,
  opts?: ProviderOptions,
): Promise<{ text: string; cost: number }> {
  const model = opts?.openrouterVisionModel?.trim() || DEFAULT_OPENROUTER_VISION_MODEL;
  const content: Array<Record<string, unknown>> = [
    { type: 'text', text: prompt },
    ...imageUrls.map((url) => ({ type: 'image_url', image_url: { url } })),
  ];
  const { json } = await openRouterPostJson(
    '/chat/completions',
    {
      model,
      temperature: 0.2,
      max_tokens: 2000,
      messages: [{ role: 'user', content }],
    },
    signal,
    opts,
  );

  const choices = json.choices as Array<{ message?: { content?: string | Array<{ type?: string; text?: string }> } }> | undefined;
  const rawContent = choices?.[0]?.message?.content;
  const text = typeof rawContent === 'string'
    ? rawContent
    : Array.isArray(rawContent)
      ? rawContent.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('')
      : '';
  const usage = json.usage as { cost?: number } | undefined;
  const cost = typeof usage?.cost === 'number' && Number.isFinite(usage.cost) && usage.cost >= 0 ? usage.cost : 0;
  return { text, cost };
}
