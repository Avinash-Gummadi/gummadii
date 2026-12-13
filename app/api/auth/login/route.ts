import { randomUUID } from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import bcrypt from 'bcryptjs';
import { query } from '@/lib/db';
import { azureQuery, sql } from '@/lib/azure-sql';
import { userTokenResponse, type ProPlan } from '@/lib/auth-util';
import { readLegacyPro } from '@/lib/legacy-pro'; // TEMP(legacy-pro)
import { clientIp, createLoginBrake } from '@/lib/login-brake';
import { newReferralCode } from '@/lib/referral-code';

/**
 * POST /api/auth/login   { email: <email or mobile number>, password }
 *
 * Customer login. Every account has a row in Supabase. Free accounts are checked there, so their
 * login never wakes Azure. An account that moved to Azure (Pro, or a wallet top-up) keeps a
 * "moved" row in Supabase without a password; its password is checked in Azure SQL (one wake).
 * Returns the version 2 login token (also set as the `jwt` cookie).
 */

// 3 failed logins from one IP → 429 for 15 minutes, with no database call.
const brake = createLoginBrake(3);

// Compared when the account doesn't exist, so a wrong email takes as long as a wrong password.
// Same cost (10) as customer password hashes.
let dummyHash: Promise<string> | undefined;
const getDummyHash = () => (dummyHash ??= bcrypt.hash(randomUUID(), 10));

const INVALID = () => NextResponse.json({ error: 'Invalid credentials' }, { status: 401 });

function isEmail(value: string): boolean {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

type SupabaseUserRow = {
    id: string;
    email: string | null;
    phone: string | null;
    password_hash: string | null;
    company_name: string | null;
    first_name?: string | null;
    last_name?: string | null;
    referral_code: string | null;
    wallet_balance: number | string | null;
    moved_to_azure_at?: string | number | null;
    /** Milliseconds since 1970 (BIGINT, comes back as a string). */
    created_at?: string | number | null;
};

/**
 * When the account was created (ms since 1970), or null if unknown. Bills counts the Free limit
 * (5 bills per 30-day period) from this date. Always from Supabase: an account that moved to
 * Azure keeps its original creation date there (Azure's created_at = when it moved).
 */
function accountCreatedAt(row: SupabaseUserRow): number | null {
    const value = Number(row.created_at);
    return Number.isFinite(value) && value > 0 ? value : null;
}

type AzureUserRow = {
    name: string | null;
    email: string | null;
    mobile: string | null;
    password_hash: string;
    referral_code: string;
    wallet_balance_paise: number;
    status: number;
    pro_plan: ProPlan | null;
    /** data/azure/004_pro_from.sql */
    pro_from: Date | null;
    pro_until: Date | null;
};

const toUnixSeconds = (date: Date | null) => (date ? Math.floor(date.getTime() / 1000) : null);

export async function POST(req: NextRequest) {
    let body: { email?: unknown; password?: unknown };
    try {
        body = await req.json();
    } catch {
        return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
    }

    const identifier = typeof body.email === 'string' ? body.email.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';

    // Reject bad input before touching any database.
    if (!identifier || !password || identifier.length > 254 || password.length > 200) {
        return NextResponse.json({ error: 'Email/Mobile and password are required' }, { status: 400 });
    }

    const ip = clientIp(req);
    if (brake.isBlocked(ip)) {
        return NextResponse.json({ error: 'Too many failed attempts. Try again in 15 minutes.' }, { status: 429 });
    }

    try {
        // 1. Supabase: every account has a row here (moved accounts keep one without a password).
        let row: SupabaseUserRow | undefined;
        if (isEmail(identifier)) {
            // Case-insensitive: older accounts may have been saved with capitals.
            // If two old rows differ only by case, the exact match wins.
            const result = await query(
                'SELECT * FROM users WHERE lower(email) = $1 ORDER BY (email = $2) DESC LIMIT 1',
                [identifier.toLowerCase(), identifier],
            );
            row = result.rows[0];
        } else {
            const result = await query('SELECT * FROM users WHERE phone = $1 LIMIT 1', [identifier]);
            row = result.rows[0];
        }

        if (!row) {
            await bcrypt.compare(password, await getDummyHash());
            brake.recordFailure(ip);
            return INVALID();
        }

        // 2a. Moved to Azure: the password and plan live there.
        if (row.moved_to_azure_at != null) {
            const result = await azureQuery<AzureUserRow>(
                `SELECT TOP (1) name, email, mobile, password_hash, referral_code,
                        wallet_balance_paise, status, pro_plan, pro_from, pro_until
                 FROM dbo.users
                 WHERE account_id = @accountId`,
                { accountId: { type: sql.UniqueIdentifier, value: row.id } },
            );
            const azureUser = result.recordset[0];
            if (!azureUser) {
                // Supabase says moved but Azure has no row: the move didn't finish. Needs a fix by hand.
                console.error('[auth/login] moved account missing in Azure:', row.id);
                return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
            }

            const passwordOk = await bcrypt.compare(password, azureUser.password_hash);
            if (!passwordOk || azureUser.status === 3) {
                brake.recordFailure(ip);
                return INVALID();
            }
            if (azureUser.status !== 1) {
                return NextResponse.json({ error: 'This account is blocked.' }, { status: 403 });
            }

            brake.clear(ip);
            return userTokenResponse(
                {
                    message: 'Login successful',
                    user: {
                        id: row.id,
                        email: azureUser.email,
                        phone: azureUser.mobile,
                        companyName: row.company_name ?? null,
                        firstName: azureUser.name,
                        lastName: null,
                        walletBalance: azureUser.wallet_balance_paise / 100,
                        referralCode: azureUser.referral_code,
                        createdAt: accountCreatedAt(row),
                    },
                },
                {
                    userId: row.id,
                    home: 'azure',
                    proPlan: azureUser.pro_plan,
                    proFrom: toUnixSeconds(azureUser.pro_from),
                    proUntil: toUnixSeconds(azureUser.pro_until),
                    email: azureUser.email || null,
                },
            );
        }

        // 2b. Account still in Supabase: Free, or Pro from the old system (TEMP(legacy-pro), below).
        const passwordOk = row.password_hash ? await bcrypt.compare(password, row.password_hash) : false;
        if (!passwordOk) {
            brake.recordFailure(ip);
            return INVALID();
        }
        brake.clear(ip);

        // Older accounts may not have a referral code yet.
        let referralCode = row.referral_code;
        if (!referralCode) {
            referralCode = newReferralCode();
            await query('UPDATE users SET referral_code = $1 WHERE id = $2', [referralCode, row.id]);
        }

        // TEMP(legacy-pro): Pro given under the old system (Supabase `subscriptions`), until the admin
        // moves the account to Azure; an ended one still says "was Pro" (lib/legacy-pro.ts). Supabase
        // only. If this check fails, the login fails (500) rather than issuing a Free token, because
        // that token would stay Free until the next login.
        const legacyPro = await readLegacyPro(row.id);

        return userTokenResponse(
            {
                message: 'Login successful',
                user: {
                    id: row.id,
                    email: row.email,
                    phone: row.phone,
                    companyName: row.company_name,
                    firstName: row.first_name ?? null,
                    lastName: row.last_name ?? null,
                    walletBalance: Number(row.wallet_balance || 0),
                    referralCode,
                    createdAt: accountCreatedAt(row),
                },
            },
            {
                userId: row.id,
                home: 'supabase',
                proPlan: legacyPro?.proPlan ?? null,
                proFrom: null,
                proUntil: legacyPro?.proUntil ?? null,
                email: row.email || null,
            },
        );
    } catch (error) {
        console.error('[auth/login] error:', error);
        return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
    }
}
