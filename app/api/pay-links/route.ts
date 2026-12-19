import { NextRequest, NextResponse } from 'next/server';
import { withLoginTokenRenewal } from '@/lib/auth-util';
import { cleanEmailAddress } from '@/lib/mail';
import { cleanPayBill, isPayCode, removePayLink, savePayLink } from '@/lib/pay-links';
import { payError } from '@/lib/pay-route';
import { noStore, proClaims } from '@/lib/pro-route';

/**
 * A Pro user's pay links (Razorpay connected; lib/pay-links.ts).
 * PUT  { code?, invoiceId, bill, notifyEmail?, notifyPhone? } → { code, url, balancePaise }: creates the bill's
 *      link, or updates the bill the customer sees (same code). 409 { code: 'not_connected' }.
 * DELETE ?code=<code> → { ok }: switches the link off (bill deleted).
 */

const MAX_BODY = 256 * 1024;

async function handlePUT(req: NextRequest) {
    const claims = proClaims(req);
    if (claims instanceof NextResponse) return claims;
    if (Number(req.headers.get('content-length') ?? 0) > MAX_BODY) return NextResponse.json({ error: 'Bill too large' }, { status: 413 });
    const raw = await req.text();
    if (raw.length > MAX_BODY) return NextResponse.json({ error: 'Bill too large' }, { status: 413 });
    let body: Record<string, unknown>;
    try {
        body = JSON.parse(raw);
    } catch {
        return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
    }
    const bill = cleanPayBill(body.bill);
    if (!bill) return NextResponse.json({ error: 'Bill details are missing or invalid' }, { status: 400 });
    if (body.code != null && !isPayCode(body.code)) return NextResponse.json({ error: 'Invalid pay link' }, { status: 400 });
    if (typeof body.invoiceId !== 'string') return NextResponse.json({ error: 'Invalid bill' }, { status: 400 });
    const notifyEmail = body.notifyEmail ? cleanEmailAddress(body.notifyEmail) : null;
    // A 10-digit Indian mobile, else none (it only fills in Razorpay Checkout).
    const notifyPhone = typeof body.notifyPhone === 'string' && /^[6-9]\d{9}$/.test(body.notifyPhone) ? body.notifyPhone : null;
    try {
        const saved = await savePayLink({
            accountId: claims.userId, ownerEmail: claims.email, code: (body.code as string | undefined) ?? null,
            invoiceId: body.invoiceId, bill, notifyEmail, notifyPhone,
        });
        return NextResponse.json(saved, { headers: noStore });
    } catch (error) {
        return payError('pay-links PUT', error);
    }
}

async function handleDELETE(req: NextRequest) {
    const claims = proClaims(req);
    if (claims instanceof NextResponse) return claims;
    const code = req.nextUrl.searchParams.get('code');
    if (!isPayCode(code)) return NextResponse.json({ error: 'Invalid pay link' }, { status: 400 });
    try {
        await removePayLink(claims.userId, code);
        return NextResponse.json({ ok: true }, { headers: noStore });
    } catch (error) {
        return payError('pay-links DELETE', error);
    }
}

export const PUT = withLoginTokenRenewal(handlePUT);
export const DELETE = withLoginTokenRenewal(handleDELETE);
