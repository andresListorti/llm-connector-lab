import { collect } from '../errors.ts';
import type { Transport } from '../types.ts';
import { responseBytes, safePath, transportError } from '../errors.ts';

export function localTransport(baseUrl: string): Transport {
  if (!/^http:\/\/127\.0\.0\.1:[1-9]\d*\/?$/.test(baseUrl)) throw new Error('Only an explicit loopback HTTP port is allowed');
  const base = new URL(baseUrl);
  return async (request, signal) => {
    if (request.provider === 'gemini') throw new Error('Gemini is unavailable locally');
    const model = (request.body as { model?: unknown } | null)?.model;
    if (typeof model !== 'string' || model.toLowerCase().endsWith('cloud')) throw new Error('A local model is required');
    const headers = new Headers(request.headers);
    for (const name of ['authorization', 'x-api-key', 'x-goog-api-key']) headers.delete(name);
    const url = safePath(request.path, base.href);
    let response: Response;
    try {
      response = await globalThis.fetch(url, { method: 'POST', headers, body: JSON.stringify(request.body), signal, redirect: 'error' });
    } catch (error) {
      throw transportError(0, error instanceof Error ? error.message : String(error), '', signal.aborted);
    }
    if (!response.ok) {
      const chunks = await collect(responseBytes(response, signal));
      throw transportError(response.status, new TextDecoder().decode(Buffer.concat(chunks)));
    }
    return responseBytes(response, signal);
  };
}
