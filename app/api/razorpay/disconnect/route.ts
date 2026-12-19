import { NextRequest, NextResponse } from 'next/server';
import { getUserClaims, withLoginTokenRenewal } from '@/lib/auth-util';
import { noStore } from '@/lib/pro-route';
import { disconnect } from '@/lib/razorpay-merchant';

/**
 * POST /api/razorpay/disconnect: revokes our access at Razorpay and deletes the stored tokens.
 * Any genuine login of an account in Azure may disconnect, Pro or not (an ended Pro must still be
 * able to remove access). Pay links then stop taking payments.
 */
async function handlePOST(req: NextRequest) {
    const { claims } = getUserClaims(req);
    if (!claims) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    if (claims.home !== 'azure') return NextResponse.json({ ok: true }, { headers: noStore });
    try {
        await disconnect(claims.userId);
        return NextResponse.json({ ok: true }, { headers: noStore });
    } catch (error) {
        console.error('[razorpay/disconnect] error:', (error as Error).message);
        return NextResponse.json({ error: 'Could not disconnect right now. Try again.' }, { status: 502 });
    }
}

export const POST = withLoginTokenRenewal(handlePOST);
