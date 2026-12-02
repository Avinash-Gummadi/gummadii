import { NextRequest, NextResponse } from 'next/server';
import { getUserClaims, isProActive, withLoginTokenRenewal } from '@/lib/auth-util';

/**
 * GET /api/payments/status
 * The user's Pro status, read from the login token: no database call.
 * The token gets new plan data when the user pays or logs in again.
 */
export const GET = withLoginTokenRenewal(getStatus);

async function getStatus(req: NextRequest) {
    const { claims } = getUserClaims(req);
    if (!claims) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    if (!isProActive(claims)) {
        return NextResponse.json({ isActive: false, plan: null, expiresAt: null });
    }

    return NextResponse.json({
        isActive: true,
        plan: claims.proPlan,
        expiresAt: new Date(claims.proUntil! * 1000).toISOString(),
    });
}
