import { query } from '@/lib/db';
import { MailError } from '@/lib/mail';

/**
 * Supabase tables for mail (data/supabase/002_mail.sql; Supabase only, never wakes Azure):
 *   mail_daily_counts  mails each user sent today (India date), at most MAIL_DAILY_LIMIT
 *   mail_optouts       addresses that unsubscribed from marketing mails
 */

/** User, 2026-12-13: at most 100 mails a day per user (Gmail allows ~500 a day in total). */
export const MAIL_DAILY_LIMIT = 100;

function istDay(): string {
    return new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

const NOT_READY = () => new MailError('Mail sending is not ready yet (its table is missing). Try again later.', 503);

/**
 * Counts one mail for this user today; throws 429 when over the limit.
 * shortcut: a failed send still counts, and old day rows are never deleted (one small row per user
 * per day); add a clean-up if the table ever matters.
 */
export async function countUserMail(accountId: string): Promise<void> {
    let sent: number;
    try {
        const result = await query(
            `INSERT INTO mail_daily_counts (account_id, day, sent) VALUES ($1, $2, 1)
             ON CONFLICT (account_id, day) DO UPDATE SET sent = mail_daily_counts.sent + 1
             RETURNING sent`,
            [accountId.toLowerCase(), istDay()],
        );
        sent = Number(result.rows[0]?.sent ?? 0);
    } catch (error) {
        console.error('[mail-limits] count failed:', (error as { code?: string })?.code ?? (error as Error)?.message);
        throw NOT_READY();
    }
    if (sent > MAIL_DAILY_LIMIT) {
        throw new MailError(`You can send up to ${MAIL_DAILY_LIMIT} mails a day. Try again tomorrow.`, 429);
    }
}

/** The addresses in `emails` that unsubscribed from marketing mails (lower case). */
export async function optedOut(emails: string[]): Promise<Set<string>> {
    if (emails.length === 0) return new Set();
    try {
        const result = await query('SELECT email FROM mail_optouts WHERE email = ANY($1::text[])', [emails.map((e) => e.toLowerCase())]);
        return new Set(result.rows.map((r: { email: string }) => r.email));
    } catch (error) {
        console.error('[mail-limits] opt-out check failed:', (error as { code?: string })?.code ?? (error as Error)?.message);
        throw NOT_READY();
    }
}

export async function addOptOut(email: string): Promise<void> {
    try {
        await query('INSERT INTO mail_optouts (email) VALUES ($1) ON CONFLICT (email) DO NOTHING', [email.trim().toLowerCase()]);
    } catch (error) {
        console.error('[mail-limits] opt-out save failed:', (error as { code?: string })?.code ?? (error as Error)?.message);
        throw NOT_READY();
    }
}
