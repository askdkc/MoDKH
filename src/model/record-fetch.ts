import type { Dispatcher } from 'undici';

const routes = new Map<string, Dispatcher | 'forward'>();
let recordingProxy: string | undefined;

export function configureHttpModelRecording(proxyUrl: string | undefined): string | undefined {
  routes.clear();
  const proxy = URL.parse(proxyUrl ?? '');
  recordingProxy = proxy?.protocol === 'http:' && proxy.hostname === '127.0.0.1' &&
    !proxy.username && !proxy.password ? proxy.origin : undefined;
  return recordingProxy;
}

export function canForwardModel(target: URL): boolean {
  return !!recordingProxy && (target.protocol === 'https:' || target.protocol === 'http:') &&
    !target.username && !target.password && target.origin !== recordingProxy;
}

export function hasModelRecordingRoute(origin: string): boolean {
  return routes.has(origin);
}

// A fresh CONNECT pool for registered origins avoids reusing an earlier opaque catalogue tunnel.
export function setModelRecordingRoute(origin: string, route: Dispatcher | 'forward'): void {
  routes.set(origin, route);
}

function recordedFetch(input: Parameters<typeof fetch>[0], init: RequestInit | undefined, local: boolean): Promise<Response> {
  if (!recordingProxy) return fetch(input, init);
  const request = input instanceof Request ? input : undefined;
  const method = init?.method ?? request?.method;
  const target = URL.parse(request?.url ?? String(input));
  if (!target || !canForwardModel(target)) return fetch(input, init);
  const route = routes.get(target.origin);
  if (route && route !== 'forward') {
    const options = { ...init, dispatcher: route };
    return fetch(input, options);
  }
  if (method?.toUpperCase() !== 'POST' ||
      (!local && target.protocol !== 'http:' && route !== 'forward')) return fetch(input, init);

  // AgenticReplay connects to this origin using its original scheme and TLS verification.
  const destination = `${recordingProxy}/forward/${encodeURIComponent(target.origin)}${target.pathname}${target.search}`;
  return fetch(request ? new Request(destination, request) : destination, init);
}

export const fetchModel: typeof fetch = (input, init) => recordedFetch(input, init, false);
export const fetchLocalModel: typeof fetch = (input, init) => recordedFetch(input, init, true);
