import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { ADMIN_COOKIE, isAdminToken } from '@/lib/auth-util';

/**
 * GET /api/admin/supabase/users?page=1
 * One page of Supabase `users` (every account has a row there: Free accounts, and a "moved" row
 * for accounts that moved to Azure) for gummadii /admin/supabase-users. Called only when the admin
 * clicks Reload; the page shows the copy saved in the admin's browser. Never touches Azure.
 */

export const dynamic = 'force-dynamic';

const PAGE_SIZE = 50;
const MAX_PAGE = 100_000;

type Row = {
    id: string;
    first_name: string | null;
    last_name: string | null;
    email: string | null;
    phone: string | null;
    company_name: string | null;
    wallet_balance: string | number | null;
    moved_to_azure_at: string | number | null;
    created_at: string | number | null;
    legacy_plan: string | null;
    legacy_expires: string | null;
    legacy_active: boolean | null;
};

export async function GET(req: NextRequest) {
    // Only gummadii's own admin pages may call this (same as the Azure users list).
    const fetchSite = req.headers.get('sec-fetch-site');
    if (fetchSite && fetchSite !== 'same-origin') {
        return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }
    // Checked before any database call.
    if (!isAdminToken(req.cookies.get(ADMIN_COOKIE)?.value)) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const pageParam = Number.parseInt(req.nextUrl.searchParams.get('page') ?? '1', 10);
    const page = Math.min(MAX_PAGE, Math.max(1, Number.isFinite(pageParam) ? pageParam : 1));

    try {
        // password_hash is never selected. The old-system plan comes from `subscriptions`
        // (TEMP(legacy-pro)); expires_at is stored in UTC without a time zone, so it is sent as
        // an ISO text with "Z" (pg would otherwise read it in the server's local time).
        const [usersResult, countResult] = await Promise.all([
            query(
                `SELECT u.id, u.first_name, u.last_name, u.email, u.phone, u.company_name,
                        u.wallet_balance, u.moved_to_azure_at, u.created_at,
                        s.plan_id AS legacy_plan,
                        to_char(s.expires_at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS legacy_expires,
                        s.active AS legacy_active
                 FROM users u
                 LEFT JOIN subscriptions s ON s.user_id = u.id
                 ORDER BY u.created_at DESC NULLS LAST, u.id
                 LIMIT $1 OFFSET $2`,
                [PAGE_SIZE, (page - 1) * PAGE_SIZE],
            ),
            query('SELECT COUNT(*) AS total FROM users'),
        ]);

        const users = (usersResult.rows as Row[]).map((row) => ({
            accountId: row.id,
            name: [row.first_name, row.last_name].filter(Boolean).join(' ').trim() || null,
            email: row.email,
            phone: row.phone,
            companyName: row.company_name,
            walletRupees: Number(row.wallet_balance || 0),
            movedToAzureAt: row.moved_to_azure_at != null ? Number(row.moved_to_azure_at) : null,
            createdAt: row.created_at != null ? Number(row.created_at) : null,
            legacyPlan: row.legacy_plan,
            legacyExpires: row.legacy_expires,
            legacyActive: row.legacy_active,
        }));

        return NextResponse.json(
            {
                users,
                total: Number(countResult.rows[0]?.total ?? 0), // COUNT comes back as a string
                page,
                pageSize: PAGE_SIZE,
                fetchedAt: new Date().toISOString(),
            },
            { headers: { 'Cache-Control': 'no-store' } },
        );
    } catch (error) {
        console.error('[api/admin/supabase/users] error:', error);
        // Admin-only route: the detail helps.
        return NextResponse.json(
            { error: 'Could not load users from Supabase', detail: error instanceof Error ? error.message : 'Unknown error' },
            { status: 500, headers: { 'Cache-Control': 'no-store' } },
        );
    }
}
