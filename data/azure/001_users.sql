EXEC ('
CREATE TABLE dbo.users (
    id                   INT IDENTITY(1,1) NOT NULL,
    name                 NVARCHAR(100)     NULL,
    email                VARCHAR(254)      NULL,
    mobile               VARCHAR(15)       NULL,
    password_hash        VARCHAR(100)      NOT NULL,
    referral_code        VARCHAR(12)       NOT NULL,
    referred_by          INT               NULL,
    wallet_balance_paise INT               NOT NULL CONSTRAINT df_users_wallet  DEFAULT 0,
    status               TINYINT           NOT NULL CONSTRAINT df_users_status  DEFAULT 1,
    created_at           DATETIME2(0)      NOT NULL CONSTRAINT df_users_created DEFAULT SYSUTCDATETIME(),
    CONSTRAINT pk_users               PRIMARY KEY CLUSTERED (id),
    CONSTRAINT uq_users_referral_code UNIQUE (referral_code),
    CONSTRAINT fk_users_referred_by   FOREIGN KEY (referred_by) REFERENCES dbo.users (id),
    CONSTRAINT ck_users_contact       CHECK (email IS NOT NULL OR mobile IS NOT NULL),
    CONSTRAINT ck_users_wallet        CHECK (wallet_balance_paise >= 0),
    CONSTRAINT ck_users_status        CHECK (status IN (1, 2, 3))
);
');
EXEC ('CREATE UNIQUE INDEX ux_users_email  ON dbo.users (email)  WHERE email  IS NOT NULL;');
EXEC ('CREATE UNIQUE INDEX ux_users_mobile ON dbo.users (mobile) WHERE mobile IS NOT NULL;');