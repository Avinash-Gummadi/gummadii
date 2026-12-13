import { query } from '@/lib/db';
import { sql, type SqlParams } from '@/lib/azure-sql';
import { newReferralCode } from '@/lib/referral-code';

/**
 * Moving an account from Supabase to Azure (decided 2026-11-26: an account moves when it becomes
 * Pro or tops up its wallet; once in Azure, always in Azure). Shared by payments (lib/payments.ts)
 * and admin plan changes (lib/admin-plans.ts):
 *   1. Azure, inside the caller's transaction: MOVE_IN_SQL creates the dbo.users row from the
 *      Supabase details passed as parameters (moveInParams), carrying the wallet over as a
 *      'moved_in' ledger entry.
 *   2. Supabase, after the commit: markMovedInSupabase() keeps a "moved" row (no password) so
 *      sign-up still finds duplicates without waking Azure. If it fails, repeating the same call
 *      finishes it (the Azure row already exists, so step 1 is skipped).
 * The link is the same id: Supabase users.id = Azure dbo.users.account_id.
 */

export type SupabaseUserRow = {
    id: string;
    email: string | null;
    phone: string | null;
    password_hash: string | null;
    first_name?: string | null;
    last_name?: string | null;
    referral_code: string | null;
    referred_by: string | null;
    wallet_balance: number | string | null;
    moved_to_azure_at?: string | number | null;
};

export async function readSupabaseUser(accountId: string): Promise<SupabaseUserRow | undefined> {
    const result = await query('SELECT * FROM users WHERE id = $1', [accountId.toLowerCase()]);
    return result.rows[0];
}

/** Marks the Supabase row as moved and removes its password. Does nothing if already marked. */
export async function markMovedInSupabase(accountId: string): Promise<void> {
    await query(
        `UPDATE users SET moved_to_azure_at = $2, password_hash = NULL, wallet_balance = 0
         WHERE id = $1 AND moved_to_azure_at IS NULL`,
        [accountId.toLowerCase(), Date.now()],
    );
}

/**
 * T-SQL for inside a transaction. Needs @accountId (UNIQUEIDENTIFIER) and the @mv* parameters
 * (moveInParams); the batch must DECLARE @userId INT and @movedNow BIT = 0. Sets @userId to the
 * account's dbo.users id, creating the row from the Supabase details if it isn't there yet
 * (then @movedNow = 1). Throws 50012 if the row is missing and no details were given.
 */
export const MOVE_IN_SQL = `
    SELECT @userId = id FROM dbo.users WITH (UPDLOCK, HOLDLOCK) WHERE account_id = @accountId;
    IF @userId IS NULL
    BEGIN
        IF @mvPasswordHash IS NULL THROW 50012, 'Account is not in Azure and no Supabase details were given.', 1;
        INSERT INTO dbo.users (account_id, name, email, mobile, password_hash, referral_code, referred_by_account, wallet_balance_paise)
        VALUES (@accountId, @mvName, @mvEmail, @mvMobile, @mvPasswordHash, @mvReferralCode, @mvReferredBy, @mvWalletPaise);
        SET @userId = SCOPE_IDENTITY();
        SET @movedNow = 1;
        IF @mvWalletPaise > 0
            INSERT INTO dbo.wallet_transactions (user_id, amount_paise, reason) VALUES (@userId, @mvWalletPaise, 'moved_in');
    END
`;

/**
 * The @mv* parameters for MOVE_IN_SQL. Details are given only when the account can still move
 * (not marked moved, password present); otherwise all are NULL and the Azure row must exist.
 */
export function moveInParams(sb: SupabaseUserRow): SqlParams {
    const canMove = sb.moved_to_azure_at == null && !!sb.password_hash;
    const name = [sb.first_name, sb.last_name].filter(Boolean).join(' ').trim().slice(0, 100) || null;
    const referralCode = sb.referral_code && sb.referral_code.length <= 20 ? sb.referral_code : newReferralCode();
    return {
        mvName: { type: sql.NVarChar(100), value: canMove ? name : null },
        mvEmail: { type: sql.VarChar(254), value: canMove ? sb.email?.trim().toLowerCase() || null : null },
        mvMobile: { type: sql.VarChar(15), value: canMove ? sb.phone || null : null },
        mvPasswordHash: { type: sql.VarChar(100), value: canMove ? sb.password_hash : null },
        mvReferralCode: { type: sql.VarChar(20), value: canMove ? referralCode : null },
        mvReferredBy: { type: sql.UniqueIdentifier, value: canMove ? sb.referred_by : null },
        mvWalletPaise: { type: sql.Int, value: canMove ? Math.round(Number(sb.wallet_balance || 0) * 100) : 0 },
    };
}
