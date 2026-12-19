import { NextRequest, NextResponse } from 'next/server';
import { withLoginTokenRenewal } from '@/lib/auth-util';
import { noStore, proClaims } from '@/lib/pro-route';
import { connectionStatus } from '@/lib/razorpay-merchant';

/**
 * GET /api/razorpay/status (active Pro only): { connected: true, mode, razorpayAccountId, connectedAt }
 * or { connected: false, mode, reconnect }. Reading it also refreshes tokens near their end.
 */
async function handleGET(req: NextRequest) {
    const claims = proClaims(req);
    if (claims instanceof NextResponse) return claims;
    try {
        return NextResponse.json(await connectionStatus(claims.userId), { headers: noStore });
    } catch (error) {
        console.error('[razorpay/status] error:', (error as Error).message);
        return NextResponse.json({ error: 'Could not check Razorpay right now' }, { status: 502 });
    }
}

export const GET = withLoginTokenRenewal(handleGET);
