#!/usr/bin/env bash
# ==============================================================================
# TeFa Smart Greenhouse & AWS IoT — Full One-Click Deploy
# Fitur otomatis:
#   1. Auto-create PostgreSQL role, database, dan schema (schema.sql)
#   2. Deploy Backend REST API + Service Pencatat MQTT -> PostgreSQL (systemd)
#   3. Deploy Web Frontend + Nginx Reverse Proxy (/api -> Backend) + HTTPS (TLS)
#   4. Auto-aktifkan Public HTTPS Tunnel (Cloudflare Tunnel systemd) agar Web,
#      Vercel, dan APK Android bisa langsung akses REST API HTTPS dari mana saja
#
# Penggunaan:
#   chmod +x deploy.sh
#   sudo bash deploy.sh
#
# Override opsional via environment variable:
#   sudo DB_PASS=rahasia123 bash deploy.sh
#   sudo CF_TUNNEL_TOKEN=eyJhIjoi... bash deploy.sh    # Named Tunnel permanen
#   sudo ENABLE_TUNNEL=0 DOMAIN=tefa.sekolah.sch.id bash deploy.sh
# ==============================================================================

set -euo pipefail

# ------------------------------------------------------------------------------
# Konfigurasi Default
# ------------------------------------------------------------------------------
APP_NAME="${APP_NAME:-tefa}"
APP_DIR="${APP_DIR:-/var/www/tefa}"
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
# 1. Cek root & OS
# ------------------------------------------------------------------------------
if [[ "${EUID}" -ne 0 ]]; then
    log_err "Script ini harus dijalankan sebagai root (gunakan: sudo bash deploy.sh)"
    exit 1
fi

if ! command -v apt-get >/dev/null 2>&1; then
    log_err "Package manager apt-get tidak ditemukan. Script ini ditujukan untuk Ubuntu/Debian."
    exit 1
fi

if [[ ! -d "${BACKEND_SRC}" || ! -f "${BACKEND_SRC}/server.js" ]]; then
    log_err "Folder backend/ tidak ditemukan di ${BACKEND_SRC}. Pastikan seluruh isi repo sudah di-pull."
    exit 1
fi

log_info "Memulai Full Deployment TeFa Smart Greenhouse (Web + PostgreSQL + REST API + MQTT Logger)..."
log_info "Sumber proyek : ${SCRIPT_DIR}"
log_info "Web root      : ${APP_DIR}"
log_info "Backend dir   : ${BACKEND_DIR}"
log_info "Database      : ${DB_NAME} (user: ${DB_USER})"

# ------------------------------------------------------------------------------
# 2. Install dependensi sistem + Node.js 20 LTS
# ------------------------------------------------------------------------------
log_info "Memasang paket sistem (nginx, postgresql, rsync, curl, openssl)..."
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq nginx postgresql postgresql-contrib rsync curl ca-certificates openssl gnupg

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

log_info "Menjalankan PostgreSQL..."
start_service postgresql
log_ok "PostgreSQL aktif."

# ------------------------------------------------------------------------------
# 3. Auto-create Role, Database, dan Schema PostgreSQL
# ------------------------------------------------------------------------------
log_info "Menyiapkan role & database PostgreSQL '${DB_NAME}'..."
DB_PASS_ESCAPED="${DB_PASS//\'/\'\'}"

ROLE_EXISTS=$(su - postgres -c "psql -tAc \"SELECT 1 FROM pg_roles WHERE rolname='${DB_USER}'\"")
if [[ "${ROLE_EXISTS}" != "1" ]]; then
    su - postgres -c "psql -v ON_ERROR_STOP=1 -c \"CREATE ROLE \\\"${DB_USER}\\\" WITH LOGIN PASSWORD '${DB_PASS_ESCAPED}';\""
    log_ok "Role PostgreSQL '${DB_USER}' berhasil dibuat."
else
    su - postgres -c "psql -v ON_ERROR_STOP=1 -c \"ALTER ROLE \\\"${DB_USER}\\\" WITH LOGIN PASSWORD '${DB_PASS_ESCAPED}';\""
    log_ok "Role PostgreSQL '${DB_USER}' sudah ada (password disinkronkan)."
fi

DB_EXISTS=$(su - postgres -c "psql -tAc \"SELECT 1 FROM pg_database WHERE datname='${DB_NAME}'\"")
if [[ "${DB_EXISTS}" != "1" ]]; then
    su - postgres -c "psql -v ON_ERROR_STOP=1 -c \"CREATE DATABASE \\\"${DB_NAME}\\\" OWNER \\\"${DB_USER}\\\";\""
    log_ok "Database PostgreSQL '${DB_NAME}' berhasil dibuat."
else
    su - postgres -c "psql -v ON_ERROR_STOP=1 -c \"ALTER DATABASE \\\"${DB_NAME}\\\" OWNER TO \\\"${DB_USER}\\\";\""
    log_ok "Database PostgreSQL '${DB_NAME}' sudah ada."
fi

su - postgres -c "psql -d '${DB_NAME}' -v ON_ERROR_STOP=1 -c \"GRANT ALL PRIVILEGES ON DATABASE \\\"${DB_NAME}\\\" TO \\\"${DB_USER}\\\"; GRANT ALL ON SCHEMA public TO \\\"${DB_USER}\\\"; ALTER SCHEMA public OWNER TO \\\"${DB_USER}\\\";\""

if [[ -f "${SCHEMA_FILE}" ]]; then
    log_info "Menerapkan skema tabel dari ${SCHEMA_FILE}..."
    TMP_SCHEMA="/tmp/tefa_schema_$$.sql"
    cp "${SCHEMA_FILE}" "${TMP_SCHEMA}"
    chmod 644 "${TMP_SCHEMA}"
    PGPASSWORD="${DB_PASS}" psql -h "${DB_HOST}" -p "${DB_PORT}" -U "${DB_USER}" -d "${DB_NAME}" -v ON_ERROR_STOP=1 -f "${TMP_SCHEMA}"
    rm -f "${TMP_SCHEMA}"
    log_ok "Skema database berhasil diterapkan."
else
    log_warn "File ${SCHEMA_FILE} tidak ditemukan — tabel akan dibuat otomatis oleh backend saat startup."
fi

# Simpan konfigurasi environment untuk Backend & MQTT Logger
mkdir -p "${ENV_OUTPUT_DIR}"
cat > "${ENV_OUTPUT_FILE}" <<EOF
PGHOST=${DB_HOST}
PGPORT=${DB_PORT}
PGDATABASE=${DB_NAME}
PGUSER=${DB_USER}
PGPASSWORD=${DB_PASS}
DATABASE_URL=postgresql://${DB_USER}:${DB_PASS}@${DB_HOST}:${DB_PORT}/${DB_NAME}
API_HOST=127.0.0.1
API_PORT=${API_PORT}
MQTT_BROKER_URL=${MQTT_BROKER_URL}
MQTT_TOPIC_SENSOR=${MQTT_TOPIC_SENSOR}
MQTT_TOPIC_CONTROL=${MQTT_TOPIC_CONTROL}
MQTT_TOPIC_STATUS=${MQTT_TOPIC_STATUS}
EOF
chmod 600 "${ENV_OUTPUT_FILE}"
log_ok "Konfigurasi backend & DB disimpan ke ${ENV_OUTPUT_FILE} (chmod 600)."

# ------------------------------------------------------------------------------
# 4. Deploy Backend REST API + Service Pencatat MQTT -> PostgreSQL
# ------------------------------------------------------------------------------
log_info "Menyalin & memasang dependensi backend di ${BACKEND_DIR}..."
mkdir -p "${BACKEND_DIR}"
rsync -a --delete --exclude='node_modules' --exclude='.env' "${BACKEND_SRC}/" "${BACKEND_DIR}/"

(
    cd "${BACKEND_DIR}"
    npm install --omit=dev --no-audit --no-fund --silent
)
log_ok "Dependensi backend berhasil terpasang."

if has_systemd; then
    cat > "/etc/systemd/system/${APP_NAME}-api.service" <<EOF
[Unit]
Description=TeFa Smart Greenhouse 24/7 PostgreSQL REST API & MQTT Logger
After=network-online.target postgresql.service
Wants=network-online.target postgresql.service
StartLimitIntervalSec=0

[Service]
Type=simple
WorkingDirectory=${BACKEND_DIR}
EnvironmentFile=${ENV_OUTPUT_FILE}
ExecStart=$(command -v node) ${BACKEND_DIR}/server.js
Restart=always
RestartSec=2
User=root

[Install]
WantedBy=multi-user.target
EOF

    systemctl daemon-reload
    systemctl enable "${APP_NAME}-api.service" >/dev/null 2>&1 || true
    systemctl restart "${APP_NAME}-api.service"
    log_ok "Service systemd '${APP_NAME}-api.service' aktif & berjalan."
else
    log_warn "systemd tidak tersedia — menjalankan backend di background dengan nohup."
    pkill -f "${BACKEND_DIR}/server.js" >/dev/null 2>&1 || true
    set -a
    # shellcheck disable=SC1090
    source "${ENV_OUTPUT_FILE}"
    set +a
    nohup node "${BACKEND_DIR}/server.js" >> "/var/log/${APP_NAME}-api.log" 2>&1 &
fi

# Tunggu backend siap merespons /api/health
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
    log_ok "Backend REST API aktif di http://127.0.0.1:${API_PORT}/api/health"
else
    log_err "Backend belum merespons. Cek log dengan: journalctl -u ${APP_NAME}-api -n 50 --no-pager"
    exit 1
fi

# ------------------------------------------------------------------------------
# 5. Deploy File Web Frontend ke Nginx Web Root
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
    --include='/vendor/' \
    --include='/vendor/**' \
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
# 6. Siapkan Sertifikat TLS Lokal (HTTPS Port 443) & Konfigurasi Nginx
# ------------------------------------------------------------------------------
mkdir -p "${SSL_DIR}"
SSL_CERT="${SSL_DIR}/tefa.crt"
SSL_KEY="${SSL_DIR}/tefa.key"
SERVER_IP=$(hostname -I 2>/dev/null | awk '{print $1}')
SERVER_IP="${SERVER_IP:-127.0.0.1}"

if [[ ! -f "${SSL_CERT}" || ! -f "${SSL_KEY}" ]]; then
    log_info "Membuat sertifikat TLS/HTTPS lokal di ${SSL_DIR}..."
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
    log_ok "Sertifikat HTTPS lokal siap."
fi

NGINX_SITE="/etc/nginx/sites-available/${APP_NAME}"
NGINX_LINK="/etc/nginx/sites-enabled/${APP_NAME}"

log_info "Mengonfigurasi Nginx (Web Static + Reverse Proxy /api -> 127.0.0.1:${API_PORT} + HTTPS)..."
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

    root ${APP_DIR};
    index indexViewer.html index.html;
    absolute_redirect off;
    port_in_redirect off;

    # Security headers
    add_header X-Frame-Options "SAMEORIGIN" always;
    add_header X-Content-Type-Options "nosniff" always;
    add_header Referrer-Policy "strict-origin-when-cross-origin" always;

    # Kompresi Gzip
    gzip on;
    gzip_vary on;
    gzip_min_length 1024;
    gzip_types text/plain text/css application/json application/javascript text/xml application/xml image/svg+xml;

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

    # Server-Sent Events (SSE) 24/7 tanpa buffering agar update sensor instan 0ms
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

    # Reverse proxy REST API PostgreSQL ke Node.js backend
    location /api/ {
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

    location ~* \.(css|js|svg|png|jpg|jpeg|webp|ico|woff2?)$ {
        expires 7d;
        add_header Cache-Control "public, max-age=604800";
    }

    location ~ /\. {
        deny all;
        return 404;
    }
}
EOF

ln -sf "${NGINX_SITE}" "${NGINX_LINK}"
if [[ "${HTTP_PORT}" == "80" && -L /etc/nginx/sites-enabled/default ]]; then
    rm -f /etc/nginx/sites-enabled/default
fi

nginx -t
start_service nginx
log_ok "Nginx aktif di HTTP port ${HTTP_PORT} dan HTTPS port ${HTTPS_PORT}."

if command -v ufw >/dev/null 2>&1 && ufw status | grep -q "Status: active"; then
    ufw allow "${HTTP_PORT}/tcp" >/dev/null 2>&1 || true
    ufw allow "${HTTPS_PORT}/tcp" >/dev/null 2>&1 || true
    log_ok "Port ${HTTP_PORT} & ${HTTPS_PORT} dibuka di UFW."
fi

# ------------------------------------------------------------------------------
# 7. Public HTTPS via Cloudflare Tunnel (opsional, aktif default)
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
        log_ok "cloudflared terpasang di /usr/local/bin/cloudflared."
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
    else
        pkill -f "cloudflared tunnel" >/dev/null 2>&1 || true
        nohup /bin/sh -c "${TUNNEL_CMD} >> ${TUNNEL_LOG} 2>&1" >/dev/null 2>&1 &
    fi

    if [[ -z "${CF_TUNNEL_TOKEN}" ]]; then
        log_info "Menunggu URL HTTPS publik dari Cloudflare Tunnel..."
        for _ in $(seq 1 20); do
            PUBLIC_HTTPS_URL=$(grep -oE 'https://[a-zA-Z0-9-]+\.trycloudflare\.com' "${TUNNEL_LOG}" 2>/dev/null | head -n 1 || true)
            if [[ -n "${PUBLIC_HTTPS_URL}" ]]; then
                break
            fi
            sleep 1
        done
    fi
fi

# ------------------------------------------------------------------------------
# 7b. Pasang 24/7 Watchdog Timer (auto-recovery jika ada service berhenti)
# ------------------------------------------------------------------------------
if has_systemd; then
    log_info "Memasang 24/7 Watchdog Timer (cek PostgreSQL, API, Nginx setiap 2 menit)..."
    cat > "/usr/local/bin/${APP_NAME}-watchdog.sh" <<EOF
#!/usr/bin/env bash
set -u
systemctl is-active --quiet postgresql || systemctl restart postgresql
systemctl is-active --quiet nginx || systemctl restart nginx
if ! curl -fsS --max-time 5 "http://127.0.0.1:${API_PORT}/api/health" >/dev/null 2>&1; then
    systemctl restart "${APP_NAME}-api.service"
fi
if systemctl is-enabled --quiet "${APP_NAME}-tunnel.service" 2>/dev/null; then
    systemctl is-active --quiet "${APP_NAME}-tunnel.service" || systemctl restart "${APP_NAME}-tunnel.service"
fi
EOF
    chmod +x "/usr/local/bin/${APP_NAME}-watchdog.sh"

    cat > "/etc/systemd/system/${APP_NAME}-watchdog.service" <<EOF
[Unit]
Description=TeFa 24/7 Health Watchdog

[Service]
Type=oneshot
ExecStart=/usr/local/bin/${APP_NAME}-watchdog.sh
EOF

    cat > "/etc/systemd/system/${APP_NAME}-watchdog.timer" <<EOF
[Unit]
Description=Run TeFa 24/7 Health Watchdog every 2 minutes

[Timer]
OnBootSec=1min
OnUnitActiveSec=2min
Unit=${APP_NAME}-watchdog.service

[Install]
WantedBy=timers.target
EOF

    systemctl daemon-reload
    systemctl enable --now "${APP_NAME}-watchdog.timer" >/dev/null 2>&1 || true
    log_ok "Watchdog 24/7 aktif (${APP_NAME}-watchdog.timer)."
fi

# ------------------------------------------------------------------------------
# 8. Verifikasi Akhir
# ------------------------------------------------------------------------------
log_info "Memverifikasi Web, REST API, MQTT Logger, dan PostgreSQL..."

if curl -fsI "http://127.0.0.1:${HTTP_PORT}/" >/dev/null 2>&1; then
    log_ok "Web merespons HTTP 200 OK (Clean URLs: /, /login, /admin)."
else
    log_warn "Web lokal belum merespons 200 OK. Cek /var/log/nginx/error.log"
fi

HEALTH_JSON=$(curl -fsS "http://127.0.0.1:${HTTP_PORT}/api/health" 2>/dev/null || echo "")
if [[ -n "${HEALTH_JSON}" ]]; then
    log_ok "REST API via Nginx aktif: ${HEALTH_JSON}"
else
    log_warn "Gagal verifikasi /api/health melalui Nginx."
fi

TABLES=$(PGPASSWORD="${DB_PASS}" psql -h "${DB_HOST}" -p "${DB_PORT}" -U "${DB_USER}" -d "${DB_NAME}" -tAc \
    "SELECT string_agg(tablename, ', ' ORDER BY tablename) FROM pg_tables WHERE schemaname = 'public';")
log_ok "Tabel PostgreSQL '${DB_NAME}': ${TABLES}"

echo ""
echo "=============================================================================="
echo -e "${GREEN} FULL DEPLOYMENT TEFA SMART GREENHOUSE SELESAI!${NC}"
echo "=============================================================================="
if [[ -n "${PUBLIC_HTTPS_URL}" ]]; then
echo -e " Public HTTPS Web : ${GREEN}${PUBLIC_HTTPS_URL}/${NC}"
echo -e " Public HTTPS API : ${GREEN}${PUBLIC_HTTPS_URL}/api${NC}"
echo " Health Check     : ${PUBLIC_HTTPS_URL}/api/health"
echo "------------------------------------------------------------------------------"
elif [[ -n "${CF_TUNNEL_TOKEN}" ]]; then
echo " Cloudflare Tunnel: Aktif (Named Tunnel permanen sesuai dashboard Cloudflare)"
echo "------------------------------------------------------------------------------"
fi
echo " Local Web HTTP   : http://${SERVER_IP}:${HTTP_PORT}/ (Admin: /admin | Login: /login)"
echo " Local Web HTTPS  : https://${SERVER_IP}:${HTTPS_PORT}/"
echo " Local REST API   : http://${SERVER_IP}:${HTTP_PORT}/api/health"
echo " Web Root         : ${APP_DIR}"
echo " Backend Service  : ${APP_NAME}-api.service (24/7 RAM Cache + SSE + MQTT Logger)"
echo " Watchdog 24/7    : ${APP_NAME}-watchdog.timer (auto-recovery tiap 2 menit)"
echo "------------------------------------------------------------------------------"
echo " Database         : PostgreSQL (${DB_HOST}:${DB_PORT})"
echo " DB Name          : ${DB_NAME}"
echo " DB User          : ${DB_USER}"
echo " DB Tables        : ${TABLES}"
echo " Env File         : ${ENV_OUTPUT_FILE}"
echo "------------------------------------------------------------------------------"
echo " Cek log MQTT/API : journalctl -u ${APP_NAME}-api -f"
echo " Cek URL Tunnel   : grep -oE 'https://[a-zA-Z0-9-]+\\.trycloudflare\\.com' ${TUNNEL_LOG}"
echo "=============================================================================="
