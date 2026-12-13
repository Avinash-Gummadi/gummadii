EXEC ('
CREATE TABLE dbo.admins (
    id            SMALLINT IDENTITY(1,1) NOT NULL,
    name          NVARCHAR(100)          NOT NULL,
    email         VARCHAR(254)           NOT NULL,
    password_hash VARCHAR(100)           NOT NULL,
    status        TINYINT                NOT NULL CONSTRAINT df_admins_status  DEFAULT 1,
    created_at    DATETIME2(0)           NOT NULL CONSTRAINT df_admins_created DEFAULT SYSUTCDATETIME(),
    CONSTRAINT pk_admins        PRIMARY KEY CLUSTERED (id),
    CONSTRAINT uq_admins_email  UNIQUE (email),
    CONSTRAINT ck_admins_status CHECK (status IN (1, 2))
);
');