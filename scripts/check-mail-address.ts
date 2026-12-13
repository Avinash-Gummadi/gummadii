// Self-checks for lib/mail.ts: one plain address only (so one send can't reach many people), PDFs
// only as attachments, and unsubscribe links that can't be forged.
// Run: npx tsx scripts/check-mail-address.ts (no network, sends nothing).
import assert from 'node:assert/strict';
import { cleanEmailAddress, isUnsubscribeSignature, pdfFromBase64, unsubscribeSignature } from '../lib/mail';

assert.equal(cleanEmailAddress('  ravi.stores@gmail.com '), 'ravi.stores@gmail.com');
assert.equal(cleanEmailAddress('a+bills@shop.co.in'), 'a+bills@shop.co.in');
for (const bad of [
    '', 'ravi', 'ravi@', '@gmail.com', 'ravi@gmail', 'ravi@gmail.c',
    'a@b.com,c@d.com', 'a@b.com; c@d.com', 'a@b.com c@d.com', 'Ravi <a@b.com>',
    'group:a@b.com;', 'a@b.com\r\nBcc: x@y.com', '"a"@b.com', `${'a'.repeat(65)}@b.com`,
    `a@${'b'.repeat(250)}.com`, 42, null,
]) {
    assert.equal(cleanEmailAddress(bad), null, `should refuse ${JSON.stringify(bad)}`);
}

const pdf = Buffer.from('%PDF-1.7\n%test').toString('base64');
assert.deepEqual(pdfFromBase64(pdf, 'INV/12 <x>.pdf')?.filename, 'INV12 x.pdf');
assert.equal(pdfFromBase64(pdf, '')?.filename, 'document.pdf');
assert.equal(pdfFromBase64(Buffer.from('<html>').toString('base64'), 'a.pdf'), null, 'not a PDF');
assert.equal(pdfFromBase64('A'.repeat(5_000_000), 'a.pdf'), null, 'too large');

process.env.JWT_SECRET ??= 'self-check-secret';
const sig = unsubscribeSignature('Ravi@Gmail.com');
assert.ok(isUnsubscribeSignature('ravi@gmail.com', sig), 'same address, any case');
assert.ok(!isUnsubscribeSignature('other@gmail.com', sig), 'other address');
assert.ok(!isUnsubscribeSignature('ravi@gmail.com', sig.slice(1)), 'changed signature');

console.log('mail self-checks: all passed');
