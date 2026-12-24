import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export interface OAuthConfig {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  clientId: string;
  redirectUri: string;
  scopes: string[];
}

export interface PendingSignIn {
  readonly verifier: string;
  readonly state: string;
  readonly createdAt: number;
}

export interface Tokens {
  accessToken: string;
  /** Optional in RFC 6749: without it the user signs in again when the access token expires. */
  refreshToken?: string;
  expiresAt: number;
}

export class OAuthError extends Error {
  readonly code: 'oauth' | 'sign-in-again';

  constructor(code: OAuthError['code'] = 'oauth') {
    super(code === 'sign-in-again' ? 'Sign in again to continue.' : 'OAuth request failed.');
    this.name = 'OAuthError';
    this.code = code;
  }
}

type Fetcher = typeof fetch;
const usedPending = new WeakSet<object>();

function checkedUrl(value: string): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw new OAuthError(); }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === '127.0.0.1')) throw new OAuthError();
  if (url.username || url.password) throw new OAuthError();
  return url;
}

function validateConfig(config: OAuthConfig): { authorization: URL; token: URL; redirect: URL } {
  const authorization = checkedUrl(config.authorizationEndpoint);
  const token = checkedUrl(config.tokenEndpoint);
  const redirect = checkedUrl(config.redirectUri);
  if (!config.clientId || config.clientId.length > 1000 || config.scopes.some(scope => !scope || /\s/.test(scope))) throw new OAuthError();
  return { authorization, token, redirect };
}

export async function beginSignIn(config: OAuthConfig, now: () => number = Date.now): Promise<{ url: string; pending: PendingSignIn }> {
  const { authorization } = validateConfig(config);
  const verifier = randomBytes(32).toString('base64url');
  const state = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  authorization.searchParams.set('response_type', 'code');
  authorization.searchParams.set('client_id', config.clientId);
  authorization.searchParams.set('redirect_uri', config.redirectUri);
  authorization.searchParams.set('scope', config.scopes.join(' '));
  authorization.searchParams.set('state', state);
  authorization.searchParams.set('code_challenge', challenge);
  authorization.searchParams.set('code_challenge_method', 'S256');
  return { url: authorization.toString(), pending: Object.freeze({ verifier, state, createdAt: now() }) };
}

function equalState(expected: string, actual: string): boolean {
  const left = createHash('sha256').update(expected).digest();
  const right = createHash('sha256').update(actual).digest();
  return timingSafeEqual(left, right) && expected.length === actual.length;
}

async function tokenRequest(endpoint: URL, params: URLSearchParams, fetcher: Fetcher): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetcher(endpoint, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: params, redirect: 'error' });
  } catch { throw new OAuthError(); }
  let payload: unknown;
  try { payload = await response.json(); } catch { throw new OAuthError(); }
  if (!response.ok || !payload || typeof payload !== 'object' || Array.isArray(payload)) {
    if ((payload as { error?: unknown } | null)?.error === 'invalid_grant') throw new OAuthError('sign-in-again');
    throw new OAuthError();
  }
  return payload as Record<string, unknown>;
}

function readTokens(payload: Record<string, unknown>, priorRefresh?: string, now: () => number = Date.now): Tokens {
  const accessToken = payload.access_token;
  const refreshToken = payload.refresh_token ?? priorRefresh;
  const expiresIn = payload.expires_in;
  if (typeof accessToken !== 'string' || !accessToken || (refreshToken !== undefined && (typeof refreshToken !== 'string' || !refreshToken)) || typeof expiresIn !== 'number' || !Number.isFinite(expiresIn) || expiresIn < 0) throw new OAuthError();
  return { accessToken, ...(typeof refreshToken === 'string' ? { refreshToken } : {}), expiresAt: now() + expiresIn * 1000 };
}

export async function finishSignIn(args: {
  config: OAuthConfig;
  pending: PendingSignIn;
  callbackUrl: string;
  fetch?: Fetcher;
  now?: () => number;
}): Promise<Tokens> {
  const { config, pending, callbackUrl } = args;
  const { token, redirect } = validateConfig(config);
  const now = args.now ?? Date.now;
  if (!pending || usedPending.has(pending) || now() - pending.createdAt < 0 || now() - pending.createdAt > 600_000) throw new OAuthError();
  let callback: URL;
  try { callback = new URL(callbackUrl); } catch { throw new OAuthError(); }
  if (callback.origin !== redirect.origin || callback.pathname !== redirect.pathname || callback.username || callback.password) throw new OAuthError();
  const receivedState = callback.searchParams.get('state') ?? '';
  if (!equalState(pending.state, receivedState)) throw new OAuthError();
  usedPending.add(pending);
  if (callback.searchParams.has('error')) throw new OAuthError();
  const code = callback.searchParams.get('code');
  if (!code) throw new OAuthError();
  const payload = await tokenRequest(token, new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: config.redirectUri, client_id: config.clientId, code_verifier: pending.verifier }), args.fetch ?? fetch);
  return readTokens(payload, undefined, now);
}

export class TokenStore {
  private current: Tokens;
  private renewal: Promise<string> | undefined;
  private readonly config: OAuthConfig;
  private readonly fetcher: Fetcher;
  private readonly now: () => number;

  constructor(config: OAuthConfig, tokens: Tokens, options: { fetch?: Fetcher; now?: () => number } = {}) {
    validateConfig(config);
    this.config = config;
    this.current = { ...tokens };
    this.fetcher = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
  }

  tokens(): Tokens { return { ...this.current }; }

  async accessToken(): Promise<string> {
    if (this.current.expiresAt > this.now() + 60_000) return this.current.accessToken;
    const { refreshToken } = this.current;
    if (refreshToken === undefined) {
      if (this.current.expiresAt > this.now()) return this.current.accessToken;
      throw new OAuthError('sign-in-again');
    }
    if (!this.renewal) {
      this.renewal = this.renew(refreshToken).finally(() => { this.renewal = undefined; });
    }
    return this.renewal;
  }

  private async renew(refreshToken: string): Promise<string> {
    const { token } = validateConfig(this.config);
    const payload = await tokenRequest(token, new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: this.config.clientId }), this.fetcher);
    const renewed = readTokens(payload, refreshToken, this.now);
    this.current = renewed;
    return renewed.accessToken;
  }
}
