import { NextRequest, NextResponse } from 'next/server';
import { getUserClaims, withLoginTokenRenewal } from '@/lib/auth-util';
import { WALLET_TOPUP_MAX_RUPEES, WALLET_TOPUP_MIN_RUPEES } from '@/lib/plans';
import { getRazorpay, insertPayment, razorpayKeyId } from '@/lib/payments';

/**
 * POST /api/wallet/topup   { amount: <whole rupees> }
 * Creates a Razorpay order for a wallet top-up, recorded in Azure (dbo.payments).
 * When it is paid (POST /api/wallet/verify or the webhook), the account moves to Azure and stays
 * on its current plan.
 */
export const POST = withLoginTokenRenewal(createTopupOrder);

async function createTopupOrder(req: NextRequest) {
    const { claims } = getUserClaims(req);
    if (!claims) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    let amount: unknown;
    try {
        ({ amount } = await req.json());
    } catch {
        return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
    }
    if (
        typeof amount !== 'number' ||
        !Number.isInteger(amount) ||
        amount < WALLET_TOPUP_MIN_RUPEES ||
        amount > WALLET_TOPUP_MAX_RUPEES
    ) {
        return NextResponse.json(
            { error: `Enter a whole amount from ₹${WALLET_TOPUP_MIN_RUPEES} to ₹${WALLET_TOPUP_MAX_RUPEES.toLocaleString('en-IN')}` },
            { status: 400 },
        );
    }

    const accountId = claims.userId.toLowerCase();
    const amountPaise = amount * 100;

    try {
        const order = await getRazorpay().orders.create({
            amount: amountPaise,
            currency: 'INR',
            receipt: `wallet_${Date.now().toString(36)}`,
            notes: { accountId, purpose: 'wallet_topup' },
        });

        await insertPayment({
            accountId,
            purpose: 'wallet_topup',
            pricePaise: amountPaise,
            walletUsedPaise: 0,
            amountPaise,
            razorpayOrderId: order.id,
        });

        return NextResponse.json({ orderId: order.id, amount: amountPaise, currency: 'INR', keyId: razorpayKeyId() });
    } catch (error) {
        console.error('[wallet/topup] error:', error);
        return NextResponse.json({ error: 'Failed to create top-up order' }, { status: 500 });
    }
}
