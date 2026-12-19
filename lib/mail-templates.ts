import type { OutgoingMail } from '@/lib/mail';

/**
 * Every mail's words and look, in one place (sent by lib/mail.ts). Templates take plain text only
 * and escape it, so no value a user typed can add HTML or links to a mail.
 */

type MailContent = Pick<OutgoingMail, 'subject' | 'text' | 'html'>;

type Layout = {
    subject: string;
    heading: string;
    paragraphs: string[];
    /** A small table (first row = column names), e.g. a customer's unpaid bills. */
    table?: string[][];
    /** Lines after the table. */
    after?: string[];
    footer: string;
    /** Shown under the footer as a link (marketing unsubscribe). */
    link?: { label: string; url: string };
    /** A button after the paragraphs (a bill's "Pay now"; only our own pay links, checked by the route). */
    button?: { label: string; url: string };
};

function escapeHtml(text: string): string {
    return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

const P = 'margin:0 0 14px;font-size:15px;line-height:1.55;color:#334155';

/** The shared look: a white card with the same words as plain text. */
function layout({ subject, heading, paragraphs, table, after = [], footer, link, button }: Layout): MailContent {
    const para = (p: string) => `<p style="${P}">${escapeHtml(p).replace(/\n/g, '<br>')}</p>`;
    const tableHtml = table && table.length > 1
        ? `<table role="presentation" style="width:100%;border-collapse:collapse;margin:4px 0 16px;font-size:14px;color:#334155">`
            + table.map((row, i) => `<tr>${row.map((cell, c) => {
                const tag = i === 0 ? 'th' : 'td';
                const align = c === row.length - 1 ? 'right' : 'left';
                const style = `padding:7px 8px;border-bottom:1px solid #e2e8f0;text-align:${align};${i === 0 ? 'font-size:12px;color:#64748b;font-weight:600' : ''}`;
                return `<${tag} style="${style}">${escapeHtml(cell)}</${tag}>`;
            }).join('')}</tr>`).join('')
            + `</table>`
        : '';
    const linkHtml = link
        ? `<p style="margin:6px 0 0;font-size:12px;color:#94a3b8"><a href="${escapeHtml(link.url)}" style="color:#64748b">${escapeHtml(link.label)}</a></p>`
        : '';
    const buttonHtml = button
        ? `<p style="margin:6px 0 18px"><a href="${escapeHtml(button.url)}" style="display:inline-block;background:#13233a;color:#ffffff;text-decoration:none;font-weight:600;font-size:15px;padding:11px 22px;border-radius:8px">${escapeHtml(button.label)}</a></p>`
        : '';
    const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#f1f5f9;font-family:Arial,Helvetica,sans-serif">`
        + `<div style="max-width:600px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:10px;padding:28px">`
        + `<h1 style="margin:0 0 18px;font-size:20px;color:#0f172a">${escapeHtml(heading)}</h1>`
        + paragraphs.map(para).join('') + tableHtml + after.map(para).join('') + buttonHtml
        + `<p style="margin:22px 0 0;font-size:12px;color:#94a3b8">${escapeHtml(footer)}</p>${linkHtml}`
        + `</div></body></html>`;
    const tableText = table && table.length > 1 ? table.map((row) => row.join('  |  ')) : [];
    const text = [heading, '', ...paragraphs, ...(tableText.length ? ['', ...tableText, ''] : []), ...after, ...(button ? ['', `${button.label}: ${button.url}`] : []), '', footer, ...(link ? [`${link.label}: ${link.url}`] : [])].join('\n');
    return { subject, text, html };
}

const shopFooter = (shopName: string) => `Sent with Bills by Gummadii for ${shopName}. Reply to this mail to reach ${shopName}.`;
const OUR_FOOTER = 'Gummadii · gummadii.com';

/** A bill sent to the shop's customer, the PDF attached (user, 2026-12-13: not a reminder). */
export function billMail(d: {
    shopName: string; customerName: string; title: string; date: string; total: string;
    balance?: string | null; dueDate?: string | null; message?: string | null; payUrl?: string | null;
}): MailContent {
    const lines = [`Dear ${d.customerName},`, `Please find attached ${d.title} dated ${d.date} for ${d.total}.`];
    if (d.balance) lines.push(`Balance to pay: ${d.balance}${d.dueDate ? `, due on ${d.dueDate}` : ''}.`);
    if (d.message) lines.push(d.message);
    lines.push(`Thank you,\n${d.shopName}`);
    return layout({
        subject: `${d.title} from ${d.shopName}`, heading: d.title, paragraphs: lines, footer: shopFooter(d.shopName),
        ...(d.payUrl ? { button: { label: 'Pay now', url: d.payUrl } } : {}),
    });
}

/** One reminder per customer: all their unpaid bills that are past due (user, 2026-12-13). */
export function reminderMail(d: {
    shopName: string; customerName: string; total: string;
    bills: { title: string; date: string; dueDate: string; balance: string; payUrl?: string | null }[];
}): MailContent {
    // One bill with a pay link: a Pay now button. Several: each link as a line after the table.
    const links = d.bills.filter((b) => b.payUrl);
    return layout({
        subject: `Payment reminder from ${d.shopName}`,
        heading: 'Payment reminder',
        paragraphs: [`Dear ${d.customerName},`, `This is a friendly reminder that the following ${d.bills.length === 1 ? 'bill is' : 'bills are'} due for payment:`],
        table: [['Bill', 'Date', 'Due on', 'Balance'], ...d.bills.map((b) => [b.title, b.date, b.dueDate, b.balance])],
        after: [
            `Total due: ${d.total}`,
            ...(links.length > 1 ? links.map((b) => `Pay ${b.title}: ${b.payUrl}`) : []),
            'If you have already paid, please ignore this mail.',
            `Thank you,\n${d.shopName}`,
        ],
        footer: shopFooter(d.shopName),
        ...(links.length === 1 ? { button: { label: 'Pay now', url: links[0].payUrl! } } : {}),
    });
}

/** A scheduled report, sent to the user themselves with the PDF attached. */
export function reportMail(d: { reportName: string; periodLabel: string; businessName: string }): MailContent {
    return layout({
        subject: `${d.reportName}: ${d.periodLabel}`,
        heading: d.reportName,
        paragraphs: [`Your scheduled report for ${d.businessName}, ${d.periodLabel}, is attached.`, 'You can change or stop scheduled reports in Bills: Reports → Scheduled.'],
        footer: OUR_FOOTER,
    });
}

/** A mail an admin writes (information or marketing). Paragraphs are split on blank lines. */
export function adminMail(d: { subject: string; message: string; unsubscribeUrl?: string }): MailContent {
    const paragraphs = d.message.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
    return layout({
        subject: d.subject,
        heading: d.subject,
        paragraphs,
        footer: OUR_FOOTER,
        ...(d.unsubscribeUrl ? { link: { label: 'Unsubscribe from these mails', url: d.unsubscribeUrl } } : {}),
    });
}

/** After a customer paid online on a pay link (owner, 2026-12-19): their receipt, the user in CC. */
export function paymentReceiptMail(d: {
    shopName: string; customerName: string; title: string; number: string; amount: string; balance: string | null; paymentId: string; date: string;
    receiptUrl: string; siteUrl: string;
}): MailContent {
    return layout({
        subject: `Payment received: ${d.title} ${d.number}`,
        heading: 'Payment received',
        paragraphs: [`Dear ${d.customerName},`, `${d.shopName} has received your payment of ${d.amount} for ${d.title} ${d.number}.`],
        table: [['Details', ''], ['Amount paid', d.amount], ['Paid on', d.date], ['Razorpay payment id', d.paymentId], ...(d.balance ? [['Balance still due', d.balance]] : [['Balance still due', 'Nil']])],
        after: [`Thank you,\n${d.shopName}`],
        footer: shopFooter(d.shopName),
        // The receipt to see or download, and our site (owner, 2026-12-19).
        button: { label: 'View receipt', url: d.receiptUrl },
        link: { label: 'You paid in a few taps. Your customers can pay you the same way. Try Bills free →', url: d.siteUrl },
    });
}
