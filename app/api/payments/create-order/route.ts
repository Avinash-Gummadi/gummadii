import { NextRequest, NextResponse } from 'next/server';
import { getUserClaims, userTokenResponse, withLoginTokenRenewal } from '@/lib/auth-util';
import { isProPlanId, PRO_PLANS, splitPrice } from '@/lib/plans';
import {
    fulfilPayment,
    getRazorpay,
    insertPayment,
    purposeForPlan,
    razorpayKeyId,
    readWalletPaise,
} from '@/lib/payments';

/**
 * POST /api/payments/create-order   { planId: 'monthly' | 'yearly' }
 *
 * The wallet balance is used first. If it covers the whole price, Pro starts right away and the
 * answer carries a fresh login token. Otherwise a Razorpay order is created for the rest and
 * recorded in Azure (dbo.payments); the browser then opens Razorpay checkout.
 * Wakes Azure (the payment record lives there).
 */
export const POST = withLoginTokenRenewal(createOrder);

async function createOrder(req: NextRequest) {
    const { claims } = getUserClaims(req);
    if (!claims) {
        return NextResponse.json({ error: 'Unauthorized. Please login first.' }, { status: 401 });
    }

    let planId: unknown;
    try {
        ({ planId } = await req.json());
    } catch {
        return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
    }
    if (!isProPlanId(planId)) {
        return NextResponse.json({ error: 'Invalid plan selected' }, { status: 400 });
    }

    const plan = PRO_PLANS[planId];
    const accountId = claims.userId.toLowerCase();

    try {
        const walletPaise = await readWalletPaise(accountId);
        const { walletUsedPaise, amountPaise } = splitPrice(plan.pricePaise, walletPaise);

        // Wallet covers everything: no Razorpay, apply now.
        if (amountPaise === 0) {
            const paymentId = await insertPayment({
                accountId,
                purpose: purposeForPlan(planId),
                pricePaise: plan.pricePaise,
                walletUsedPaise,
                amountPaise: 0,
                razorpayOrderId: null,
            });
            const result = await fulfilPayment({ paymentId, accountId, razorpayPaymentId: null });
            if (!result.claims) {
                return NextResponse.json({ error: 'Payment could not be applied. Contact support.' }, { status: 500 });
            }
            return userTokenResponse(
                {
                    success: true,
                    fullyPaidByWallet: true,
                    plan: result.claims.proPlan,
                    expiresAt: new Date(result.claims.proUntil! * 1000).toISOString(),
                    walletBalance: (result.walletBalancePaise ?? 0) / 100,
                },
                { ...result.claims, email: claims.email },
            );
        }

        const order = await getRazorpay().orders.create({
            amount: amountPaise,
            currency: 'INR',
            receipt: `pro_${Date.now().toString(36)}`,
            notes: { accountId, planId },
        });

        await insertPayment({
            accountId,
            purpose: purposeForPlan(planId),
            pricePaise: plan.pricePaise,
            walletUsedPaise,
            amountPaise,
            razorpayOrderId: order.id,
        });

        return NextResponse.json({
            orderId: order.id,
            amount: amountPaise,
            currency: 'INR',
            keyId: razorpayKeyId(),
            planLabel: plan.label,
        });
    } catch (error) {
        console.error('[payments/create-order] error:', error);
        return NextResponse.json({ error: 'Failed to create order' }, { status: 500 });
    }
}
