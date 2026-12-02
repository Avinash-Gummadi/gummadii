import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { ADMIN_COOKIE, isAdminToken } from '@/lib/auth-util';
import { isAdminCallAllowed } from '@/lib/admin-origins';

/**
 * GET /api/admin/bills — data for the Bills admin page (Bills /admin), read from Supabase:
 * every account with its Bills data (invoices, clients, products, business profile) and storage
 * used. Same queries as the old Bills admin route, now behind the common Gummadii admin login.
 * Payments, wallet and Pro changes are not Bills things: they belong to gummadii admin.
 * The Bills admin page shows the copy saved in the admin's browser and calls this only on Reload.
 */

export const dynamic = 'force-dynamic';

const MB = 1024 * 1024;
const PLATFORM_BASE_LIMIT = 500 * MB; // 500 MB baseline (adjustable)
const PRO_USER_LIMIT = 500 * MB;
const FREE_USER_LIMIT = 10 * MB;

type Row = {
    account_id: string;
    globalid: string | null;
    company_name: string | null;
    first_name: string | null;
    last_name: string | null;
    email: string | null;
    phone: string | null;
    created_at: string | number | null;
    subscription_type: string | null;
    invoice_count: string | number;
    client_count: string | number;
    product_count: string | number;
    db_size_bytes: string | number;
};

export async function GET(req: NextRequest) {
    if (!isAdminCallAllowed(req)) {
        return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }
    // Checked before any database call.
    if (!isAdminToken(req.cookies.get(ADMIN_COOKIE)?.value)) {
        return NextResponse.json({ error: 'Not logged in' }, { status: 401 });
    }

    try {
        // pg_column_size estimates the stored size of each user's records. password_hash is never selected.
        // subscription_type comes from the legacy Supabase `subscriptions` table (read-only here);
        // Pro bought with the new payment code lives in Azure and is not shown yet.
        const result = await query(`
            SELECT
                u.id AS account_id,
                u.globalid,
                u.company_name,
                u.first_name,
                u.last_name,
                u.email,
                u.phone,
                u.created_at,
                s.plan_id AS subscription_type,
                COALESCE(i.invoice_count, 0) AS invoice_count,
                COALESCE(c.client_count, 0) AS client_count,
                COALESCE(p.product_count, 0) AS product_count,
                (
                    COALESCE(i.invoice_size, 0) +
                    COALESCE(c.client_size, 0) +
                    COALESCE(p.product_size, 0) +
                    COALESCE(bp.bp_size, 0) +
                    COALESCE(pg_column_size(u.*), 0)
                ) AS db_size_bytes
            FROM users u
            LEFT JOIN subscriptions s ON u.id = s.user_id AND s.active = true
            LEFT JOIN (
                SELECT user_id, COUNT(*) AS invoice_count, SUM(pg_column_size(invoices.*)) AS invoice_size
                FROM invoices GROUP BY user_id
            ) i ON u.id = i.user_id
            LEFT JOIN (
                SELECT user_id, COUNT(*) AS client_count, SUM(pg_column_size(clients.*)) AS client_size
                FROM clients GROUP BY user_id
            ) c ON u.id = c.user_id
            LEFT JOIN (
                SELECT user_id, COUNT(*) AS product_count, SUM(pg_column_size(products.*)) AS product_size
                FROM products GROUP BY user_id
            ) p ON u.id = p.user_id
            LEFT JOIN (
                SELECT user_id, SUM(pg_column_size(business_profile.*)) AS bp_size
                FROM business_profile GROUP BY user_id
            ) bp ON u.id = bp.user_id
            ORDER BY u.created_at DESC
        `);

        const users = (result.rows as Row[]).map(row => ({
            accountId: row.account_id,
            globalid: row.globalid,
            companyName: row.company_name || 'N/A',
            ownerName: row.first_name ? `${row.first_name} ${row.last_name || ''}`.trim() : 'N/A',
            email: row.email,
            phone: row.phone,
            createdAt: Number(row.created_at),
            subscriptionType: row.subscription_type || 'free',
            invoiceCount: Number(row.invoice_count),
            clientCount: Number(row.client_count),
            productCount: Number(row.product_count),
            dbSizeBytes: Number(row.db_size_bytes),
        }));

        const totalDbSizeBytes = users.reduce((sum, u) => sum + u.dbSizeBytes, 0);
        const totalDbLimit = Math.max(
            PLATFORM_BASE_LIMIT,
            users.reduce((sum, u) => sum + (u.subscriptionType !== 'free' ? PRO_USER_LIMIT : FREE_USER_LIMIT), 0),
        );

        return NextResponse.json(
            { users, cluster: { totalUsers: users.length, totalDbSizeBytes, totalDbLimit } },
            { headers: { 'Cache-Control': 'no-store' } },
        );
    } catch (error) {
        console.error('[admin/bills] error:', error);
        return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
    }
}
