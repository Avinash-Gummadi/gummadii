import { NextRequest, NextResponse } from 'next/server';
import { withLoginTokenRenewal } from '@/lib/auth-util';
import { refundPayment } from '@/lib/pay-links';
import { payError } from '@/lib/pay-route';
import { noStore, proClaims } from '@/lib/pro-route';

/**
 * POST /api/razorpay/refund { paymentId, amountPaise? } (Pro, Razorpay connected): refunds the
 * user's own online payment through their Razorpay account (all that is left, or amountPaise).
 * Razorpay only finds payments of the account whose token is used, so nobody can refund another
 * shop's payment. Answer { refundId, amountPaise, status, fullyRefunded }.
 */
async function handlePOST(req: NextRequest) {
    const claims = proClaims(req);
    if (claims instanceof NextResponse) return claims;
    const body = (await req.json().catch(() => null)) as { paymentId?: unknown; amountPaise?: unknown } | null;
    if (typeof body?.paymentId !== 'string') return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
    const amount = body.amountPaise == null ? null : body.amountPaise;
    if (amount !== null && (typeof amount !== 'number' || !Number.isInteger(amount))) return NextResponse.json({ error: 'Invalid amount' }, { status: 400 });
    try {
        return NextResponse.json(await refundPayment(claims.userId, body.paymentId, amount as number | null), { headers: noStore });
    } catch (error) {
        return payError('razorpay/refund', error);
    }
}

export const POST = withLoginTokenRenewal(handlePOST);
