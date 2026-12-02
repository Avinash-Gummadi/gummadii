import { NextRequest, NextResponse } from 'next/server';
import { ADMIN_COOKIE, isAdminToken } from '@/lib/auth-util';
import { isAdminCallAllowed } from '@/lib/admin-origins';
import { listAccountPlans } from '@/lib/admin-plans';

/**
 * GET /api/admin/pro-plans — every Azure account's Pro plan (start, end, status), for the admin
 * pages' "Reload plans from Azure" button. The pages keep the answer in the browser and only call
 * this on that button. One Azure SQL wake.
 * Answer: { plans: [{ accountId, plan, from, until, status }], fetchedAt }
 */

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
    if (!isAdminCallAllowed(req)) {
        return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }
    // Checked before any database call.
    if (!isAdminToken(req.cookies.get(ADMIN_COOKIE)?.value)) {
        return NextResponse.json({ error: 'Not logged in' }, { status: 401 });
    }

    try {
        const plans = await listAccountPlans();
        return NextResponse.json(
            { plans, fetchedAt: new Date().toISOString() },
            { headers: { 'Cache-Control': 'no-store' } },
        );
    } catch (error) {
        console.error('[admin/pro-plans] error:', error);
        // Admin-only route: the real reason helps.
        return NextResponse.json(
            { error: `Could not load plans from Azure SQL: ${error instanceof Error ? error.message : 'unknown error'}` },
            { status: 500, headers: { 'Cache-Control': 'no-store' } },
        );
    }
}
