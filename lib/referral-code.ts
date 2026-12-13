import { randomInt } from 'crypto';

// No 0/O or 1/I, so codes are easy to read out and type.
const REFERRAL_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** A new referral code: 'REF-' + 8 random characters (12 in all; fits Supabase and Azure). */
export function newReferralCode(): string {
    let code = 'REF-';
    for (let i = 0; i < 8; i++) code += REFERRAL_CHARS[randomInt(REFERRAL_CHARS.length)];
    return code;
}
