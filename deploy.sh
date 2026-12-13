#!/usr/bin/env bash
# ==============================================================================
# TeFa Smart Greenhouse & AWS IoT — One-Click Deploy + Auto Create Database
# Target OS : Ubuntu / Debian (Proxmox VM / LXC / VPS)
# Penggunaan:
#   chmod +x deploy.sh
#   sudo bash deploy.sh
#
# Override konfigurasi via env (opsional):
#   sudo DOMAIN=tefa.sekolah.sch.id DB_PASS=rahasia123 bash deploy.sh
# ==============================================================================

set -euo pipefail

# ------------------------------------------------------------------------------
# Konfigurasi Default (bisa di-override lewat environment variable)
# ------------------------------------------------------------------------------
APP_NAME="${APP_NAME:-tefa}"
APP_DIR="${APP_DIR:-/var/www/tefa}"
DOMAIN="${DOMAIN:-_}"
HTTP_PORT="${HTTP_PORT:-80}"

DB_NAME="${DB_NAME:-tefa_iot}"
DB_USER="${DB_USER:-tefa_user}"
DB_PASS="${DB_PASS:-tefa_secure_pass_2026}"
DB_HOST="${DB_HOST:-localhost}"
DB_PORT="${DB_PORT:-5432}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCHEMA_FILE="${SCHEMA_FILE:-${SCRIPT_DIR}/schema.sql}"
ENV_OUTPUT_DIR="/etc/${APP_NAME}"
ENV_OUTPUT_FILE="${ENV_OUTPUT_DIR}/db.env"

# Warna output terminal
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
CYAN='\033[0;36m'
NC='\033[0m'

log_info()  { echo -e "${CYAN}[INFO]${NC} $*"; }
log_ok()    { echo -e "${GREEN}[OK]${NC}   $*"; }
log_warn()  { echo -e "${YELLOW}[WARN]${NC} $*"; }
log_err()   { echo -e "${RED}[ERR]${NC}  $*" >&2; }

# ------------------------------------------------------------------------------
# 1. Cek hak akses root
# ------------------------------------------------------------------------------
if [[ "${EUID}" -ne 0 ]]; then
    log_err "Script ini harus dijalankan sebagai root (gunakan: sudo bash deploy.sh)"
    exit 1
fi

log_info "Memulai deployment TeFa Smart Greenhouse & AWS IoT..."
log_info "Sumber proyek : ${SCRIPT_DIR}"
log_info "Target web    : ${APP_DIR}"
log_info "Target DB     : ${DB_NAME} (user: ${DB_USER})"

# ------------------------------------------------------------------------------
# 2. Install dependensi sistem (Nginx, PostgreSQL, rsync, curl)
# ------------------------------------------------------------------------------
if ! command -v apt-get >/dev/null 2>&1; then
    log_err "Package manager apt-get tidak ditemukan. Script ini ditujukan untuk Ubuntu/Debian."
    exit 1
fi

log_info "Memeriksa & memasang paket yang dibutuhkan (nginx, postgresql, rsync, curl)..."
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq nginx postgresql postgresql-contrib rsync curl ca-certificates

start_service() {
    local svc="$1"
    if command -v systemctl >/dev/null 2>&1 && systemctl list-unit-files >/dev/null 2>&1; then
        systemctl enable "${svc}" >/dev/null 2>&1 || true
        systemctl restart "${svc}"
    else
        service "${svc}" restart
    fi
}

log_info "Menjalankan layanan PostgreSQL..."
start_service postgresql
log_ok "PostgreSQL aktif."

# ------------------------------------------------------------------------------
# 3. Auto-create Database, Role, dan Schema PostgreSQL
# ------------------------------------------------------------------------------
log_info "Menyiapkan role & database PostgreSQL '${DB_NAME}'..."

# Escape single quote untuk keamanan query SQL
DB_PASS_ESCAPED="${DB_PASS//\'/\'\'}"

# Buat role jika belum ada, atau perbarui password-nya
ROLE_EXISTS=$(su - postgres -c "psql -tAc \"SELECT 1 FROM pg_roles WHERE rolname='${DB_USER}'\"")
if [[ "${ROLE_EXISTS}" != "1" ]]; then
    su - postgres -c "psql -v ON_ERROR_STOP=1 -c \"CREATE ROLE \\\"${DB_USER}\\\" WITH LOGIN PASSWORD '${DB_PASS_ESCAPED}';\""
    log_ok "Role PostgreSQL '${DB_USER}' berhasil dibuat."
else
    su - postgres -c "psql -v ON_ERROR_STOP=1 -c \"ALTER ROLE \\\"${DB_USER}\\\" WITH LOGIN PASSWORD '${DB_PASS_ESCAPED}';\""
    log_ok "Role PostgreSQL '${DB_USER}' sudah ada (password disinkronkan)."
fi

# Buat database jika belum ada
DB_EXISTS=$(su - postgres -c "psql -tAc \"SELECT 1 FROM pg_database WHERE datname='${DB_NAME}'\"")
if [[ "${DB_EXISTS}" != "1" ]]; then
    su - postgres -c "psql -v ON_ERROR_STOP=1 -c \"CREATE DATABASE \\\"${DB_NAME}\\\" OWNER \\\"${DB_USER}\\\";\""
    log_ok "Database PostgreSQL '${DB_NAME}' berhasil dibuat."
else
    su - postgres -c "psql -v ON_ERROR_STOP=1 -c \"ALTER DATABASE \\\"${DB_NAME}\\\" OWNER TO \\\"${DB_USER}\\\";\""
    log_ok "Database PostgreSQL '${DB_NAME}' sudah ada."
fi

# Pastikan hak akses schema public diberikan ke DB_USER (penting untuk PostgreSQL 15+)
su - postgres -c "psql -d '${DB_NAME}' -v ON_ERROR_STOP=1 -c \"GRANT ALL PRIVILEGES ON DATABASE \\\"${DB_NAME}\\\" TO \\\"${DB_USER}\\\"; GRANT ALL ON SCHEMA public TO \\\"${DB_USER}\\\"; ALTER SCHEMA public OWNER TO \\\"${DB_USER}\\\";\""

# Terapkan schema.sql
if [[ -f "${SCHEMA_FILE}" ]]; then
    log_info "Menerapkan skema tabel dari ${SCHEMA_FILE}..."
    # Salin sementara ke /tmp agar user postgres bisa membaca meski repo berada di /root
    TMP_SCHEMA="/tmp/tefa_schema_$$.sql"
    cp "${SCHEMA_FILE}" "${TMP_SCHEMA}"
    chmod 644 "${TMP_SCHEMA}"
    PGPASSWORD="${DB_PASS}" psql -h "${DB_HOST}" -p "${DB_PORT}" -U "${DB_USER}" -d "${DB_NAME}" -v ON_ERROR_STOP=1 -f "${TMP_SCHEMA}"
    rm -f "${TMP_SCHEMA}"
    log_ok "Skema database dari schema.sql berhasil diterapkan."
else
    log_warn "File ${SCHEMA_FILE} tidak ditemukan! Menerapkan skema tabel bawaan..."
    PGPASSWORD="${DB_PASS}" psql -h "${DB_HOST}" -p "${DB_PORT}" -U "${DB_USER}" -d "${DB_NAME}" -v ON_ERROR_STOP=1 <<'SQL'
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
SQL
    log_ok "Skema database bawaan berhasil diterapkan."
fi

# Simpan kredensial DB ke /etc/tefa/db.env untuk dipakai backend/layanan lain
mkdir -p "${ENV_OUTPUT_DIR}"
cat > "${ENV_OUTPUT_FILE}" <<EOF
PGHOST=${DB_HOST}
PGPORT=${DB_PORT}
PGDATABASE=${DB_NAME}
PGUSER=${DB_USER}
PGPASSWORD=${DB_PASS}
DATABASE_URL=postgresql://${DB_USER}:${DB_PASS}@${DB_HOST}:${DB_PORT}/${DB_NAME}
EOF
chmod 600 "${ENV_OUTPUT_FILE}"
log_ok "Konfigurasi koneksi DB disimpan ke ${ENV_OUTPUT_FILE} (chmod 600)."

# ------------------------------------------------------------------------------
# 4. Deploy file Web ke Nginx Web Root
# ------------------------------------------------------------------------------
log_info "Menyalin file web ke ${APP_DIR}..."
mkdir -p "${APP_DIR}"

rsync -av --delete \
    --include='/index.html' \
    --include='/indexViewer.html' \
    --include='/indexAdmin.html' \
    --include='/login.html' \
    --include='/css/' \
    --include='/css/**' \
    --include='/js/' \
    --include='/js/**' \
    --include='/assets/' \
    --include='/assets/**' \
    --include='/img/' \
    --include='/img/**' \
    --include='/favicon.*' \
    --exclude='*' \
    "${SCRIPT_DIR}/" "${APP_DIR}/"

chown -R www-data:www-data "${APP_DIR}"
find "${APP_DIR}" -type d -exec chmod 755 {} \;
find "${APP_DIR}" -type f -exec chmod 644 {} \;
log_ok "File web berhasil di-deploy ke ${APP_DIR}."

# ------------------------------------------------------------------------------
# 5. Konfigurasi Nginx Virtual Host
# ------------------------------------------------------------------------------
NGINX_SITE="/etc/nginx/sites-available/${APP_NAME}"
NGINX_LINK="/etc/nginx/sites-enabled/${APP_NAME}"

log_info "Membuat konfigurasi Nginx di ${NGINX_SITE}..."
cat > "${NGINX_SITE}" <<EOF
server {
    listen ${HTTP_PORT} default_server;
    listen [::]:${HTTP_PORT} default_server;
    server_name ${DOMAIN};

    root ${APP_DIR};
    index index.html indexViewer.html;

    # Security headers
    add_header X-Frame-Options "SAMEORIGIN" always;
    add_header X-Content-Type-Options "nosniff" always;
    add_header Referrer-Policy "strict-origin-when-cross-origin" always;

    # Kompresi Gzip
    gzip on;
    gzip_vary on;
    gzip_min_length 1024;
    gzip_types text/plain text/css application/json application/javascript text/xml application/xml image/svg+xml;

    location / {
        try_files \$uri \$uri/ =404;
    }

    location ~* \.(css|js|svg|png|jpg|jpeg|webp|ico|woff2?)$ {
        expires 7d;
        add_header Cache-Control "public, max-age=604800";
    }

    # Blokir akses ke file tersembunyi (.git, .env, dll.)
    location ~ /\. {
        deny all;
        return 404;
    }
}
EOF

# Aktifkan site TeFa dan nonaktifkan default site jika menggunakan port 80
ln -sf "${NGINX_SITE}" "${NGINX_LINK}"
if [[ "${HTTP_PORT}" == "80" && -L /etc/nginx/sites-enabled/default ]]; then
    rm -f /etc/nginx/sites-enabled/default
fi

nginx -t
start_service nginx
log_ok "Nginx berhasil dikonfigurasi dan dijalankan."

# Buka port di UFW jika firewall UFW aktif
if command -v ufw >/dev/null 2>&1 && ufw status | grep -q "Status: active"; then
    ufw allow "${HTTP_PORT}/tcp" >/dev/null 2>&1 || true
    log_ok "Port ${HTTP_PORT}/tcp dibuka di UFW."
fi

# ------------------------------------------------------------------------------
# 6. Verifikasi Deployment & Database
# ------------------------------------------------------------------------------
log_info "Memverifikasi web & tabel database..."

if curl -fsI "http://127.0.0.1:${HTTP_PORT}/indexViewer.html" >/dev/null 2>&1; then
    log_ok "Web merespons HTTP 200 OK di http://127.0.0.1:${HTTP_PORT}/indexViewer.html"
else
    log_warn "Gagal memverifikasi HTTP lokal. Periksa log Nginx: /var/log/nginx/error.log"
fi

TABLES=$(PGPASSWORD="${DB_PASS}" psql -h "${DB_HOST}" -p "${DB_PORT}" -U "${DB_USER}" -d "${DB_NAME}" -tAc \
    "SELECT string_agg(tablename, ', ' ORDER BY tablename) FROM pg_tables WHERE schemaname = 'public';")
log_ok "Tabel tersedia di database '${DB_NAME}': ${TABLES}"

SERVER_IP=$(hostname -I 2>/dev/null | awk '{print $1}')
SERVER_IP="${SERVER_IP:-127.0.0.1}"

echo ""
echo "=============================================================================="
echo -e "${GREEN} DEPLOYMENT TEFA SMART GREENHOUSE SELESAI!${NC}"
echo "=============================================================================="
echo " Web URL (Viewer) : http://${SERVER_IP}:${HTTP_PORT}/"
echo " Web URL (Admin)  : http://${SERVER_IP}:${HTTP_PORT}/login.html"
echo " Web Root         : ${APP_DIR}"
echo "------------------------------------------------------------------------------"
echo " Database         : PostgreSQL (${DB_HOST}:${DB_PORT})"
echo " DB Name          : ${DB_NAME}"
echo " DB User          : ${DB_USER}"
echo " DB Tables        : ${TABLES}"
echo " DB Env File      : ${ENV_OUTPUT_FILE}"
echo "=============================================================================="
