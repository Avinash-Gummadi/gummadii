import { NextRequest, NextResponse } from 'next/server';
import { getUserClaims, isProActive, type UserClaims } from '@/lib/auth-util';

/**
 * For routes only active Pro accounts in Azure may use (backup, Razorpay for our users). The plan
 * comes from the login token, never from a database (no Azure SQL wake). Same answers as
 * app/api/pro-data: 401 without a genuine token; 403 not_moved / not_pro / pro_ended.
 */
export function proClaims(req: NextRequest): UserClaims | NextResponse {
    const { claims } = getUserClaims(req);
    if (!claims) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    if (claims.home !== 'azure') return NextResponse.json({ error: 'not_moved' }, { status: 403 });
    if (!isProActive(claims)) return NextResponse.json({ error: claims.proUntil ? 'pro_ended' : 'not_pro' }, { status: 403 });
    return claims;
}

export const noStore = { 'Cache-Control': 'no-store' };
