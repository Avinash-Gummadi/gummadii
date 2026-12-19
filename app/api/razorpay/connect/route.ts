import { NextRequest, NextResponse } from 'next/server';
import { withLoginTokenRenewal } from '@/lib/auth-util';
import { noStore, proClaims } from '@/lib/pro-route';
import { authorizeUrl, makeState, STATE_COOKIE, STATE_TTL_SECONDS } from '@/lib/razorpay-oauth';

/**
 * POST /api/razorpay/connect (Bills Settings → "Connect Razorpay"; active Pro only).
 * Answer { url }: Bills sends the browser there (Razorpay's consent page). Also sets an httpOnly
 * cookie with the state's nonce, so the callback only finishes in this browser (call with
 * credentials: 'include').
 */
async function handlePOST(req: NextRequest) {
    const claims = proClaims(req);
    if (claims instanceof NextResponse) return claims;
    try {
        const { state, nonce } = makeState(claims.userId);
        const response = NextResponse.json({ url: authorizeUrl(state) }, { headers: noStore });
        response.cookies.set(STATE_COOKIE, nonce, {
            httpOnly: true,
            secure: process.env.NODE_ENV === 'production',
            sameSite: 'lax',
            path: '/api/razorpay/callback',
            maxAge: STATE_TTL_SECONDS,
        });
        return response;
    } catch (error) {
        console.error('[razorpay/connect] error:', (error as Error).message);
        return NextResponse.json({ error: 'Razorpay is not set up on the server yet' }, { status: 500 });
    }
}

export const POST = withLoginTokenRenewal(handlePOST);
