import { NextRequest } from 'next/server';
import { withLoginTokenRenewal } from '@/lib/auth-util';
import { handleCheckoutVerify } from '@/lib/payment-checkout';

/**
 * POST /api/wallet/verify
 * Body: { razorpay_payment_id, razorpay_order_id, razorpay_signature }
 * Credits a paid top-up (once; the account moves to Azure) and answers with a fresh login token.
 */
export const POST = withLoginTokenRenewal(verifyCheckout);

async function verifyCheckout(req: NextRequest) {
    return handleCheckoutVerify(req);
}
