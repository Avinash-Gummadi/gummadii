import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { azureQuery, sql, type SqlParams } from '@/lib/azure-sql';
import { getAuthUser, withLoginTokenRenewal } from '@/lib/auth-util';
import { normalizeMobile } from '@/lib/mobile';

/**
 * PATCH /api/auth/profile   { name?, phone?, companyName? }
 *
 * Saves the user's name, mobile number and company (owner, 2026-12-10). One name, no first/last:
 * - Free accounts live in Supabase: saved there (the name in first_name, last_name emptied).
 *   Azure is never touched.
 * - An account that moved to Azure (Pro) is read from Azure at login, so its name and mobile are
 *   saved in Azure. Its mobile is also kept in Supabase,
 *   because login finds every account by email or mobile there first. The company stays in
 *   Supabase, where login reads it for both kinds of account.
 * The answer has the whole profile, as login gives it, including the referral code and wallet.
 */

type SupabaseUserRow = {
    id: string;
    email: string | null;
    phone: string | null;
    company_name: string | null;
    first_name: string | null;
    last_name: string | null;
    referral_code: string | null;
    wallet_balance: number | string | null;
    moved_to_azure_at: string | number | null;
};

type AzureProfileRow = {
    name: string | null;
    email: string | null;
    mobile: string | null;
    referral_code: string;
    wallet_balance_paise: number;
};

const SUPABASE_COLUMNS = 'id, email, phone, company_name, first_name, last_name, referral_code, wallet_balance, moved_to_azure_at';
const AZURE_COLUMNS = 'name, email, mobile, referral_code, wallet_balance_paise';

const bad = (error: string) => NextResponse.json({ error }, { status: 400 });
const DUPLICATE_PHONE = () => NextResponse.json({ error: 'Another account already uses this mobile number' }, { status: 409 });

/** A sent text field: trimmed, or undefined when not sent. Anything that isn't text counts as not sent. */
function textField(value: unknown): string | undefined {
    return typeof value === 'string' ? value.trim() : undefined;
}

async function handlePATCH(req: NextRequest) {
    const { user } = getAuthUser(req);
    if (!user) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    let body: Record<string, unknown>;
    try {
        body = await req.json();
    } catch {
        return bad('Invalid request');
    }
    if (!body || typeof body !== 'object') return bad('Invalid request');
    // Bills before 2026-12-10 sends first and last name: joined into the one name.
    const oldNames = [textField(body.firstName), textField(body.lastName)];
    const name = textField(body.name) ?? (oldNames.some((n) => n !== undefined) ? oldNames.filter(Boolean).join(' ') : undefined);
    const companyName = textField(body.companyName);
    // An empty mobile is stored as no mobile: two accounts with "" would clash on the unique index.
    const phoneText = textField(body.phone);
    const phone = phoneText === undefined ? undefined : phoneText || null;

    if (name === undefined && phone === undefined && companyName === undefined) {
        return bad('No fields to update');
    }
    // Azure keeps a name of up to 100 characters; the same limit for everyone, so a name always fits there.
    if (name && name.length > 100) return bad('Name is too long');
    if (phone && phone.length > 15) return bad('Enter a valid mobile number');

    try {
        const found = await query(`SELECT ${SUPABASE_COLUMNS} FROM users WHERE id = $1`, [user.userId]);
        const row = found.rows[0] as SupabaseUserRow | undefined;
        if (!row) {
            return NextResponse.json({ error: 'User not found' }, { status: 404 });
        }
        // Email or mobile is what login finds the account by: one of them must stay.
        if (phone === null && !row.email) return bad('Keep a mobile number: it is how you log in');

        const phoneChanges = phone !== undefined && phone !== row.phone;
        if (phoneChanges && phone) {
            // A new mobile must be a 10-digit one (owner, 2026-12-10); one already saved in another
            // format is left alone, since login finds the account by it as stored.
            if (!normalizeMobile(phone)) return bad('Enter a 10-digit mobile number');
            const taken = await query('SELECT 1 FROM users WHERE phone = $1 AND id <> $2 LIMIT 1', [phone, row.id]);
            if (taken.rows.length > 0) return DUPLICATE_PHONE();
        }

        if (row.moved_to_azure_at == null) return await saveFree(row, { name, phone, companyName });
        return await saveMoved(row, { name, phone: phoneChanges ? phone : undefined, companyName });
    } catch (error) {
        // Unique index: someone took the mobile number between the check and the save.
        if (isDuplicateKey(error)) return DUPLICATE_PHONE();
        console.error('UpdateProfile Error:', error);
        return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
    }
}

/** Free account: everything in Supabase. */
async function saveFree(
    row: SupabaseUserRow,
    fields: { name?: string; phone?: string | null; companyName?: string },
) {
    const columns = {
        first_name: fields.name,
        last_name: fields.name === undefined ? undefined : null,
        phone: fields.phone,
        company_name: fields.companyName,
    };
    const sent = Object.entries(columns).filter(([, value]) => value !== undefined);
    const sets = sent.map(([column], i) => `${column} = $${i + 1}`);
    const result = await query(
        `UPDATE users SET ${sets.join(', ')} WHERE id = $${sent.length + 1} RETURNING ${SUPABASE_COLUMNS}`,
        [...sent.map(([, value]) => value), row.id],
    );
    const saved = result.rows[0] as SupabaseUserRow;
    return NextResponse.json({
        message: 'Profile updated successfully',
        user: {
            id: saved.id,
            email: saved.email,
            phone: saved.phone,
            companyName: saved.company_name,
            firstName: saved.first_name,
            lastName: saved.last_name,
            walletBalance: Number(saved.wallet_balance || 0),
            referralCode: saved.referral_code,
        },
    });
}

/**
 * Moved (Pro) account: name and mobile in Azure, then the mobile and company in Supabase. If the
 * Supabase step fails, Azure already has the new mobile; login still works with the old one, and
 * saving again finishes the change.
 */
async function saveMoved(
    row: SupabaseUserRow,
    fields: { name?: string; phone?: string | null; companyName?: string },
) {
    const params: SqlParams = { accountId: { type: sql.UniqueIdentifier, value: row.id } };
    const sets: string[] = [];
    if (fields.name !== undefined) {
        sets.push('name = @name');
        params.name = { type: sql.NVarChar(100), value: fields.name || null };
    }
    if (fields.phone !== undefined) {
        sets.push('mobile = @mobile');
        params.mobile = { type: sql.VarChar(15), value: fields.phone };
    }
    const result = await azureQuery<AzureProfileRow>(
        sets.length
            ? `UPDATE dbo.users SET ${sets.join(', ')} OUTPUT ${AZURE_COLUMNS.split(', ').map((c) => `INSERTED.${c}`).join(', ')} WHERE account_id = @accountId`
            : `SELECT ${AZURE_COLUMNS} FROM dbo.users WHERE account_id = @accountId`,
        params,
    );
    const azureUser = result.recordset[0];
    if (!azureUser) {
        // Supabase says moved but Azure has no row: the move didn't finish. Needs a fix by hand (as in login).
        console.error('[auth/profile] moved account missing in Azure:', row.id);
        return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
    }

    let companyName = row.company_name;
    const supabase = { phone: fields.phone, company_name: fields.companyName };
    const sent = Object.entries(supabase).filter(([, value]) => value !== undefined);
    if (sent.length > 0) {
        const updated = await query(
            `UPDATE users SET ${sent.map(([column], i) => `${column} = $${i + 1}`).join(', ')} WHERE id = $${sent.length + 1} RETURNING company_name`,
            [...sent.map(([, value]) => value), row.id],
        );
        companyName = (updated.rows[0] as { company_name: string | null }).company_name;
    }

    return NextResponse.json({
        message: 'Profile updated successfully',
        user: {
            id: row.id,
            email: azureUser.email,
            phone: azureUser.mobile,
            companyName,
            firstName: azureUser.name,
            lastName: null,
            walletBalance: azureUser.wallet_balance_paise / 100,
            referralCode: azureUser.referral_code,
        },
    });
}

/** Postgres 23505, or SQL Server 2601/2627: a unique index refused the value. */
function isDuplicateKey(error: unknown): boolean {
    const e = error as { code?: unknown; number?: unknown } | null;
    return e?.code === '23505' || e?.number === 2601 || e?.number === 2627;
}

// One login-token rule for every API: a token older than 24 hours is renewed on the answer.
export const PATCH = withLoginTokenRenewal(handlePATCH);
