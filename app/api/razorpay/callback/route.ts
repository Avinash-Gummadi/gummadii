import { NextRequest, NextResponse } from 'next/server';
import { billsSettingsUrl, exchangeCode, readState, STATE_COOKIE } from '@/lib/razorpay-oauth';
import { saveNewConnection } from '@/lib/razorpay-merchant';

/**
 * GET /api/razorpay/callback — Razorpay sends the user here after the consent page (the redirect
 * URI saved on the Razorpay app). Approved: ?code&state. Denied: ?error=access_denied. Not allowed
 * to take payments: ?error=merchant_rejected. Always ends on Bills Settings → Razorpay with
 * ?razorpay=connected or ?razorpay=error&reason=denied|rejected|expired|failed.
 */
export async function GET(req: NextRequest) {
    const params = req.nextUrl.searchParams;
    const done = (url: string) => {
        const response = NextResponse.redirect(url, { status: 303 });
        response.cookies.set(STATE_COOKIE, '', { httpOnly: true, path: '/api/razorpay/callback', maxAge: 0 });
        response.headers.set('Cache-Control', 'no-store');
        return response;
    };

    const error = params.get('error');
    if (error) {
        const reason = error === 'access_denied' ? 'denied' : error.replace(/\s+/g, '') === 'merchant_rejected' ? 'rejected' : 'failed';
        return done(billsSettingsUrl('error', reason));
    }

    let accountId: string | null;
    try {
        accountId = readState(params.get('state'), req.cookies.get(STATE_COOKIE)?.value);
    } catch (e) {
        console.error('[razorpay/callback] state check failed:', (e as Error).message);
        return done(billsSettingsUrl('error', 'failed'));
    }
    const code = params.get('code');
    if (!accountId || !code || code.length > 2000) return done(billsSettingsUrl('error', 'expired'));

    try {
        await saveNewConnection(accountId, await exchangeCode(code));
        return done(billsSettingsUrl('connected'));
    } catch (e) {
        console.error('[razorpay/callback] connect failed:', (e as Error).message);
        return done(billsSettingsUrl('error', 'failed'));
    }
}
