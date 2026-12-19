import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

/**
 * Encrypts small secrets before they are stored (owner, 2026-12-19: Razorpay access tokens in Blob).
 * AES-256-GCM (encrypts and detects any change to the stored bytes), a fresh 12-byte nonce per
 * write. The key is derived (HKDF-SHA256) from JWT_SECRET with its own label, so it is never the
 * JWT signing key itself and needs no new environment variable.
 * Trade-off: changing JWT_SECRET (which logs everyone out anyway) makes stored connections
 * unreadable; users then connect Razorpay again.
 *
 * Stored format: "v1." + base64url(nonce | ciphertext | tag).
 */

const VERSION = 'v1.';

function key(label: string): Buffer {
    const secret = process.env.JWT_SECRET;
    if (!secret) throw new Error('JWT_SECRET is not set');
    return Buffer.from(hkdfSync('sha256', secret, 'gummadii-secret-box', label, 32));
}

/** `label` binds the data to its purpose: data sealed for one label never opens with another. */
export function seal(plain: string, label: string): string {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key(label), nonce);
    const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    return VERSION + Buffer.concat([nonce, body, cipher.getAuthTag()]).toString('base64url');
}

/** The plain text, or null if the data was changed, sealed with another key or label, or isn't ours. */
export function open(sealed: string, label: string): string | null {
    if (!sealed.startsWith(VERSION)) return null;
    const raw = Buffer.from(sealed.slice(VERSION.length), 'base64url');
    if (raw.length < 12 + 16) return null;
    try {
        const decipher = createDecipheriv('aes-256-gcm', key(label), raw.subarray(0, 12));
        decipher.setAuthTag(raw.subarray(raw.length - 16));
        return Buffer.concat([decipher.update(raw.subarray(12, raw.length - 16)), decipher.final()]).toString('utf8');
    } catch {
        return null;
    }
}
