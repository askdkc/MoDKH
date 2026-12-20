import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { modelBaseUrl, parseModelRef } from './factory.ts';

interface ModelMetadata {
  id?: string;
  slug?: string;
  name?: string;
  model?: string;
  context_length?: unknown;
  context_window?: unknown;
  max_model_len?: unknown;
  default_max_tokens?: unknown;
  max_output_tokens?: unknown;
  top_provider?: { max_completion_tokens?: unknown };
  loaded_instances?: { id: string; config?: { context_length?: unknown } }[];
}
interface ModelCatalog {
  models?: ModelMetadata[];
  data?: ModelMetadata[];
  default_generation_settings?: { n_ctx?: unknown };
  max_input_tokens?: unknown;
  inputTokenLimit?: unknown;
}


export function positiveTokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** Reserve space for input even when a deployment advertises the entire window as output. */
export function outputBudget(window?: number, advertised?: number) {
  const capacity = positiveTokenCount(window);
  const cap = positiveTokenCount(advertised);
  if (!capacity) return {};
  const maxOutputTokens = cap && capacity - cap < capacity / 4
    ? Math.max(1, Math.min(32_768, Math.floor(capacity / 4))) : undefined;
  const inputThreshold = Math.floor(Math.min(capacity * 0.75, capacity - (maxOutputTokens ?? cap ?? 0)));
  return { inputThreshold, maxOutputTokens };
}

/** Resolve the selected deployment only. Some providers omit limits from their model metadata. */
export async function readContextWindow(ref: string, override: string | undefined, key: string | undefined,
  signal: AbortSignal, onOutput?: (tokens: number | undefined) => void): Promise<number | undefined> {
  const { provider, model } = parseModelRef(ref);
  const base = modelBaseUrl(provider, override)?.replace(/\/$/, '');
  const headers: Record<string, string> = {};
  try {
    if (provider === 'chatgpt' && !base) {
      const directory = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
      const catalog: ModelCatalog = JSON.parse(await readFile(path.join(directory, 'models_cache.json'), 'utf8'));
      return positiveTokenCount(catalog.models?.find(entry => entry?.slug === model)?.context_window);
    }
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(2000)]);
    const readMetadata = async (url: string): Promise<ModelCatalog | undefined> => {
      const response = await fetch(url, { headers, redirect: 'error', signal: requestSignal });
      return response.ok ? await response.json() as ModelCatalog : undefined;
    };
    let url: string;
    if (provider === 'google') {
      url = 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model.replace(/^models\//, ''));
      if (key) headers['x-goog-api-key'] = key;
    } else if (provider === 'anthropic') {
      url = (!base || base === 'https://api.anthropic.com' ? 'https://api.anthropic.com/v1' : base) + '/models/' + encodeURIComponent(model);
      headers['anthropic-version'] = '2023-06-01';
      if (key) headers['x-api-key'] = key;
    } else if ((provider === 'ollama' || provider === 'lmstudio') && base?.endsWith('/v1')) {
      url = base.slice(0, -3) + (provider === 'ollama' ? '/api/ps' : '/api/v1/models');
      if (key) headers.Authorization = 'Bearer ' + key;
    } else {
      if (!base) return undefined;
      url = base + '/models';
      if (key) headers.Authorization = 'Bearer ' + key;
    }
    if (provider === 'llama-server' && base?.endsWith('/v1')) {
      const props = await readMetadata(base.slice(0, -3) + '/props?model=' + encodeURIComponent(model) + '&autoload=false');
      const perSlot = positiveTokenCount(props?.default_generation_settings?.n_ctx);
      if (perSlot) return perSlot;
    }
    const body = await readMetadata(url);
    if (!body) return undefined;
    if (provider === 'google') return positiveTokenCount(body.inputTokenLimit);
    if (provider === 'anthropic') return positiveTokenCount(body.max_input_tokens);
    if (provider === 'ollama' && url.endsWith('/api/ps')) {
      return positiveTokenCount(body.models?.find(entry =>
        [model, model.includes(':') ? model : model + ':latest'].includes(entry?.model ?? entry?.name ?? ''))?.context_length);
    }
    if (provider === 'lmstudio' && url.endsWith('/api/v1/models')) {
      const instance = body.models?.flatMap(entry => entry.loaded_instances ?? []).find(entry => entry.id === model);
      return positiveTokenCount(instance?.config?.context_length);
    }
    const entry = body.data?.find(item => item?.id === model);
    onOutput?.(positiveTokenCount(entry?.default_max_tokens ?? entry?.max_output_tokens ?? entry?.top_provider?.max_completion_tokens));
    return positiveTokenCount(entry?.context_length ?? entry?.context_window ?? entry?.max_model_len);
  } catch {
    return undefined;
  }
}
