import { NextRequest, NextResponse } from 'next/server';
import jwt from 'jsonwebtoken';

/**
 * Signing secret for every JWT (customers and admins). It must come from the environment:
 * .env locally, Vercel environment variables on live. There is deliberately no fallback:
 * a secret written in code is public, and anyone could sign their own tokens with it,
 * including ADMIN ones.
 */
function getJwtSecret(): string {
    const secret = process.env.JWT_SECRET;
    if (!secret) {
        throw new Error('JWT_SECRET is not set (add it to .env locally and to the Vercel environment on live)');
    }
    return secret;
}

export interface AuthUser {
    userId: string;
    /** Only the old, dead Bills-admin routes read this; customer tokens never carry a role. */
    role?: string;
}

/**
 * Older helper, still used by the Supabase data routes (invoices, clients, products, profile)
 * until they are removed in the Bills phase. Same check as getUserClaims (one login-token rule
 * for every API): genuine version 2 token, any age. Wrap those routes in withLoginTokenRenewal.
 * Throws if JWT_SECRET is missing (a server misconfiguration, not a user error).
 */
export function getAuthUser(req: NextRequest): { user: AuthUser | null; error?: 'missing' | 'invalid' } {
    const { claims, error } = getUserClaims(req);
    return claims ? { user: { userId: claims.userId } } : { user: null, error };
}

// ─── Rolling login tokens (customers and admins) ─────────────────────────────
//
// Decided by the owner (2026-11-28): a login token is valid for 24 hours. When a genuine token
// (signature checked with JWT_SECRET) older than that comes in, the server signs a fresh one with
// the same details: no database call, so no Azure wake. There is no hard limit, so a user stays
// logged in on a device until they log out. The signature is what stops tampering; the 24-hour
// expiry only decides when the token is replaced.
//
// Trade-off (accepted): any genuine token keeps working, however old. The only way to cancel
// tokens is to change JWT_SECRET, which logs everyone out. Blocking a user or ending Pro early
// takes effect at their next unavoidable Azure visit (payment, login on a new device).

/** A token is replaced once it is this old. */
const TOKEN_LIFETIME_SECONDS = 24 * 60 * 60;

/** Cookie lifetime: the longest browsers allow (Chrome caps cookies at 400 days). It is renewed with the token. */
const COOKIE_MAX_AGE_SECONDS = 400 * 24 * 60 * 60;

/** Response header carrying a renewed customer token. Bills keeps it, like the `token` in a login answer. */
export const LOGIN_TOKEN_HEADER = 'X-Login-Token';

export function nowSeconds(): number {
    return Math.floor(Date.now() / 1000);
}

/**
 * Checks the signature (HS256 only) and returns the payload, ignoring the expiry: an expired but
 * genuine token is still accepted and gets replaced. `stale` = older than TOKEN_LIFETIME_SECONDS.
 * Returns null for a missing, tampered or malformed token. Throws if JWT_SECRET is missing.
 */
function readSignedToken(token: string): { payload: Record<string, unknown>; stale: boolean } | null {
    const secret = getJwtSecret();
    let decoded: string | jwt.JwtPayload;
    try {
        decoded = jwt.verify(token, secret, { algorithms: ['HS256'], ignoreExpiration: true });
    } catch {
        return null;
    }
    if (!decoded || typeof decoded !== 'object') return null;
    const issuedAt = typeof decoded.iat === 'number' ? decoded.iat : 0;
    return { payload: decoded as Record<string, unknown>, stale: nowSeconds() - issuedAt >= TOKEN_LIFETIME_SECONDS };
}

/** Signs a token valid for TOKEN_LIFETIME_SECONDS (iat and exp are added by jsonwebtoken). */
function signToken(payload: object): string {
    return jwt.sign(payload, getJwtSecret(), { algorithm: 'HS256', expiresIn: TOKEN_LIFETIME_SECONDS });
}

// ─── Admin panel session (admins live in Azure SQL dbo.admins) ──────────────

/** Cookie for the admin panel; separate from the customer `jwt` cookie. */
export const ADMIN_COOKIE = 'admin_token';

interface AdminClaims {
    userId: string;
    email: string;
    name: string;
    role: 'ADMIN';
}

function toAdminClaims(payload: Record<string, unknown>): AdminClaims | null {
    if (payload.role !== 'ADMIN' || typeof payload.userId !== 'string' || typeof payload.email !== 'string') {
        return null;
    }
    return { userId: payload.userId, email: payload.email, name: typeof payload.name === 'string' ? payload.name : '', role: 'ADMIN' };
}

function readAdminToken(token: string | undefined): { claims: AdminClaims; stale: boolean } | null {
    if (!token) return null;
    let read: ReturnType<typeof readSignedToken>;
    try {
        read = readSignedToken(token);
    } catch (error) {
        console.error('[auth] admin check refused:', (error as Error).message);
        return null;
    }
    if (!read) return null;
    const claims = toAdminClaims(read.payload);
    return claims ? { claims, stale: read.stale } : null;
}

/**
 * True for a genuine token whose role is ADMIN, even if older than 24 hours (proxy.ts renews it).
 * Used by proxy.ts (/admin pages) and admin-only server code. No database call.
 */
export function isAdminToken(token: string | undefined): boolean {
    return readAdminToken(token) !== null;
}

/** The logged-in admin's name and email, read from a genuine admin token. No database call. */
export function getAdminSession(token: string | undefined): { name: string; email: string } | null {
    const read = readAdminToken(token);
    return read ? { name: read.claims.name, email: read.claims.email } : null;
}

/**
 * The logged-in admin's dbo.admins id (from the token's `admin:<id>`), for history rows such as
 * plan_changes.admin_id. Null if there is no genuine admin token. No database call.
 */
export function getAdminId(token: string | undefined): number | null {
    const read = readAdminToken(token);
    const match = read ? /^admin:(\d{1,5})$/.exec(read.claims.userId) : null;
    const id = match ? Number(match[1]) : NaN;
    return Number.isInteger(id) && id > 0 && id <= 32767 ? id : null; // SMALLINT
}

function setAdminTokenCookie(response: NextResponse, claims: AdminClaims) {
    response.cookies.set(ADMIN_COOKIE, signToken(claims), {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'strict',
        path: '/',
        maxAge: COOKIE_MAX_AGE_SECONDS,
    });
}

/** After a successful admin login: signs a fresh admin token and sets it as an httpOnly cookie. */
export function setAdminCookie(response: NextResponse, admin: { id: number; email: string; name: string }) {
    setAdminTokenCookie(response, { userId: `admin:${admin.id}`, email: admin.email, name: admin.name, role: 'ADMIN' });
}

/** Admin logout from an app's admin page: removes the cookie (same attributes it was set with). */
export function clearAdminCookie(response: NextResponse) {
    response.cookies.set(ADMIN_COOKIE, '', {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'strict',
        path: '/',
        maxAge: 0,
    });
}

/**
 * If the request carries a genuine admin token older than 24 hours, sets a fresh one on the
 * response (same details). Called by proxy.ts. No database call.
 */
export function renewAdminCookieIfStale(token: string | undefined, response: NextResponse) {
    const read = readAdminToken(token);
    if (read?.stale) {
        setAdminTokenCookie(response, read.claims);
    }
}

// ─── Customer login token (version 2) ────────────────────────────────────────
//
// Signed with JWT_SECRET: anyone holding the token can READ these fields, but nobody can
// change them without the signature check failing. So it carries no secrets, only what the
// device and our APIs need to work without a database call.

export type AccountHome = 'supabase' | 'azure';
export type ProPlan = 'monthly' | 'yearly';

export interface UserClaims {
    v: 2;
    /** Account id: Supabase users.id, the same value as Azure dbo.users.account_id. */
    userId: string;
    /** Where the account lives. 'azure' once it has moved (Pro, or a wallet top-up). */
    home: AccountHome;
    /** Last Pro plan bought; null if never Pro. */
    proPlan: ProPlan | null;
    /**
     * When Pro starts, in Unix seconds (UTC); null = no start limit. Set when an admin gives Pro
     * from a later date (data/azure/004_pro_from.sql). Tokens without it read as null.
     */
    proFrom: number | null;
    /** When Pro ends, in Unix seconds (UTC); null if never Pro. */
    proUntil: number | null;
    /**
     * The account's login email (2026-12-13): CC on mails a user sends to their customers, and the
     * address for their own mails, without a database call. Null for mobile-only accounts and for
     * tokens issued before it existed (filled at the next login or payment).
     */
    email: string | null;
}

/**
 * True while Pro is running: started (proFrom null or past) and not ended (proUntil in the future).
 * When it ends, every Pro feature stops (TARA, backup) and nothing is deleted (decided
 * 2026-12-02: no grace period, no clean-up, no Azure calls).
 */
export function isProActive(claims: UserClaims, now = nowSeconds()): boolean {
    return (
        claims.proUntil !== null &&
        claims.proUntil > now &&
        (claims.proFrom === null || claims.proFrom <= now)
    );
}

function readToken(req: NextRequest): string | null {
    const authHeader = req.headers.get('Authorization');
    if (authHeader?.startsWith('Bearer ')) return authHeader.slice('Bearer '.length).trim() || null;
    return req.cookies.get('jwt')?.value ?? null;
}

function toClaims(payload: unknown): UserClaims | null {
    if (!payload || typeof payload !== 'object') return null;
    const p = payload as Record<string, unknown>;
    if (p.v !== 2 || typeof p.userId !== 'string' || (p.home !== 'supabase' && p.home !== 'azure')) {
        return null;
    }
    const proPlan = p.proPlan === 'monthly' || p.proPlan === 'yearly' ? p.proPlan : null;
    const proFrom = typeof p.proFrom === 'number' && Number.isFinite(p.proFrom) ? p.proFrom : null;
    const proUntil = typeof p.proUntil === 'number' && Number.isFinite(p.proUntil) ? p.proUntil : null;
    const email = typeof p.email === 'string' && p.email ? p.email : null;
    return { v: 2, userId: p.userId, home: p.home, proPlan, proFrom, proUntil, email };
}

/**
 * Verifies the customer login token (Authorization: Bearer, or the `jwt` cookie). No database call.
 * A genuine token older than 24 hours is still accepted (`stale: true`); routes wrapped in
 * withLoginTokenRenewal send a fresh one back. Tokens from before version 2 (and admin tokens)
 * are 'invalid': the user logs in again.
 * Throws if JWT_SECRET is missing (a server misconfiguration, not a user error).
 */
export function getUserClaims(req: NextRequest): { claims: UserClaims | null; stale?: boolean; error?: 'missing' | 'invalid' } {
    const token = readToken(req);
    if (!token) return { claims: null, error: 'missing' };
    const read = readSignedToken(token);
    const claims = read ? toClaims(read.payload) : null;
    return claims && read ? { claims, stale: read.stale } : { claims: null, error: 'invalid' };
}

/** Puts a signed customer token on the response: `X-Login-Token` header + httpOnly `jwt` cookie. */
function setUserToken(response: NextResponse, token: string) {
    response.headers.set(LOGIN_TOKEN_HEADER, token);
    response.cookies.set('jwt', token, {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'lax',
        path: '/',
        maxAge: COOKIE_MAX_AGE_SECONDS,
    });
}

/**
 * JSON response carrying a fresh customer login token (login, sign-up, a payment that changed the
 * plan): in the body as `token` (Bills keeps it and sends it as `Authorization: Bearer`), in the
 * `X-Login-Token` header and as the httpOnly `jwt` cookie.
 */
export function userTokenResponse(body: Record<string, unknown>, claims: Omit<UserClaims, 'v'>): NextResponse {
    const token = signToken({ v: 2, ...claims } satisfies UserClaims);
    const response = NextResponse.json({ ...body, token });
    setUserToken(response, token);
    return response;
}

/**
 * Wraps a customer API route: if the request carried a genuine login token older than 24 hours,
 * the answer gets a fresh one (same details) in the `X-Login-Token` header and the `jwt` cookie.
 * Answers that already carry a new token (userTokenResponse) are left alone. No database call.
 */
export function withLoginTokenRenewal<Res extends Response, Ctx = unknown>(
    handler: (req: NextRequest, context: Ctx) => Promise<Res>,
): (req: NextRequest, context: Ctx) => Promise<Response> {
    return async (req: NextRequest, context: Ctx) => {
        const response = await handler(req, context);
        if (response.headers.has(LOGIN_TOKEN_HEADER)) return response;

        let read: ReturnType<typeof getUserClaims>;
        try {
            read = getUserClaims(req);
        } catch {
            return response; // JWT_SECRET missing: the route has already answered with an error.
        }
        if (!read.claims || !read.stale) return response;

        const renewed = response instanceof NextResponse
            ? response
            : new NextResponse(response.body, { status: response.status, statusText: response.statusText, headers: response.headers });
        setUserToken(renewed, signToken(read.claims));
        return renewed;
    };
}
