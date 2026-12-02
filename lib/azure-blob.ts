import { ContainerClient, RestError, StorageSharedKeyCredential } from '@azure/storage-blob';

/**
 * Azure Blob Storage connection (container `AZURE_STORAGE_CONTAINER`, private).
 *
 * Only lib/pro-data-store.ts may use this file: that module decides where each kind of user data
 * lives, so data can move between Blob and SQL later without touching the routes.
 *
 * COST RULES - read before using this file:
 * 1. Blob Storage never sleeps and never wakes Azure SQL. It is billed per operation
 *    (reads cheap, writes a little more) and per GB stored. Call it only when really needed.
 * 2. Never list blobs (billed like a write): every blob has a fixed name per account.
 * 3. Browsers never talk to Storage (no CORS, the account key stays on this server).
 */

function requireEnv(name: string): string {
    const value = process.env[name];
    if (!value) {
        throw new Error(`Missing environment variable ${name} (see .env)`);
    }
    return value;
}

// One client per server process, built lazily (not at import time) so `next build` works without
// the Storage env vars. Stored on globalThis so dev hot reload doesn't build a new one per save.
const globalForBlob = globalThis as unknown as { proDataContainer?: ContainerClient };

export function getProDataContainer(): ContainerClient {
    if (!globalForBlob.proDataContainer) {
        const accountName = requireEnv('AZURE_STORAGE_ACCOUNT_NAME');
        const credential = new StorageSharedKeyCredential(accountName, requireEnv('AZURE_STORAGE_ACCOUNT_KEY'));
        globalForBlob.proDataContainer = new ContainerClient(
            `https://${accountName}.blob.core.windows.net/${requireEnv('AZURE_STORAGE_CONTAINER')}`,
            credential,
        );
    }
    return globalForBlob.proDataContainer;
}

/** HTTP status of a failed Storage call, or undefined for other errors. */
export function storageStatus(error: unknown): number | undefined {
    return error instanceof RestError ? error.statusCode : undefined;
}
