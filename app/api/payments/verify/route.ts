import { NextRequest } from 'next/server';
import { withLoginTokenRenewal } from '@/lib/auth-util';
import { handleCheckoutVerify } from '@/lib/payment-checkout';

/**
 * POST /api/payments/verify
 * Body: { razorpay_payment_id, razorpay_order_id, razorpay_signature }
 * Applies a paid Pro order (once) and answers with a fresh login token. See lib/payments.ts.
 */
export const POST = withLoginTokenRenewal(verifyCheckout);

async function verifyCheckout(req: NextRequest) {
    return handleCheckoutVerify(req);
}
