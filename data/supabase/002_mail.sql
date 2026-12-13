-- Supabase (Postgres): mail limits and unsubscribes (gummadii lib/mail-limits.ts), 2026-12-13.
-- Run in the Supabase dashboard: SQL Editor -> New query -> paste -> Run.
-- Only adds two new tables; nothing existing changes. Safe to run twice.

BEGIN;

-- Mails each user sent on one India calendar day (at most 100 a day, checked by the server).
CREATE TABLE IF NOT EXISTS mail_daily_counts (
    account_id TEXT    NOT NULL,             -- users.id (same as Azure dbo.users.account_id)
    day        DATE    NOT NULL,             -- India date
    sent       INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (account_id, day)
);

-- Addresses that unsubscribed from marketing mails (stored in lower case).
CREATE TABLE IF NOT EXISTS mail_optouts (
    email      TEXT        PRIMARY KEY,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Only gummadii's server (the database user in DATABASE_URL) uses these tables: no access through
-- Supabase's public API.
ALTER TABLE mail_daily_counts ENABLE ROW LEVEL SECURITY;
ALTER TABLE mail_optouts ENABLE ROW LEVEL SECURITY;

COMMIT;
