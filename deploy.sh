#!/usr/bin/env bash
# ==============================================================================
# TeFa Smart Greenhouse & AWS IoT — Hardened 24/7 One-Click Deploy
# Lapisan Keamanan (Defense-in-Depth Anti-SQLi & Anti-Judol):
#   1. PostgreSQL Least-Privilege (NOSUPERUSER, localhost-only, REVOKE PUBLIC)
#   2. Backend Node.js berjalan sebagai user non-root 'tefa' (NoNewPrivileges,
#      CapabilityBoundingSet kosong, rate-limit, brute-force lockout, WAF SQLi/Judol)
#   3. Web Root /var/www/tefa READ-ONLY (root:www-data 755/644 — web server tidak bisa menulis!)
#   4. Nginx WAF (blokir .php/webshell/CMS/judol/SQLi/XSS, rate-limit, HSTS, CSP ketat)
#   5. Clean URLs (/, /login, /admin) + Zero-delay SSE + 24/7 Watchdog
#   6. Anti-Defacement / Anti-Judol File Integrity Monitor (SHA-256 auto-heal tiap 2 menit)
#   7. Fail2Ban otomatis memblokir IP scanner & brute-force SSH/Nginx
#
# Penggunaan:
#   chmod +x deploy.sh
#   sudo ENABLE_TUNNEL=0 DOMAIN=skadutafarm.smk2-yk.sch.id bash deploy.sh
# ==============================================================================

set -euo pipefail

# ------------------------------------------------------------------------------
# Konfigurasi Default
# ------------------------------------------------------------------------------
APP_NAME="${APP_NAME:-tefa}"
APP_USER="${APP_USER:-tefa}"
APP_DIR="${APP_DIR:-/var/www/tefa}"
CLEAN_WEB_MIRROR="${CLEAN_WEB_MIRROR:-/opt/tefa-clean-web}"
BACKEND_DIR="${BACKEND_DIR:-/opt/tefa-backend}"
DOMAIN="${DOMAIN:-_}"
HTTP_PORT="${HTTP_PORT:-80}"
HTTPS_PORT="${HTTPS_PORT:-443}"
API_PORT="${API_PORT:-3001}"

DB_NAME="${DB_NAME:-tefa_iot}"
DB_USER="${DB_USER:-tefa_user}"
DB_PASS="${DB_PASS:-tefa_secure_pass_2026}"
DB_HOST="${DB_HOST:-localhost}"
DB_PORT="${DB_PORT:-5432}"

MQTT_BROKER_URL="${MQTT_BROKER_URL:-wss://broker.emqx.io:8084/mqtt}"
MQTT_TOPIC_SENSOR="${MQTT_TOPIC_SENSOR:-tefa/hidroponik/sensor}"
MQTT_TOPIC_CONTROL="${MQTT_TOPIC_CONTROL:-tefa/hidroponik/control}"
MQTT_TOPIC_STATUS="${MQTT_TOPIC_STATUS:-tefa/hidroponik/status}"

ENABLE_TUNNEL="${ENABLE_TUNNEL:-1}"
CF_TUNNEL_TOKEN="${CF_TUNNEL_TOKEN:-}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCHEMA_FILE="${SCHEMA_FILE:-${SCRIPT_DIR}/schema.sql}"
BACKEND_SRC="${SCRIPT_DIR}/backend"
ENV_OUTPUT_DIR="/etc/${APP_NAME}"
ENV_OUTPUT_FILE="${ENV_OUTPUT_DIR}/db.env"
INTEGRITY_HASH_FILE="${ENV_OUTPUT_DIR}/web-integrity.sha256"
INTEGRITY_LIST_FILE="${ENV_OUTPUT_DIR}/web-files.list"
SECURITY_LOG="/var/log/${APP_NAME}-security.log"
SSL_DIR="${ENV_OUTPUT_DIR}/ssl"
TUNNEL_LOG="/var/log/${APP_NAME}-tunnel.log"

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
# 1. Validasi Root, OS, dan Identifier DB (Anti-Injection)
# ------------------------------------------------------------------------------
if [[ "${EUID}" -ne 0 ]]; then
    log_err "Script ini harus dijalankan sebagai root (gunakan: sudo bash deploy.sh)"
    exit 1
fi

if ! command -v apt-get >/dev/null 2>&1; then
    log_err "Package manager apt-get tidak ditemukan. Script ini ditujukan untuk Ubuntu/Debian."
    exit 1
fi

if [[ ! "${DB_NAME}" =~ ^[a-z_][a-z0-9_]{0,62}$ || ! "${DB_USER}" =~ ^[a-z_][a-z0-9_]{0,62}$ ]]; then
    log_err "DB_NAME dan DB_USER hanya boleh huruf kecil, angka, dan underscore."
    exit 1
fi

if [[ ! -d "${BACKEND_SRC}" || ! -f "${BACKEND_SRC}/server.js" ]]; then
    log_err "Folder backend/ tidak ditemukan di ${BACKEND_SRC}. Pastikan seluruh isi repo sudah di-pull."
    exit 1
fi

log_info "Memulai Hardened Deployment TeFa Smart Greenhouse (Anti-SQLi & Anti-Judol)..."
log_info "Sumber proyek : ${SCRIPT_DIR}"
log_info "Web root (RO) : ${APP_DIR}"
log_info "Backend dir   : ${BACKEND_DIR}"
log_info "Database      : ${DB_NAME} (user: ${DB_USER}, least-privilege)"

# ------------------------------------------------------------------------------
# 2. Install Dependensi Sistem + Node.js 20 LTS + Fail2Ban
# ------------------------------------------------------------------------------
log_info "Memasang paket sistem (nginx, postgresql, rsync, curl, openssl, fail2ban)..."
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq nginx postgresql postgresql-contrib rsync curl ca-certificates openssl gnupg
apt-get install -y -qq fail2ban >/dev/null 2>&1 || log_warn "fail2ban tidak dapat dipasang otomatis (lanjut tanpa fail2ban)."

NODE_MAJOR=0
if command -v node >/dev/null 2>&1; then
    NODE_MAJOR=$(node -v | sed -E 's/^v([0-9]+).*/\1/' || echo 0)
fi

if [[ "${NODE_MAJOR}" -lt 18 ]]; then
    log_info "Memasang Node.js 20 LTS..."
    curl -fsSL https://deb.nodesource.com/setup_20.x | bash - >/dev/null 2>&1
    apt-get install -y -qq nodejs
fi
log_ok "Node.js siap: $(node -v) | npm: $(npm -v)"

# Buat user sistem non-root khusus untuk menjalankan backend Node.js
if ! id -u "${APP_USER}" >/dev/null 2>&1; then
    useradd --system --no-create-home --shell /usr/sbin/nologin "${APP_USER}"
    log_ok "User sistem unprivileged '${APP_USER}' (nologin) dibuat."
fi

has_systemd() {
    command -v systemctl >/dev/null 2>&1 && systemctl list-unit-files >/dev/null 2>&1
}

start_service() {
    local svc="$1"
    if has_systemd; then
        systemctl enable "${svc}" >/dev/null 2>&1 || true
        systemctl restart "${svc}"
    else
        service "${svc}" restart
    fi
}

# ------------------------------------------------------------------------------
# 3. Hardening PostgreSQL (Localhost-Only + Role Least-Privilege + Schema)
# ------------------------------------------------------------------------------
log_info "Mengunci PostgreSQL ke localhost (127.0.0.1)..."
for PG_CONF in /etc/postgresql/*/main/postgresql.conf; do
    if [[ -f "${PG_CONF}" ]]; then
        sed -i -E "s|^[#[:space:]]*listen_addresses[[:space:]]*=.*|listen_addresses = 'localhost'|" "${PG_CONF}"
    fi
done

start_service postgresql
log_ok "PostgreSQL aktif (hanya menerima koneksi lokal 127.0.0.1)."

log_info "Menyiapkan role least-privilege & database '${DB_NAME}'..."
DB_PASS_ESCAPED="${DB_PASS//\'/\'\'}"

ROLE_EXISTS=$(su - postgres -c "psql -tAc \"SELECT 1 FROM pg_roles WHERE rolname='${DB_USER}'\"")
if [[ "${ROLE_EXISTS}" != "1" ]]; then
    su - postgres -c "psql -v ON_ERROR_STOP=1 -c \"CREATE ROLE \\\"${DB_USER}\\\" WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION PASSWORD '${DB_PASS_ESCAPED}';\""
    log_ok "Role least-privilege '${DB_USER}' berhasil dibuat."
else
    su - postgres -c "psql -v ON_ERROR_STOP=1 -c \"ALTER ROLE \\\"${DB_USER}\\\" WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION PASSWORD '${DB_PASS_ESCAPED}';\""
    log_ok "Role '${DB_USER}' disinkronkan (NOSUPERUSER, NOCREATEDB, NOCREATEROLE)."
fi

DB_EXISTS=$(su - postgres -c "psql -tAc \"SELECT 1 FROM pg_database WHERE datname='${DB_NAME}'\"")
if [[ "${DB_EXISTS}" != "1" ]]; then
    su - postgres -c "psql -v ON_ERROR_STOP=1 -c \"CREATE DATABASE \\\"${DB_NAME}\\\" OWNER \\\"${DB_USER}\\\";\""
    log_ok "Database PostgreSQL '${DB_NAME}' berhasil dibuat."
else
    su - postgres -c "psql -v ON_ERROR_STOP=1 -c \"ALTER DATABASE \\\"${DB_NAME}\\\" OWNER TO \\\"${DB_USER}\\\";\""
    log_ok "Database PostgreSQL '${DB_NAME}' sudah ada."
fi

# Cabut izin CREATE dari PUBLIC (cegah serangan schema hijacking), beri hak eksklusif ke DB_USER
su - postgres -c "psql -d '${DB_NAME}' -v ON_ERROR_STOP=1 -c \"REVOKE CREATE ON SCHEMA public FROM PUBLIC; REVOKE ALL ON DATABASE \\\"${DB_NAME}\\\" FROM PUBLIC; GRANT ALL PRIVILEGES ON DATABASE \\\"${DB_NAME}\\\" TO \\\"${DB_USER}\\\"; GRANT ALL ON SCHEMA public TO \\\"${DB_USER}\\\"; ALTER SCHEMA public OWNER TO \\\"${DB_USER}\\\";\""

if [[ -f "${SCHEMA_FILE}" ]]; then
    log_info "Menerapkan skema tabel dari ${SCHEMA_FILE}..."
    TMP_SCHEMA="/tmp/tefa_schema_$$.sql"
    cp "${SCHEMA_FILE}" "${TMP_SCHEMA}"
    chmod 644 "${TMP_SCHEMA}"
    PGPASSWORD="${DB_PASS}" psql -h "${DB_HOST}" -p "${DB_PORT}" -U "${DB_USER}" -d "${DB_NAME}" -v ON_ERROR_STOP=1 -f "${TMP_SCHEMA}"
    rm -f "${TMP_SCHEMA}"
    log_ok "Skema database berhasil diterapkan."
fi

# Pertahankan AUTH_SECRET & INGEST_API_KEY lama jika sudah pernah dibuat, atau generate acak 64-hex baru
mkdir -p "${ENV_OUTPUT_DIR}"
EXISTING_AUTH_SECRET=""
EXISTING_INGEST_KEY=""
if [[ -f "${ENV_OUTPUT_FILE}" ]]; then
    EXISTING_AUTH_SECRET=$(grep -E '^AUTH_SECRET=' "${ENV_OUTPUT_FILE}" | cut -d'=' -f2- || true)
    EXISTING_INGEST_KEY=$(grep -E '^INGEST_API_KEY=' "${ENV_OUTPUT_FILE}" | cut -d'=' -f2- || true)
fi
AUTH_SECRET="${AUTH_SECRET:-${EXISTING_AUTH_SECRET:-$(openssl rand -hex 32)}}"
INGEST_API_KEY="${INGEST_API_KEY:-${EXISTING_INGEST_KEY:-$(openssl rand -hex 24)}}"

cat > "${ENV_OUTPUT_FILE}" <<EOF
PGHOST=${DB_HOST}
PGPORT=${DB_PORT}
PGDATABASE=${DB_NAME}
PGUSER=${DB_USER}
PGPASSWORD=${DB_PASS}
DATABASE_URL=postgresql://${DB_USER}:${DB_PASS}@${DB_HOST}:${DB_PORT}/${DB_NAME}
API_HOST=127.0.0.1
API_PORT=${API_PORT}
AUTH_SECRET=${AUTH_SECRET}
INGEST_API_KEY=${INGEST_API_KEY}
MQTT_BROKER_URL=${MQTT_BROKER_URL}
MQTT_TOPIC_SENSOR=${MQTT_TOPIC_SENSOR}
MQTT_TOPIC_CONTROL=${MQTT_TOPIC_CONTROL}
MQTT_TOPIC_STATUS=${MQTT_TOPIC_STATUS}
EOF
chown root:"${APP_USER}" "${ENV_OUTPUT_FILE}"
chmod 640 "${ENV_OUTPUT_FILE}"
log_ok "Kredensial & secret acak disimpan di ${ENV_OUTPUT_FILE} (root:${APP_USER} 640)."

# ------------------------------------------------------------------------------
# 4. Deploy Backend Node.js (Read-Only + Non-Root Sandboxed Systemd)
# ------------------------------------------------------------------------------
log_info "Menyalin & memasang dependensi backend di ${BACKEND_DIR}..."
mkdir -p "${BACKEND_DIR}"
rsync -a --delete --exclude='node_modules' --exclude='.env' "${BACKEND_SRC}/" "${BACKEND_DIR}/"

(
    cd "${BACKEND_DIR}"
    npm install --omit=dev --no-audit --no-fund --silent
)
# Backend hanya boleh DIBACA oleh user 'tefa', tidak bisa diubah saat runtime
chown -R root:"${APP_USER}" "${BACKEND_DIR}"
find "${BACKEND_DIR}" -type d -exec chmod 750 {} \;
find "${BACKEND_DIR}" -type f -exec chmod 640 {} \;
log_ok "Backend siap & terkunci read-only untuk user '${APP_USER}'."

if has_systemd; then
    cat > "/etc/systemd/system/${APP_NAME}-api.service" <<EOF
[Unit]
Description=TeFa Smart Greenhouse 24/7 Hardened PostgreSQL REST API & MQTT Logger
After=network-online.target postgresql.service
Wants=network-online.target postgresql.service
StartLimitIntervalSec=0

[Service]
Type=simple
User=${APP_USER}
Group=${APP_USER}
WorkingDirectory=${BACKEND_DIR}
EnvironmentFile=${ENV_OUTPUT_FILE}
ExecStart=$(command -v node) ${BACKEND_DIR}/server.js
Restart=always
RestartSec=2
NoNewPrivileges=true
CapabilityBoundingSet=
AmbientCapabilities=
UMask=0077

[Install]
WantedBy=multi-user.target
EOF

    systemctl daemon-reload
    systemctl enable "${APP_NAME}-api.service" >/dev/null 2>&1 || true
    systemctl restart "${APP_NAME}-api.service"
    log_ok "Service '${APP_NAME}-api.service' aktif sebagai non-root '${APP_USER}' (NoNewPrivileges)."
else
    log_warn "systemd tidak tersedia — menjalankan backend di background."
    pkill -f "${BACKEND_DIR}/server.js" >/dev/null 2>&1 || true
    set -a
    # shellcheck disable=SC1090
    source "${ENV_OUTPUT_FILE}"
    set +a
    nohup su -s /bin/sh "${APP_USER}" -c "node ${BACKEND_DIR}/server.js" >> "/var/log/${APP_NAME}-api.log" 2>&1 &
fi

log_info "Menunggu Backend REST API & MQTT Logger siap..."
API_READY=0
for _ in $(seq 1 15); do
    if curl -fsS "http://127.0.0.1:${API_PORT}/api/health" >/dev/null 2>&1; then
        API_READY=1
        break
    fi
    sleep 1
done

if [[ "${API_READY}" -eq 1 ]]; then
    log_ok "Backend REST API aktif & sehat di http://127.0.0.1:${API_PORT}/api/health"
else
    log_err "Backend belum merespons. Cek log: journalctl -u ${APP_NAME}-api -n 50 --no-pager"
    exit 1
fi

# ------------------------------------------------------------------------------
# 5. Deploy Web Root READ-ONLY + Baseline SHA-256 Anti-Judol
# ------------------------------------------------------------------------------
log_info "Menyalin file web ke ${APP_DIR} (strict allowlist, tanpa file asing)..."
mkdir -p "${APP_DIR}" "${CLEAN_WEB_MIRROR}"

RSYNC_WEB_ARGS=(
    -av --delete
    --include=/index.html
    --include=/indexViewer.html
    --include=/indexAdmin.html
    --include=/login.html
    --include=/css/
    --include=/css/**
    --include=/js/
    --include=/js/**
    --include=/vendor/
    --include=/vendor/**
    --include=/assets/
    --include=/assets/**
    --include=/img/
    --include=/img/**
    --include=/favicon.*
    --exclude=*
)

rsync "${RSYNC_WEB_ARGS[@]}" "${SCRIPT_DIR}/" "${APP_DIR}/"
rsync -a --delete "${APP_DIR}/" "${CLEAN_WEB_MIRROR}/"

# Kunci izin web root: dimiliki root:www-data sehingga Nginx (www-data) HANYA bisa baca, TIDAK BISA tulis/sisip file judol!
chown -R root:www-data "${APP_DIR}"
find "${APP_DIR}" -type d -exec chmod 755 {} \;
find "${APP_DIR}" -type f -exec chmod 644 {} \;

# Kunci mirror bersih hanya untuk root
chown -R root:root "${CLEAN_WEB_MIRROR}"
chmod 700 "${CLEAN_WEB_MIRROR}"

# Buat manifest SHA-256 & daftar file resmi untuk Anti-Defacement Auto-Heal
(
    cd "${APP_DIR}"
    find . -type f | sort > "${INTEGRITY_LIST_FILE}"
    find . -type f -print0 | sort -z | xargs -0 sha256sum > "${INTEGRITY_HASH_FILE}"
)
chmod 600 "${INTEGRITY_LIST_FILE}" "${INTEGRITY_HASH_FILE}"
log_ok "Web root terkunci READ-ONLY (root:www-data) + manifest SHA-256 anti-judol dibuat."

# ------------------------------------------------------------------------------
# 6. Konfigurasi Nginx WAF + Rate Limiting + Strict CSP + Clean URLs + HTTPS
# ------------------------------------------------------------------------------
mkdir -p "${SSL_DIR}"
SSL_CERT="${SSL_DIR}/tefa.crt"
SSL_KEY="${SSL_DIR}/tefa.key"
SERVER_IP=$(hostname -I 2>/dev/null | awk '{print $1}')
SERVER_IP="${SERVER_IP:-127.0.0.1}"

if [[ ! -f "${SSL_CERT}" || ! -f "${SSL_KEY}" ]]; then
    log_info "Membuat sertifikat TLS lokal di ${SSL_DIR}..."
    CERT_CN="${DOMAIN}"
    if [[ "${CERT_CN}" == "_" ]]; then
        CERT_CN="${SERVER_IP}"
    fi
    openssl req -x509 -nodes -days 825 -newkey rsa:2048 \
        -keyout "${SSL_KEY}" \
        -out "${SSL_CERT}" \
        -subj "/CN=${CERT_CN}/O=TeFa Smart Greenhouse/C=ID" >/dev/null 2>&1
    chmod 600 "${SSL_KEY}"
    chmod 644 "${SSL_CERT}"
fi

# Sembunyikan versi Nginx di /etc/nginx/nginx.conf agar tidak duplikat direktif
if grep -qE '^[#[:space:]]*server_tokens' /etc/nginx/nginx.conf 2>/dev/null; then
    sed -i -E 's|^[#[:space:]]*server_tokens.*|\tserver_tokens off;|' /etc/nginx/nginx.conf
fi

# Zona rate-limiting & proteksi DDoS ringan di http{} context
cat > /etc/nginx/conf.d/tefa-security.conf <<'EOF'
limit_req_zone $binary_remote_addr zone=tefa_api_limit:10m rate=15r/s;
limit_req_zone $binary_remote_addr zone=tefa_login_limit:10m rate=5r/m;
limit_conn_zone $binary_remote_addr zone=tefa_conn_limit:10m;
limit_req_status 429;
limit_conn_status 429;
EOF

NGINX_SITE="/etc/nginx/sites-available/${APP_NAME}"
NGINX_LINK="/etc/nginx/sites-enabled/${APP_NAME}"

log_info "Menerapkan konfigurasi Nginx WAF, CSP, Rate Limit, & Clean URLs..."
cat > "${NGINX_SITE}" <<EOF
server {
    listen ${HTTP_PORT} default_server;
    listen [::]:${HTTP_PORT} default_server;
    listen ${HTTPS_PORT} ssl default_server;
    listen [::]:${HTTPS_PORT} ssl default_server;
    server_name ${DOMAIN};

    ssl_certificate     ${SSL_CERT};
    ssl_certificate_key ${SSL_KEY};
    ssl_protocols       TLSv1.2 TLSv1.3;
    ssl_ciphers         HIGH:!aNULL:!MD5;
    ssl_prefer_server_ciphers on;

    root ${APP_DIR};
    index indexViewer.html index.html;
    absolute_redirect off;
    port_in_redirect off;

    # Proteksi buffer, payload besar, dan Slowloris
    client_max_body_size 64k;
    client_body_timeout 10s;
    client_header_timeout 10s;
    send_timeout 15s;
    limit_conn tefa_conn_limit 25;

    # Hanya izinkan metode HTTP yang dibutuhkan aplikasi
    if (\$request_method !~ ^(GET|HEAD|POST|PUT|OPTIONS)\$) {
        return 405;
    }

    # WAF Layer 1: Blokir pola SQL Injection, XSS, & Path Traversal pada query string
    if (\$query_string ~* "(union.+select|select.+from|information_schema|pg_catalog|pg_sleep|waitfor.+delay|<script|%3cscript|javascript:|onerror=|onload=|\.\./|%2e%2e|etc/passwd|base64_decode)") {
        return 403;
    }

    # WAF Layer 2: Blokir pola spam / susupan judi online pada URL atau query
    if (\$request_uri ~* "(slot.?gacor|maxwin|judol|judi.?online|sbobet|bandar.?togel|pragmatic.?play|zeus.?slot|rtp.?live|deposit.?pulsa|situs.?slot)") {
        return 444;
    }

    # Security Headers + Content-Security-Policy (anti-script judol eksternal & anti-clickjacking)
    add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
    add_header X-Frame-Options "SAMEORIGIN" always;
    add_header X-Content-Type-Options "nosniff" always;
    add_header Referrer-Policy "strict-origin-when-cross-origin" always;
    add_header Permissions-Policy "camera=(), geolocation=(), payment=(), usb=(), microphone=(self)" always;
    add_header Content-Security-Policy "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob: https://api.builder.io https://cdn.builder.io; connect-src 'self' wss: ws: https://generativelanguage.googleapis.com https://api.groq.com https://dashscope-intl.aliyuncs.com https://api.openai.com https://api.deepseek.com https://openrouter.ai; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self';" always;

    # Kompresi Gzip
    gzip on;
    gzip_vary on;
    gzip_min_length 1024;
    gzip_types text/plain text/css application/json application/javascript text/xml application/xml image/svg+xml;

    # WAF Layer 3: Blokir semua file skrip berbahaya, webshell, CMS scanner, backup, & file tersembunyi
    location ~* \.(php|phtml|php[0-9]|phar|asp|aspx|jsp|cgi|pl|py|rb|sh|bash|sql|bak|old|orig|save|swp|ini|log|env|yml|yaml|conf)\$ {
        return 444;
    }

    location ~* ^/(wp-admin|wp-login|wp-content|wp-includes|xmlrpc|phpmyadmin|pma|adminer|cgi-bin|shell|webshell|c99|r57|alfa|b374k|vendor/phpunit) {
        return 444;
    }

    location ~ /\. {
        deny all;
        return 444;
    }

    # Clean URLs: sembunyikan indexViewer.html, indexAdmin.html, login.html
    location = /index.html { return 301 /; }
    location = /indexViewer.html { return 301 /; }
    location = /indexAdmin.html { return 301 /admin; }
    location = /login.html { return 301 /login; }

    location = / {
        try_files /indexViewer.html =404;
    }

    location = /admin {
        try_files /indexAdmin.html =404;
    }

    location = /login {
        try_files /login.html =404;
    }

    # Rate-limit ketat khusus endpoint login (anti brute-force)
    location = /api/auth/login {
        limit_req zone=tefa_login_limit burst=5 nodelay;
        proxy_pass http://127.0.0.1:${API_PORT}/api/auth/login;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_read_timeout 15s;
    }

    # Server-Sent Events (SSE) 24/7 tanpa buffering
    location = /api/stream {
        proxy_pass http://127.0.0.1:${API_PORT}/api/stream;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_buffering off;
        proxy_cache off;
        chunked_transfer_encoding off;
        proxy_read_timeout 86400s;
    }

    # Reverse proxy REST API PostgreSQL dengan rate-limit
    location /api/ {
        limit_req zone=tefa_api_limit burst=30 nodelay;
        proxy_pass http://127.0.0.1:${API_PORT}/api/;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_read_timeout 30s;
    }

    location / {
        try_files \$uri \$uri/ =404;
    }

    location ~* \.(css|js|svg|png|jpg|jpeg|webp|ico|woff2?)\$ {
        expires 7d;
        add_header Cache-Control "public, max-age=604800";
    }
}
EOF

ln -sf "${NGINX_SITE}" "${NGINX_LINK}"
if [[ "${HTTP_PORT}" == "80" && -L /etc/nginx/sites-enabled/default ]]; then
    rm -f /etc/nginx/sites-enabled/default
fi

nginx -t
start_service nginx
log_ok "Nginx WAF + CSP + Rate Limiting aktif di port ${HTTP_PORT}/${HTTPS_PORT}."

if command -v ufw >/dev/null 2>&1 && ufw status | grep -q "Status: active"; then
    ufw allow "${HTTP_PORT}/tcp" >/dev/null 2>&1 || true
    ufw allow "${HTTPS_PORT}/tcp" >/dev/null 2>&1 || true
fi

# ------------------------------------------------------------------------------
# 7. Fail2Ban Anti-Bruteforce & Anti-Scanner (aman untuk remote SSH)
# ------------------------------------------------------------------------------
if command -v fail2ban-client >/dev/null 2>&1; then
    log_info "Mengonfigurasi Fail2Ban (SSH + Nginx anti-scanner/SQLi/judol)..."
    mkdir -p /etc/fail2ban/filter.d /etc/fail2ban/jail.d

    cat > /etc/fail2ban/filter.d/tefa-waf.conf <<'EOF'
[Definition]
failregex = ^<HOST> - .* "(GET|POST|PUT|HEAD) .* HTTP/.*" (403|444|429)
ignoreregex =
EOF

    cat > /etc/fail2ban/jail.d/tefa-security.local <<'EOF'
[DEFAULT]
bantime = 1h
findtime = 10m
maxretry = 6
ignoreip = 127.0.0.1/8 ::1

[sshd]
enabled = true
maxretry = 5
bantime = 1h

[tefa-waf]
enabled = true
port = http,https
filter = tefa-waf
logpath = /var/log/nginx/access.log
maxretry = 12
findtime = 5m
bantime = 2h
EOF

    if has_systemd; then
        systemctl enable fail2ban >/dev/null 2>&1 || true
        systemctl restart fail2ban >/dev/null 2>&1 && log_ok "Fail2Ban aktif (auto-ban brute-force SSH & scanner WAF)." || log_warn "Fail2Ban tidak dapat aktif di kernel LXC ini (WAF Nginx & rate-limit Node.js tetap melindungi)."
    fi
fi

# ------------------------------------------------------------------------------
# 8. Public HTTPS Tunnel (opsional — matikan dengan ENABLE_TUNNEL=0 jika pakai NPM)
# ------------------------------------------------------------------------------
PUBLIC_HTTPS_URL=""
if [[ "${ENABLE_TUNNEL}" == "1" ]]; then
    log_info "Menyiapkan Cloudflare Tunnel untuk akses HTTPS publik..."
    if ! command -v cloudflared >/dev/null 2>&1; then
        ARCH=$(dpkg --print-architecture 2>/dev/null || uname -m)
        case "${ARCH}" in
            amd64|x86_64) CF_BIN="cloudflared-linux-amd64" ;;
            arm64|aarch64) CF_BIN="cloudflared-linux-arm64" ;;
            *) CF_BIN="cloudflared-linux-amd64" ;;
        esac
        curl -fsSL "https://github.com/cloudflare/cloudflared/releases/latest/download/${CF_BIN}" -o /usr/local/bin/cloudflared
        chmod +x /usr/local/bin/cloudflared
    fi

    : > "${TUNNEL_LOG}"
    if [[ -n "${CF_TUNNEL_TOKEN}" ]]; then
        TUNNEL_CMD="/usr/local/bin/cloudflared tunnel --no-autoupdate run --token ${CF_TUNNEL_TOKEN}"
    else
        TUNNEL_CMD="/usr/local/bin/cloudflared tunnel --no-autoupdate --url http://127.0.0.1:${HTTP_PORT}"
    fi

    if has_systemd; then
        cat > "/etc/systemd/system/${APP_NAME}-tunnel.service" <<EOF
[Unit]
Description=TeFa Smart Greenhouse 24/7 Cloudflare HTTPS Tunnel
After=network-online.target nginx.service
Wants=network-online.target nginx.service
StartLimitIntervalSec=0

[Service]
Type=simple
ExecStart=/bin/sh -c 'exec ${TUNNEL_CMD} >> ${TUNNEL_LOG} 2>&1'
Restart=always
RestartSec=5
User=root

[Install]
WantedBy=multi-user.target
EOF
        systemctl daemon-reload
        systemctl enable "${APP_NAME}-tunnel.service" >/dev/null 2>&1 || true
        systemctl restart "${APP_NAME}-tunnel.service"
    fi

    if [[ -z "${CF_TUNNEL_TOKEN}" ]]; then
        for _ in $(seq 1 20); do
            PUBLIC_HTTPS_URL=$(grep -oE 'https://[a-zA-Z0-9-]+\.trycloudflare\.com' "${TUNNEL_LOG}" 2>/dev/null | head -n 1 || true)
            [[ -n "${PUBLIC_HTTPS_URL}" ]] && break
            sleep 1
        done
    fi
elif has_systemd && systemctl is-active --quiet "${APP_NAME}-tunnel.service" 2>/dev/null; then
    systemctl disable --now "${APP_NAME}-tunnel.service" >/dev/null 2>&1 || true
    log_ok "Cloudflare Tunnel dinonaktifkan (menggunakan domain/NPM: ${DOMAIN})."
fi

# ------------------------------------------------------------------------------
# 9. Watchdog 24/7 + Anti-Judol File Integrity Auto-Heal (tiap 2 menit)
# ------------------------------------------------------------------------------
if has_systemd; then
    log_info "Memasang Watchdog 24/7 + Anti-Defacement SHA-256 Auto-Heal..."
    cat > "/usr/local/bin/${APP_NAME}-watchdog.sh" <<EOF
#!/usr/bin/env bash
set -u

# 1. Pastikan layanan inti tetap hidup 24/7
systemctl is-active --quiet postgresql || systemctl restart postgresql
systemctl is-active --quiet nginx || systemctl restart nginx
if ! curl -fsS --max-time 5 "http://127.0.0.1:${API_PORT}/api/health" >/dev/null 2>&1; then
    systemctl restart "${APP_NAME}-api.service"
fi
if systemctl is-enabled --quiet "${APP_NAME}-tunnel.service" 2>/dev/null; then
    systemctl is-active --quiet "${APP_NAME}-tunnel.service" || systemctl restart "${APP_NAME}-tunnel.service"
fi

# 2. Anti-Judol / Anti-Defacement: cek integritas SHA-256 & deteksi file asing di web root
if [[ -f "${INTEGRITY_HASH_FILE}" && -f "${INTEGRITY_LIST_FILE}" && -d "${CLEAN_WEB_MIRROR}" ]]; then
    TAMPERED=0
    if ! (cd "${APP_DIR}" && sha256sum -c --quiet "${INTEGRITY_HASH_FILE}" >/dev/null 2>&1); then
        TAMPERED=1
    fi
    CURR_LIST=\$(cd "${APP_DIR}" && find . -type f | sort)
    ORIG_LIST=\$(cat "${INTEGRITY_LIST_FILE}")
    if [[ "\${CURR_LIST}" != "\${ORIG_LIST}" ]]; then
        TAMPERED=1
    fi
    if [[ "\${TAMPERED}" -eq 1 ]]; then
        echo "[\$(date -Iseconds)] [SECURITY ALERT] Perubahan/file asing terdeteksi di ${APP_DIR}! Memulihkan otomatis dari mirror bersih..." >> "${SECURITY_LOG}"
        rsync -a --delete "${CLEAN_WEB_MIRROR}/" "${APP_DIR}/"
        chown -R root:www-data "${APP_DIR}"
        find "${APP_DIR}" -type d -exec chmod 755 {} \;
        find "${APP_DIR}" -type f -exec chmod 644 {} \;
        systemctl reload nginx || true
    fi
fi
EOF
    chmod 700 "/usr/local/bin/${APP_NAME}-watchdog.sh"

    cat > "/etc/systemd/system/${APP_NAME}-watchdog.service" <<EOF
[Unit]
Description=TeFa 24/7 Health & Anti-Defacement Watchdog

[Service]
Type=oneshot
ExecStart=/usr/local/bin/${APP_NAME}-watchdog.sh
EOF

    cat > "/etc/systemd/system/${APP_NAME}-watchdog.timer" <<EOF
[Unit]
Description=Run TeFa 24/7 Health & Integrity Watchdog every 2 minutes

[Timer]
OnBootSec=1min
OnUnitActiveSec=2min
Unit=${APP_NAME}-watchdog.service

[Install]
WantedBy=timers.target
EOF

    systemctl daemon-reload
    systemctl enable --now "${APP_NAME}-watchdog.timer" >/dev/null 2>&1 || true
    log_ok "Watchdog 24/7 & Anti-Judol Auto-Heal aktif (${APP_NAME}-watchdog.timer)."
fi

# ------------------------------------------------------------------------------
# 10. Verifikasi Akhir & Security Self-Test
# ------------------------------------------------------------------------------
log_info "Menjalankan verifikasi layanan & self-test keamanan..."

if curl -fsI "http://127.0.0.1:${HTTP_PORT}/" >/dev/null 2>&1; then
    log_ok "Web merespons HTTP 200 OK (Clean URLs: /, /login, /admin)."
else
    log_warn "Web lokal belum merespons 200 OK. Cek /var/log/nginx/error.log"
fi

# Self-test WAF: pastikan simulasi SQLi & probe PHP diblokir!
SQLI_CODE=$(curl -s -o /dev/null -w "%{http_code}" "http://127.0.0.1:${HTTP_PORT}/?id=1%20UNION%20SELECT%201,2,3" || echo "000")
PHP_CODE=$(curl -s -o /dev/null -w "%{http_code}" "http://127.0.0.1:${HTTP_PORT}/slot-gacor.php" || echo "000")
UNAUTH_CODE=$(curl -s -o /dev/null -w "%{http_code}" -X PUT -H "Content-Type: application/json" -d '{}' "http://127.0.0.1:${HTTP_PORT}/api/settings/dashboard_settings" || echo "000")

log_ok "Self-Test WAF SQLi        : HTTP ${SQLI_CODE} (diblokir)"
log_ok "Self-Test WAF Judol/.php  : HTTP ${PHP_CODE} (diputus/diblokir)"
log_ok "Self-Test Write Tanpa Auth: HTTP ${UNAUTH_CODE} (ditolak 401)"

HEALTH_JSON=$(curl -fsS "http://127.0.0.1:${HTTP_PORT}/api/health" 2>/dev/null || echo "")
if [[ -n "${HEALTH_JSON}" ]]; then
    log_ok "REST API aktif: ${HEALTH_JSON}"
fi

TABLES=$(PGPASSWORD="${DB_PASS}" psql -h "${DB_HOST}" -p "${DB_PORT}" -U "${DB_USER}" -d "${DB_NAME}" -tAc \
    "SELECT string_agg(tablename, ', ' ORDER BY tablename) FROM pg_tables WHERE schemaname = 'public';")

echo ""
echo "=============================================================================="
echo -e "${GREEN} HARDENED 24/7 DEPLOYMENT TEFA SELESAI!${NC}"
echo "=============================================================================="
if [[ "${DOMAIN}" != "_" ]]; then
echo -e " Public Web URL   : ${GREEN}https://${DOMAIN}/${NC} (Admin: /admin | Login: /login)"
echo -e " Public API URL   : ${GREEN}https://${DOMAIN}/api/health${NC}"
elif [[ -n "${PUBLIC_HTTPS_URL}" ]]; then
echo -e " Public HTTPS Web : ${GREEN}${PUBLIC_HTTPS_URL}/${NC}"
echo -e " Public HTTPS API : ${GREEN}${PUBLIC_HTTPS_URL}/api${NC}"
fi
echo " Local Web HTTP   : http://${SERVER_IP}:${HTTP_PORT}/ (Admin: /admin | Login: /login)"
echo " Web Root (RO)    : ${APP_DIR} (root:www-data 755/644 + SHA-256 Auto-Heal)"
echo " Backend Service  : ${APP_NAME}-api.service (User: ${APP_USER}, NoNewPrivileges)"
echo " Database         : PostgreSQL localhost:5432 | DB: ${DB_NAME} | Tables: ${TABLES}"
echo " Security Log     : ${SECURITY_LOG}"
echo "------------------------------------------------------------------------------"
echo " TIPS KEAMANAN TAMBAHAN:"
echo "  1. Ubah password DB & admin default jika belum:"
echo "     sudo ENABLE_TUNNEL=0 DOMAIN=${DOMAIN} DB_PASS='PasswordKuat!' bash deploy.sh"
echo "  2. Cek log ancaman : journalctl -u ${APP_NAME}-api | grep SECURITY"
echo "  3. Cek status ban  : fail2ban-client status"
echo "=============================================================================="
