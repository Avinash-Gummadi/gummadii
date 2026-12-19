import { NextRequest, NextResponse } from 'next/server';
import { isPayCode, publicPayLink } from '@/lib/pay-links';
import { payError } from '@/lib/pay-route';
import { noStore } from '@/lib/pro-route';
import { clientIp, createLoginBrake } from '@/lib/login-brake';

/**
 * GET /api/pay/<code> — public (the customer's pay page, no login): the bill as the customer sees
 * it and the balance due now. No customer email or account id. 404 when the link is off.
 */

type Context = { params: Promise<{ code: string }> };
const reads = createLoginBrake(120, 10 * 60 * 1000); // per IP: 120 reads in 10 minutes

export async function GET(req: NextRequest, context: Context) {
    const ip = clientIp(req);
    if (reads.isBlocked(ip)) return NextResponse.json({ error: 'Too many requests. Try again in a few minutes.' }, { status: 429 });
    reads.recordFailure(ip);
    const { code } = await context.params;
    if (!isPayCode(code)) return NextResponse.json({ error: 'This pay link is not available' }, { status: 404, headers: noStore });
    try {
        const link = await publicPayLink(code);
        if (!link) return NextResponse.json({ error: 'This pay link is not available' }, { status: 404, headers: noStore });
        return NextResponse.json(link, { headers: noStore });
    } catch (error) {
        return payError('pay GET', error);
    }
}
