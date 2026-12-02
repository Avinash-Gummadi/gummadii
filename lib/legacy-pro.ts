import { query } from '@/lib/db';
import type { ProPlan } from '@/lib/auth-util';

/**
 * TEMP(legacy-pro): bridge for users who got Pro under the old system (the Supabase `subscriptions`
 * table) and have not moved to Azure yet. Decided by the owner on 2026-12-01: until the admin
 * moves them to Azure as Pro, they keep today's experience, read from Supabase only, with no
 * Azure call at all. When `expires_at` passes they are Free, like any other token.
 *
 * Remove this file and its callers (search for `TEMP(legacy-pro)`) once every legacy Pro user has
 * moved to Azure as Pro or has become Free. See the handoff file, section 10, "Pending cleanup:
 * legacy subscribers".
 */

/** Plan ids the old system used for paid plans. Any other plan id is not Pro. */
const LEGACY_PRO_PLANS: readonly ProPlan[] = ['monthly', 'yearly'];

/**
 * The account's legacy Pro: the plan and its end in Unix seconds (UTC), or null if the account
 * never had a paid plan. One Supabase query (`subscriptions.user_id` is unique).
 *
 * Running (active and not expired) → its real end. Ended or switched off → an end that is not in
 * the future, so the token says "was Pro" (never "Pro now"). That matters on the device: an
 * ex-Pro account is not "Free → Pro" when it gets Pro again, so its bills are never cleared
 * (Bills lib/device-account.ts).
 *
 * `expires_at` is a TIMESTAMP without time zone, written in UTC by the old code, so it is compared
 * with the current UTC time.
 */
export async function readLegacyPro(accountId: string): Promise<{ proPlan: ProPlan; proUntil: number } | null> {
    const result = await query(
        `SELECT plan_id,
                FLOOR(EXTRACT(EPOCH FROM expires_at))::bigint AS expires_epoch,
                (active = true AND expires_at > (now() AT TIME ZONE 'UTC')) AS running
         FROM subscriptions
         WHERE user_id = $1
           AND plan_id = ANY($2::text[])
         LIMIT 1`,
        [accountId, LEGACY_PRO_PLANS],
    );
    const row = result.rows[0] as { plan_id: ProPlan; expires_epoch: string | number; running: boolean } | undefined;
    if (!row) return null;

    // pg returns BIGINT as a string.
    const expires = Number(row.expires_epoch);
    if (!Number.isSafeInteger(expires)) return null;
    const nowSeconds = Math.floor(Date.now() / 1000);
    return { proPlan: row.plan_id, proUntil: row.running ? expires : Math.min(expires, nowSeconds) };
}
