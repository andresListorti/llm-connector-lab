import './noNetwork.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';

test('the guard lets through only an explicit 127.0.0.1 port, without redirects', async t => {
  const server = createServer((req, res) => {
    if (req.url === '/redirect') res.writeHead(302, { location: '/' }).end();
    else res.end('local');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const { port } = address;

  assert.equal(await (await fetch(`http://127.0.0.1:${port}/`)).text(), 'local');
  assert.equal(await (await fetch(new URL(`http://127.0.0.1:${port}/`))).text(), 'local');
  // The server is real, so this fails only because the guard forbids following.
  await assert.rejects(fetch(`http://127.0.0.1:${port}/redirect`, { redirect: 'follow' }), TypeError);

  for (const url of [
    'http://127.0.0.1.example.com:80/',
    `http://127.0.0.1.example.com:${port}/`,
    `http://127.0.0.1:${port}@example.com/`,
    `http://127.0.0.1@example.com:${port}/`,
    `http://user@127.0.0.1:${port}/`,
    `http://:secret@127.0.0.1:${port}/`,
    `http://localhost:${port}/`,
    `http://[::1]:${port}/`,
    `http://127.0.0.2:${port}/`,
    `https://127.0.0.1:${port}/`,
    'http://127.0.0.1/',
    'https://api.openai.com/v1/responses',
  ]) {
    await assert.rejects(fetch(url), { message: 'Network access is disabled in tests' }, url);
  }
});
