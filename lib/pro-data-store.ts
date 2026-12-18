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
