/**
 * Browser sign-in to Devin through Pi's `OAuthLoginCallbacks`.
 *
 * Sign-in order:
 *
 *   1. Reuse an already-authenticated Devin CLI. If the Devin CLI has run
 *      `devin auth login`, its credentials file contains the long-lived
 *      `devin-session-token` API key that Pi needs. We extract it directly
 *      and skip the browser flow entirely.
 *
 *   2. When no CLI credentials are detected, run the Devin CLI's own PKCE
 *      flow standalone — no CLI install required. We print the same
 *      `app.devin.ai/auth/cli/continue` sign-in link the CLI prints, the
 *      user signs in and copies a short authorization code, and we exchange
 *      it at `api.devin.ai/auth/cli/token` for the API key. This is the
 *      current, Cognition-supported login method.
 *
 *   3. Legacy fallback: the old Windsurf manual-token page, which returns a
 *      Firebase ID token that `registerUser` exchanges for the API key.
 *      Cognition keeps redirecting this page, so it is only a fallback.
 */

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { OAuthCredentials, OAuthLoginCallbacks } from '@earendil-works/pi-ai';
import { buildSignInUrl, exchangeDevinCode, generatePkce } from './pkce.js';
import { registerUser } from './register-user.js';
import { DEFAULT_REGION, type WindsurfRegion } from './types.js';

const ONE_YEAR_MS = 365 * 24 * 60 * 60 * 1000;

/**
 * Windsurf API keys do not expire and have no refresh token. Pi's credential
 * shape requires an expiry, so the key is stored with a rolling one-year
 * expiry that {@link renewCredentials} extends.
 */
function credentialsFor(apiKey: string): OAuthCredentials {
  return { refresh: '', access: apiKey, expires: Date.now() + ONE_YEAR_MS };
}

export function renewCredentials(credentials: OAuthCredentials): OAuthCredentials {
  return credentialsFor(credentials.access);
}

/**
 * Locate the Devin CLI credentials file. The CLI currently stores it at
 * `~/.local/share/devin/credentials.toml` on Linux and similarly on
 * macOS/Windows.
 */
function devinCliCredentialsPath(): string | undefined {
  const platform = process.platform;
  if (platform === 'win32') {
    const appData = process.env.APPDATA;
    if (!appData) return undefined;
    return join(appData, 'devin', 'credentials.toml');
  }
  if (platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'devin', 'credentials.toml');
  }
  // Linux and other Unix-like systems
  return join(homedir(), '.local', 'share', 'devin', 'credentials.toml');
}

/**
 * Parse the simple TOML credentials file the Devin CLI writes.
 * It only contains a few string keys, so a small regex is enough.
 */
function parseDevinCliCredentials(): { apiKey: string; apiServerUrl?: string } | undefined {
  const path = devinCliCredentialsPath();
  if (!path) return undefined;

  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }

  const apiKeyMatch = text.match(/^windsurf_api_key\s*=\s*"([^"]+)"/m);
  if (!apiKeyMatch) return undefined;

  const apiServerUrlMatch = text.match(/^api_server_url\s*=\s*"([^"]+)"/m);
  return {
    apiKey: apiKeyMatch[1]!,
    apiServerUrl: apiServerUrlMatch ? apiServerUrlMatch[1] : undefined,
  };
}

/**
 * Legacy manual-token sign-in page. Cognition keeps redirecting this, so it
 * is only used as a last-resort fallback when the PKCE flow cannot run.
 */
function legacySignInUrl(region: WindsurfRegion): string {
  return `${region.website}/enterprise/account/login?redirect_uri=vim-show-auth-token`;
}

/**
 * Standalone login using the Devin CLI's PKCE flow. No CLI install needed:
 * we generate the verifier/challenge ourselves, print the sign-in link, and
 * exchange the returned code for the API key.
 */
async function loginWithPkce(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials> {
  const { verifier, challenge, state } = await generatePkce();
  const url = buildSignInUrl(challenge, state);

  callbacks.onProgress?.('No Devin CLI credentials found; signing in with the Devin PKCE flow.');
  callbacks.onAuth({
    url,
    instructions: 'Sign in, then copy the authorization code the page shows and paste it below.',
  });

  const pasted = await callbacks.onPrompt({ message: 'Paste the authorization code:' });
  const code = pasted?.trim();
  if (!code) throw new Error('No authorization code pasted; cannot complete sign-in.');

  const { apiKey } = await exchangeDevinCode(code, verifier, callbacks.signal);
  return credentialsFor(apiKey);
}

/**
 * Legacy fallback: paste a Firebase ID token from the old Windsurf manual
 * page and exchange it via `registerUser`.
 */
async function loginWithLegacyManualToken(
  callbacks: OAuthLoginCallbacks,
  region: WindsurfRegion,
): Promise<OAuthCredentials> {
  callbacks.onAuth({ url: legacySignInUrl(region) });
  const pasted = await callbacks.onPrompt({ message: 'Paste the token from the sign-in page:' });
  const firebaseIdToken = pasted?.trim();
  if (!firebaseIdToken) throw new Error('No token pasted; cannot complete sign-in.');

  const { apiKey } = await registerUser(firebaseIdToken, region, callbacks.signal);
  return credentialsFor(apiKey);
}

export async function loginDevin(
  callbacks: OAuthLoginCallbacks,
  region: WindsurfRegion = DEFAULT_REGION,
): Promise<OAuthCredentials> {
  // 1. Fastest path: reuse existing Devin CLI credentials if present.
  const cliCredentials = parseDevinCliCredentials();
  if (cliCredentials) {
    callbacks.onProgress?.('Reusing existing Devin CLI credentials.');
    return credentialsFor(cliCredentials.apiKey);
  }

  // 2. No CLI detected: use the current standalone PKCE flow.
  try {
    return await loginWithPkce(callbacks);
  } catch (error) {
    // 3. If the PKCE flow is unavailable (e.g. the host rejects it), fall
    //    back to the legacy Windsurf manual-token flow.
    callbacks.onProgress?.(
      `Devin PKCE sign-in failed (${error instanceof Error ? error.message : String(error)}); ` +
        'falling back to the legacy manual-token flow.',
    );
    return loginWithLegacyManualToken(callbacks, region);
  }
}
