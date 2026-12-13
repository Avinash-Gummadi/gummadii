import { azureQuery, sql } from '@/lib/azure-sql';
import type { ProPlan } from '@/lib/auth-util';
import { markMovedInSupabase, MOVE_IN_SQL, moveInParams, readSupabaseUser } from '@/lib/account-move';

/**
 * Pro plan changes made by an admin (owner's decisions 2026-12-02): from both gummadii /admin and
 * Bills /admin, with the common admin login. Each change wakes Azure SQL once (the admin clicked it).
 *
 * - Give / change Pro: plan (monthly or yearly), start and end. A start in the future means Pro
 *   waits until then. An account still in Supabase moves to Azure first (like a payment).
 *   No referral reward.
 * - End Pro: ends it now (or cancels a Pro scheduled for later).
 * Every change is recorded in dbo.plan_changes with the admin's id.
 * The user sees the change at their next login (no database checks on page loads).
 */

export type AdminPlanChange =
    | { action: 'set'; plan: ProPlan; from: Date; until: Date }
    | { action: 'end' };

export interface AccountPlan {
    accountId: string;
    plan: ProPlan | null;
    /** ISO date-time (UTC) or null. */
    from: string | null;
    until: string | null;
    /** 1 active, 2 blocked, 3 deleted */
    status: number;
}

export class AdminPlanError extends Error {
    constructor(message: string, public readonly status: number) {
        super(message);
        this.name = 'AdminPlanError';
    }
}

const ADMIN_PLAN_SQL = `
SET XACT_ABORT ON;
SET NOCOUNT ON;
BEGIN TRANSACTION;

DECLARE @now DATETIME2(0) = SYSUTCDATETIME();
DECLARE @userId INT, @movedNow BIT = 0, @before DATETIME2(0);

IF @action = 'set'
BEGIN
${MOVE_IN_SQL}
END
ELSE
BEGIN
    SELECT @userId = id FROM dbo.users WITH (UPDLOCK, HOLDLOCK) WHERE account_id = @accountId;
    IF @userId IS NULL THROW 50021, 'This account is still in Supabase (Free, or Pro from the old system), so it has no Pro here to end.', 1;
END

SELECT @before = pro_until FROM dbo.users WHERE id = @userId;

IF @action = 'set'
BEGIN
    UPDATE dbo.users SET pro_plan = @plan, pro_from = @from, pro_until = @until WHERE id = @userId;
    INSERT INTO dbo.plan_changes (user_id, new_plan, days, source, admin_id, pro_until_before, pro_until_after, pro_from_after)
    VALUES (@userId, @plan, DATEDIFF(DAY, @from, @until), 'admin', @adminId, @before, @until, @from);
END
ELSE
BEGIN
    IF @before IS NULL OR @before <= @now THROW 50022, 'This account has no running or scheduled Pro.', 1;
    UPDATE dbo.users
    SET pro_until = @now, pro_from = CASE WHEN pro_from < @now THEN pro_from ELSE NULL END
    WHERE id = @userId;
    INSERT INTO dbo.plan_changes (user_id, new_plan, days, source, admin_id, pro_until_before, pro_until_after)
    VALUES (@userId, 'ended', 0, 'admin', @adminId, @before, @now);
END

COMMIT TRANSACTION;

SELECT account_id, pro_plan, pro_from, pro_until, status FROM dbo.users WHERE id = @userId;
`;

type PlanRow = {
    account_id: string;
    pro_plan: ProPlan | null;
    pro_from: Date | null;
    pro_until: Date | null;
    status: number;
};

function toAccountPlan(row: PlanRow): AccountPlan {
    return {
        accountId: row.account_id.toLowerCase(), // Azure returns UNIQUEIDENTIFIER in upper case
        plan: row.pro_plan,
        from: row.pro_from ? row.pro_from.toISOString() : null,
        until: row.pro_until ? row.pro_until.toISOString() : null,
        status: row.status,
    };
}

/** Applies one admin plan change. Throws AdminPlanError (status + message for the admin). */
export async function changeProPlan(accountId: string, change: AdminPlanChange, adminId: number): Promise<AccountPlan> {
    const id = accountId.toLowerCase();
    const sb = await readSupabaseUser(id); // Supabase: every account has a row there
    if (!sb) throw new AdminPlanError('Account not found', 404);

    let row: PlanRow | undefined;
    try {
        const result = await azureQuery<PlanRow>(ADMIN_PLAN_SQL, {
            action: { type: sql.VarChar(3), value: change.action },
            accountId: { type: sql.UniqueIdentifier, value: id },
            adminId: { type: sql.SmallInt, value: adminId },
            plan: { type: sql.VarChar(10), value: change.action === 'set' ? change.plan : null },
            from: { type: sql.DateTime2(0), value: change.action === 'set' ? change.from : null },
            until: { type: sql.DateTime2(0), value: change.action === 'set' ? change.until : null },
            ...moveInParams(sb),
        });
        row = result.recordset[0];
    } catch (error) {
        const number = (error as { number?: number }).number;
        if (number === 50021 || number === 50022) throw new AdminPlanError((error as Error).message, 409);
        throw error;
    }
    if (!row) throw new AdminPlanError('The change was not saved (no account row came back).', 500);

    // Finish the move in Supabase (also heals an earlier half-finished move).
    if (sb.moved_to_azure_at == null) {
        try {
            await markMovedInSupabase(id);
        } catch (error) {
            console.error(`[admin-plans] marking account as moved in Supabase failed: ${id}`, error);
            throw new AdminPlanError(
                'Saved in Azure, but marking the Supabase account as moved failed. Make the same change again to finish it.',
                500,
            );
        }
    }
    return toAccountPlan(row);
}

/** Every Azure account's plan (Bills /admin "Reload plans from Azure"). One query. */
export async function listAccountPlans(limit = 10_000): Promise<AccountPlan[]> {
    const result = await azureQuery<PlanRow>(
        `SELECT TOP (@limit) account_id, pro_plan, pro_from, pro_until, status FROM dbo.users ORDER BY id DESC;`,
        { limit: { type: sql.Int, value: limit } },
    );
    return result.recordset.map(toAccountPlan);
}
