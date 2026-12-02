import { NextRequest, NextResponse } from 'next/server';
import { azureQuery, sql } from '@/lib/azure-sql';
import { ADMIN_COOKIE, isAdminToken } from '@/lib/auth-util';

/**
 * GET /api/admin/azure/users?page=1
 * One page of Azure SQL dbo.users for the admin panel. Called only when the admin clicks
 * Reload on /admin/users; the page itself shows the copy saved in the admin's browser.
 * Every call wakes the database if it is paused.
 */

export const dynamic = 'force-dynamic';

const PAGE_SIZE = 50;
const MAX_PAGE = 100_000;

export async function GET(req: NextRequest) {
    // Only the admin panel's own pages may call this. Browsers send Sec-Fetch-Site, so a page
    // on another site (or another gummadii subdomain) can't read user data with the admin cookie.
    const fetchSite = req.headers.get('sec-fetch-site');
    if (fetchSite && fetchSite !== 'same-origin') {
        return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    // Checked before any database call, so a missing or expired login never wakes Azure.
    if (!isAdminToken(req.cookies.get(ADMIN_COOKIE)?.value)) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const pageParam = Number.parseInt(req.nextUrl.searchParams.get('page') ?? '1', 10);
    const page = Math.min(MAX_PAGE, Math.max(1, Number.isFinite(pageParam) ? pageParam : 1));

    try {
        // One round trip: one page of users + the total count. password_hash is never selected.
        // Columns as changed by data/azure/003_pro_accounts.sql (referred_by → referred_by_account)
        // and 004_pro_from.sql (pro_from).
        const result = await azureQuery(
            `SELECT id, account_id, name, email, mobile, referral_code, referred_by_account,
                    wallet_balance_paise, pro_plan, pro_from, pro_until, status, created_at
             FROM dbo.users
             ORDER BY id DESC
             OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY;

             SELECT COUNT_BIG(*) AS total FROM dbo.users;`,
            {
                offset: { type: sql.Int, value: (page - 1) * PAGE_SIZE },
                limit: { type: sql.Int, value: PAGE_SIZE },
            },
        );
        const [users, countRows] = result.recordsets as unknown as [unknown[], { total: string | number }[]];

        return NextResponse.json(
            {
                users,
                total: Number(countRows[0]?.total ?? 0), // COUNT_BIG comes back as a string
                page,
                pageSize: PAGE_SIZE,
                fetchedAt: new Date().toISOString(),
            },
            { headers: { 'Cache-Control': 'no-store' } },
        );
    } catch (error) {
        console.error('[api/admin/azure/users] Azure SQL error:', error);
        // Admin-only route: the detail helps diagnose firewall/credential problems.
        return NextResponse.json(
            {
                error: 'Could not load users from Azure SQL',
                detail: error instanceof Error ? error.message : 'Unknown error',
            },
            { status: 500, headers: { 'Cache-Control': 'no-store' } },
        );
    }
}
