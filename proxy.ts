import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { ADMIN_COOKIE, isAdminToken, LOGIN_TOKEN_HEADER, renewAdminCookieIfStale } from '@/lib/auth-util';
import { isDevLanOrigin } from '@/lib/admin-origins';

/**
 * Renews the admin cookie (older than 24 hours → fresh token, no database call), except on
 * requests that set the admin cookie themselves: the login and logout APIs, and server actions
 * (logout deletes the cookie; a renewal on the same response would bring it back).
 */
function renewAdminSession(request: NextRequest, response: NextResponse, path: string) {
    if (path === '/api/admin/login' || path === '/api/admin/logout' || request.headers.has('next-action')) return;
    renewAdminCookieIfStale(request.cookies.get(ADMIN_COOKIE)?.value, response);
}

export function proxy(request: NextRequest) {
    const path = request.nextUrl.pathname;

    // 1. CORS Logic for API routes
    if (path.startsWith('/api')) {
        const origin = request.headers.get("origin") || "";
        
        // Define allowed origins patterns:
        // 1. Ends with .gummadii.com or is exactly https://gummadii.com
        // 2. Localhost for development (e.g., http://localhost:3000, http://localhost:3001, etc.)
        const isGummadiiSubdomain = origin.endsWith(".gummadii.com") || origin === "https://gummadii.com";
        const isLocalhost = origin.startsWith("http://localhost:") || origin.startsWith("http://127.0.0.1:");

        // 3. Development only: Bills opened from a phone on the same Wi-Fi (lib/admin-origins.ts).
        const isAllowed = isGummadiiSubdomain || isLocalhost || isDevLanOrigin(origin);

        // Handle preflight OPTIONS requests
        if (request.method === "OPTIONS") {
            if (isAllowed) {
                return new NextResponse(null, {
                    status: 204,
                    headers: {
                        "Access-Control-Allow-Origin": origin,
                        "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
                        // If-Match / If-None-Match: Pro backup uploads (app/api/pro-data).
                        "Access-Control-Allow-Headers": "Content-Type, Authorization, If-Match, If-None-Match",
                        "Access-Control-Allow-Credentials": "true",
                        "Access-Control-Max-Age": "86400", // 24 hours
                    },
                });
            }
            return new NextResponse(null, { status: 204 });
        }

        // Handle normal API requests
        const response = NextResponse.next();

        if (isAllowed) {
            response.headers.set("Access-Control-Allow-Origin", origin);
            response.headers.set("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
            response.headers.set("Access-Control-Allow-Headers", "Content-Type, Authorization, If-Match, If-None-Match");
            response.headers.set("Access-Control-Allow-Credentials", "true");
            // Lets Bills read a renewed login token (lib/auth-util.ts, withLoginTokenRenewal) and
            // the version of a Pro backup file (app/api/pro-data).
            response.headers.set("Access-Control-Expose-Headers", `${LOGIN_TOKEN_HEADER}, ETag`);
        }

        // Admin APIs check the admin cookie themselves; here it is only renewed when old.
        if (path.startsWith('/api/admin/')) {
            renewAdminSession(request, response, path);
        }

        return response;
    }

    // 2. Protect /admin routes
    if (path.startsWith('/admin')) {
        // The login page is open to everyone; an admin who is already logged in goes straight to
        // /admin (cookie check only, no database call).
        if (path === '/admin/login') {
            if (isAdminToken(request.cookies.get(ADMIN_COOKIE)?.value)) {
                const response = NextResponse.redirect(new URL('/admin', request.url));
                renewAdminSession(request, response, path);
                return response;
            }
            return NextResponse.next();
        }

        // /api/admin/login sets the signed `admin_token` cookie; only a genuine ADMIN token passes.
        // An admin token older than 24 hours still passes and is replaced with a fresh one.
        // (Proxy always runs on the Node.js runtime in Next 16, so jsonwebtoken works here.)
        if (!isAdminToken(request.cookies.get(ADMIN_COOKIE)?.value)) {
            return NextResponse.redirect(new URL('/admin/login', request.url));
        }

        const response = NextResponse.next();
        renewAdminSession(request, response, path);
        return response;
    }

    return NextResponse.next();
}

export const config = {
    matcher: ['/admin/:path*', '/api/:path*'],
};
