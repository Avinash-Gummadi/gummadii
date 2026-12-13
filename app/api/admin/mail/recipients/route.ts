import { NextRequest, NextResponse } from 'next/server';
import { ADMIN_COOKIE, getAdminSession } from '@/lib/auth-util';
import { isAdminCallAllowed } from '@/lib/admin-origins';
import { accountIds, resolveRecipients } from '@/lib/admin-mail-recipients';

/**
 * POST /api/admin/mail/recipients — the list an admin's mail would go to (lib/admin-mail-recipients.ts).
 * Body: { manual: 'addresses, any separator', allUsers, allCustomers, users: [accountId], customersOf: [accountId] }
 * Answer: { recipients: [{ email, label }], invalid: [typed text that isn't an address], unreadBackups }.
 * Supabase and Blob only; never wakes Azure SQL. Sends nothing.
 */

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
    if (!isAdminCallAllowed(req)) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    if (!getAdminSession(req.cookies.get(ADMIN_COOKIE)?.value)) return NextResponse.json({ error: 'Not logged in' }, { status: 401 });

    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
    const manualText = typeof body.manual === 'string' ? body.manual.slice(0, 50_000) : '';

    try {
        const result = await resolveRecipients({
            manual: manualText.split(/[\s,;]+/).filter(Boolean).slice(0, 1000),
            allUsers: body.allUsers === true,
            allCustomers: body.allCustomers === true,
            users: accountIds(body.users),
            customersOf: accountIds(body.customersOf),
        });
        return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } });
    } catch (error) {
        console.error('[admin/mail/recipients] error:', (error as Error)?.message);
        return NextResponse.json({ error: 'Could not read the recipients. Try again.' }, { status: 500 });
    }
}
