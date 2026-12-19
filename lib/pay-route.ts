import { NextResponse } from 'next/server';
import { PayLinkError } from '@/lib/pay-links';
import { RazorpayError } from '@/lib/razorpay-oauth';
import { noStore } from '@/lib/pro-route';

/** Turns pay-link and Razorpay errors into answers a page may show; anything else is a logged 500. */
export function payError(where: string, error: unknown): NextResponse {
    if (error instanceof PayLinkError || error instanceof RazorpayError) {
        const code = error instanceof RazorpayError ? error.code : undefined;
        return NextResponse.json({ error: error.message, ...(code === 'not_connected' ? { code } : {}) }, { status: error.status, headers: noStore });
    }
    console.error(`[${where}] error:`, (error as Error)?.message);
    return NextResponse.json({ error: 'Something went wrong. Try again in a minute.' }, { status: 500, headers: noStore });
}
