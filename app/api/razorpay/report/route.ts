import { NextRequest, NextResponse } from 'next/server';
import { withLoginTokenRenewal } from '@/lib/auth-util';
import { payError } from '@/lib/pay-route';
import { noStore, proClaims } from '@/lib/pro-route';
import { merchantApi } from '@/lib/razorpay-merchant';

/**
 * GET /api/razorpay/report?from=YYYY-MM-DD&to=YYYY-MM-DD (India days, at most 366 days; Pro,
 * Razorpay connected): the user's online payments (with Razorpay's fee and GST on it) and the
 * settlements to their bank, read live from Razorpay with their token. Nothing is stored.
 * At most 1,000 payments and 300 settlements (more → `more: true`).
 */

type List<T> = { items?: T[] };
type RzpPayment = { id: string; amount: number; fee?: number | null; tax?: number | null; status: string; method?: string; order_id?: string | null; created_at: number; amount_refunded?: number };
type RzpSettlement = { id: string; amount: number; fees?: number; tax?: number; status: string; utr?: string | null; created_at: number };

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const IST = 5.5 * 60 * 60;

function istStart(day: string): number {
    return Math.floor(Date.parse(`${day}T00:00:00Z`) / 1000) - IST;
}

async function all<T>(accountId: string, path: string, from: number, to: number, pages: number): Promise<{ items: T[]; more: boolean }> {
    const items: T[] = [];
    for (let page = 0; page < pages; page++) {
        const list = await merchantApi<List<T>>(accountId, 'GET', `${path}?from=${from}&to=${to}&count=100&skip=${page * 100}`);
        const got = list.items ?? [];
        items.push(...got);
        if (got.length < 100) return { items, more: false };
    }
    return { items, more: true };
}

async function handleGET(req: NextRequest) {
    const claims = proClaims(req);
    if (claims instanceof NextResponse) return claims;
    const fromDay = req.nextUrl.searchParams.get('from') ?? '';
    const toDay = req.nextUrl.searchParams.get('to') ?? '';
    if (!DAY.test(fromDay) || !DAY.test(toDay)) return NextResponse.json({ error: 'Pick a period' }, { status: 400 });
    const from = istStart(fromDay);
    const to = istStart(toDay) + 24 * 60 * 60 - 1;
    if (!Number.isFinite(from) || !Number.isFinite(to) || to < from || to - from > 366 * 24 * 60 * 60) {
        return NextResponse.json({ error: 'Pick a period of at most a year' }, { status: 400 });
    }
    try {
        const [payments, settlements] = await Promise.all([
            all<RzpPayment>(claims.userId, '/payments', from, to, 10),
            all<RzpSettlement>(claims.userId, '/settlements', from, to, 3),
        ]);
        return NextResponse.json({
            payments: payments.items.map((p) => ({
                id: p.id, amountPaise: p.amount, feePaise: p.fee ?? 0, taxPaise: p.tax ?? 0, refundedPaise: p.amount_refunded ?? 0,
                status: p.status, method: p.method ?? '', orderId: p.order_id ?? null, at: p.created_at * 1000,
            })),
            settlements: settlements.items.map((s) => ({
                id: s.id, amountPaise: s.amount, feesPaise: s.fees ?? 0, taxPaise: s.tax ?? 0, status: s.status, utr: s.utr ?? null, at: s.created_at * 1000,
            })),
            more: payments.more || settlements.more,
        }, { headers: noStore });
    } catch (error) {
        return payError('razorpay/report', error);
    }
}

export const GET = withLoginTokenRenewal(handleGET);
