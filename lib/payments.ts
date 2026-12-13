import { createHmac, timingSafeEqual } from 'crypto';
import Razorpay from 'razorpay';
import { query } from '@/lib/db';
import { azureQuery, sql } from '@/lib/azure-sql';
import type { ProPlan, UserClaims } from '@/lib/auth-util';
import { PRO_PLANS } from '@/lib/plans';
import { markMovedInSupabase, MOVE_IN_SQL, moveInParams, readSupabaseUser } from '@/lib/account-move';

/**
 * Payments (Pro plans and wallet top-ups). Everything about money lives in Azure SQL.
 *
 * Flow: create order → user pays in Razorpay checkout → the browser calls verify AND Razorpay
 * calls our webhook. Either one fulfils the payment; dbo.payments.status moves from 1 to 2 in
 * the same transaction as everything else, so only the first caller does anything (no replays).
 *
 * Fulfilling also moves the account from Supabase to Azure if it isn't there yet:
 *   1. Azure, one transaction: create the account (Supabase details copied), apply the payment.
 *   2. Supabase, after commit: mark the row as moved and remove its password.
 * If step 2 fails, a later call (a webhook retry, or the next payment) finishes it.
 *
 * Note: Azure returns UNIQUEIDENTIFIER values in upper case and Supabase uses lower case;
 * account ids are always compared in lower case here.
 */

function requireEnv(name: string): string {
    const value = process.env[name];
    if (!value) throw new Error(`Missing environment variable ${name} (see .env)`);
    return value;
}

let razorpayClient: Razorpay | undefined;
/** Built on first use, so pages that never take payments don't need the Razorpay keys. */
export function getRazorpay(): Razorpay {
    return (razorpayClient ??= new Razorpay({
        key_id: requireEnv('RAZORPAY_KEY_ID'),
        key_secret: requireEnv('RAZORPAY_KEY_SECRET'),
    }));
}

export function razorpayKeyId(): string {
    return requireEnv('RAZORPAY_KEY_ID');
}

function safeEqualHex(expected: string, received: string): boolean {
    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(received, 'utf8');
    return a.length === b.length && timingSafeEqual(a, b);
}

/** Signature Razorpay checkout gives the browser after a successful payment. */
export function verifyCheckoutSignature(orderId: string, paymentId: string, signature: string): boolean {
    const expected = createHmac('sha256', requireEnv('RAZORPAY_KEY_SECRET'))
        .update(`${orderId}|${paymentId}`)
        .digest('hex');
    return safeEqualHex(expected, signature);
}

/** Signature on webhook calls (secret set in the Razorpay dashboard, not the API key secret). */
export function verifyWebhookSignature(rawBody: string, signature: string): boolean {
    const expected = createHmac('sha256', requireEnv('RAZORPAY_WEBHOOK_SECRET')).update(rawBody).digest('hex');
    return safeEqualHex(expected, signature);
}

export type PaymentPurpose = 'pro_monthly' | 'pro_yearly' | 'wallet_topup';

export function purposeForPlan(plan: ProPlan): PaymentPurpose {
    return plan === 'yearly' ? 'pro_yearly' : 'pro_monthly';
}

// ─── Supabase side ───────────────────────────────────────────────────────────
// Reading the Supabase row and marking it moved: lib/account-move.ts (shared with admin plans).

/** The user's wallet in paise: Supabase (rupees) for a Free account, Azure once moved. */
export async function readWalletPaise(accountId: string): Promise<number> {
    const row = await readSupabaseUser(accountId);
    if (!row) throw new Error('Account not found');
    if (row.moved_to_azure_at == null) {
        return Math.round(Number(row.wallet_balance || 0) * 100);
    }
    const result = await azureQuery<{ wallet_balance_paise: number }>(
        'SELECT TOP (1) wallet_balance_paise FROM dbo.users WHERE account_id = @accountId',
        { accountId: { type: sql.UniqueIdentifier, value: accountId } },
    );
    return result.recordset[0]?.wallet_balance_paise ?? 0;
}

// ─── Azure side ──────────────────────────────────────────────────────────────

/** Records a payment attempt (status 1, created). Returns its id (BIGINT, as a string). */
export async function insertPayment(p: {
    accountId: string;
    purpose: PaymentPurpose;
    pricePaise: number;
    walletUsedPaise: number;
    amountPaise: number;
    razorpayOrderId: string | null;
}): Promise<string> {
    const result = await azureQuery<{ id: string }>(
        `INSERT INTO dbo.payments (account_id, purpose, price_paise, wallet_used_paise, amount_paise, razorpay_order_id)
         OUTPUT inserted.id
         VALUES (@accountId, @purpose, @price, @walletUsed, @amount, @orderId);`,
        {
            accountId: { type: sql.UniqueIdentifier, value: p.accountId },
            purpose: { type: sql.VarChar(20), value: p.purpose },
            price: { type: sql.Int, value: p.pricePaise },
            walletUsed: { type: sql.Int, value: p.walletUsedPaise },
            amount: { type: sql.Int, value: p.amountPaise },
            orderId: { type: sql.VarChar(40), value: p.razorpayOrderId },
        },
    );
    return String(result.recordset[0].id);
}

export type PaymentRow = { id: string; accountId: string; purpose: PaymentPurpose; amountPaise: number; status: number };

export async function findPaymentByOrderId(razorpayOrderId: string): Promise<PaymentRow | null> {
    const result = await azureQuery<{ id: string; account_id: string; purpose: PaymentPurpose; amount_paise: number; status: number }>(
        `SELECT TOP (1) id, account_id, purpose, amount_paise, status
         FROM dbo.payments WHERE razorpay_order_id = @orderId`,
        { orderId: { type: sql.VarChar(40), value: razorpayOrderId } },
    );
    const row = result.recordset[0];
    if (!row) return null;
    return {
        id: String(row.id),
        accountId: row.account_id.toLowerCase(),
        purpose: row.purpose,
        amountPaise: row.amount_paise,
        status: row.status,
    };
}

// One transaction (XACT_ABORT: any error rolls everything back). Step 1 is the replay guard.
const FULFIL_SQL = `
SET XACT_ABORT ON;
SET NOCOUNT ON;
BEGIN TRANSACTION;

DECLARE @now DATETIME2(0) = SYSUTCDATETIME();
DECLARE @claimed TABLE (account_id UNIQUEIDENTIFIER, purpose VARCHAR(20), price_paise INT, wallet_used_paise INT);
DECLARE @processed BIT = 0, @movedNow BIT = 0;
DECLARE @userId INT, @claimedAccount UNIQUEIDENTIFIER, @purpose VARCHAR(20), @price INT, @walletUsed INT = 0;
DECLARE @debited INT = 0, @supabaseReferrerReward INT = 0;
DECLARE @plan VARCHAR(10), @days SMALLINT, @before DATETIME2(0), @after DATETIME2(0);
DECLARE @referrer UNIQUEIDENTIFIER, @rewardPaid BIT, @reward INT, @referrerId INT;

-- 1. Claim the payment: only one caller can move it from created (1) to paid (2).
UPDATE dbo.payments
SET status = 2, paid_at = @now, razorpay_payment_id = COALESCE(@rzpPaymentId, razorpay_payment_id)
OUTPUT inserted.account_id, inserted.purpose, inserted.price_paise, inserted.wallet_used_paise INTO @claimed
WHERE id = @paymentId AND status = 1;

SELECT @claimedAccount = account_id, @purpose = purpose, @price = price_paise, @walletUsed = wallet_used_paise
FROM @claimed;

IF @claimedAccount IS NOT NULL
BEGIN
    IF @claimedAccount <> @accountId THROW 50011, 'Payment belongs to another account.', 1;
    SET @processed = 1;

    -- 2. Move the account into Azure if it is not here yet (details copied from Supabase).
${MOVE_IN_SQL}

    -- 3. Wallet part of the price (never below zero; a shortfall is reported back and logged).
    IF @walletUsed > 0
    BEGIN
        SELECT @debited = CASE WHEN wallet_balance_paise < @walletUsed THEN wallet_balance_paise ELSE @walletUsed END
        FROM dbo.users WHERE id = @userId;
        IF @debited > 0
        BEGIN
            UPDATE dbo.users SET wallet_balance_paise = wallet_balance_paise - @debited WHERE id = @userId;
            INSERT INTO dbo.wallet_transactions (user_id, amount_paise, reason, payment_id)
            VALUES (@userId, -@debited, 'plan_payment', @paymentId);
        END
    END

    -- 4. What was bought.
    IF @purpose = 'wallet_topup'
    BEGIN
        UPDATE dbo.users SET wallet_balance_paise = wallet_balance_paise + @price WHERE id = @userId;
        INSERT INTO dbo.wallet_transactions (user_id, amount_paise, reason, payment_id)
        VALUES (@userId, @price, 'topup', @paymentId);
    END
    ELSE
    BEGIN
        SET @plan = CASE @purpose WHEN 'pro_yearly' THEN 'yearly' ELSE 'monthly' END;
        SET @days = CASE @purpose WHEN 'pro_yearly' THEN @yearlyDays ELSE @monthlyDays END;
        SELECT @before = pro_until, @referrer = referred_by_account, @rewardPaid = referral_reward_paid
        FROM dbo.users WHERE id = @userId;

        -- Renewing early adds the days to the current end date, so no paid day is lost.
        SET @after = DATEADD(DAY, @days, CASE WHEN @before > @now THEN @before ELSE @now END);
        -- Start (data/azure/004_pro_from.sql): a running Pro keeps its start; Pro that an admin
        -- scheduled for later starts now (they paid now); a lapsed Pro starts a new period now.
        UPDATE dbo.users
        SET pro_plan = @plan,
            pro_until = @after,
            pro_from = CASE WHEN @before > @now AND (pro_from IS NULL OR pro_from <= @now) THEN pro_from ELSE @now END
        WHERE id = @userId;
        INSERT INTO dbo.plan_changes (user_id, new_plan, days, source, payment_id, pro_until_before, pro_until_after)
        VALUES (@userId, @plan, @days, 'payment', @paymentId, @before, @after);

        -- 5. Referral reward, once, on the first Pro purchase: to this user and to the referrer.
        IF @referrer IS NOT NULL AND @rewardPaid = 0
        BEGIN
            SET @reward = CASE @plan WHEN 'yearly' THEN @yearlyReward ELSE @monthlyReward END;
            UPDATE dbo.users SET referral_reward_paid = 1, wallet_balance_paise = wallet_balance_paise + @reward
            WHERE id = @userId;
            INSERT INTO dbo.wallet_transactions (user_id, amount_paise, reason, payment_id)
            VALUES (@userId, @reward, 'referral_reward', @paymentId);

            SELECT @referrerId = id FROM dbo.users WHERE account_id = @referrer;
            IF @referrerId IS NOT NULL
            BEGIN
                UPDATE dbo.users SET wallet_balance_paise = wallet_balance_paise + @reward WHERE id = @referrerId;
                INSERT INTO dbo.wallet_transactions (user_id, amount_paise, reason, payment_id)
                VALUES (@referrerId, @reward, 'referral_reward', @paymentId);
            END
            ELSE
                SET @supabaseReferrerReward = @reward; -- referrer is still Free in Supabase: credited there after commit
        END
    END
END
ELSE
BEGIN
    -- Nothing to claim: already processed. Answer with the account's current state.
    SELECT @userId = u.id, @purpose = p.purpose
    FROM dbo.payments AS p
    JOIN dbo.users AS u ON u.account_id = p.account_id
    WHERE p.id = @paymentId AND p.status = 2 AND p.account_id = @accountId;
END

COMMIT TRANSACTION;

SELECT @processed AS processed, @movedNow AS moved_now,
       @walletUsed AS wallet_used_paise, @debited AS wallet_debited_paise,
       @supabaseReferrerReward AS supabase_referrer_reward_paise, @referrer AS referrer_account,
       @purpose AS purpose, u.pro_plan, u.pro_from, u.pro_until, u.wallet_balance_paise
FROM (SELECT 1 AS one) AS x
LEFT JOIN dbo.users AS u ON u.id = @userId;
`;

type FulfilRow = {
    processed: boolean;
    moved_now: boolean;
    wallet_used_paise: number | null;
    wallet_debited_paise: number;
    supabase_referrer_reward_paise: number;
    referrer_account: string | null;
    purpose: PaymentPurpose | null;
    pro_plan: ProPlan | null;
    pro_from: Date | null;
    pro_until: Date | null;
    wallet_balance_paise: number | null;
};

export type FulfilResult = {
    /** False when the payment was already fulfilled earlier (verify + webhook, or a replay). */
    processed: boolean;
    /** Login token claims after the payment; null if the payment isn't paid/known. */
    claims: Omit<UserClaims, 'v' | 'email'> | null;
    purpose: PaymentPurpose | null;
    walletBalancePaise: number | null;
    /** The Supabase "moved" mark failed: a retry (webhook) should finish it. */
    supabaseMarkFailed: boolean;
};

/** Applies a paid payment (idempotent). Wakes Azure. */
export async function fulfilPayment(input: {
    paymentId: string;
    accountId: string;
    razorpayPaymentId: string | null;
}): Promise<FulfilResult> {
    const accountId = input.accountId.toLowerCase();

    // Supabase details, used only if the account isn't in Azure yet.
    const sb = await readSupabaseUser(accountId);
    if (!sb) throw new Error(`Supabase account not found: ${accountId}`);

    const result = await azureQuery<FulfilRow>(FULFIL_SQL, {
        paymentId: { type: sql.BigInt, value: input.paymentId },
        accountId: { type: sql.UniqueIdentifier, value: accountId },
        rzpPaymentId: { type: sql.VarChar(40), value: input.razorpayPaymentId },
        ...moveInParams(sb),
        monthlyDays: { type: sql.SmallInt, value: PRO_PLANS.monthly.days },
        yearlyDays: { type: sql.SmallInt, value: PRO_PLANS.yearly.days },
        monthlyReward: { type: sql.Int, value: PRO_PLANS.monthly.referralRewardPaise },
        yearlyReward: { type: sql.Int, value: PRO_PLANS.yearly.referralRewardPaise },
    });
    const row = result.recordset[0];
    const inAzure = row.wallet_balance_paise !== null;

    if (row.processed && row.wallet_used_paise && row.wallet_debited_paise < row.wallet_used_paise) {
        console.error(
            `[payments] wallet shortfall on payment ${input.paymentId}: expected ${row.wallet_used_paise} paise, debited ${row.wallet_debited_paise}`,
        );
    }

    // Referrer still Free in Supabase: credit their wallet there (Supabase keeps rupees).
    if (row.processed && row.supabase_referrer_reward_paise > 0 && row.referrer_account) {
        try {
            const credited = await query(
                'UPDATE users SET wallet_balance = wallet_balance + $1 WHERE id = $2 AND moved_to_azure_at IS NULL',
                [row.supabase_referrer_reward_paise / 100, row.referrer_account.toLowerCase()],
            );
            if (credited.rowCount === 0) {
                console.error(`[payments] referral reward not credited (referrer moved or missing): payment ${input.paymentId}`);
            }
        } catch (error) {
            console.error(`[payments] referral reward to Supabase failed: payment ${input.paymentId}`, error);
        }
    }

    // Finish the move in Supabase (also heals an earlier half-finished move).
    let supabaseMarkFailed = false;
    if (inAzure && sb.moved_to_azure_at == null) {
        try {
            await markMovedInSupabase(accountId);
        } catch (error) {
            supabaseMarkFailed = true;
            console.error(`[payments] marking account as moved in Supabase failed: ${accountId}`, error);
        }
    }

    return {
        processed: row.processed,
        claims: inAzure
            ? {
                  userId: accountId,
                  home: 'azure',
                  proPlan: row.pro_plan,
                  proFrom: row.pro_from ? Math.floor(row.pro_from.getTime() / 1000) : null,
                  proUntil: row.pro_until ? Math.floor(row.pro_until.getTime() / 1000) : null,
              }
            : null,
        purpose: row.purpose,
        walletBalancePaise: row.wallet_balance_paise,
        supabaseMarkFailed,
    };
}
