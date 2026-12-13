import { createHmac, timingSafeEqual } from 'node:crypto';
import { createTransport } from 'nodemailer';

/**
 * The one place gummadii sends email (user, 2026-12-12). Every mail goes out through Gmail's own
 * servers (smtp.gmail.com, so Gmail's sender checks pass) from the address in GMAIL_USER, logged in
 * with GMAIL_APP_PASSWORD (a Google app password; needs 2-Step Verification). MAIL_FROM_NAME is the
 * sender name people see. The From address is always GMAIL_USER: callers can't change it.
 *
 * Who may get mail (user, 2026-12-12/13): our users; their customers (To the customer, the user in
 * CC); anyone an admin writes to from an admin page. This module sends to the address it is given,
 * so each route checks the recipient first:
 *   app/api/mail/send        a Pro user's bill / reminder / own report (daily limit per user)
 *   app/api/admin/mail/*     admins (any address; marketing mails carry an unsubscribe link)
 *
 * One To address per mail (each person gets their own mail). Gmail allows about 500 recipients a
 * day for a personal account. Content comes from lib/mail-templates.ts.
 */

export class MailError extends Error {
    constructor(message: string, readonly status: number) {
        super(message);
        this.name = 'MailError';
    }
}

/** A PDF only (bills, reports). */
export type MailAttachment = { filename: string; content: Buffer };

export type OutgoingMail = {
    to: string;
    /** One extra visible recipient: the user, on mails to their customers. */
    cc?: string | null;
    /** Where replies go: the user, on mails to their customers. */
    replyTo?: string | null;
    /** Shown before " via Bills" as the sender name, e.g. the shop's name. */
    senderName?: string | null;
    subject: string;
    text: string;
    html: string;
    attachments?: MailAttachment[];
    /** Marketing: adds one-click unsubscribe headers (Gmail shows "Unsubscribe" next to the sender). */
    unsubscribeUrl?: string;
};

const MAX_ADDRESS = 254;
// One plain address only: no display name, list, group or spaces, so one call can't reach many people.
const ADDRESS = /^[^\s@<>()[\]\\,;:"]{1,64}@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:"]{2,}$/;
/** Base64 grows by a third and Vercel takes ~4.5 MB per request, so a PDF stays under 3 MB. */
export const MAX_PDF_BYTES = 3 * 1024 * 1024;

/** A single, plain email address (trimmed), or null. */
export function cleanEmailAddress(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    const address = value.trim();
    return address.length <= MAX_ADDRESS && ADDRESS.test(address) ? address : null;
}

/** A PDF sent as base64 by a page, or null if it isn't one (checked by its first bytes). */
export function pdfFromBase64(value: unknown, filename: unknown): MailAttachment | null {
    if (typeof value !== 'string' || value.length > Math.ceil((MAX_PDF_BYTES * 4) / 3) + 4) return null;
    const content = Buffer.from(value, 'base64');
    if (content.length < 5 || content.subarray(0, 5).toString('latin1') !== '%PDF-') return null;
    const name = typeof filename === 'string' ? filename.replace(/[^\w .()-]/g, '').trim().slice(0, 90) : '';
    return { filename: `${name.replace(/\.pdf$/i, '') || 'document'}.pdf`, content };
}

/** Signs an address for its unsubscribe link (so nobody can unsubscribe someone else). */
export function unsubscribeSignature(email: string): string {
    const secret = process.env.JWT_SECRET;
    if (!secret) throw new MailError('Mail is not set up on the server (JWT_SECRET).', 500);
    return createHmac('sha256', `mail-unsubscribe:${secret}`).update(email.trim().toLowerCase()).digest('base64url');
}

export function isUnsubscribeSignature(email: string, signature: string): boolean {
    const expected = Buffer.from(unsubscribeSignature(email));
    const given = Buffer.from(signature);
    return expected.length === given.length && timingSafeEqual(expected, given);
}

/** The link put in marketing mails; `origin` is gummadii's own (e.g. https://gummadii.com). */
export function unsubscribeUrl(origin: string, email: string): string {
    const address = email.trim().toLowerCase();
    return `${origin}/api/mail/unsubscribe?e=${encodeURIComponent(address)}&s=${unsubscribeSignature(address)}`;
}

type Transport = ReturnType<typeof createTransport>;
let transport: Transport | undefined;

function gmail(): { transport: Transport; user: string; name: string } {
    const user = process.env.GMAIL_USER?.trim();
    // Google shows app passwords in groups of four letters; the spaces are not part of it.
    const pass = process.env.GMAIL_APP_PASSWORD?.replace(/\s+/g, '');
    if (!user || !pass) {
        throw new MailError('Mail is not set up on the server (GMAIL_USER, GMAIL_APP_PASSWORD).', 500);
    }
    transport ??= createTransport({
        host: 'smtp.gmail.com',
        port: 465,
        secure: true,
        auth: { user, pass },
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 20_000,
    });
    return { transport, user, name: process.env.MAIL_FROM_NAME?.trim() || 'Gummadii' };
}

/** A sender name without characters that could break the From header. */
function cleanName(value: string): string {
    return value.replace(/[\r\n"<>\\]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
}

/** Sends one mail. Throws MailError with a message a screen may show (never the password). */
export async function sendMail(mail: OutgoingMail): Promise<void> {
    const to = cleanEmailAddress(mail.to);
    if (!to) throw new MailError('Enter one valid email address', 400);
    const cc = mail.cc ? cleanEmailAddress(mail.cc) : null;
    const replyTo = mail.replyTo ? cleanEmailAddress(mail.replyTo) : null;

    const { transport, user, name } = gmail();
    const shop = mail.senderName ? cleanName(mail.senderName) : '';
    try {
        await transport.sendMail({
            from: { name: shop ? `${shop} via Bills` : name, address: user },
            to: { name: '', address: to },
            ...(cc && cc.toLowerCase() !== to.toLowerCase() ? { cc: { name: '', address: cc } } : {}),
            ...(replyTo ? { replyTo: { name: '', address: replyTo } } : {}),
            subject: mail.subject,
            text: mail.text,
            html: mail.html,
            attachments: mail.attachments?.map((a) => ({ filename: a.filename, content: a.content, contentType: 'application/pdf' })),
            ...(mail.unsubscribeUrl
                ? { list: { unsubscribe: { url: mail.unsubscribeUrl, comment: 'Unsubscribe' } }, headers: { 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } }
                : {}),
        });
    } catch (error) {
        const { code, responseCode, command } = (error ?? {}) as { code?: string; responseCode?: number; command?: string };
        // Only the error codes: the full error can carry Gmail's answer to the login.
        console.error('[mail] send failed:', { code, responseCode, command });
        if (code === 'EAUTH') {
            throw new MailError('Gmail refused the login. Check GMAIL_USER and GMAIL_APP_PASSWORD (an app password, not the Gmail password).', 502);
        }
        if (code === 'EENVELOPE') throw new MailError('Gmail refused this address', 400);
        throw new MailError('Gmail did not take the mail. Try again in a minute.', 502);
    }
}
