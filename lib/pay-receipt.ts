import { sendMail } from '@/lib/mail';
import { countUserMail } from '@/lib/mail-limits';
import { paymentReceiptMail } from '@/lib/mail-templates';
import type { ReceiptInfo } from '@/lib/pay-links';
import { BILLS_ORIGIN } from '@/lib/razorpay-oauth';

const rupees = (paise: number) => `₹${(paise / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function istDate(ms: number): string {
    const d = new Date(ms + 5.5 * 60 * 60 * 1000);
    return `${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${d.getUTCFullYear()}`;
}

/**
 * The customer's receipt after an online payment, To the customer (bill email, else the one typed
 * in Checkout), the user in CC. Counts towards the user's 100 mails a day. Best effort: a mail
 * failure never undoes or blocks the payment (it is already recorded); it is only logged.
 */
export async function sendPaymentReceipt(info: ReceiptInfo): Promise<void> {
    try {
        await countUserMail(info.accountId);
        await sendMail({
            to: info.to,
            cc: info.cc,
            replyTo: info.cc,
            senderName: info.shopName,
            ...paymentReceiptMail({
                shopName: info.shopName,
                customerName: info.customerName,
                title: info.title,
                number: info.number,
                amount: rupees(info.amountPaise),
                balance: info.balancePaise > 0 ? rupees(info.balancePaise) : null,
                paymentId: info.paymentId,
                date: istDate(Date.now()),
                receiptUrl: info.receiptUrl,
                siteUrl: BILLS_ORIGIN,
            }),
        });
    } catch (error) {
        console.error('[pay-receipt] not sent:', (error as Error).message);
    }
}
