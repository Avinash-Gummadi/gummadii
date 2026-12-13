import { NextRequest, NextResponse } from 'next/server';
import { cleanEmailAddress, isUnsubscribeSignature, MailError } from '@/lib/mail';
import { addOptOut } from '@/lib/mail-limits';

/**
 * /api/mail/unsubscribe?e=<address>&s=<signature> — the link in marketing mails (lib/mail.ts).
 * GET shows a page with a button (mail scanners open links, so a GET never unsubscribes); POST
 * unsubscribes. Mail apps' one-click "Unsubscribe" POSTs here too (RFC 8058). Supabase only.
 */

export const dynamic = 'force-dynamic';

function page(title: string, body: string, status = 200): NextResponse {
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`
        + `<title>${title}</title></head><body style="margin:0;padding:40px 16px;background:#f1f5f9;font-family:Arial,Helvetica,sans-serif">`
        + `<main style="max-width:440px;margin:0 auto;background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:28px;color:#334155">`
        + `<h1 style="margin:0 0 12px;font-size:20px;color:#0f172a">${title}</h1>${body}</main></body></html>`;
    return new NextResponse(html, { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
}

function read(req: NextRequest): string | null {
    const email = cleanEmailAddress(req.nextUrl.searchParams.get('e'));
    const signature = req.nextUrl.searchParams.get('s') ?? '';
    return email && isUnsubscribeSignature(email, signature) ? email.toLowerCase() : null;
}

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export async function GET(req: NextRequest) {
    const email = read(req);
    if (!email) return page('Link not valid', '<p>This unsubscribe link is not valid.</p>', 400);
    return page('Unsubscribe', `<p>Stop Gummadii's offers and news to <b>${escapeHtml(email)}</b>?</p>`
        + `<form method="post"><button type="submit" style="margin-top:8px;padding:10px 18px;border:0;border-radius:8px;background:#0f172a;color:#fff;font-size:15px;cursor:pointer">Unsubscribe</button></form>`);
}

export async function POST(req: NextRequest) {
    const email = read(req);
    if (!email) return page('Link not valid', '<p>This unsubscribe link is not valid.</p>', 400);
    try {
        await addOptOut(email);
    } catch (error) {
        const status = error instanceof MailError ? error.status : 500;
        return page('Please try again', '<p>We could not save this just now. Please try again in a while.</p>', status);
    }
    return page('Unsubscribed', `<p><b>${escapeHtml(email)}</b> won't get Gummadii's offers and news any more.</p>`);
}
