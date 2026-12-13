-- Supabase (Postgres): "moved" records for users whose account now lives in Azure SQL.
-- Run in the Supabase dashboard: SQL Editor -> New query -> paste -> Run.
-- Safe for the live site: the current code keeps working (every existing row has a password).
--
-- A moved user keeps their row here (email, phone, referral code) so sign-up can still spot
-- duplicates without waking Azure, but the password is removed: login for them checks Azure.
-- The link to Azure is the same id: users.id here = dbo.users.account_id in Azure.

BEGIN;

-- When the account moved to Azure (milliseconds since 1970, like created_at). NULL = not moved.
ALTER TABLE users ADD COLUMN IF NOT EXISTS moved_to_azure_at BIGINT;

-- Moved users have no password here.
ALTER TABLE users ALTER COLUMN password_hash DROP NOT NULL;

-- Exactly one of the two: a password here (not moved), or moved to Azure (no password here).
ALTER TABLE users ADD CONSTRAINT users_password_or_moved
    CHECK ((moved_to_azure_at IS NULL) = (password_hash IS NOT NULL));

COMMIT;
