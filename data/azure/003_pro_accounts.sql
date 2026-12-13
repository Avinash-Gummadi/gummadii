-- Azure SQL: accounts moved from Supabase (Pro users, or Free users who topped up the wallet),
-- their plan, payments and wallet history. Run in the Query editor as the Entra admin.
-- All or nothing: if any statement fails, everything is rolled back.
-- dbo.users (001) is changed in place with ALTER; dbo.admins (002) is not touched.

SET XACT_ABORT ON;
BEGIN TRANSACTION;

-- ── dbo.users changes ────────────────────────────────────────────────────────
-- Adding account_id as NOT NULL works only while dbo.users is empty (it is: 0 rows).
-- If it has rows, this stops the script and nothing is changed.
EXEC ('IF EXISTS (SELECT 1 FROM dbo.users) THROW 50001, ''dbo.users has rows: nothing was changed.'', 1;');

-- account_id = the user's id in Supabase (users.id). Same value in the login token.
EXEC ('ALTER TABLE dbo.users ADD account_id UNIQUEIDENTIFIER NOT NULL;');
EXEC ('ALTER TABLE dbo.users ADD CONSTRAINT uq_users_account UNIQUE (account_id);');

-- Referral codes move over from Supabase, where they are 13 characters (VARCHAR(12) is too short).
EXEC ('ALTER TABLE dbo.users DROP CONSTRAINT uq_users_referral_code;');
EXEC ('ALTER TABLE dbo.users ALTER COLUMN referral_code VARCHAR(20) NOT NULL;');
EXEC ('ALTER TABLE dbo.users ADD CONSTRAINT uq_users_referral_code UNIQUE (referral_code);');

-- The referrer may still be a Free user in Supabase, so store their account_id instead of an
-- Azure users.id (which they may not have).
EXEC ('ALTER TABLE dbo.users DROP CONSTRAINT fk_users_referred_by;');
EXEC ('ALTER TABLE dbo.users DROP COLUMN referred_by;');
EXEC ('ALTER TABLE dbo.users ADD referred_by_account UNIQUEIDENTIFIER NULL;');

-- The referral reward is paid once, on this user's first Pro purchase.
EXEC ('ALTER TABLE dbo.users ADD referral_reward_paid BIT NOT NULL CONSTRAINT df_users_ref_paid DEFAULT 0;');

-- Pro while pro_until > now (UTC). Both stay NULL until the first Pro.
EXEC ('ALTER TABLE dbo.users ADD pro_plan VARCHAR(10) NULL, pro_until DATETIME2(0) NULL;');
EXEC ('
ALTER TABLE dbo.users ADD CONSTRAINT ck_users_pro CHECK (
    (pro_plan IS NULL AND pro_until IS NULL)
    OR (pro_plan IN (''monthly'', ''yearly'') AND pro_until IS NOT NULL)
);
');

-- ── New tables ───────────────────────────────────────────────────────────────

-- One row per payment attempt (Razorpay order, or a plan paid fully from the wallet).
-- account_id has no foreign key: a Free user is still in Supabase until the payment succeeds.
-- status: 1 created, 2 paid, 3 failed. price = wallet_used + amount charged by Razorpay.
EXEC ('
CREATE TABLE dbo.payments (
    id                  BIGINT IDENTITY(1,1) NOT NULL,
    account_id          UNIQUEIDENTIFIER     NOT NULL,
    purpose             VARCHAR(20)          NOT NULL,
    price_paise         INT                  NOT NULL,
    wallet_used_paise   INT                  NOT NULL CONSTRAINT df_payments_wallet  DEFAULT 0,
    amount_paise        INT                  NOT NULL,
    razorpay_order_id   VARCHAR(40)          NULL,
    razorpay_payment_id VARCHAR(40)          NULL,
    status              TINYINT              NOT NULL CONSTRAINT df_payments_status  DEFAULT 1,
    created_at          DATETIME2(0)         NOT NULL CONSTRAINT df_payments_created DEFAULT SYSUTCDATETIME(),
    paid_at             DATETIME2(0)         NULL,
    CONSTRAINT pk_payments         PRIMARY KEY CLUSTERED (id),
    CONSTRAINT ck_payments_purpose CHECK (purpose IN (''pro_monthly'', ''pro_yearly'', ''wallet_topup'')),
    CONSTRAINT ck_payments_amounts CHECK (price_paise > 0 AND wallet_used_paise >= 0 AND amount_paise >= 0
                                          AND wallet_used_paise + amount_paise = price_paise),
    CONSTRAINT ck_payments_status  CHECK (status IN (1, 2, 3)),
    CONSTRAINT ck_payments_paid_at CHECK ((status = 2 AND paid_at IS NOT NULL) OR (status <> 2 AND paid_at IS NULL))
);
');
EXEC ('CREATE UNIQUE INDEX ux_payments_order    ON dbo.payments (razorpay_order_id)   WHERE razorpay_order_id   IS NOT NULL;');
EXEC ('CREATE UNIQUE INDEX ux_payments_rzp_pay  ON dbo.payments (razorpay_payment_id) WHERE razorpay_payment_id IS NOT NULL;');
EXEC ('CREATE INDEX ix_payments_account ON dbo.payments (account_id, id);');

-- Every change to a user's Pro end date: from a payment, or by an admin.
-- new_plan: the plan after the change (monthly, yearly, or ended when an admin ends Pro early).
-- The unique index on payment_id means one payment can extend Pro only once (no replays).
EXEC ('
CREATE TABLE dbo.plan_changes (
    id               BIGINT IDENTITY(1,1) NOT NULL,
    user_id          INT                  NOT NULL,
    new_plan         VARCHAR(10)          NOT NULL,
    days             SMALLINT             NOT NULL,
    source           VARCHAR(10)          NOT NULL,
    payment_id       BIGINT               NULL,
    admin_id         SMALLINT             NULL,
    pro_until_before DATETIME2(0)         NULL,
    pro_until_after  DATETIME2(0)         NOT NULL,
    created_at       DATETIME2(0)         NOT NULL CONSTRAINT df_plan_changes_created DEFAULT SYSUTCDATETIME(),
    CONSTRAINT pk_plan_changes         PRIMARY KEY CLUSTERED (id),
    CONSTRAINT fk_plan_changes_user    FOREIGN KEY (user_id)    REFERENCES dbo.users (id),
    CONSTRAINT fk_plan_changes_payment FOREIGN KEY (payment_id) REFERENCES dbo.payments (id),
    CONSTRAINT fk_plan_changes_admin   FOREIGN KEY (admin_id)   REFERENCES dbo.admins (id),
    CONSTRAINT ck_plan_changes_plan    CHECK (new_plan IN (''monthly'', ''yearly'', ''ended'')),
    CONSTRAINT ck_plan_changes_days    CHECK (days >= 0),
    CONSTRAINT ck_plan_changes_source  CHECK ((source = ''payment'' AND payment_id IS NOT NULL AND admin_id IS NULL)
                                           OR (source = ''admin''   AND admin_id IS NOT NULL AND payment_id IS NULL))
);
');
EXEC ('CREATE UNIQUE INDEX ux_plan_changes_payment ON dbo.plan_changes (payment_id) WHERE payment_id IS NOT NULL;');
EXEC ('CREATE INDEX ix_plan_changes_user ON dbo.plan_changes (user_id, id);');

-- Every change to a wallet balance (+ credit, - debit). users.wallet_balance_paise is the running total.
-- reason: moved_in (balance carried over from Supabase), topup, plan_payment, referral_reward, admin_adjust.
-- The unique index means one payment changes a given wallet only once per reason (no replays).
EXEC ('
CREATE TABLE dbo.wallet_transactions (
    id           BIGINT IDENTITY(1,1) NOT NULL,
    user_id      INT                  NOT NULL,
    amount_paise INT                  NOT NULL,
    reason       VARCHAR(20)          NOT NULL,
    payment_id   BIGINT               NULL,
    admin_id     SMALLINT             NULL,
    created_at   DATETIME2(0)         NOT NULL CONSTRAINT df_wallet_tx_created DEFAULT SYSUTCDATETIME(),
    CONSTRAINT pk_wallet_tx         PRIMARY KEY CLUSTERED (id),
    CONSTRAINT fk_wallet_tx_user    FOREIGN KEY (user_id)    REFERENCES dbo.users (id),
    CONSTRAINT fk_wallet_tx_payment FOREIGN KEY (payment_id) REFERENCES dbo.payments (id),
    CONSTRAINT fk_wallet_tx_admin   FOREIGN KEY (admin_id)   REFERENCES dbo.admins (id),
    CONSTRAINT ck_wallet_tx_amount  CHECK (amount_paise <> 0),
    CONSTRAINT ck_wallet_tx_reason  CHECK (reason IN (''moved_in'', ''topup'', ''plan_payment'', ''referral_reward'', ''admin_adjust''))
);
');
EXEC ('CREATE UNIQUE INDEX ux_wallet_tx_payment ON dbo.wallet_transactions (payment_id, reason, user_id) WHERE payment_id IS NOT NULL;');
EXEC ('CREATE INDEX ix_wallet_tx_user ON dbo.wallet_transactions (user_id, id);');

COMMIT TRANSACTION;
