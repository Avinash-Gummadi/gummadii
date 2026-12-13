import { gunzipSync } from 'node:zlib';
import { query } from '@/lib/db';
import { cleanEmailAddress } from '@/lib/mail';
import { readProData } from '@/lib/pro-data-store';

/**
 * Who an admin's mail goes to (Bills /admin "Send mail", user 2026-12-13): addresses typed in, all
 * users, chosen users, all customers, chosen users' customers. Never wakes Azure SQL:
 *   users      Supabase `users` (moved accounts keep their email there)
 *   customers  Supabase `clients` (the old cloud saving) + each moved account's Pro backup in Blob
 *              (`records` file, table `clients`); Free users' customers exist only on their phones
 * The admin was told (2026-12-13) that mailing users' customers for Gummadii's own purposes is a
 * data-protection risk; the user chose to keep these options.
 */

export type RecipientRequest = {
    manual: string[];
    allUsers: boolean;
    allCustomers: boolean;
    users: string[];
    customersOf: string[];
};

export type Recipient = { email: string; label: string };

const ACCOUNT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function accountIds(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    return [...new Set(value.filter((v): v is string => typeof v === 'string').map((v) => v.trim().toLowerCase()).filter((v) => ACCOUNT_ID.test(v)))].slice(0, 200);
}

/** The customers' addresses in one moved account's Pro backup (empty if it has none). */
async function backupCustomerEmails(accountId: string): Promise<string[]> {
    const file = await readProData(accountId, 'records');
    if (!file) return [];
    const data = JSON.parse(gunzipSync(file.body).toString('utf8')) as { tables?: { clients?: { email?: unknown }[] } };
    return (data.tables?.clients ?? []).map((c) => (typeof c.email === 'string' ? c.email : '')).filter(Boolean);
}

export async function resolveRecipients(r: RecipientRequest): Promise<{ recipients: Recipient[]; invalid: string[]; unreadBackups: number }> {
    const found = new Map<string, Recipient>();
    const add = (raw: string, label: string) => {
        const email = cleanEmailAddress(raw);
        if (email && !found.has(email.toLowerCase())) found.set(email.toLowerCase(), { email, label });
    };

    const invalid: string[] = [];
    for (const raw of r.manual) {
        if (cleanEmailAddress(raw)) add(raw, 'Typed in');
        else invalid.push(raw.slice(0, 100));
    }

    if (r.allUsers || r.users.length) {
        const result = await query(
            `SELECT email, COALESCE(NULLIF(company_name, ''), NULLIF(first_name, ''), email) AS name
             FROM users WHERE email IS NOT NULL AND email <> ''${r.allUsers ? '' : ' AND id = ANY($1::uuid[])'}`,
            r.allUsers ? [] : [r.users],
        );
        for (const row of result.rows as { email: string; name: string }[]) add(row.email, `User: ${row.name}`);
    }

    let unreadBackups = 0;
    if (r.allCustomers || r.customersOf.length) {
        const scope = r.allCustomers ? '' : ' AND u.id = ANY($1::uuid[])';
        const params = r.allCustomers ? [] : [r.customersOf];
        const old = await query(
            `SELECT c.email, COALESCE(NULLIF(u.company_name, ''), u.email, 'a user') AS owner
             FROM clients c JOIN users u ON u.id = c.user_id
             WHERE c.email IS NOT NULL AND c.email <> ''${scope}`,
            params,
        );
        for (const row of old.rows as { email: string; owner: string }[]) add(row.email, `Customer of ${row.owner}`);

        const moved = await query(
            `SELECT u.id, COALESCE(NULLIF(u.company_name, ''), u.email, 'a user') AS owner
             FROM users u WHERE u.moved_to_azure_at IS NOT NULL${scope}`,
            params,
        );
        // shortcut: one Blob read per moved account, five at a time; fine for hundreds of accounts.
        const accounts = moved.rows as { id: string; owner: string }[];
        for (let i = 0; i < accounts.length; i += 5) {
            await Promise.all(accounts.slice(i, i + 5).map(async (a) => {
                try {
                    for (const email of await backupCustomerEmails(a.id)) add(email, `Customer of ${a.owner}`);
                } catch (error) {
                    unreadBackups++;
                    console.error('[admin-mail] backup not read:', a.id, (error as Error)?.message);
                }
            }));
        }
    }

    return { recipients: [...found.values()], invalid, unreadBackups };
}
