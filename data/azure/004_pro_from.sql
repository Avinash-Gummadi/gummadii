-- Azure SQL: Pro start date. An admin can give Pro "from a start date to an end date" (owner's
-- decision 2026-12-02); a start in the future means Pro waits until then.
-- Run in the Azure portal Query editor as the Entra admin, with NOTHING highlighted.
-- All or nothing: if any statement fails, everything is rolled back. Tables are changed in place.

SET XACT_ABORT ON;
BEGIN TRANSACTION;

-- NULL = no start limit (Pro runs from whenever pro_until was set). Pro while
-- (pro_from IS NULL OR pro_from <= now) AND pro_until > now, in UTC.
EXEC ('ALTER TABLE dbo.users ADD pro_from DATETIME2(0) NULL;');
EXEC ('
ALTER TABLE dbo.users ADD CONSTRAINT ck_users_pro_from CHECK (
    pro_from IS NULL OR (pro_until IS NOT NULL AND pro_from < pro_until)
);
');

-- History: the start date an admin set (NULL for payments and for "end Pro").
EXEC ('ALTER TABLE dbo.plan_changes ADD pro_from_after DATETIME2(0) NULL;');

COMMIT TRANSACTION;
