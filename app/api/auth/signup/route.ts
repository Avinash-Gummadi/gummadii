import { randomInt } from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import bcrypt from 'bcryptjs';
import { query } from '@/lib/db';
import { userTokenResponse } from '@/lib/auth-util';
import { newReferralCode } from '@/lib/referral-code';
import { normalizeMobile } from '@/lib/mobile';

/**
 * POST /api/auth/signup   { email?, phone?, password, companyName?, ref? }
 *
 * Creates a Free account in Supabase and returns the version 2 login token. Never touches Azure:
 * moved accounts keep their row (email, phone) in Supabase, so duplicates are found here.
 */

function isEmail(value: string): boolean {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

const DUPLICATE = () =>
    NextResponse.json({ error: 'An account with this email or mobile number already exists' }, { status: 400 });

export async function POST(req: NextRequest) {
    let body: Record<string, unknown>;
    try {
        body = await req.json();
    } catch {
        return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
    }

    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const phone = typeof body.phone === 'string' ? body.phone.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    const companyName = typeof body.companyName === 'string' ? body.companyName.trim().slice(0, 255) || null : null;
    const ref = typeof body.ref === 'string' ? body.ref.trim().slice(0, 50) : '';

    // Reject bad input before touching the database.
    if (!password) {
        return NextResponse.json({ error: 'Password is required' }, { status: 400 });
    }
    if (password.length > 200) {
        return NextResponse.json({ error: 'Password is too long' }, { status: 400 });
    }
    if (!email && !phone) {
        return NextResponse.json({ error: 'Email or Mobile number is required' }, { status: 400 });
    }
    if (email && (email.length > 254 || !isEmail(email))) {
        return NextResponse.json({ error: 'Enter a valid email address' }, { status: 400 });
    }
    if (phone && !normalizeMobile(phone)) {
        return NextResponse.json({ error: 'Enter a 10-digit mobile number' }, { status: 400 });
    }

    try {
        // Duplicates (moved accounts included: their row stays in Supabase).
        if (email) {
            const existing = await query('SELECT 1 FROM users WHERE lower(email) = $1 LIMIT 1', [email]);
            if (existing.rows.length > 0) return DUPLICATE();
        }
        if (phone) {
            const existing = await query('SELECT 1 FROM users WHERE phone = $1 LIMIT 1', [phone]);
            if (existing.rows.length > 0) return DUPLICATE();
        }

        const passwordHash = await bcrypt.hash(password, 10);

        let referredBy: string | null = null;
        if (ref) {
            const refUser = await query('SELECT id FROM users WHERE referral_code = $1 LIMIT 1', [ref]);
            referredBy = refUser.rows[0]?.id ?? null;
        }

        const referralCode = newReferralCode();
        const globalid = String(randomInt(100_000_000, 1_000_000_000)); // 9 digits

        let userId: string;
        let createdAt: number | null;
        try {
            const result = await query(
                `INSERT INTO users (globalid, email, phone, password_hash, company_name, referral_code, referred_by)
                 VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id, created_at`,
                [globalid, email || null, phone || null, passwordHash, companyName, referralCode, referredBy],
            );
            userId = result.rows[0].id;
            // BIGINT milliseconds (comes back as a string). Bills counts the Free limit from it.
            const created = Number(result.rows[0].created_at);
            createdAt = Number.isFinite(created) && created > 0 ? created : Date.now();
        } catch (error) {
            // Two sign-ups with the same email/mobile at the same moment: the unique index catches it.
            const pgError = error as { code?: string; constraint?: string };
            if (pgError.code === '23505' && /email|phone/.test(pgError.constraint ?? '')) return DUPLICATE();
            throw error;
        }

        return userTokenResponse(
            {
                message: 'User created successfully',
                user: {
                    id: userId,
                    globalid,
                    email: email || null,
                    phone: phone || null,
                    companyName,
                    firstName: null,
                    lastName: null,
                    referralCode,
                    walletBalance: 0,
                    createdAt,
                },
            },
            { userId, home: 'supabase', proPlan: null, proFrom: null, proUntil: null, email: email || null },
        );
    } catch (error) {
        console.error('[auth/signup] error:', error);
        return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
    }
}
