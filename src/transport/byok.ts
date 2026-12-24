import { collect } from '../errors.ts';
import type { ProviderId, Transport } from '../types.ts';
import { responseBytes, safePath, transportError } from '../errors.ts';

export function byokTransport(options: { provider: ProviderId; apiKey: string; fetch?: typeof globalThis.fetch }): Transport {
  const { provider, apiKey } = options;
  const hosts = { openai: 'https://api.openai.com', anthropic: 'https://api.anthropic.com', gemini: 'https://generativelanguage.googleapis.com' };
  const failure = (error: unknown, final: boolean) => transportError(0, error instanceof Error ? error.message : String(error), apiKey, final);
  return async (request, signal) => {
    let url: URL, headers: Headers, body: string;
    try {
      if (request.provider !== provider) throw new Error('Provider mismatch');
      url = safePath(request.path, hosts[provider]);
      headers = new Headers(request.headers);
      for (const name of ['authorization', 'x-api-key', 'x-goog-api-key']) headers.delete(name);
      headers.set(provider === 'openai' ? 'authorization' : provider === 'anthropic' ? 'x-api-key' : 'x-goog-api-key', provider === 'openai' ? `Bearer ${apiKey}` : apiKey);
      body = JSON.stringify(request.body);
    } catch (error) {
      throw failure(error, true);
    }
    let response: Response;
    try {
      response = await (options.fetch ?? globalThis.fetch)(url, { method: 'POST', headers, body, signal, redirect: 'error' });
    } catch (error) {
      throw failure(error, signal.aborted);
    }
    if (!response.ok) {
      const chunks = await collect(responseBytes(response, signal, apiKey));
      throw transportError(response.status, new TextDecoder().decode(Buffer.concat(chunks)), apiKey);
    }
    return responseBytes(response, signal, apiKey);
  };
}
