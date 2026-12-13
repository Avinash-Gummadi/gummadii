import { NextRequest, NextResponse } from 'next/server';
import { clearAdminCookie } from '@/lib/auth-util';
import { isAdminCallAllowed } from '@/lib/admin-origins';

/**
 * POST /api/admin/logout — ends the common admin login from an app's own admin page (e.g. Bills
 * /admin; gummadii /admin logs out with its server action). Removes the `admin_token` cookie; no
 * database call, never wakes Azure. proxy.ts doesn't renew the cookie on this request.
 */
export async function POST(req: NextRequest) {
    if (!isAdminCallAllowed(req)) {
        return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const response = NextResponse.json({ ok: true }, { headers: { 'Cache-Control': 'no-store' } });
    clearAdminCookie(response);
    return response;
}
