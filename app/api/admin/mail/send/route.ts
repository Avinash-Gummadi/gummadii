import { NextRequest, NextResponse } from 'next/server';
import { ADMIN_COOKIE, getAdminSession } from '@/lib/auth-util';
import { isAdminCallAllowed } from '@/lib/admin-origins';
import { MailError, cleanEmailAddress, sendMail, unsubscribeUrl } from '@/lib/mail';
import { adminMail } from '@/lib/mail-templates';
import { optedOut } from '@/lib/mail-limits';

/**
 * POST /api/admin/mail/send — an admin's mail (Bills /admin "Send mail"), at most 10 addresses per
 * call so each request ends quickly; the page sends a long list in rounds and shows progress.
 * Body: { kind: 'info' | 'marketing', subject, message, to: [address, …] }
 * Each address gets its own mail. Marketing: addresses that unsubscribed are skipped and every mail
 * carries an unsubscribe link. Answer: { results: [{ email, status: 'sent' | 'failed' | 'unsubscribed', error? }] }.
 */

export const dynamic = 'force-dynamic';

const MAX_PER_CALL = 10;

export async function POST(req: NextRequest) {
    if (!isAdminCallAllowed(req)) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    if (!getAdminSession(req.cookies.get(ADMIN_COOKIE)?.value)) return NextResponse.json({ error: 'Not logged in' }, { status: 401 });

    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
    const kind = body.kind === 'marketing' ? 'marketing' : body.kind === 'info' ? 'info' : null;
    const subject = typeof body.subject === 'string' ? body.subject.replace(/\s+/g, ' ').trim() : '';
    const message = typeof body.message === 'string' ? body.message.replace(/\r\n?/g, '\n').trim() : '';
    const to = Array.isArray(body.to) ? body.to.map(cleanEmailAddress).filter((e): e is string => !!e) : [];
    if (!kind) return NextResponse.json({ error: 'Choose Information or Marketing' }, { status: 400 });
    if (!subject || subject.length > 150) return NextResponse.json({ error: 'Write a subject (up to 150 characters)' }, { status: 400 });
    if (!message || message.length > 10_000) return NextResponse.json({ error: 'Write a message (up to 10,000 characters)' }, { status: 400 });
    if (to.length === 0 || to.length > MAX_PER_CALL) return NextResponse.json({ error: `Send to 1–${MAX_PER_CALL} addresses per call` }, { status: 400 });

    try {
        const skip = kind === 'marketing' ? await optedOut(to) : new Set<string>();
        const results: { email: string; status: 'sent' | 'failed' | 'unsubscribed'; error?: string }[] = [];
        let loginRefused: string | null = null;
        for (const email of to) {
            if (skip.has(email.toLowerCase())) {
                results.push({ email, status: 'unsubscribed' });
                continue;
            }
            // Gmail refused the login: the rest would fail the same way, so they aren't tried.
            if (loginRefused) {
                results.push({ email, status: 'failed', error: loginRefused });
                continue;
            }
            try {
                const link = kind === 'marketing' ? unsubscribeUrl(req.nextUrl.origin, email) : undefined;
                await sendMail({ to: email, ...adminMail({ subject, message, unsubscribeUrl: link }), unsubscribeUrl: link });
                results.push({ email, status: 'sent' });
            } catch (error) {
                const text = error instanceof MailError ? error.message : 'Not sent';
                results.push({ email, status: 'failed', error: text });
                if (error instanceof MailError && error.status === 502 && /login/.test(text)) loginRefused = text;
            }
        }
        return NextResponse.json({ results }, { headers: { 'Cache-Control': 'no-store' } });
    } catch (error) {
        if (error instanceof MailError) return NextResponse.json({ error: error.message }, { status: error.status });
        console.error('[admin/mail/send] error:', (error as Error)?.message);
        return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
    }
}
