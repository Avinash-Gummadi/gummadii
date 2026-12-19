import { getProDataContainer, storageErrorCode, storageStatus } from '@/lib/azure-blob';

/**
 * WHERE PRO USER DATA LIVES - the only module that decides it.
 *
 * Decided 2026-12-01: everything a Pro user stores in Bills (bills, clients, products, client
 * prices, company details) lives in **Azure Blob Storage**, not Azure SQL:
 * - saving a backup never wakes the SQL database (SQL is billed per second awake, min. ~15 minutes
 *   per wake; Blob never sleeps and costs a fraction of a paisa per read/write);
 * - the data is a per-account document the device already holds; nothing queries inside it.
 * Azure SQL keeps accounts, payments, wallets and plan changes (money needs transactions).
 *
 * Only active Pro accounts read or write here (checked by the route from the login token).
 * Decided 2026-12-02: nothing is ever deleted when Pro ends (no clean-up job, no extra Azure
 * calls): the user keeps their bills on their device as a Free user, and renewing Pro continues
 * from the same backup.
 *
 * Routes call only the functions below, never Blob or SQL directly, so a kind of data can move to
 * SQL later by changing this file alone.
 *
 * Layout (container `AZURE_STORAGE_CONTAINER`): one blob per account and kind, fixed names, so no
 * listing is ever needed:
 *   accounts/<account id>/company.json.gz   company profiles 1-3 (logo, signature): rarely change
 *   accounts/<account id>/records.json.gz   bills, clients, products, client prices
 * The device compresses (gzip) before upload; this server stores the bytes as they are.
 * Each file is overwritten in place: no old copies (blob versioning and soft delete are off).
 * A file is deleted only when the device's data of that kind is empty (deleteProData).
 */

export const PRO_DATA_KINDS = ['company', 'records'] as const;
export type ProDataKind = (typeof PRO_DATA_KINDS)[number];

export function isProDataKind(value: string): value is ProDataKind {
    return (PRO_DATA_KINDS as readonly string[]).includes(value);
}

/** Largest upload accepted, compressed. Vercel allows ~4.5 MB per request/response body. */
export const PRO_DATA_MAX_BYTES = 4 * 1024 * 1024;

const ACCOUNT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function blobName(accountId: string, kind: ProDataKind): string {
    const id = accountId.toLowerCase();
    if (!ACCOUNT_ID.test(id)) throw new Error('Invalid account id');
    return `accounts/${id}/${kind}.json.gz`;
}

/**
 * A missing container is a setup error (AZURE_STORAGE_CONTAINER doesn't match the container's
 * name, or the container was removed), never "this account has no file yet" or "another device
 * saved". Turned into a clear error, which the route logs (Vercel logs) and answers with 500.
 */
function missingContainerError(error: unknown): Error | null {
    if (storageErrorCode(error) !== 'ContainerNotFound') return null;
    return new Error(
        `Blob container "${process.env.AZURE_STORAGE_CONTAINER}" not found: check AZURE_STORAGE_CONTAINER`,
        { cause: error },
    );
}

/** The stored file and its version (ETag), or null if this account has none. One read. */
export async function readProData(
    accountId: string,
    kind: ProDataKind,
): Promise<{ body: Buffer; etag: string } | null> {
    const blob = getProDataContainer().getBlobClient(blobName(accountId, kind));
    try {
        const response = await blob.download();
        const stream = response.readableStreamBody;
        if (!stream || !response.etag) throw new Error('Empty download response');
        const chunks: Buffer[] = [];
        for await (const chunk of stream) {
            chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer));
        }
        return { body: Buffer.concat(chunks), etag: response.etag };
    } catch (error) {
        const setupError = missingContainerError(error);
        if (setupError) throw setupError;
        if (storageStatus(error) === 404) return null;
        throw error;
    }
}

export type WriteProDataResult = { ok: true; etag: string } | { ok: false; reason: 'changed' };

/**
 * Overwrites the file, but only if it is still the version the device last saw:
 * `expectedEtag` = that version, or null when the device has never seen one (then the write
 * succeeds only if no file exists). Otherwise → { ok: false, reason: 'changed' }: another device
 * saved in between; the device downloads, merges and tries again. Nothing is ever silently lost.
 * One write.
 */
export async function writeProData(
    accountId: string,
    kind: ProDataKind,
    body: Uint8Array,
    expectedEtag: string | null,
): Promise<WriteProDataResult> {
    const blob = getProDataContainer().getBlockBlobClient(blobName(accountId, kind));
    try {
        const response = await blob.upload(body, body.byteLength, {
            conditions: expectedEtag ? { ifMatch: expectedEtag } : { ifNoneMatch: '*' },
            blobHTTPHeaders: { blobContentType: 'application/gzip' },
        });
        if (!response.etag) throw new Error('Upload response without ETag');
        return { ok: true, etag: response.etag };
    } catch (error) {
        const setupError = missingContainerError(error);
        if (setupError) throw setupError;
        const status = storageStatus(error);
        // 412: changed since the device's version; 409: exists although the device saw none;
        // 404: gone since the device's version.
        if (status === 412 || status === 409 || status === 404) return { ok: false, reason: 'changed' };
        throw error;
    }
}

/**
 * Deletes the file, only if it is still the version the device last saw (owner, 2026-12-17: when
 * the user deletes everything of a kind, the file goes too). Otherwise → { ok: false }: another
 * device saved or deleted in between; the device downloads, merges and decides again. Deletes are free.
 */
export async function deleteProData(
    accountId: string,
    kind: ProDataKind,
    expectedEtag: string,
): Promise<{ ok: true } | { ok: false; reason: 'changed' }> {
    const blob = getProDataContainer().getBlobClient(blobName(accountId, kind));
    try {
        await blob.delete({ conditions: { ifMatch: expectedEtag } });
        return { ok: true };
    } catch (error) {
        const setupError = missingContainerError(error);
        if (setupError) throw setupError;
        const status = storageStatus(error);
        if (status === 412 || status === 404) return { ok: false, reason: 'changed' };
        throw error;
    }
}

// ─── Razorpay for our users (owner, 2026-12-19) ──────────────────────────────
//
// Each Pro user can connect their own Razorpay account (Razorpay Technology Partner OAuth) so
// their customers pay bills online. Kept in Blob like the backups (never wakes Azure SQL; reads
// and writes are immediate and consistent). `mode` = 'test' (development) or 'live', so test and
// live data never mix. Fixed names, never listed:
//   accounts/<account id>/razorpay-<mode>.sealed      the connection: Razorpay tokens, ENCRYPTED
//                                                     (lib/secret-box.ts); only this server opens it
//   accounts/<account id>/razorpay-inbox-<mode>.json  online payments and refunds not yet brought
//                                                     into the user's devices
//   razorpay-accounts/<mode>/<razorpay account>.json  which of our accounts a Razorpay account is
//                                                     (for Razorpay's "access revoked" webhook)
//   pay/<code>.json                                   a bill's pay link: the bill as the customer
//                                                     sees it, and the online payments made on it
// Every write is conditional on the version read (ETag), so two writers never overwrite each other.

export type RazorpayMode = 'test' | 'live';
export type Versioned<T> = { value: T; etag: string };
export type WriteResult = { ok: true; etag: string } | { ok: false; reason: 'changed' };

const RAZORPAY_ACCOUNT = /^acc_[A-Za-z0-9]{6,32}$/;
export const PAY_CODE = /^[A-Za-z0-9_-]{22}$/;

function accountPath(accountId: string): string {
    const id = accountId.toLowerCase();
    if (!ACCOUNT_ID.test(id)) throw new Error('Invalid account id');
    return `accounts/${id}`;
}

async function readText(name: string): Promise<{ text: string; etag: string } | null> {
    const blob = getProDataContainer().getBlobClient(name);
    try {
        const response = await blob.download();
        const stream = response.readableStreamBody;
        if (!stream || !response.etag) throw new Error('Empty download response');
        const chunks: Buffer[] = [];
        for await (const chunk of stream) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer));
        return { text: Buffer.concat(chunks).toString('utf8'), etag: response.etag };
    } catch (error) {
        const setupError = missingContainerError(error);
        if (setupError) throw setupError;
        if (storageStatus(error) === 404) return null;
        throw error;
    }
}

/** `expectedEtag` null = only if no file exists; 'any' = overwrite whatever is there. */
async function writeText(name: string, text: string, expectedEtag: string | null | 'any', contentType: string): Promise<WriteResult> {
    const blob = getProDataContainer().getBlockBlobClient(name);
    const body = Buffer.from(text, 'utf8');
    try {
        const response = await blob.upload(body, body.byteLength, {
            conditions: expectedEtag === 'any' ? undefined : expectedEtag ? { ifMatch: expectedEtag } : { ifNoneMatch: '*' },
            blobHTTPHeaders: { blobContentType: contentType },
        });
        if (!response.etag) throw new Error('Upload response without ETag');
        return { ok: true, etag: response.etag };
    } catch (error) {
        const setupError = missingContainerError(error);
        if (setupError) throw setupError;
        const status = storageStatus(error);
        if (status === 412 || status === 409 || status === 404) return { ok: false, reason: 'changed' };
        throw error;
    }
}

/** Deletes the file (if `expectedEtag`, only that version). True if it is gone. */
async function removeBlob(name: string, expectedEtag?: string): Promise<boolean> {
    const blob = getProDataContainer().getBlobClient(name);
    try {
        await blob.delete(expectedEtag ? { conditions: { ifMatch: expectedEtag } } : undefined);
        return true;
    } catch (error) {
        const setupError = missingContainerError(error);
        if (setupError) throw setupError;
        const status = storageStatus(error);
        if (status === 404) return true;
        if (status === 412) return false;
        throw error;
    }
}

async function readJson<T>(name: string): Promise<Versioned<T> | null> {
    const file = await readText(name);
    if (!file) return null;
    return { value: JSON.parse(file.text) as T, etag: file.etag };
}

function writeJson(name: string, value: unknown, expectedEtag: string | null | 'any'): Promise<WriteResult> {
    return writeText(name, JSON.stringify(value), expectedEtag, 'application/json');
}

// Connection (sealed text; lib/razorpay-connection.ts seals and opens it).
const connectionName = (accountId: string, mode: RazorpayMode) => `${accountPath(accountId)}/razorpay-${mode}.sealed`;

export async function readRazorpayConnection(accountId: string, mode: RazorpayMode): Promise<{ sealed: string; etag: string } | null> {
    const file = await readText(connectionName(accountId, mode));
    return file ? { sealed: file.text, etag: file.etag } : null;
}

export function writeRazorpayConnection(accountId: string, mode: RazorpayMode, sealed: string, expectedEtag: string | null | 'any'): Promise<WriteResult> {
    return writeText(connectionName(accountId, mode), sealed, expectedEtag, 'application/octet-stream');
}

export function deleteRazorpayConnection(accountId: string, mode: RazorpayMode): Promise<boolean> {
    return removeBlob(connectionName(accountId, mode));
}

// Razorpay account → our account.
function indexName(mode: RazorpayMode, razorpayAccountId: string): string {
    if (!RAZORPAY_ACCOUNT.test(razorpayAccountId)) throw new Error('Invalid Razorpay account id');
    return `razorpay-accounts/${mode}/${razorpayAccountId}.json`;
}

export async function readRazorpayAccountOwner(mode: RazorpayMode, razorpayAccountId: string): Promise<string | null> {
    if (!RAZORPAY_ACCOUNT.test(razorpayAccountId)) return null;
    const file = await readJson<{ accountId?: unknown }>(indexName(mode, razorpayAccountId));
    return typeof file?.value.accountId === 'string' ? file.value.accountId : null;
}

export async function writeRazorpayAccountOwner(mode: RazorpayMode, razorpayAccountId: string, accountId: string): Promise<void> {
    await writeJson(indexName(mode, razorpayAccountId), { accountId: accountId.toLowerCase() }, 'any');
}

export function deleteRazorpayAccountOwner(mode: RazorpayMode, razorpayAccountId: string): Promise<boolean> {
    return removeBlob(indexName(mode, razorpayAccountId));
}

// Inbox (lib/pay-links.ts decides what goes in).
const inboxName = (accountId: string, mode: RazorpayMode) => `${accountPath(accountId)}/razorpay-inbox-${mode}.json`;

export function readRazorpayInbox<T>(accountId: string, mode: RazorpayMode): Promise<Versioned<T> | null> {
    return readJson<T>(inboxName(accountId, mode));
}

export function writeRazorpayInbox(accountId: string, mode: RazorpayMode, value: unknown, expectedEtag: string | null): Promise<WriteResult> {
    return writeJson(inboxName(accountId, mode), value, expectedEtag);
}

// Pay links.
function payLinkName(code: string): string {
    if (!PAY_CODE.test(code)) throw new Error('Invalid pay code');
    return `pay/${code}.json`;
}

export function readPayLinkFile<T>(code: string): Promise<Versioned<T> | null> {
    return PAY_CODE.test(code) ? readJson<T>(payLinkName(code)) : Promise.resolve(null);
}

export function writePayLinkFile(code: string, value: unknown, expectedEtag: string | null): Promise<WriteResult> {
    return writeJson(payLinkName(code), value, expectedEtag);
}

export function deletePayLinkFile(code: string, expectedEtag: string): Promise<boolean> {
    return removeBlob(payLinkName(code), expectedEtag);
}
