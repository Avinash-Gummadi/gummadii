import { after, NextRequest, NextResponse } from 'next/server';
import { codeOfOrder, confirmPayment, isOrderId, isPaymentId, noteRefund } from '@/lib/pay-links';
import { sendPaymentReceipt } from '@/lib/pay-receipt';
import { readRazorpayAccountOwner } from '@/lib/pro-data-store';
import { forgetConnection } from '@/lib/razorpay-merchant';
import { isAppWebhookSignature, razorpayMode } from '@/lib/razorpay-oauth';

/**
 * POST /api/razorpay/webhook — Razorpay calls this for our users' connected accounts (Partner
 * dashboard → Applications → Gummadi Bills → Manage Webhook; secret RAZORPAY_APP_WEBHOOK_SECRET).
 * Not the webhook for Pro plan payments (app/api/payments/webhook, our own account).
 * Events used:
 *   order.paid, payment.captured   a customer paid on a pay link → recorded (if verify missed it)
 *   refund.created, refund.processed  a refund (from Bills or the Razorpay dashboard) → devices
 *   account.app.authorization_revoked  the user removed our access in Razorpay → tokens forgotten
 * Anything else is answered 200 and ignored. Signature checked before anything else. Everything is
 * idempotent, so Razorpay's retries are safe; a 500 asks Razorpay to retry later. Must answer
 * within 5 seconds: the receipt mail goes after the answer.
 */

type Entity = Record<string, unknown>;
type Event = { event?: string; account_id?: string; payload?: Record<string, { entity?: Entity } | undefined> };

export async function POST(req: NextRequest) {
    const rawBody = await req.text();
    const signature = req.headers.get('x-razorpay-signature') ?? '';
    try {
        if (!signature || !isAppWebhookSignature(rawBody, signature)) {
            return NextResponse.json({ error: 'Invalid signature' }, { status: 400 });
        }
    } catch (error) {
        console.error('[razorpay/webhook] cannot check signature (is RAZORPAY_APP_WEBHOOK_SECRET set?):', (error as Error).message);
        return NextResponse.json({ error: 'Server misconfiguration' }, { status: 500 });
    }

    let event: Event;
    try {
        event = JSON.parse(rawBody);
    } catch {
        return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
    }
    const razorpayAccountId = typeof event.account_id === 'string' ? event.account_id : '';
    const mode = razorpayMode();

    try {
        const accountId = razorpayAccountId ? await readRazorpayAccountOwner(mode, razorpayAccountId) : null;
        if (!accountId) return NextResponse.json({ ignored: true }); // not a connected Bills user (or test vs live)

        switch (event.event) {
            case 'account.app.authorization_revoked':
                await forgetConnection(accountId, razorpayAccountId);
                return NextResponse.json({ ok: true });

            case 'order.paid':
            case 'payment.captured': {
                const payment = event.payload?.payment?.entity ?? {};
                const paymentId = payment.id;
                const orderId = payment.order_id;
                if (!isPaymentId(paymentId) || !isOrderId(orderId)) return NextResponse.json({ ignored: true });
                const notes = event.payload?.order?.entity?.notes as Entity | undefined;
                const code = typeof notes?.bills_code === 'string' ? notes.bills_code : await codeOfOrder(accountId, orderId);
                if (!code) return NextResponse.json({ ignored: true }); // a payment not made on a Bills pay link
                const result = await confirmPayment(code, orderId, paymentId, accountId);
                if (result.receipt) {
                    const receipt = result.receipt;
                    after(() => sendPaymentReceipt(receipt));
                }
                return NextResponse.json({ ok: true, status: result.status });
            }

            case 'refund.created':
            case 'refund.processed': {
                const refund = event.payload?.refund?.entity ?? {};
                const paymentId = refund.payment_id;
                const amount = refund.amount;
                if (typeof refund.id !== 'string' || !/^rfnd_[A-Za-z0-9]{6,32}$/.test(refund.id) || !isPaymentId(paymentId) || typeof amount !== 'number') {
                    return NextResponse.json({ ignored: true });
                }
                const orderId = event.payload?.payment?.entity?.order_id;
                const code = isOrderId(orderId) ? await codeOfOrder(accountId, orderId) : null;
                if (!code) return NextResponse.json({ ignored: true }); // not a Bills payment
                const createdAt = typeof refund.created_at === 'number' ? refund.created_at * 1000 : Date.now();
                await noteRefund({ accountId, mode, code, paymentId, refundId: refund.id, amountPaise: amount, at: createdAt });
                return NextResponse.json({ ok: true });
            }

            default:
                return NextResponse.json({ ignored: true });
        }
    } catch (error) {
        console.error('[razorpay/webhook] error:', (error as Error)?.message);
        return NextResponse.json({ error: 'Retry later' }, { status: 500 });
    }
}
