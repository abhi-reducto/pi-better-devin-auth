/**
 * Devin's PKCE sign-in flow, the same handshake `devin auth login` uses.
 *
 * This is the *current* Cognition login mechanism, distinct from the legacy
 * Windsurf `vim-show-auth-token` flow in `register-user.ts`. It is what makes
 * this extension able to log in on its own, without the Devin CLI already
 * being installed and authenticated.
 *
 * Two-step OAuth PKCE exchange:
 *
 *   1. Browser: open `<webapp>/auth/cli/continue` carrying a random `state`
 *      and an S256 `code_challenge`. After sign-in the page shows a
 *      short-lived authorization `code` that the user copies back.
 *
 *        https://app.devin.ai/auth/cli/continue
 *          ?state=<uuid>
 *          &prompt=select_account
 *          &code_challenge=<base64url(sha256(verifier))>
 *          &code_challenge_method=S256
 *          &cli_pkce_marker=1
 *
 *   2. Exchange: POST the code plus the matching `code_verifier` to the API
 *      server, which returns the long-lived token.
 *
 *        POST https://api.devin.ai/auth/cli/token
 *        Content-Type: application/json
 *        { "grant_type": "authorization_code", "code": "…", "code_verifier": "…" }
 *        -> { "token": "<jwt>", "webapp_host": "app.devin.ai" }
 *
 * The returned `token` is a JWT. The CLI prepends `devin-session-token$` and
 * stores it as `windsurf_api_key` in `credentials.toml`; Cognition expects the
 * key in that prefixed form, so {@link exchangeDevinCode} returns it with the
 * prefix already applied.
 */

import { extractTraceId, normalizeHost, timeoutSignal } from '../cloud-direct/utils.js';

const EXCHANGE_TIMEOUT_MS = 30_000;

/** Webapp host that serves the browser sign-in page. */
export const DEVIN_WEBAPP_HOST = 'https://app.devin.ai';
/** API host that accepts the token exchange. */
export const DEVIN_API_HOST = 'https://api.devin.ai';

/** Marker Cognition uses to recognise the CLI PKCE flow. */
const CLI_PKCE_MARKER = '1';
/** Prefix Cognition expects on the stored API key. */
const API_KEY_PREFIX = 'devin-session-token$';

export class DevinPkceError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly traceId?: string,
  ) {
    super(message);
    this.name = 'DevinPkceError';
  }
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return globalThis.btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Generate a PKCE verifier / S256 challenge pair and a random state. */
export async function generatePkce(): Promise<{
  verifier: string;
  challenge: string;
  state: string;
}> {
  const verifier = base64UrlEncode(globalThis.crypto.getRandomValues(new Uint8Array(48)));
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  const challenge = base64UrlEncode(new Uint8Array(digest));
  const state = globalThis.crypto.randomUUID();
  return { verifier, challenge, state };
}

/** Build the browser sign-in URL for a given PKCE challenge/state. */
export function buildSignInUrl(challenge: string, state: string): string {
  const params = new URLSearchParams({
    state,
    prompt: 'select_account',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    cli_pkce_marker: CLI_PKCE_MARKER,
  });
  return `${normalizeHost(DEVIN_WEBAPP_HOST)}/auth/cli/continue?${params.toString()}`;
}

/**
 * Exchange an authorization code for the long-lived API key.
 * Returns the key with the `devin-session-token$` prefix already applied.
 */
export async function exchangeDevinCode(
  code: string,
  verifier: string,
  signal?: AbortSignal,
): Promise<{ apiKey: string; webappHost?: string }> {
  const url = `${normalizeHost(DEVIN_API_HOST)}/auth/cli/token`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
    }),
    signal: timeoutSignal(EXCHANGE_TIMEOUT_MS, signal),
  });
  const text = await response.text();

  let body: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object') body = parsed as Record<string, unknown>;
  } catch {
    body = null;
  }

  if (!response.ok) {
    const message =
      (typeof body?.message === 'string' && body.message) ||
      (typeof body?.detail === 'string' && body.detail) ||
      text ||
      `token exchange failed with HTTP ${response.status}`;
    throw new DevinPkceError(message, response.status, extractTraceId(message));
  }

  const token = typeof body?.token === 'string' && body.token.length > 0 ? body.token : undefined;
  if (!token) {
    throw new DevinPkceError('token exchange succeeded but returned no token', response.status);
  }

  const webappHost =
    typeof body?.webapp_host === 'string' && body.webapp_host.length > 0 ? body.webapp_host : undefined;

  const apiKey = token.startsWith(API_KEY_PREFIX) ? token : `${API_KEY_PREFIX}${token}`;
  return { apiKey, webappHost };
}
