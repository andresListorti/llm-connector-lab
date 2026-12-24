import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { after, before, beforeEach, describe, it } from 'node:test';
import { beginSignIn, finishSignIn, TokenStore, type OAuthConfig } from './oauth.ts';

let server: Server;
let origin: string;
let expectedChallenge = '';
let codeUses = 0;
let refreshes = 0;
let refreshMode: 'rotate' | 'invalid' | 'temporary' = 'rotate';

const configFor = (redirectUri: string): OAuthConfig => ({
  authorizationEndpoint: `${origin}/authorize`,
  tokenEndpoint: `${origin}/token`,
  clientId: 'synthetic-client',
  redirectUri,
  scopes: ['profile', 'read'],
});

before(async () => {
  server = createServer(async (req, res) => {
    if (req.url === '/token' && req.method === 'POST') {
      const raw: Buffer[] = [];
      for await (const part of req) raw.push(Buffer.from(part));
      const body = new URLSearchParams(Buffer.concat(raw).toString());
      if (body.get('grant_type') === 'authorization_code') {
        const verifier = body.get('code_verifier') ?? '';
        const challenge = createHash('sha256').update(verifier).digest('base64url');
        if (body.get('code') !== 'one-use-code' || challenge !== expectedChallenge || codeUses > 0) {
          res.writeHead(400).end(JSON.stringify({ error: 'invalid_grant', secret: verifier }));
          return;
        }
        codeUses += 1;
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ access_token: 'access-initial', refresh_token: 'refresh-initial', expires_in: 120 }));
        return;
      }
      refreshes += 1;
      if (refreshMode === 'invalid') {
        res.writeHead(400).end(JSON.stringify({ error: 'invalid_grant', secret: body.get('refresh_token') }));
      } else if (refreshMode === 'temporary') {
        res.writeHead(503).end(JSON.stringify({ error: 'temporarily_unavailable', secret: body.get('refresh_token') }));
      } else {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ access_token: 'access-rotated', refresh_token: 'refresh-rotated', expires_in: 3600 }));
      }
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  origin = `http://127.0.0.1:${address.port}`;
});

after(async () => { server.close(); await once(server, 'close'); });

function callback(pending: { state: string }, redirectUri: string): string {
  const url = new URL(redirectUri);
  url.searchParams.set('code', 'one-use-code');
  url.searchParams.set('state', pending.state);
  return url.toString();
}

describe('OAuth authorization code with PKCE', () => {
  beforeEach(() => { codeUses = 0; refreshes = 0; refreshMode = 'rotate'; });

  it('completes a real local authorization flow with S256 and single-use code', async () => {
    const redirect = 'http://127.0.0.1:43127/callback';
    const config = configFor(redirect);
    const fixedNow = () => 1_700_000_000_000;
    const begun = await beginSignIn(config, fixedNow);
    const auth = new URL(begun.url);
    assert.equal(auth.origin, origin);
    assert.equal(auth.searchParams.get('response_type'), 'code');
    assert.equal(auth.searchParams.get('client_id'), config.clientId);
    assert.equal(auth.searchParams.get('redirect_uri'), redirect);
    assert.equal(auth.searchParams.get('scope'), 'profile read');
    assert.equal(auth.searchParams.get('code_challenge_method'), 'S256');
    expectedChallenge = auth.searchParams.get('code_challenge') ?? '';
    const tokens = await finishSignIn({ config, pending: begun.pending, callbackUrl: callback(begun.pending, redirect), now: fixedNow });
    assert.deepEqual(tokens, { accessToken: 'access-initial', refreshToken: 'refresh-initial', expiresAt: fixedNow() + 120_000 });
  });

  it('rejects a wrong verifier without exposing verifier or authorization code', async () => {
    const redirect = 'http://127.0.0.1:43127/callback';
    const config = configFor(redirect);
    const begun = await beginSignIn(config);
    expectedChallenge = new URL(begun.url).searchParams.get('code_challenge') ?? '';
    const altered = { ...begun.pending, verifier: 'wrong-verifier' };
    const error = await finishSignIn({ config, pending: altered, callbackUrl: callback(altered, redirect) }).then(() => null, e => e);
    assert(error instanceof Error);
    assert.doesNotMatch(error.message, /one-use-code|refresh-initial|access-initial/);
  });

  it('rejects a wrong state and a reused pending callback', async () => {
    const redirect = 'http://127.0.0.1:43127/callback';
    const config = configFor(redirect);
    const begun = await beginSignIn(config);
    const wrong = new URL(callback(begun.pending, redirect)); wrong.searchParams.set('state', 'wrong-state');
    await assert.rejects(finishSignIn({ config, pending: begun.pending, callbackUrl: wrong.toString() }));
    expectedChallenge = new URL(begun.url).searchParams.get('code_challenge') ?? '';
    await finishSignIn({ config, pending: begun.pending, callbackUrl: callback(begun.pending, redirect) });
    await assert.rejects(finishSignIn({ config, pending: begun.pending, callbackUrl: callback(begun.pending, redirect) }));
  });

  it('rejects an expired pending sign-in and a callback on a different path', async () => {
    const redirect = 'http://127.0.0.1:43127/callback';
    const config = configFor(redirect);
    const begun = await beginSignIn(config);
    await assert.rejects(finishSignIn({ config, pending: begun.pending, callbackUrl: callback(begun.pending, redirect), now: () => begun.pending.createdAt + 600_001 }));
    await assert.rejects(finishSignIn({ config, pending: begun.pending, callbackUrl: callback(begun.pending, 'http://127.0.0.1:43127/other') }));
  });

  it('coalesces five renewals and retains a rotated refresh token', async () => {
    refreshMode = 'rotate';
    const redirect = 'http://127.0.0.1:43127/callback';
    const config = configFor(redirect);
    const store = new TokenStore(config, { accessToken: 'old-access', refreshToken: 'old-refresh', expiresAt: 0 });
    const beforeCount = refreshes;
    assert.deepEqual(await Promise.all(Array.from({ length: 5 }, () => store.accessToken())), Array(5).fill('access-rotated'));
    assert.equal(refreshes - beforeCount, 1);
    assert.deepEqual(store.tokens(), { accessToken: 'access-rotated', refreshToken: 'refresh-rotated', expiresAt: store.tokens().expiresAt });
  });

  it('uses sign-in-again on invalid_grant and keeps tokens after temporary failure', async () => {
    const redirect = 'http://127.0.0.1:43127/callback';
    const config = configFor(redirect);
    const invalid = new TokenStore(config, { accessToken: 'private-access', refreshToken: 'private-refresh', expiresAt: 0 });
    refreshMode = 'invalid';
    const invalidError = await invalid.accessToken().then(() => null, e => e);
    assert.equal(invalidError?.code, 'sign-in-again');
    assert.doesNotMatch(invalidError.message, /private-access|private-refresh/);
    refreshMode = 'temporary';
    const temporary = new TokenStore(config, { accessToken: 'kept-access', refreshToken: 'kept-refresh', expiresAt: Date.now() + 30_000 });
    await assert.rejects(temporary.accessToken());
    assert.equal(temporary.tokens().accessToken, 'kept-access');
  });

  it('accepts a sign-in without refresh_token and asks to sign in again once it expires', async () => {
    const redirect = 'http://127.0.0.1:43127/callback';
    const config = configFor(redirect);
    const begun = await beginSignIn(config);
    let clock = begun.pending.createdAt;
    let requests = 0;
    const respond: typeof fetch = async () => { requests++; return Response.json({ access_token: 'only-access', expires_in: 120 }); };
    const tokens = await finishSignIn({ config, pending: begun.pending, callbackUrl: callback(begun.pending, redirect), fetch: respond, now: () => clock });
    assert.deepEqual(tokens, { accessToken: 'only-access', expiresAt: clock + 120_000 });

    const store = new TokenStore(config, tokens, { fetch: respond, now: () => clock });
    clock += 90_000; // inside the renewal margin, still valid
    assert.equal(await store.accessToken(), 'only-access');
    clock += 30_000;
    await assert.rejects(store.accessToken(), { name: 'OAuthError', code: 'sign-in-again' });
    assert.equal(requests, 1);
  });
});
