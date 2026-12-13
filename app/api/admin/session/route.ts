import { NextRequest, NextResponse } from 'next/server';
import { ADMIN_COOKIE, getAdminSession } from '@/lib/auth-util';
import { isAdminCallAllowed } from '@/lib/admin-origins';

/**
 * GET /api/admin/session — who is logged in as admin (the common admin login for all Gummadii
 * apps). Read from the signed `admin_token` cookie only: no database call, never wakes Azure.
 * Used by each app's own admin page (e.g. Bills /admin) to decide between its login form and its
 * content. A cookie older than 24 hours is renewed by proxy.ts.
 */
export async function GET(req: NextRequest) {
    if (!isAdminCallAllowed(req)) {
        return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const admin = getAdminSession(req.cookies.get(ADMIN_COOKIE)?.value);
    if (!admin) {
        return NextResponse.json({ error: 'Not logged in' }, { status: 401 });
    }

    return NextResponse.json({ admin }, { headers: { 'Cache-Control': 'no-store' } });
}
