import type { NextRequest } from 'next/server';

/**
 * Apps whose own admin page may call gummadii's admin APIs with the common admin login
 * (decided 2026-11-28: one admin login for all Gummadii Groups apps; each app has its own admin
 * page). Exact origins only, never "any *.gummadii.com", so a problem on some other subdomain
 * can't use the admin login. Add each new app here by name.
 */
const APP_ADMIN_ORIGINS: readonly string[] = [
    'https://bills.gummadii.com',
    // Local development only: Bills runs on port 3002 (`npm run dev`).
    ...(process.env.NODE_ENV === 'development' ? ['http://localhost:3002'] : []),
];

/** True if `origin` is an app allowed to use the common admin login. */
export function isAppAdminOrigin(origin: string | null | undefined): boolean {
    // Development only: Bills (port 3002) opened from a phone on the same Wi-Fi.
    return !!origin && (APP_ADMIN_ORIGINS.includes(origin) || (isDevLanOrigin(origin) && origin.endsWith(':3002')));
}

/**
 * Development only (always false in a production build): a page on your own Wi-Fi, by a private
 * network address (10.x, 172.16–31.x, 192.168.x) over http, such as Bills opened on a phone at
 * http://192.168.1.5:3002 (owner, 2026-12-13). The phone can't reach "localhost" on the laptop.
 */
export function isDevLanOrigin(origin: string): boolean {
    return (
        process.env.NODE_ENV === 'development' &&
        /^http:\/\/(10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})(:\d{1,5})?$/.test(origin)
    );
}

/**
 * For admin APIs that an app's admin page may call (login, session, app data).
 * Allowed: gummadii's own pages (same origin), or an app listed above. Browsers send
 * Sec-Fetch-Site and Origin on these requests and pages can't fake them.
 * A request with neither header doesn't come from a browser page, so it can't carry the admin
 * cookie by accident; it is let through and the route's own checks apply.
 */
export function isAdminCallAllowed(req: NextRequest): boolean {
    const fetchSite = req.headers.get('sec-fetch-site');
    if (fetchSite === 'same-origin') return true;

    const origin = req.headers.get('origin');
    if (origin) return isAppAdminOrigin(origin);

    return fetchSite === null || fetchSite === 'none';
}
