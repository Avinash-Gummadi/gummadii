import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { RazorpayMode } from '@/lib/pro-data-store';

/**
 * Razorpay Technology Partner OAuth (owner, 2026-12-19): a Bills Pro user connects their own
 * Razorpay account, so their customers' payments go straight to that account (never through
 * Gummadii). Steps from razorpay.com/docs/partners/technology-partners/onboard-businesses/
 * integrate-oauth/integration-steps:
 *   1. send the user to auth.razorpay.com/authorize (client_id, response_type=code, redirect_uri,
 *      scope=read_write, state)
 *   2. Razorpay sends them back to our redirect_uri with ?code&state; we check state, then
 *   3. exchange the code at auth.razorpay.com/token (backend only, with the client secret) for
 *      access_token (~90 days), refresh_token (180 days), public_token (Checkout) and
 *      razorpay_account_id;
 *   4. refresh with grant_type=refresh_token; revoke at auth.razorpay.com/revoke.
 *
 * Environment (names only; values in .env / Vercel): RAZORPAY_OAUTH_CLIENT_ID,
 * RAZORPAY_OAUTH_CLIENT_SECRET (Development client locally, Production client on live),
 * RAZORPAY_APP_WEBHOOK_SECRET (app webhook, app/api/razorpay/webhook).
 * Development runs Razorpay test mode; a production build runs live mode unless RAZORPAY_MODE=test (the Production client
 * can only do live).
 */

const DEV = process.env.NODE_ENV !== 'production';

/**
 * RAZORPAY_MODE=test runs test mode on a live build too, to test gummadii.com with the Development
 * client before going live (owner, 2026-12-19). Unset (or anything else): test locally, live on
 * Vercel. Test and live keep separate connections and pay links, so switching means reconnecting.
 */
export function razorpayMode(): RazorpayMode {
    return DEV || process.env.RAZORPAY_MODE === 'test' ? 'test' : 'live';
}

/** gummadii's own address: the redirect URI must match the one saved on the Razorpay app exactly. */
const GUMMADII_ORIGIN = DEV ? 'http://localhost:3001' : 'https://gummadii.com';
export const REDIRECT_URI = `${GUMMADII_ORIGIN}/api/razorpay/callback`;

/** Where Bills runs: the callback sends the user back there, and pay links point there. */
export const BILLS_ORIGIN = DEV ? 'http://localhost:3002' : 'https://bills.gummadii.com';

/** Settings page section the callback returns to, with ?razorpay=connected|error. */
export function billsSettingsUrl(result: 'connected' | 'error', reason?: string): string {
    const query = new URLSearchParams({ razorpay: result, ...(reason ? { reason } : {}) });
    return `${BILLS_ORIGIN}/settings?${query}#razorpay`;
}

const AUTH = 'https://auth.razorpay.com';

function requireEnv(name: string): string {
    const value = process.env[name]?.trim();
    if (!value) throw new Error(`Missing environment variable ${name} (see .env)`);
    return value;
}

export class RazorpayError extends Error {
    constructor(message: string, readonly status: number, readonly code?: string) {
        super(message);
        this.name = 'RazorpayError';
    }
}

// ─── state (CSRF) ────────────────────────────────────────────────────────────
// The docs ask for a random state stored server-side and checked on return. We keep no database
// for it: the state is signed (HMAC, key derived from JWT_SECRET) and carries our account id, a
// random nonce and a 15-minute expiry; the same nonce also sits in an httpOnly cookie set when the
// user pressed Connect, so a state can only finish in the browser that started it.

export const STATE_COOKIE = 'rzp_oauth_nonce';
export const STATE_TTL_SECONDS = 15 * 60;

function stateKey(): Buffer {
    return createHmac('sha256', requireEnv('JWT_SECRET')).update('razorpay-oauth-state').digest();
}

export function makeState(accountId: string): { state: string; nonce: string } {
    const nonce = randomBytes(16).toString('base64url');
    const body = Buffer.from(JSON.stringify({ a: accountId.toLowerCase(), n: nonce, e: Math.floor(Date.now() / 1000) + STATE_TTL_SECONDS })).toString('base64url');
    const sig = createHmac('sha256', stateKey()).update(body).digest('base64url');
    return { state: `${body}.${sig}`, nonce };
}

/** The account id the state was made for, if it is genuine, unexpired and matches the cookie nonce. */
export function readState(state: string | null, cookieNonce: string | undefined): string | null {
    if (!state || !cookieNonce || state.length > 600) return null;
    const [body, sig] = state.split('.');
    if (!body || !sig) return null;
    const expected = Buffer.from(createHmac('sha256', stateKey()).update(body).digest('base64url'));
    const given = Buffer.from(sig);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
    let data: { a?: unknown; n?: unknown; e?: unknown };
    try {
        data = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    } catch {
        return null;
    }
    if (typeof data.a !== 'string' || typeof data.n !== 'string' || typeof data.e !== 'number') return null;
    if (data.e < Date.now() / 1000) return null;
    const a = Buffer.from(data.n);
    const b = Buffer.from(cookieNonce);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    return data.a;
}

// ─── OAuth calls ─────────────────────────────────────────────────────────────

export function authorizeUrl(state: string): string {
    const query = new URLSearchParams({
        client_id: requireEnv('RAZORPAY_OAUTH_CLIENT_ID'),
        response_type: 'code',
        redirect_uri: REDIRECT_URI,
        scope: 'read_write',
        state,
    });
    return `${AUTH}/authorize?${query}`;
}

export type TokenSet = {
    accessToken: string;
    refreshToken: string;
    publicToken: string;
    /** Seconds the access token lasts. */
    expiresIn: number;
    razorpayAccountId: string | null;
};

function toTokenSet(data: Record<string, unknown>): TokenSet {
    const accessToken = data.access_token;
    const refreshToken = data.refresh_token;
    const publicToken = data.public_token;
    if (typeof accessToken !== 'string' || typeof refreshToken !== 'string' || typeof publicToken !== 'string') {
        throw new RazorpayError('Razorpay sent an incomplete token answer', 502);
    }
    const expiresIn = typeof data.expires_in === 'number' && data.expires_in > 0 ? data.expires_in : 90 * 24 * 60 * 60;
    const razorpayAccountId = typeof data.razorpay_account_id === 'string' ? data.razorpay_account_id : null;
    return { accessToken, refreshToken, publicToken, expiresIn, razorpayAccountId };
}

async function authPost(path: string, body: Record<string, string>): Promise<Record<string, unknown>> {
    let response: Response;
    try {
        response = await fetch(`${AUTH}${path}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                client_id: requireEnv('RAZORPAY_OAUTH_CLIENT_ID'),
                client_secret: requireEnv('RAZORPAY_OAUTH_CLIENT_SECRET'),
                ...body,
            }),
            signal: AbortSignal.timeout(15_000),
            cache: 'no-store',
        });
    } catch {
        throw new RazorpayError('Could not reach Razorpay. Try again in a minute.', 502);
    }
    const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok) {
        const error = data.error as { code?: string } | string | undefined;
        const code = typeof error === 'string' ? error : error?.code;
        // Never log the body: it can echo tokens.
        console.error(`[razorpay-oauth] ${path} refused: HTTP ${response.status}`, code ?? '');
        throw new RazorpayError('Razorpay refused the request', response.status >= 500 ? 502 : 400, code);
    }
    return data;
}

/** Step 3: the code from the callback (URL-decoded by the URL parser) for the tokens. */
export async function exchangeCode(code: string): Promise<TokenSet> {
    return toTokenSet(await authPost('/token', {
        grant_type: 'authorization_code',
        redirect_uri: REDIRECT_URI,
        code,
        mode: razorpayMode(),
    }));
}

/** New tokens (the old refresh token stops working). 4xx = the user must connect again. */
export async function refreshTokens(refreshToken: string): Promise<TokenSet> {
    return toTokenSet(await authPost('/token', { grant_type: 'refresh_token', refresh_token: refreshToken }));
}

/** Best effort: Disconnect works even if Razorpay can't be reached (the tokens are deleted here anyway). */
export async function revokeToken(token: string, hint: 'access_token' | 'refresh_token'): Promise<void> {
    try {
        await authPost('/revoke', { token_type_hint: hint, token });
    } catch (error) {
        console.error('[razorpay-oauth] revoke failed:', (error as Error).message);
    }
}

/** Razorpay's app webhook signature: HMAC-SHA256 of the raw body with RAZORPAY_APP_WEBHOOK_SECRET. */
export function isAppWebhookSignature(rawBody: string, signature: string): boolean {
    const expected = Buffer.from(createHmac('sha256', requireEnv('RAZORPAY_APP_WEBHOOK_SECRET')).update(rawBody).digest('hex'));
    const given = Buffer.from(signature);
    return expected.length === given.length && timingSafeEqual(expected, given);
}

/** Checkout's payment signature for an OAuth payment (docs: HMAC of order|payment with client_secret). */
export function isCheckoutSignature(orderId: string, paymentId: string, signature: string): boolean {
    const expected = Buffer.from(createHmac('sha256', requireEnv('RAZORPAY_OAUTH_CLIENT_SECRET')).update(`${orderId}|${paymentId}`).digest('hex'));
    const given = Buffer.from(signature);
    return expected.length === given.length && timingSafeEqual(expected, given);
}
