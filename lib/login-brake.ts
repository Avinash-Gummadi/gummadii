import type { NextRequest } from 'next/server';

/**
 * Failed-login brake. After `maxFailures` failed logins from one IP, that IP gets 429 for
 * `windowMs` WITHOUT any database call, so password guessing can't keep a database awake.
 * Kept in memory: best effort (resets on restart; on Vercel each server instance keeps its own
 * count), but it costs nothing and needs no table.
 */
export function createLoginBrake(maxFailures = 5, windowMs = 15 * 60 * 1000) {
    const failures = new Map<string, { count: number; firstAt: number }>();

    return {
        isBlocked(key: string): boolean {
            const entry = failures.get(key);
            if (!entry) return false;
            if (Date.now() - entry.firstAt > windowMs) {
                failures.delete(key);
                return false;
            }
            return entry.count >= maxFailures;
        },

        recordFailure(key: string) {
            const now = Date.now();
            const entry = failures.get(key);
            if (!entry || now - entry.firstAt > windowMs) {
                failures.set(key, { count: 1, firstAt: now });
            } else {
                entry.count++;
            }
            // Keep memory bounded: drop expired entries once the map grows.
            if (failures.size > 1000) {
                for (const [k, value] of failures) {
                    if (now - value.firstAt > windowMs) failures.delete(k);
                }
            }
        },

        clear(key: string) {
            failures.delete(key);
        },
    };
}

/** The caller's IP as seen behind Vercel's proxy ('local' in development). */
export function clientIp(req: NextRequest): string {
    return req.headers.get('x-forwarded-for')?.split(',')[0].trim() || 'local';
}
