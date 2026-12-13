import sql from 'mssql';

/**
 * Azure SQL Database connection (serverless, free offer).
 *
 * COST RULES - read before using this file:
 * 1. The database auto-pauses only after 15 minutes with ZERO open connections.
 *    So this pool keeps no idle connections (min: 0) and closes unused ones after 15s.
 * 2. Every query (even a failed login) wakes a paused database for ~20 minutes.
 *    Call Azure only when the data is really needed: no polling, no health checks,
 *    no queries on page loads that don't need them.
 * 3. Always pass typed parameters (sql.VarChar, sql.Int, ...). An untyped JS string is
 *    sent as NVARCHAR; compared to a VARCHAR column, SQL Server then scans every row
 *    instead of using the index.
 *
 * Supabase (lib/db.ts) is separate and unchanged.
 */

function requireEnv(name: string): string {
    const value = process.env[name];
    if (!value) {
        throw new Error(`Missing environment variable ${name} (see .env)`);
    }
    return value;
}

// Built lazily (not at import time) so `next build` works without Azure env vars.
function buildConfig(): sql.config {
    return {
        server: requireEnv('AZURE_SQL_SERVER'),
        database: requireEnv('AZURE_SQL_DATABASE'),
        port: Number(process.env.AZURE_SQL_PORT ?? 1433),
        user: requireEnv('AZURE_SQL_USER'),
        password: requireEnv('AZURE_SQL_PASSWORD'),
        // Total time allowed to connect, including retries while a paused database resumes (~1 min).
        connectionTimeout: 60_000,
        requestTimeout: 15_000,
        pool: {
            max: 5,
            min: 0,                       // no idle connections kept: lets the database pause
            idleTimeoutMillis: 15_000,    // close an unused connection after 15s
            createTimeoutMillis: 65_000,  // pool defaults are 30s, shorter than a resume
            acquireTimeoutMillis: 70_000,
        },
        options: {
            encrypt: true,
            trustServerCertificate: false,
            // A paused database answers the first login with error 40613 ("not currently
            // available"). The driver treats that as transient and retries the login.
            connectionRetryInterval: 5_000,
            maxRetriesOnTransientErrors: 10,
        },
    };
}

// One pool per server process. Stored on globalThis so Next.js hot reload in dev
// doesn't create a new pool (and new connections) on every file save.
const globalForAzure = globalThis as unknown as {
    azureSqlPool?: Promise<sql.ConnectionPool>;
};

function getPool(): Promise<sql.ConnectionPool> {
    if (!globalForAzure.azureSqlPool) {
        const pool = new sql.ConnectionPool(buildConfig());
        pool.on('error', (err) => console.error('[azure-sql] pool error:', err));

        globalForAzure.azureSqlPool = pool.connect().catch((err) => {
            // Forget the failed pool so the next call tries again from scratch.
            globalForAzure.azureSqlPool = undefined;
            throw err;
        });
    }
    return globalForAzure.azureSqlPool;
}

export type SqlParams = Record<string, { type: sql.ISqlType | (() => sql.ISqlType); value: unknown }>;

/**
 * Runs one SQL batch with typed parameters.
 *
 * Example:
 *   await azureQuery<{ id: number }>(
 *       'SELECT id FROM dbo.users WHERE email = @email',
 *       { email: { type: sql.VarChar(254), value: email } },
 *   );
 *
 * Several SELECTs in one batch come back as result.recordsets (one round trip).
 */
export async function azureQuery<T = Record<string, unknown>>(
    text: string,
    params: SqlParams = {},
): Promise<sql.IResult<T>> {
    const pool = await getPool();
    const request = pool.request();
    for (const [name, { type, value }] of Object.entries(params)) {
        request.input(name, type, value);
    }

    const start = Date.now();
    const result = await request.query<T>(text);
    if (process.env.NODE_ENV === 'development') {
        console.log(`[azure-sql] ${Date.now() - start}ms`, text.replace(/\s+/g, ' ').trim().slice(0, 120));
    }
    return result;
}

export { sql };
