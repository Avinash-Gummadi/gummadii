import { NextRequest, NextResponse } from 'next/server';
import bcrypt from 'bcryptjs';
import { azureQuery, sql } from '@/lib/azure-sql';
import { setAdminCookie } from '@/lib/auth-util';
import { isAdminCallAllowed } from '@/lib/admin-origins';
import { clientIp, createLoginBrake } from '@/lib/login-brake';

/**
 * The common admin login for all Gummadii apps: gummadii /admin/login and each app's own admin
 * page (e.g. Bills /admin, allowed in lib/admin-origins.ts). Checks Azure SQL dbo.admins
 * (bcrypt), then sets the `admin_token` cookie on gummadii. One database call per login; after
 * that, admin pages and APIs only check the cookie.
 */

// bcrypt hash of random bytes nobody knows. Compared when the email doesn't exist,
// so a wrong email takes as long as a wrong password (no probing for admin emails).
const DUMMY_HASH = '$2b$12$ZciN9wL.ksOj82SaK0pxC.r1QL024HDa0hu57sZXRHqw/cV4iHCfq';

const INVALID = () => NextResponse.json({ error: 'Invalid credentials' }, { status: 401 });

type AdminRow = { id: number; name: string; email: string; password_hash: string; status: number };

// 3 failed logins from one IP → 429 for 15 minutes, with no database call (see lib/login-brake).
const brake = createLoginBrake(3);

export async function POST(req: NextRequest) {
    // Only gummadii's own login page and the allowed apps' admin pages (no database call).
    if (!isAdminCallAllowed(req)) {
        return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    let body: { email?: unknown; password?: unknown };
    try {
        body = await req.json();
    } catch {
        return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
    }

    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const password = typeof body.password === 'string' ? body.password : '';

    // Reject bad input before touching the database (no wake-up for junk requests).
    if (!email || !password || email.length > 254 || password.length > 200) {
        return NextResponse.json({ error: 'Email and password are required' }, { status: 400 });
    }

    const ip = clientIp(req);
    if (brake.isBlocked(ip)) {
        return NextResponse.json({ error: 'Too many failed attempts. Try again in 15 minutes.' }, { status: 429 });
    }

    try {
        const result = await azureQuery<AdminRow>(
            `SELECT TOP (1) id, name, email, password_hash, status
             FROM dbo.admins
             WHERE email = @email`,
            { email: { type: sql.VarChar(254), value: email } },
        );
        const admin = result.recordset[0];

        if (!admin) {
            await bcrypt.compare(password, DUMMY_HASH);
            brake.recordFailure(ip);
            return INVALID();
        }

        const passwordOk = await bcrypt.compare(password, admin.password_hash);
        if (!passwordOk || admin.status !== 1) {
            brake.recordFailure(ip);
            return INVALID();
        }

        brake.clear(ip);
        const response = NextResponse.json({ admin: { id: admin.id, name: admin.name, email: admin.email } });
        setAdminCookie(response, admin);
        return response;
    } catch (error) {
        console.error('[admin/login] error:', error);
        return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
    }
}
