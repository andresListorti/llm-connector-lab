import { collect } from '../errors.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { localTransport } from './local.ts';
test('local transport rejects remote URLs, cloud models and Gemini', async () => {
  for (const url of ['https://api.openai.com', 'http://localhost:11434', 'http://127.0.0.1', 'http://127.0.0.1:11434/x']) assert.throws(() => localTransport(url));
  const transport = localTransport('http://127.0.0.1:11434');
  for (const [provider, model] of [['openai', 'model-cloud'], ['gemini', 'local']] as const) {
    await assert.rejects(transport({ provider, path: '/v1/responses', headers: {}, body: { model } }, new AbortController().signal));
  }
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), 'http://127.0.0.1:11434/v1/responses');
    assert.equal(init?.redirect, 'error');
    assert.equal(new Headers(init?.headers).has('authorization'), false);
    return new Response('local');
  };
  try {
    assert.equal((await collect(await transport({ provider: 'openai', path: '/v1/responses', headers: {}, body: { model: 'local' } }, new AbortController().signal))).length, 1);
  } finally { globalThis.fetch = original; }
});
import '../../test/noNetwork.ts';

test('a local server that is down raises a TransportError', async () => {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  server.close();
  await once(server, 'close');
  const transport = localTransport(`http://127.0.0.1:${address.port}`);
  const request = { provider: 'openai' as const, path: '/v1/responses', headers: {}, body: { model: 'local' } };
  await assert.rejects(transport(request, new AbortController().signal), { name: 'TransportError', code: 'overloaded', status: 0 });
  await assert.rejects(transport(request, AbortSignal.abort()), { name: 'TransportError', code: 'invalid-request', status: 0 });
});
