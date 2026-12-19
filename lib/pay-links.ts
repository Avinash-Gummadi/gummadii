import { randomBytes } from 'node:crypto';
import {
    deletePayLinkFile,
    PAY_CODE,
    readPayLinkFile,
    readRazorpayInbox,
    writePayLinkFile,
    writeRazorpayInbox,
    type RazorpayMode,
    type Versioned,
} from '@/lib/pro-data-store';
import { freshConnection, merchantApi } from '@/lib/razorpay-merchant';
import { BILLS_ORIGIN, RazorpayError, razorpayMode } from '@/lib/razorpay-oauth';

/**
 * Pay links (owner, 2026-12-19): a Bills Pro user with Razorpay connected gets a link per invoice,
 * bills.gummadii.com/pay/<code>. Their customer opens it, sees the bill and pays all or part of
 * the balance through Razorpay Checkout; the money goes to the user's own Razorpay account.
 *
 * Money rules (all checked HERE, on the server, never trusted from a browser):
 * - an order is made only by this server, for at most the balance still due and at least ₹1,
 *   with notes { bills_code } tying it to the link;
 * - a payment counts only when Razorpay itself says (API with the user's token, or a signed
 *   webhook) it is captured, for that order, for the order's full amount, on that user's account;
 *   an authorized payment is captured first;
 * - each payment counts once (by Razorpay payment id), however many times verify and the webhook
 *   arrive, in any order;
 * - it goes into the user's inbox (their devices turn it into a payment on the bill, with a
 *   receipt) before it is marked on the link, so a crash in between never loses it.
 * Customer details (email) stay on the server: the public page never returns them.
 */

export type PayBillLine = { name: string; qty: string; rate: string; amount: string };

/** The bill as the customer sees it, prepared by the user's device (display text + whole paise). */
export type PayBill = {
    shopName: string;
    shopLines: string[];
    title: string;
    number: string;
    date: string;
    dueDate: string | null;
    customerName: string;
    items: PayBillLine[];
    totals: { label: string; amount: string }[];
    totalPaise: number;
    /** What is still due on the device when the bill was sent (all payments it knows). */
    balancePaise: number;
    /** Razorpay payment ids already counted in balancePaise. */
    knownOnline: string[];
    /** Payments recorded on the bill in Bills (cash etc., and online ones for their receipt no.), shown to the customer. Older links have none. */
    recorded?: RecordedPayment[];
};

/** A payment as recorded in Bills. `paymentId` set = an online payment (its amount comes from `online`, not from here). */
export type RecordedPayment = { receiptNo: string; date: string; mode: string; amountPaise: number; paymentId: string | null };
const MODES = new Set(['cash', 'upi', 'bank_transfer', 'cheque', 'card', 'other']);

export type OnlinePayment = { paymentId: string; orderId: string; amountPaise: number; method: string; paidAt: number; refundedPaise: number; refundIds: string[] };

type PayLinkFile = {
    v: 1;
    code: string;
    accountId: string;
    mode: RazorpayMode;
    invoiceId: string;
    /** The user's login email (CC on the receipt mail). */
    ownerEmail: string | null;
    /** The customer's email from the bill (receipt mail); never sent to the page. */
    notifyEmail: string | null;
    /** The customer's 10-digit mobile, filled in on Razorpay Checkout (only in the order answer, after Pay). Older links have none. */
    notifyPhone?: string | null;
    createdAt: number;
    updatedAt: number;
    bill: PayBill;
    online: OnlinePayment[];
};

export type InboxItem =
    | { kind: 'payment'; id: string; code: string; invoiceId: string; paymentId: string; orderId: string; amountPaise: number; method: string; at: number }
    | { kind: 'refund'; id: string; code: string | null; invoiceId: string | null; paymentId: string; amountPaise: number; at: number };

type Inbox = { items: InboxItem[] };

export class PayLinkError extends Error {
    constructor(message: string, readonly status: number) {
        super(message);
        this.name = 'PayLinkError';
    }
}

const PAYMENT_ID = /^pay_[A-Za-z0-9]{6,32}$/;
const ORDER_ID = /^order_[A-Za-z0-9]{6,32}$/;
const INVOICE_ID = /^[A-Za-z0-9_-]{1,64}$/;
export const isPaymentId = (id: unknown): id is string => typeof id === 'string' && PAYMENT_ID.test(id);
export const isOrderId = (id: unknown): id is string => typeof id === 'string' && ORDER_ID.test(id);
export const isPayCode = (code: unknown): code is string => typeof code === 'string' && PAY_CODE.test(code);

export function payUrl(code: string): string {
    return `${BILLS_ORIGIN}/pay/${code}`;
}

/** True only for one of our own pay links (mails may carry nothing else as a Pay button). */
export function isPayUrl(url: unknown): url is string {
    if (typeof url !== 'string') return false;
    const prefix = `${BILLS_ORIGIN}/pay/`;
    return url.startsWith(prefix) && PAY_CODE.test(url.slice(prefix.length));
}

const MIN_PAISE = 100; // Razorpay's minimum charge, ₹1
const MAX_PAISE = 5_00_00_000_00; // ₹5 crore: far above any bill here; guards against nonsense numbers

// ─── checking what a device sends ────────────────────────────────────────────

function str(value: unknown, max: number): string | null {
    if (typeof value !== 'string') return null;
    const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    return cleaned.length <= max ? cleaned : null;
}

function paise(value: unknown): number | null {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_PAISE ? value : null;
}

/** The bill from the device, or null if any part is missing, too long or not a sane number. */
export function cleanPayBill(raw: unknown): PayBill | null {
    if (!raw || typeof raw !== 'object') return null;
    const b = raw as Record<string, unknown>;
    const shopName = str(b.shopName, 120);
    const title = str(b.title, 40);
    const number = str(b.number, 60);
    const date = str(b.date, 40);
    const dueDate = b.dueDate == null || b.dueDate === '' ? null : str(b.dueDate, 40);
    const customerName = str(b.customerName, 160);
    const totalPaise = paise(b.totalPaise);
    const balancePaise = paise(b.balancePaise);
    if (!shopName || !title || !number || !date || !customerName || totalPaise === null || balancePaise === null) return null;
    if (b.dueDate != null && b.dueDate !== '' && dueDate === null) return null;

    const shopLines = Array.isArray(b.shopLines) ? b.shopLines.slice(0, 6).map((l) => str(l, 200)) : [];
    if (shopLines.some((l) => l === null)) return null;
    if (!Array.isArray(b.items) || b.items.length > 300) return null;
    const items: PayBillLine[] = [];
    for (const row of b.items) {
        const r = (row ?? {}) as Record<string, unknown>;
        const line = { name: str(r.name, 200), qty: str(r.qty, 40), rate: str(r.rate, 40), amount: str(r.amount, 40) };
        if (!line.name || line.qty === null || line.rate === null || line.amount === null) return null;
        items.push(line as PayBillLine);
    }
    if (!Array.isArray(b.totals) || b.totals.length > 12) return null;
    const totals: PayBill['totals'] = [];
    for (const row of b.totals) {
        const r = (row ?? {}) as Record<string, unknown>;
        const label = str(r.label, 60);
        const amount = str(r.amount, 40);
        if (!label || !amount) return null;
        totals.push({ label, amount });
    }
    if (!Array.isArray(b.knownOnline) || b.knownOnline.length > 200 || !b.knownOnline.every(isPaymentId)) return null;
    if (b.recorded != null && (!Array.isArray(b.recorded) || b.recorded.length > 200)) return null;
    const recorded: RecordedPayment[] = [];
    for (const row of (b.recorded ?? []) as unknown[]) {
        const r = (row ?? {}) as Record<string, unknown>;
        const receiptNo = str(r.receiptNo, 30);
        const amountPaise = paise(r.amountPaise);
        const paymentId = r.paymentId == null ? null : isPaymentId(r.paymentId) ? r.paymentId : undefined;
        if (receiptNo === null || amountPaise === null || paymentId === undefined) return null;
        if (typeof r.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(r.date) || typeof r.mode !== 'string' || !MODES.has(r.mode)) return null;
        recorded.push({ receiptNo, date: r.date, mode: r.mode, amountPaise, paymentId });
    }
    return {
        shopName, shopLines: shopLines as string[], title, number, date, dueDate, customerName, items, totals,
        totalPaise, balancePaise: Math.min(balancePaise, totalPaise), knownOnline: [...new Set(b.knownOnline as string[])], recorded,
    };
}

/** Balance still due now: the device's balance less online payments it didn't know of yet. */
export function balanceNow(file: Pick<PayLinkFile, 'bill' | 'online'>): number {
    const known = new Set(file.bill.knownOnline);
    const newer = file.online.filter((p) => !known.has(p.paymentId)).reduce((sum, p) => sum + Math.max(0, p.amountPaise - p.refundedPaise), 0);
    return Math.max(0, file.bill.balancePaise - newer);
}

// ─── links (the user's device) ───────────────────────────────────────────────

/**
 * Creates the invoice's link, or updates its bill (same code). Only while Razorpay is connected.
 * A code the device already has keeps working (e.g. a bill brought back by Undo); a code that
 * belongs to another account is refused.
 */
export async function savePayLink(input: {
    accountId: string; ownerEmail: string | null; code: string | null; invoiceId: string; bill: PayBill; notifyEmail: string | null; notifyPhone: string | null;
}): Promise<{ code: string; url: string; balancePaise: number }> {
    if (!INVOICE_ID.test(input.invoiceId)) throw new PayLinkError('Invalid bill', 400);
    await freshConnection(input.accountId); // throws NotConnectedError (409) when not connected
    const accountId = input.accountId.toLowerCase();
    const code = input.code ?? randomBytes(16).toString('base64url');
    if (!PAY_CODE.test(code)) throw new PayLinkError('Invalid pay link', 400);

    for (let attempt = 0; attempt < 4; attempt++) {
        const found = await readPayLinkFile<PayLinkFile>(code);
        if (found && (found.value.accountId !== accountId || found.value.invoiceId !== input.invoiceId)) {
            throw new PayLinkError('This pay link belongs to another bill', 403);
        }
        const now = Date.now();
        const file: PayLinkFile = found
            ? { ...found.value, bill: input.bill, notifyEmail: input.notifyEmail, notifyPhone: input.notifyPhone, ownerEmail: input.ownerEmail, updatedAt: now }
            : { v: 1, code, accountId, mode: razorpayMode(), invoiceId: input.invoiceId, ownerEmail: input.ownerEmail, notifyEmail: input.notifyEmail, notifyPhone: input.notifyPhone, createdAt: now, updatedAt: now, bill: input.bill, online: [] };
        const result = await writePayLinkFile(code, file, found?.etag ?? null);
        if (result.ok) return { code, url: payUrl(code), balancePaise: balanceNow(file) };
    }
    throw new PayLinkError('The link changed while saving. Try again.', 409);
}

/** Switches a link off (bill deleted). Only its owner. */
export async function removePayLink(accountId: string, code: string): Promise<void> {
    for (let attempt = 0; attempt < 4; attempt++) {
        const found = await readPayLinkFile<PayLinkFile>(code);
        if (!found) return;
        if (found.value.accountId !== accountId.toLowerCase()) throw new PayLinkError('Not your pay link', 403);
        if (await deletePayLinkFile(code, found.etag)) return;
    }
    throw new PayLinkError('The link changed while removing it. Try again.', 409);
}

// ─── the customer's page (public, by code) ───────────────────────────────────

/** One payment made on the link, for the customer's receipt (same audience as the bill). */
export type PublicPayment = Pick<OnlinePayment, 'paymentId' | 'amountPaise' | 'method' | 'paidAt' | 'refundedPaise'>;
export type PublicPayLink = { bill: Omit<PayBill, 'knownOnline' | 'balancePaise'>; balancePaise: number; paidOnlinePaise: number; testMode: boolean; payments: PublicPayment[] };

export async function publicPayLink(code: string): Promise<PublicPayLink | null> {
    const found = await readPayLinkFile<PayLinkFile>(code);
    if (!found || found.value.mode !== razorpayMode()) return null;
    const { knownOnline: _known, balancePaise: _balance, ...bill } = found.value.bill;
    void _known; void _balance;
    const paidOnlinePaise = found.value.online.reduce((sum, p) => sum + Math.max(0, p.amountPaise - p.refundedPaise), 0);
    const payments = found.value.online.map(({ paymentId, amountPaise, method, paidAt, refundedPaise }) => ({ paymentId, amountPaise, method, paidAt, refundedPaise }));
    return { bill, balancePaise: balanceNow(found.value), paidOnlinePaise, testMode: found.value.mode === 'test', payments };
}

type RzpOrder = { id: string; amount: number; amount_paid?: number; currency: string; status: string; notes?: Record<string, unknown> | unknown[] };
type RzpPayment = { id: string; order_id: string | null; amount: number; currency: string; status: string; method?: string; email?: string; created_at?: number; amount_refunded?: number };

/** An order for `amountPaise` (₹1 up to the balance due), made with the user's Razorpay token. */
export async function createPayOrder(code: string, amountPaise: number): Promise<{ orderId: string; key: string; amountPaise: number; name: string; description: string; contact: string | null }> {
    const found = await readPayLinkFile<PayLinkFile>(code);
    if (!found || found.value.mode !== razorpayMode()) throw new PayLinkError('This pay link is not available', 404);
    const link = found.value;
    const due = balanceNow(link);
    if (due < MIN_PAISE) throw new PayLinkError(due === 0 ? 'This bill is already paid' : 'The balance is below ₹1', 409);
    if (!Number.isInteger(amountPaise) || amountPaise < MIN_PAISE) throw new PayLinkError('Pay at least ₹1', 400);
    if (amountPaise > due) throw new PayLinkError('That is more than the balance due', 400);

    const connection = await freshConnection(link.accountId);
    const order = await merchantApi<RzpOrder>(link.accountId, 'POST', '/orders', {
        amount: amountPaise,
        currency: 'INR',
        receipt: link.bill.number.slice(0, 40),
        notes: { bills_code: code, bills_invoice: link.invoiceId, bill_number: link.bill.number.slice(0, 60) },
    });
    if (!isOrderId(order.id) || order.amount !== amountPaise) throw new RazorpayError('Razorpay made an unexpected order', 502);
    return {
        orderId: order.id,
        key: connection.publicToken,
        amountPaise,
        name: link.bill.shopName,
        description: `${link.bill.title} ${link.bill.number}`.slice(0, 250),
        // The customer's own mobile on Checkout, not whichever number that phone last paid with (owner, 2026-12-19).
        contact: link.notifyPhone ?? null,
    };
}

function orderCode(order: RzpOrder): string | null {
    const notes = order.notes && !Array.isArray(order.notes) ? order.notes : {};
    return isPayCode(notes.bills_code) ? notes.bills_code : null;
}

export type Recorded = { status: 'recorded' | 'already' ; amountPaise: number; balancePaise: number; firstTime: boolean; receipt: ReceiptInfo | null };
export type ReceiptInfo = { to: string; cc: string | null; shopName: string; customerName: string; title: string; number: string; amountPaise: number; balancePaise: number; paymentId: string; accountId: string; receiptUrl: string };

/**
 * Checks a payment with Razorpay itself and records it (verify route and webhook). The order must
 * be ours for this link and fully paid by this one payment. Safe to call any number of times.
 */
export async function confirmPayment(code: string, orderId: string, paymentId: string, expectAccount?: string): Promise<Recorded> {
    if (!isPayCode(code) || !isOrderId(orderId) || !isPaymentId(paymentId)) throw new PayLinkError('Invalid payment details', 400);
    const found = await readPayLinkFile<PayLinkFile>(code);
    if (!found || found.value.mode !== razorpayMode()) throw new PayLinkError('This pay link is not available', 404);
    const link = found.value;
    if (expectAccount && expectAccount !== link.accountId) throw new PayLinkError('Payment for another account', 400);

    const already = link.online.find((p) => p.paymentId === paymentId);
    if (already) return { status: 'already', amountPaise: already.amountPaise, balancePaise: balanceNow(link), firstTime: false, receipt: null };

    // Razorpay is asked directly, with this user's token: only their account can return it.
    const order = await merchantApi<RzpOrder>(link.accountId, 'GET', `/orders/${orderId}`);
    let payment = await merchantApi<RzpPayment>(link.accountId, 'GET', `/payments/${paymentId}`);
    if (orderCode(order) !== code) throw new PayLinkError('This payment is not for this bill', 400);
    if (payment.order_id !== orderId || payment.currency !== 'INR' || order.currency !== 'INR') throw new PayLinkError('This payment is not for this order', 400);
    if (payment.amount !== order.amount) throw new PayLinkError('The amount paid does not match the order', 400);
    if (payment.status === 'authorized') {
        payment = await merchantApi<RzpPayment>(link.accountId, 'POST', `/payments/${paymentId}/capture`, { amount: payment.amount, currency: 'INR' });
    }
    if (payment.status !== 'captured') throw new PayLinkError(payment.status === 'failed' ? 'The payment failed' : 'The payment is not complete yet', 409);

    return record(code, {
        paymentId, orderId, amountPaise: payment.amount, method: payment.method ?? 'online',
        paidAt: (payment.created_at ?? Math.floor(Date.now() / 1000)) * 1000, refundedPaise: 0, refundIds: [],
    }, payment.email ?? null);
}

async function addToInbox(accountId: string, mode: RazorpayMode, item: InboxItem): Promise<void> {
    for (let attempt = 0; attempt < 6; attempt++) {
        const found: Versioned<Inbox> | null = await readRazorpayInbox<Inbox>(accountId, mode);
        const items = found?.value.items ?? [];
        if (items.some((i) => i.id === item.id)) return;
        const result = await writeRazorpayInbox(accountId, mode, { items: [...items, item] }, found?.etag ?? null);
        if (result.ok) return;
    }
    throw new Error('Could not write the payment inbox');
}

async function record(code: string, payment: OnlinePayment, payerEmail: string | null): Promise<Recorded> {
    for (let attempt = 0; attempt < 6; attempt++) {
        const found = await readPayLinkFile<PayLinkFile>(code);
        if (!found) throw new PayLinkError('This pay link is not available', 404);
        const link = found.value;
        const already = link.online.find((p) => p.paymentId === payment.paymentId);
        if (already) return { status: 'already', amountPaise: already.amountPaise, balancePaise: balanceNow(link), firstTime: false, receipt: null };

        // Inbox first: if the link write below fails, a retry finds it missing there and tries again.
        await addToInbox(link.accountId, link.mode, {
            kind: 'payment', id: payment.paymentId, code, invoiceId: link.invoiceId, paymentId: payment.paymentId,
            orderId: payment.orderId, amountPaise: payment.amountPaise, method: payment.method, at: payment.paidAt,
        });
        const next: PayLinkFile = { ...link, online: [...link.online, payment], updatedAt: Date.now() };
        const result = await writePayLinkFile(code, next, found.etag);
        if (!result.ok) continue;
        const to = link.notifyEmail ?? payerEmail;
        return {
            status: 'recorded', amountPaise: payment.amountPaise, balancePaise: balanceNow(next), firstTime: true,
            receipt: to ? {
                to, cc: link.ownerEmail, shopName: link.bill.shopName, customerName: link.bill.customerName, title: link.bill.title,
                number: link.bill.number, amountPaise: payment.amountPaise, balancePaise: balanceNow(next), paymentId: payment.paymentId, accountId: link.accountId,
                receiptUrl: `${payUrl(code)}?receipt=${payment.paymentId}`,
            } : null,
        };
    }
    throw new Error('Could not record the payment');
}

// ─── refunds ─────────────────────────────────────────────────────────────────

/** Marks a refund on the link and puts it in the inbox (from Bills' Refund button or the webhook). */
export async function noteRefund(input: { accountId: string; mode: RazorpayMode; code: string | null; paymentId: string; refundId: string; amountPaise: number; at: number }): Promise<void> {
    let invoiceId: string | null = null;
    if (input.code) {
        for (let attempt = 0; attempt < 6; attempt++) {
            const found = await readPayLinkFile<PayLinkFile>(input.code);
            if (!found || found.value.accountId !== input.accountId.toLowerCase()) break;
            invoiceId = found.value.invoiceId;
            const online = found.value.online.map((p) =>
                p.paymentId === input.paymentId && !p.refundIds.includes(input.refundId)
                    ? { ...p, refundedPaise: Math.min(p.amountPaise, p.refundedPaise + input.amountPaise), refundIds: [...p.refundIds, input.refundId] }
                    : p,
            );
            if ((await writePayLinkFile(input.code, { ...found.value, online, updatedAt: Date.now() }, found.etag)).ok) break;
        }
    }
    await addToInbox(input.accountId, input.mode, { kind: 'refund', id: input.refundId, code: input.code, invoiceId, paymentId: input.paymentId, amountPaise: input.amountPaise, at: input.at });
}

type RzpRefund = { id: string; payment_id: string; amount: number; status: string; created_at?: number };

/** Bills' Refund button: refunds `amountPaise` (default: all not yet refunded) of the user's own payment. */
export async function refundPayment(accountId: string, paymentId: string, amountPaise: number | null): Promise<{ refundId: string; amountPaise: number; status: string; fullyRefunded: boolean }> {
    if (!isPaymentId(paymentId)) throw new PayLinkError('Invalid payment', 400);
    const payment = await merchantApi<RzpPayment>(accountId, 'GET', `/payments/${paymentId}`);
    if (payment.status !== 'captured' && payment.status !== 'refunded') throw new PayLinkError('Only completed payments can be refunded', 409);
    const left = payment.amount - (payment.amount_refunded ?? 0);
    const amount = amountPaise ?? left;
    if (!Number.isInteger(amount) || amount < 100) throw new PayLinkError('Refund at least ₹1', 400);
    if (amount > left) throw new PayLinkError('That is more than what can still be refunded', 400);

    const refund = await merchantApi<RzpRefund>(accountId, 'POST', `/payments/${paymentId}/refund`, { amount });
    let code: string | null = null;
    if (payment.order_id && isOrderId(payment.order_id)) {
        code = orderCode(await merchantApi<RzpOrder>(accountId, 'GET', `/orders/${payment.order_id}`).catch(() => ({ id: '', amount: 0, currency: 'INR', status: '' })));
    }
    await noteRefund({ accountId, mode: razorpayMode(), code, paymentId, refundId: refund.id, amountPaise: refund.amount, at: (refund.created_at ?? Math.floor(Date.now() / 1000)) * 1000 });
    return { refundId: refund.id, amountPaise: refund.amount, status: refund.status, fullyRefunded: refund.amount >= left };
}

/** The code on a Razorpay order (webhook: which link a payment belongs to). */
export async function codeOfOrder(accountId: string, orderId: string): Promise<string | null> {
    if (!isOrderId(orderId)) return null;
    return orderCode(await merchantApi<RzpOrder>(accountId, 'GET', `/orders/${orderId}`));
}

// ─── inbox (the user's devices) ──────────────────────────────────────────────

export async function readInbox(accountId: string): Promise<InboxItem[]> {
    return (await readRazorpayInbox<Inbox>(accountId, razorpayMode()))?.value.items ?? [];
}

/** Removes the items the device has saved (by id). */
export async function ackInbox(accountId: string, ids: string[]): Promise<void> {
    const done = new Set(ids);
    for (let attempt = 0; attempt < 6; attempt++) {
        const found = await readRazorpayInbox<Inbox>(accountId, razorpayMode());
        if (!found) return;
        const items = found.value.items.filter((i) => !done.has(i.id));
        if (items.length === found.value.items.length) return;
        if ((await writeRazorpayInbox(accountId, razorpayMode(), { items }, found.etag)).ok) return;
    }
    throw new Error('Could not update the payment inbox');
}
