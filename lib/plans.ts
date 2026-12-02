/**
 * Prices and lengths of what users can buy. The server is the only authority on prices:
 * the app may show them, but every payment is computed from here.
 */

export const PRO_PLANS = {
    monthly: { pricePaise: 19_900, days: 30, label: 'Monthly Plan', referralRewardPaise: 2_500 },
    yearly: { pricePaise: 199_900, days: 365, label: 'Yearly Plan', referralRewardPaise: 5_000 },
} as const;

export type ProPlanId = keyof typeof PRO_PLANS;

export function isProPlanId(value: unknown): value is ProPlanId {
    return value === 'monthly' || value === 'yearly';
}

/** Wallet top-up limits, in whole rupees. */
export const WALLET_TOPUP_MIN_RUPEES = 1;
export const WALLET_TOPUP_MAX_RUPEES = 10_000;

/** Razorpay can't charge less than ₹1. */
export const RAZORPAY_MIN_PAISE = 100;

/**
 * How much of a price the wallet covers and how much Razorpay charges.
 * If the remainder would be below Razorpay's ₹1 minimum, less wallet is used so the charge is ₹1.
 */
export function splitPrice(pricePaise: number, walletPaise: number): { walletUsedPaise: number; amountPaise: number } {
    let walletUsedPaise = Math.min(Math.max(0, walletPaise), pricePaise);
    let amountPaise = pricePaise - walletUsedPaise;
    if (amountPaise > 0 && amountPaise < RAZORPAY_MIN_PAISE) {
        amountPaise = RAZORPAY_MIN_PAISE;
        walletUsedPaise = pricePaise - amountPaise;
    }
    return { walletUsedPaise, amountPaise };
}
