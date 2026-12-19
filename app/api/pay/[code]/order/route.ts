import { NextRequest, NextResponse } from 'next/server';
import { createPayOrder, isPayCode } from '@/lib/pay-links';
import { payError } from '@/lib/pay-route';
import { noStore } from '@/lib/pro-route';
import { clientIp, createLoginBrake } from '@/lib/login-brake';

/**
 * POST /api/pay/<code>/order { amountPaise } — public (the pay page's Pay button). The server makes
 * the Razorpay order on the shop's account for ₹1 up to the balance due, and answers
 * { orderId, key (the shop's public_token for Checkout), amountPaise, name, description }.
 */

type Context = { params: Promise<{ code: string }> };
const orders = createLoginBrake(20, 10 * 60 * 1000); // per IP: 20 orders in 10 minutes

export async function POST(req: NextRequest, context: Context) {
    const ip = clientIp(req);
    if (orders.isBlocked(ip)) return NextResponse.json({ error: 'Too many tries. Wait a few minutes and try again.' }, { status: 429 });
    orders.recordFailure(ip);
    const { code } = await context.params;
    if (!isPayCode(code)) return NextResponse.json({ error: 'This pay link is not available' }, { status: 404 });
    const body = (await req.json().catch(() => null)) as { amountPaise?: unknown } | null;
    if (typeof body?.amountPaise !== 'number') return NextResponse.json({ error: 'Enter the amount to pay' }, { status: 400 });
    try {
        return NextResponse.json(await createPayOrder(code, body.amountPaise), { headers: noStore });
    } catch (error) {
        return payError('pay order', error);
    }
}
