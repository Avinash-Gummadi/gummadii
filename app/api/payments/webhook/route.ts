import { NextRequest, NextResponse } from 'next/server';
import { findPaymentByOrderId, fulfilPayment, verifyWebhookSignature } from '@/lib/payments';

/**
 * POST /api/payments/webhook — called by Razorpay (Dashboard → Webhooks), not by the app.
 * Events: order.paid (and payment.captured). Secret: RAZORPAY_WEBHOOK_SECRET.
 *
 * Backup for the browser's verify call: if the user closes the page right after paying, this
 * still applies the payment. Applying is idempotent, so getting both is fine.
 * Answering non-2xx makes Razorpay retry later; that's used only when the Supabase "moved" mark
 * failed, so the retry can finish it.
 */

type RazorpayWebhook = {
    event?: string;
    payload?: { payment?: { entity?: { id?: string; order_id?: string; amount?: number } } };
};

export async function POST(req: NextRequest) {
    const rawBody = await req.text();
    const signature = req.headers.get('x-razorpay-signature') ?? '';

    try {
        // Checked before any database call: a forged request never wakes Azure.
        if (!signature || !verifyWebhookSignature(rawBody, signature)) {
            return NextResponse.json({ error: 'Invalid signature' }, { status: 400 });
        }
    } catch (error) {
        console.error('[payments/webhook] cannot check signature (is RAZORPAY_WEBHOOK_SECRET set?):', error);
        return NextResponse.json({ error: 'Server misconfiguration' }, { status: 500 });
    }

    let event: RazorpayWebhook;
    try {
        event = JSON.parse(rawBody);
    } catch {
        return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
    }

    if (event.event !== 'order.paid' && event.event !== 'payment.captured') {
        return NextResponse.json({ ignored: true });
    }

    const rzpPayment = event.payload?.payment?.entity;
    if (!rzpPayment?.order_id || !rzpPayment.id) {
        return NextResponse.json({ ignored: true });
    }

    try {
        const payment = await findPaymentByOrderId(rzpPayment.order_id);
        if (!payment) {
            // Not an order from this system (e.g. made by the old code): nothing to do.
            console.warn('[payments/webhook] unknown order:', rzpPayment.order_id);
            return NextResponse.json({ ignored: true });
        }
        if (rzpPayment.amount !== payment.amountPaise) {
            console.error(
                `[payments/webhook] amount mismatch on order ${rzpPayment.order_id}: paid ${rzpPayment.amount}, expected ${payment.amountPaise}. Not applied.`,
            );
            return NextResponse.json({ ignored: true });
        }

        const result = await fulfilPayment({ paymentId: payment.id, accountId: payment.accountId, razorpayPaymentId: rzpPayment.id });
        if (result.supabaseMarkFailed) {
            return NextResponse.json({ error: 'Retry later' }, { status: 500 });
        }
        return NextResponse.json({ ok: true, processed: result.processed });
    } catch (error) {
        console.error('[payments/webhook] error:', error);
        return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
    }
}
