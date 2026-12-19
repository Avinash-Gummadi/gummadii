import { NextRequest, NextResponse } from 'next/server';
import { withLoginTokenRenewal } from '@/lib/auth-util';
import { ackInbox, readInbox } from '@/lib/pay-links';
import { payError } from '@/lib/pay-route';
import { noStore, proClaims } from '@/lib/pro-route';

/**
 * The user's devices bring online payments and refunds into Bills from here (one Blob read).
 * GET  → { items }: payments and refunds not yet saved by a device.
 * POST { ack: [ids] } → { ok }: the device saved them (it skips any it already has, so two
 *      devices doing this at once is safe).
 */

async function handleGET(req: NextRequest) {
    const claims = proClaims(req);
    if (claims instanceof NextResponse) return claims;
    try {
        return NextResponse.json({ items: await readInbox(claims.userId) }, { headers: noStore });
    } catch (error) {
        return payError('razorpay/inbox GET', error);
    }
}

async function handlePOST(req: NextRequest) {
    const claims = proClaims(req);
    if (claims instanceof NextResponse) return claims;
    const body = (await req.json().catch(() => null)) as { ack?: unknown } | null;
    const ids = Array.isArray(body?.ack) ? body.ack : null;
    if (!ids || ids.length === 0 || ids.length > 500 || !ids.every((id) => typeof id === 'string' && /^(pay|rfnd)_[A-Za-z0-9]{6,32}$/.test(id))) {
        return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
    }
    try {
        await ackInbox(claims.userId, ids as string[]);
        return NextResponse.json({ ok: true }, { headers: noStore });
    } catch (error) {
        return payError('razorpay/inbox POST', error);
    }
}

export const GET = withLoginTokenRenewal(handleGET);
export const POST = withLoginTokenRenewal(handlePOST);
