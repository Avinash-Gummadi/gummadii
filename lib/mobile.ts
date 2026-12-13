/**
 * A 10-digit Indian mobile number ("+91 98765-43210" → "9876543210"), or null (owner,
 * 2026-12-10: every mobile box takes only such a number). Same rule as Bills' lib/contact.ts.
 */
export function normalizeMobile(text: string): string | null {
    let digits = text.replace(/\D/g, '');
    if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
    else if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
    return /^[6-9]\d{9}$/.test(digits) ? digits : null;
}
