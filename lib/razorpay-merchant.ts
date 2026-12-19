import { open, seal } from '@/lib/secret-box';
import {
    deleteRazorpayAccountOwner,
    deleteRazorpayConnection,
    readRazorpayConnection,
    writeRazorpayAccountOwner,
    writeRazorpayConnection,
    type RazorpayMode,
} from '@/lib/pro-data-store';
import { RazorpayError, razorpayMode, refreshTokens, revokeToken, type TokenSet } from '@/lib/razorpay-oauth';

/**
 * A Bills user's connected Razorpay account (owner, 2026-12-19): their tokens, kept ENCRYPTED in
 * Blob (lib/secret-box.ts, lib/pro-data-store.ts), never sent to any browser except the
 * public_token, which Razorpay made for Checkout. Every call to Razorpay on a user's behalf goes
 * through merchantApi() below.
 */

export type Connection = {
    v: 1;
    accountId: string;
    mode: RazorpayMode;
    razorpayAccountId: string | null;
    accessToken: string;
    refreshToken: string;
    publicToken: string;
    /** ms since 1970 */
    accessExpiresAt: number;
    refreshExpiresAt: number;
    connectedAt: number;
    refreshedAt: number;
};

const DAY = 24 * 60 * 60 * 1000;
/** Refresh tokens last 180 days (docs); renewed with every refresh. */
const REFRESH_LIFETIME = 180 * DAY;
/** Refresh this long before the access token runs out, or when the refresh token nears its end. */
const REFRESH_EARLY = 7 * DAY;
const RENEW_REFRESH_EARLY = 30 * DAY;

const label = (accountId: string, mode: RazorpayMode) => `razorpay-connection:${mode}:${accountId.toLowerCase()}`;

function fromTokens(accountId: string, tokens: TokenSet, connectedAt: number, razorpayAccountId: string | null): Connection {
    const now = Date.now();
    return {
        v: 1,
        accountId: accountId.toLowerCase(),
        mode: razorpayMode(),
        razorpayAccountId: tokens.razorpayAccountId ?? razorpayAccountId,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        publicToken: tokens.publicToken,
        accessExpiresAt: now + tokens.expiresIn * 1000,
        refreshExpiresAt: now + REFRESH_LIFETIME,
        connectedAt,
        refreshedAt: now,
    };
}

type Stored = { connection: Connection; etag: string } | { connection: null; etag: string | null; unreadable: boolean };

async function load(accountId: string): Promise<Stored> {
    const mode = razorpayMode();
    const file = await readRazorpayConnection(accountId, mode);
    if (!file) return { connection: null, etag: null, unreadable: false };
    const plain = open(file.sealed, label(accountId, mode));
    let connection: Connection | null = null;
    try {
        connection = plain ? (JSON.parse(plain) as Connection) : null;
    } catch {
        connection = null;
    }
    if (!connection || connection.v !== 1 || connection.accountId !== accountId.toLowerCase()) {
        console.error('[razorpay] stored connection could not be opened for an account; it must be connected again');
        return { connection: null, etag: file.etag, unreadable: true };
    }
    return { connection, etag: file.etag };
}

function save(connection: Connection, expectedEtag: string | null | 'any') {
    return writeRazorpayConnection(connection.accountId, connection.mode, seal(JSON.stringify(connection), label(connection.accountId, connection.mode)), expectedEtag);
}

/** After the OAuth callback: stores the new connection (replacing an older one, whose tokens are revoked). */
export async function saveNewConnection(accountId: string, tokens: TokenSet): Promise<Connection> {
    const old = await load(accountId);
    const connection = fromTokens(accountId, tokens, Date.now(), null);
    const result = await save(connection, 'any');
    if (!result.ok) throw new Error('Could not save the Razorpay connection');
    if (connection.razorpayAccountId) await writeRazorpayAccountOwner(connection.mode, connection.razorpayAccountId, accountId);
    if (old.connection && old.connection.refreshToken !== connection.refreshToken) {
        await revokeToken(old.connection.refreshToken, 'refresh_token');
        if (old.connection.razorpayAccountId && old.connection.razorpayAccountId !== connection.razorpayAccountId) {
            await deleteRazorpayAccountOwner(old.connection.mode, old.connection.razorpayAccountId);
        }
    }
    return connection;
}

export type ConnectionStatus =
    | { connected: true; mode: RazorpayMode; razorpayAccountId: string | null; connectedAt: number }
    | { connected: false; mode: RazorpayMode; reconnect: boolean };

export async function connectionStatus(accountId: string): Promise<ConnectionStatus> {
    const stored = await load(accountId);
    if (!stored.connection) return { connected: false, mode: razorpayMode(), reconnect: 'unreadable' in stored && stored.unreadable };
    const fresh = await freshConnection(accountId).catch(() => null);
    if (!fresh) return { connected: false, mode: razorpayMode(), reconnect: true };
    return { connected: true, mode: fresh.mode, razorpayAccountId: fresh.razorpayAccountId, connectedAt: fresh.connectedAt };
}

/** Thrown when the user must connect Razorpay (again) before this can work. */
export class NotConnectedError extends RazorpayError {
    constructor(readonly reconnect: boolean) {
        super(reconnect ? 'Your Razorpay connection has ended. Connect Razorpay again in Settings.' : 'Connect your Razorpay account in Settings first.', 409, 'not_connected');
    }
}

/**
 * The connection with a usable access token, refreshing first when it is near its end (`force`:
 * refresh now, after Razorpay refused the token). If two calls refresh at once, the second finds
 * the file changed and uses the first one's tokens (the old refresh token no longer works).
 */
export async function freshConnection(accountId: string, force = false): Promise<Connection> {
    for (let attempt = 0; attempt < 3; attempt++) {
        const stored = await load(accountId);
        if (!stored.connection) throw new NotConnectedError('unreadable' in stored && stored.unreadable);
        const c = stored.connection;
        const now = Date.now();
        const due = force || c.accessExpiresAt - now < REFRESH_EARLY || c.refreshExpiresAt - now < RENEW_REFRESH_EARLY;
        if (!due) return c;
        if (c.refreshExpiresAt <= now) throw new NotConnectedError(true);

        let tokens: TokenSet;
        try {
            tokens = await refreshTokens(c.refreshToken);
        } catch (error) {
            if (error instanceof RazorpayError && error.status === 400) {
                // Maybe another call refreshed a moment ago: read again once before giving up.
                const again = await load(accountId);
                if (again.connection && again.connection.refreshToken !== c.refreshToken) return again.connection;
                throw new NotConnectedError(true);
            }
            throw error;
        }
        const next = fromTokens(accountId, tokens, c.connectedAt, c.razorpayAccountId);
        const result = await save(next, stored.etag);
        if (result.ok) return next;
        force = false; // someone else saved: read their tokens
    }
    throw new RazorpayError('Could not refresh the Razorpay connection. Try again.', 503);
}

/** Disconnect: revokes the tokens at Razorpay (best effort) and deletes them here. */
export async function disconnect(accountId: string): Promise<void> {
    const stored = await load(accountId);
    if (stored.connection) {
        await revokeToken(stored.connection.accessToken, 'access_token');
        await revokeToken(stored.connection.refreshToken, 'refresh_token');
        if (stored.connection.razorpayAccountId) await deleteRazorpayAccountOwner(stored.connection.mode, stored.connection.razorpayAccountId);
    }
    await deleteRazorpayConnection(accountId, razorpayMode());
}

/** Razorpay's webhook says the user removed our access: forget the tokens (they no longer work). */
export async function forgetConnection(accountId: string, razorpayAccountId: string): Promise<void> {
    const stored = await load(accountId);
    if (stored.connection && stored.connection.razorpayAccountId !== razorpayAccountId) return; // connected another account since
    await deleteRazorpayConnection(accountId, razorpayMode());
    await deleteRazorpayAccountOwner(razorpayMode(), razorpayAccountId);
}

const API = 'https://api.razorpay.com/v1';

/**
 * One Razorpay API call for the user (Authorization: Bearer <their access token>). A 401 refreshes
 * the token once and tries again. Errors become RazorpayError with Razorpay's own description
 * (safe to show: it describes the request, e.g. "amount exceeds maximum amount allowed").
 */
export async function merchantApi<T>(accountId: string, method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    for (let attempt = 0; attempt < 2; attempt++) {
        const connection = await freshConnection(accountId, attempt === 1);
        let response: Response;
        try {
            response = await fetch(`${API}${path}`, {
                method,
                headers: { Authorization: `Bearer ${connection.accessToken}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
                body: body ? JSON.stringify(body) : undefined,
                signal: AbortSignal.timeout(15_000),
                cache: 'no-store',
            });
        } catch {
            throw new RazorpayError('Could not reach Razorpay. Try again in a minute.', 502);
        }
        if (response.status === 401 && attempt === 0) continue;
        const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
        if (!response.ok) {
            const error = (data.error ?? {}) as { code?: string; description?: string };
            console.error(`[razorpay] ${method} ${path.split('?')[0]} refused: HTTP ${response.status} ${error.code ?? ''}`);
            if (response.status === 401) throw new NotConnectedError(true);
            throw new RazorpayError(error.description || 'Razorpay refused the request', response.status >= 500 ? 502 : 400, error.code);
        }
        return data as T;
    }
    throw new NotConnectedError(true);
}
