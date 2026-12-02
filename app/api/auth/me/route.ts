import { NextRequest, NextResponse } from 'next/server';
import { getUserClaims, withLoginTokenRenewal } from '@/lib/auth-util';
import { query } from '@/lib/db';

/**
 * GET /api/auth/me — reads the user's row in Supabase (never Azure; moved accounts keep their
 * email/phone/referral code there). Bills calls this on every page load today; that call goes
 * away in the Bills phase (the device will read the plan from the login token).
 * A token older than 24 hours is renewed with the same details (withLoginTokenRenewal); plan
 * data is not recomputed here, as that would need Azure.
 */
export const GET = withLoginTokenRenewal(getMe);

async function getMe(req: NextRequest) {
    try {
        // Admin tokens and tokens older than version 2 are 'invalid' here, without a database call.
        const { claims, error } = getUserClaims(req);

        // If altered, clear the cookie
        if (error === 'invalid') {
            const response = NextResponse.json({ error: 'Session expired or invalid' }, { status: 401 });
            response.cookies.delete('jwt');
            return response;
        }

        if (!claims) {
            return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
        }

        const dbUser = await query('SELECT * FROM users WHERE id = $1', [claims.userId]);
        if (dbUser.rows.length === 0) {
            return NextResponse.json({ error: 'User not found in DB' }, { status: 404 });
        }

        const latestUser = dbUser.rows[0];

        // Lazy initialize referral_code for older users
        let updatedReferralCode = latestUser.referral_code;
        if (!updatedReferralCode) {
            updatedReferralCode = 'REF-' + Math.random().toString(36).substring(2, 7).toUpperCase() + Date.now().toString(36).toUpperCase().slice(-4);
            await query('UPDATE users SET referral_code = $1 WHERE id = $2', [updatedReferralCode, latestUser.id]);
            latestUser.referral_code = updatedReferralCode;
        }

        return NextResponse.json({
            user: {
                id: latestUser.id,
                email: latestUser.email,
                phone: latestUser.phone,
                firstName: latestUser.first_name || null,
                lastName: latestUser.last_name || null,
                companyName: latestUser.company_name || null,
                walletBalance: latestUser.wallet_balance || 0,
                referralCode: latestUser.referral_code || null
            }
        });

    } catch (error) {
        console.error('CheckSession Error:', error);
        return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
    }
}
