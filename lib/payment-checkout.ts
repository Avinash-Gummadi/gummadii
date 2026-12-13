import { NextRequest, NextResponse } from 'next/server';
import { getUserClaims, isProActive, userTokenResponse } from '@/lib/auth-util';
import { findPaymentByOrderId, fulfilPayment, verifyCheckoutSignature } from '@/lib/payments';

/**
 * Shared by POST /api/payments/verify (Pro) and POST /api/wallet/verify (top-up): the browser
 * reports a successful Razorpay checkout. Body: { razorpay_payment_id, razorpay_order_id,
 * razorpay_signature }. The Razorpay webhook may already have applied it; then nothing changes.
 * Answers with a fresh login token (plan, and home: 'azure' now that the account has moved).
 */
export async function handleCheckoutVerify(req: NextRequest): Promise<NextResponse> {
    const { claims } = getUserClaims(req);
    if (!claims) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    let body: Record<string, unknown>;
    try {
        body = await req.json();
    } catch {
        return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
    }
    const paymentId = typeof body.razorpay_payment_id === 'string' ? body.razorpay_payment_id : '';
    const orderId = typeof body.razorpay_order_id === 'string' ? body.razorpay_order_id : '';
    const signature = typeof body.razorpay_signature === 'string' ? body.razorpay_signature : '';
    if (!paymentId || !orderId || !signature || paymentId.length > 40 || orderId.length > 40 || signature.length > 128) {
        return NextResponse.json({ error: 'Missing payment details' }, { status: 400 });
    }

    try {
        // Checked before any database call: a forged request never wakes Azure.
        if (!verifyCheckoutSignature(orderId, paymentId, signature)) {
            return NextResponse.json({ error: 'Payment verification failed. Invalid signature.' }, { status: 400 });
        }

        const payment = await findPaymentByOrderId(orderId);
        if (!payment || payment.accountId !== claims.userId.toLowerCase()) {
            return NextResponse.json({ error: 'Order not found' }, { status: 404 });
        }

        const result = await fulfilPayment({ paymentId: payment.id, accountId: payment.accountId, razorpayPaymentId: paymentId });
        if (!result.claims) {
            return NextResponse.json({ error: 'Payment could not be applied. Contact support.' }, { status: 500 });
        }

        const active = isProActive({ v: 2, ...result.claims, email: claims.email });
        return userTokenResponse(
            {
                success: true,
                plan: active ? result.claims.proPlan : null,
                expiresAt: active ? new Date(result.claims.proUntil! * 1000).toISOString() : null,
                walletBalance: (result.walletBalancePaise ?? 0) / 100,
            },
            { ...result.claims, email: claims.email },
        );
    } catch (error) {
        console.error('[payments] verify error:', error);
        return NextResponse.json({ error: 'Payment verification failed' }, { status: 500 });
    }
}
