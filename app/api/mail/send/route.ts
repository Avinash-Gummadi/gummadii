import { NextRequest, NextResponse } from 'next/server';
import { getUserClaims, isProActive, withLoginTokenRenewal } from '@/lib/auth-util';
import { MailError, cleanEmailAddress, pdfFromBase64, sendMail, type OutgoingMail } from '@/lib/mail';
import { billMail, reminderMail, reportMail } from '@/lib/mail-templates';
import { countUserMail } from '@/lib/mail-limits';
import { isPayUrl } from '@/lib/pay-links';

/**
 * POST /api/mail/send — mails a Pro user sends from Bills (user, 2026-12-13). Active Pro only;
 * at most 100 a day per user (lib/mail-limits.ts, Supabase; never wakes Azure).
 *
 * Body, one of:
 *   { kind: 'bill', to, shopName, customerName, title, date, total, balance?, dueDate?, message?, payUrl?, pdf, pdfName }
 *       a bill to the user's customer, PDF attached
 *   { kind: 'reminder', to, shopName, customerName, total, bills: [{ title, date, dueDate, balance, payUrl? }] }
 *       one payment reminder per customer
 * payUrl (2026-12-19): the bill's Razorpay pay link, shown as a "Pay now" button. Only our own
 * pay links (bills.gummadii.com/pay/<code>) are accepted, so a mail can't carry any other link.
 *   { kind: 'report', reportName, periodLabel, businessName, pdf, pdfName }
 *       a scheduled report, always to the user's own login email
 * Mails to customers go To the customer with the user in CC and Reply-To (the user's login email,
 * from the token). Answer: { sentTo } or { error }.
 *
 * The customer's address comes from the user's device, so the server can't check it is their
 * customer: the daily limit, the fixed wording and the user in CC are the guards.
 */

export const dynamic = 'force-dynamic';

const bad = (error: string) => NextResponse.json({ error }, { status: 400 });

/** Plain text of at most `max` characters, without control characters (new lines kept if `lines`). */
function text(value: unknown, max: number, lines = false): string | null {
    if (typeof value !== 'string') return null;
    const cleaned = value.replace(lines ? /[^\S\n]+/g : /\s+/g, ' ').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '').trim();
    return cleaned && cleaned.length <= max ? cleaned : null;
}

export const POST = withLoginTokenRenewal(send);

async function send(req: NextRequest) {
    const { claims } = getUserClaims(req);
    if (!claims) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    if (!isProActive(claims)) return NextResponse.json({ error: 'Sending mails is a Pro feature' }, { status: 403 });

    const body: unknown = await req.json().catch(() => null);
    if (!body || typeof body !== 'object') return bad('Invalid request');
    const b = body as Record<string, unknown>;

    let mail: OutgoingMail;
    if (b.kind === 'report') {
        if (!claims.email) return bad('Your account has no email address, so reports can\'t be mailed to you');
        const reportName = text(b.reportName, 80);
        const periodLabel = text(b.periodLabel, 80);
        const businessName = text(b.businessName, 120);
        const pdf = pdfFromBase64(b.pdf, b.pdfName);
        if (!reportName || !periodLabel || !businessName) return bad('Report details are missing');
        if (!pdf) return bad('The report PDF is missing or too large');
        mail = { to: claims.email, ...reportMail({ reportName, periodLabel, businessName }), attachments: [pdf] };
    } else if (b.kind === 'bill' || b.kind === 'reminder') {
        const to = cleanEmailAddress(b.to);
        const shopName = text(b.shopName, 120);
        const customerName = text(b.customerName, 120);
        if (!to) return bad('The customer\'s email address is not valid');
        if (!shopName || !customerName) return bad('Business or customer name is missing');
        const toCustomer = { to, cc: claims.email, replyTo: claims.email, senderName: shopName };

        if (b.kind === 'bill') {
            const title = text(b.title, 80);
            const date = text(b.date, 40);
            const total = text(b.total, 40);
            const pdf = pdfFromBase64(b.pdf, b.pdfName);
            if (!title || !date || !total) return bad('Bill details are missing');
            if (!pdf) return bad('The bill PDF is missing or too large');
            const balance = b.balance == null ? null : text(b.balance, 40);
            const dueDate = b.dueDate == null ? null : text(b.dueDate, 40);
            const message = b.message == null || b.message === '' ? null : text(b.message, 1000, true);
            if (b.payUrl != null && !isPayUrl(b.payUrl)) return bad('Invalid pay link');
            const payUrl = b.payUrl == null ? null : (b.payUrl as string);
            mail = { ...toCustomer, ...billMail({ shopName, customerName, title, date, total, balance, dueDate, message, payUrl }), attachments: [pdf] };
        } else {
            const total = text(b.total, 40);
            const rows = Array.isArray(b.bills) ? b.bills.slice(0, 51) : [];
            if (!total || rows.length === 0 || rows.length > 50) return bad('Reminder needs 1 to 50 bills');
            const bills = rows.map((r) => {
                const row = (r ?? {}) as Record<string, unknown>;
                const payUrl = row.payUrl == null ? null : isPayUrl(row.payUrl) ? row.payUrl : false;
                return { title: text(row.title, 80), date: text(row.date, 40), dueDate: text(row.dueDate, 40), balance: text(row.balance, 40), payUrl };
            });
            if (bills.some((r) => !r.title || !r.date || !r.dueDate || !r.balance)) return bad('Reminder bill details are missing');
            if (bills.some((r) => r.payUrl === false)) return bad('Invalid pay link');
            mail = { ...toCustomer, ...reminderMail({ shopName, customerName, total, bills: bills as { title: string; date: string; dueDate: string; balance: string; payUrl: string | null }[] }) };
        }
    } else {
        return bad('Unknown mail kind');
    }

    try {
        await countUserMail(claims.userId);
        await sendMail(mail);
        return NextResponse.json({ sentTo: mail.to }, { headers: { 'Cache-Control': 'no-store' } });
    } catch (error) {
        if (error instanceof MailError) return NextResponse.json({ error: error.message }, { status: error.status });
        console.error('[mail/send] error:', (error as Error)?.message);
        return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
    }
}
