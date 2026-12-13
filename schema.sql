-- ============================================================================
-- TeFa Smart Greenhouse & AWS IoT — PostgreSQL Schema (Proxmox)
-- Jalankan sekali saat inisialisasi database:
--   psql -U tefa_user -d tefa_iot -f schema.sql
-- ============================================================================

CREATE TABLE IF NOT EXISTS users (
    id            BIGSERIAL PRIMARY KEY,
    username      VARCHAR(64) NOT NULL UNIQUE,
    email         VARCHAR(128) UNIQUE,
    password_hash TEXT NOT NULL,
    role          VARCHAR(16) NOT NULL DEFAULT 'admin' CHECK (role IN ('admin', 'viewer')),
    is_active     BOOLEAN NOT NULL DEFAULT TRUE,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS data_sensor (
    id            BIGSERIAL PRIMARY KEY,
    device_id     VARCHAR(64) NOT NULL DEFAULT 'DEV-TSK-01',
    waktu         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    ph            NUMERIC(5, 2),
    ec            NUMERIC(6, 2),
    suhu_air      NUMERIC(5, 2),
    cahaya        DOUBLE PRECISION,
    kelembapan    NUMERIC(5, 2),
    rssi          INTEGER,
    status        BOOLEAN NOT NULL DEFAULT TRUE,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_data_sensor_waktu ON data_sensor (waktu DESC);
CREATE INDEX IF NOT EXISTS idx_data_sensor_id ON data_sensor (id DESC);

CREATE TABLE IF NOT EXISTS data_aws (
    id            BIGSERIAL PRIMARY KEY,
    device_id     VARCHAR(64) NOT NULL DEFAULT 'DEV-TSK-01',
    waktu         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    temperatur    NUMERIC(5, 2),
    kelembapan    NUMERIC(5, 2),
    radiasi       NUMERIC(8, 2),
    par           NUMERIC(8, 2),
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_data_aws_waktu ON data_aws (waktu DESC);
CREATE INDEX IF NOT EXISTS idx_data_aws_id ON data_aws (id DESC);

CREATE TABLE IF NOT EXISTS device_settings (
    key           VARCHAR(64) PRIMARY KEY,
    value         JSONB NOT NULL,
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
