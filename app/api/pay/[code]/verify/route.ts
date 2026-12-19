import { after, NextRequest, NextResponse } from 'next/server';
import { confirmPayment, isOrderId, isPayCode, isPaymentId } from '@/lib/pay-links';
import { sendPaymentReceipt } from '@/lib/pay-receipt';
import { payError } from '@/lib/pay-route';
import { noStore } from '@/lib/pro-route';
import { isCheckoutSignature } from '@/lib/razorpay-oauth';

/**
 * POST /api/pay/<code>/verify { orderId, paymentId, signature } — public (Checkout's success
 * handler on the pay page). The payment counts only after Razorpay itself confirms it with the
 * shop's token (lib/pay-links.ts confirmPayment); the Checkout signature is checked too, but a
 * mismatch is only logged, because the docs don't make clear which secret signs OAuth payments
 * and the API check is the stronger one. The webhook does the same if this call never arrives.
 * Answer { status: 'recorded' | 'already', amountPaise, balancePaise }.
 */

type Context = { params: Promise<{ code: string }> };

export async function POST(req: NextRequest, context: Context) {
    const { code } = await context.params;
    const body = (await req.json().catch(() => null)) as { orderId?: unknown; paymentId?: unknown; signature?: unknown } | null;
    if (!isPayCode(code) || !isOrderId(body?.orderId) || !isPaymentId(body?.paymentId)) {
        return NextResponse.json({ error: 'Invalid payment details' }, { status: 400 });
    }
    try {
        if (typeof body.signature !== 'string' || !isCheckoutSignature(body.orderId, body.paymentId, body.signature)) {
            console.warn('[pay verify] Checkout signature did not match; checking with Razorpay');
        }
        const result = await confirmPayment(code, body.orderId, body.paymentId);
        if (result.receipt) {
            const receipt = result.receipt;
            after(() => sendPaymentReceipt(receipt));
        }
        return NextResponse.json({ status: result.status, amountPaise: result.amountPaise, balancePaise: result.balancePaise }, { headers: noStore });
    } catch (error) {
        return payError('pay verify', error);
    }
}
