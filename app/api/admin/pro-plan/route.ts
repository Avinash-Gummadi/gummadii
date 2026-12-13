import { NextRequest, NextResponse } from 'next/server';
import { ADMIN_COOKIE, getAdminId } from '@/lib/auth-util';
import { isAdminCallAllowed } from '@/lib/admin-origins';
import { AdminPlanError, changeProPlan, type AdminPlanChange } from '@/lib/admin-plans';
import { isProPlanId } from '@/lib/plans';

/**
 * POST /api/admin/pro-plan — an admin gives, changes or ends a user's Pro (gummadii /admin and
 * Bills /admin; lib/admin-plans.ts). One Azure SQL wake per change.
 *
 * Body: { accountId, action: 'set', plan: 'monthly' | 'yearly', from: 'YYYY-MM-DD', until: 'YYYY-MM-DD' }
 *    or { accountId, action: 'end' }
 * Dates are India calendar days: Pro runs from the start of `from` to the end of `until` (IST).
 * Answer: { plan: { accountId, plan, from, until, status } } (ISO, UTC).
 * Errors carry the real reason (admin screens may show it).
 */

export const dynamic = 'force-dynamic';

const ACCOUNT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_DAYS = 3660; // ~10 years; plan_changes.days is a SMALLINT

/** Start of an IST calendar day ('YYYY-MM-DD') as a UTC Date, or null if not a real date. */
function istDayStart(value: unknown): Date | null {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
    const date = new Date(`${value}T00:00:00+05:30`);
    if (Number.isNaN(date.getTime())) return null;
    // Reject dates that rolled over (e.g. 2026-02-31).
    const check = new Date(date.getTime() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
    return check === value ? date : null;
}

const bad = (error: string) => NextResponse.json({ error }, { status: 400 });

export async function POST(req: NextRequest) {
    if (!isAdminCallAllowed(req)) {
        return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }
    // Checked before any database call.
    const adminId = getAdminId(req.cookies.get(ADMIN_COOKIE)?.value);
    if (adminId === null) {
        return NextResponse.json({ error: 'Not logged in' }, { status: 401 });
    }

    let body: Record<string, unknown>;
    try {
        body = await req.json();
    } catch {
        return bad('Invalid request');
    }

    const accountId = typeof body.accountId === 'string' ? body.accountId.trim().toLowerCase() : '';
    if (!ACCOUNT_ID.test(accountId)) return bad('Invalid account id');

    let change: AdminPlanChange;
    if (body.action === 'end') {
        change = { action: 'end' };
    } else if (body.action === 'set') {
        if (typeof body.plan !== 'string' || !isProPlanId(body.plan)) return bad('Choose Monthly or Yearly');
        const from = istDayStart(body.from);
        const untilDayStart = istDayStart(body.until);
        if (!from || !untilDayStart) return bad('Enter a valid start and end date');
        const until = new Date(untilDayStart.getTime() + DAY_MS); // end of the last day
        if (until.getTime() <= from.getTime()) return bad('The end date must be on or after the start date');
        if (until.getTime() <= Date.now()) return bad('The end date is in the past. Use "End Pro" to stop Pro.');
        if ((until.getTime() - from.getTime()) / DAY_MS > MAX_DAYS) return bad('Pro can be given for at most 10 years at once');
        change = { action: 'set', plan: body.plan, from, until };
    } else {
        return bad('Unknown action');
    }

    try {
        const plan = await changeProPlan(accountId, change, adminId);
        return NextResponse.json({ plan }, { headers: { 'Cache-Control': 'no-store' } });
    } catch (error) {
        if (error instanceof AdminPlanError) {
            return NextResponse.json({ error: error.message }, { status: error.status });
        }
        console.error('[admin/pro-plan] error:', error);
        // Admin-only route: the real reason helps (firewall, missing column before 004 is run, …).
        return NextResponse.json(
            { error: `Could not save the change: ${error instanceof Error ? error.message : 'unknown error'}` },
            { status: 500 },
        );
    }
}
