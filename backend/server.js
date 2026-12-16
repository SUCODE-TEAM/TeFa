'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');
const mqtt = require('mqtt');
const dotenv = require('dotenv');

// Muat env dari /etc/tefa/db.env (produksi Proxmox) lalu fallback ke backend/.env
if (fs.existsSync('/etc/tefa/db.env')) {
    dotenv.config({ path: '/etc/tefa/db.env' });
}
dotenv.config({ path: path.join(__dirname, '.env') });

// ==============================================================================
// Konfigurasi Server, PostgreSQL (Parameterized + Timeout), & MQTT 24/7
// ==============================================================================
const PORT = parseInt(process.env.API_PORT || '3001', 10);
const HOST = process.env.API_HOST || '127.0.0.1';
const INGEST_API_KEY = String(process.env.INGEST_API_KEY || '').trim();

const MQTT_CONFIG = {
    brokerUrl: process.env.MQTT_BROKER_URL || 'wss://broker.emqx.io:8084/mqtt',
    sensorTopic: process.env.MQTT_TOPIC_SENSOR || 'tefa/hidroponik/sensor',
    controlTopic: process.env.MQTT_TOPIC_CONTROL || 'tefa/hidroponik/control',
    statusTopic: process.env.MQTT_TOPIC_STATUS || 'tefa/hidroponik/status'
};

const poolConfig = process.env.DATABASE_URL
    ? { connectionString: process.env.DATABASE_URL }
    : {
          host: process.env.PGHOST || 'localhost',
          port: parseInt(process.env.PGPORT || '5432', 10),
          database: process.env.PGDATABASE || 'tefa_iot',
          user: process.env.PGUSER || 'tefa_user',
          password: process.env.PGPASSWORD || 'tefa_secure_pass_2026'
      };

// Hardening koneksi PostgreSQL: timeout query 5 detik (cegah blind SQLi pg_sleep / DoS) + kunci search_path
const pool = new Pool({
    ...poolConfig,
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
    statement_timeout: 5000,
    query_timeout: 5000,
    options: '-c search_path=public'
});

pool.on('error', (err) => {
    console.error('[TeFa DB] Pool error:', err.message);
});

// ==============================================================================
// Hardening Keamanan: WAF Filter, Anti-SQLi, Anti-Judol, & Rate Limiter
// ==============================================================================
const SUSPICIOUS_PROBE_RE = new RegExp(
    [
        // SQL Injection patterns
        '(\\bunion\\b.{0,20}\\bselect\\b)',
        '(\\bselect\\b.{0,30}\\bfrom\\b.{0,30}(information_schema|pg_catalog|pg_shadow|pg_user|users))',
        '(pg_sleep|waitfor\\s+delay|benchmark\\s*\\(|sleep\\s*\\()',
        '(copy\\s+.{0,40}to\\s+program|lo_import|lo_export|pg_read_file)',
        "('\\s*(or|and)\\s*['0-9]+\\s*=\\s*['0-9]+)",
        '(--\\s*$|;\\s*(drop|alter|truncate|delete|insert|update)\\s+)',
        // XSS / Webshell / Path Traversal / CMS scanner patterns
        '(<\\s*script|javascript:|vbscript:|on(error|load|click|mouseover)\\s*=|<\\s*iframe|<\\s*object)',
        '(\\.\\./|%2e%2e|etc/passwd|/proc/self)',
        '(\\.(php|phtml|phar|asp|aspx|jsp|cgi)\\b|wp-admin|wp-login|xmlrpc|phpmyadmin|adminer|eval\\s*\\(|base64_decode|system\\s*\\(|passthru\\s*\\()',
        // Pola spam / susupan judi online (judol)
        '(\\bslot\\s*gacor\\b|\\bmaxwin\\b|\\bjudol\\b|\\bjudi\\s*online\\b|\\bsbobet\\b|\\btogel\\b|\\brtp\\s*live\\b|\\bpragmatic\\s*play\\b|\\bzeus\\s*slot\\b|\\bdeposit\\s*pulsa\\b|\\bsitus\\s*slot\\b|\\bbandar\\s*togel\\b)'
    ].join('|'),
    'i'
);

const ALLOWED_SETTINGS_KEYS = new Set(['dashboard_settings', 'control_config']);

function getClientIp(req) {
    const fwd = req.headers['x-forwarded-for'];
    if (typeof fwd === 'string' && fwd.trim()) {
        return fwd.split(',')[0].trim();
    }
    return req.ip || req.socket?.remoteAddress || 'unknown';
}

function containsDangerousPayload(value, depth = 0) {
    if (depth > 8) return true;
    if (value === null || value === undefined) return false;
    if (typeof value === 'string') {
        if (value.length > 4096) return true;
        return SUSPICIOUS_PROBE_RE.test(value);
    }
    if (Array.isArray(value)) {
        if (value.length > 200) return true;
        return value.some((item) => containsDangerousPayload(item, depth + 1));
    }
    if (typeof value === 'object') {
        const keys = Object.keys(value);
        if (keys.length > 100) return true;
        for (const k of keys) {
            if (k === '__proto__' || k === 'constructor' || k === 'prototype') return true;
            if (SUSPICIOUS_PROBE_RE.test(k)) return true;
            if (containsDangerousPayload(value[k], depth + 1)) return true;
        }
    }
    return false;
}

function sanitizeDeviceId(raw) {
    const cleaned = String(raw || 'DEV-TSK-01').trim().replace(/[^A-Za-z0-9_-]/g, '');
    return (cleaned || 'DEV-TSK-01').slice(0, 40);
}

// In-memory Rate Limiter & Brute-Force Lockout (tanpa dependensi eksternal)
const apiRateMap = new Map();
const loginFailMap = new Map();

function checkRateLimit(map, key, maxHits, windowMs) {
    const now = Date.now();
    let rec = map.get(key);
    if (!rec || now > rec.resetAt) {
        rec = { count: 0, resetAt: now + windowMs };
        map.set(key, rec);
    }
    rec.count += 1;
    return {
        allowed: rec.count <= maxHits,
        remaining: Math.max(0, maxHits - rec.count),
        retryAfterSec: Math.ceil(Math.max(0, rec.resetAt - now) / 1000)
    };
}

// Bersihkan memori rate limiter tiap 5 menit agar RAM tetap kecil 24/7
setInterval(() => {
    const now = Date.now();
    for (const [k, v] of apiRateMap.entries()) {
        if (now > v.resetAt) apiRateMap.delete(k);
    }
    for (const [k, v] of loginFailMap.entries()) {
        if (now > v.resetAt) loginFailMap.delete(k);
    }
}, 5 * 60 * 1000);

// ==============================================================================
// State 24/7 di RAM Server (Instant Render < 5ms saat Web/APK dibuka)
// ==============================================================================
const MAX_CACHE_SENSORS = 600;
const MAX_CACHE_AWS = 500;
const MAX_SSE_CLIENTS = 150;

const liveState = {
    startedAt: new Date().toISOString(),
    ready: false,
    latestSensor: null,
    latestAws: null,
    latestStatus: null,
    controlConfig: null,
    settings: {},
    recentSensors: [],
    recentAws: [],
    minMax24h: {
        minWaterTemp: null,
        maxWaterTemp: null,
        minAirTemp: null,
        maxAirTemp: null
    }
};

const sseClients = new Set();

function broadcastSse(eventName, payload) {
    if (sseClients.size === 0) return;
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
        try {
            res.write(frame);
        } catch {
            sseClients.delete(res);
        }
    }
}

function updateMinMax24h(waterTemp, airTemp) {
    if (typeof waterTemp === 'number' && Number.isFinite(waterTemp)) {
        if (liveState.minMax24h.minWaterTemp === null || waterTemp < liveState.minMax24h.minWaterTemp) {
            liveState.minMax24h.minWaterTemp = waterTemp;
        }
        if (liveState.minMax24h.maxWaterTemp === null || waterTemp > liveState.minMax24h.maxWaterTemp) {
            liveState.minMax24h.maxWaterTemp = waterTemp;
        }
    }
    if (typeof airTemp === 'number' && Number.isFinite(airTemp) && airTemp > 0) {
        if (liveState.minMax24h.minAirTemp === null || airTemp < liveState.minMax24h.minAirTemp) {
            liveState.minMax24h.minAirTemp = airTemp;
        }
        if (liveState.minMax24h.maxAirTemp === null || airTemp > liveState.minMax24h.maxAirTemp) {
            liveState.minMax24h.maxAirTemp = airTemp;
        }
    }
}

function buildLiveSnapshot() {
    return {
        ok: true,
        latestSensor: liveState.latestSensor,
        latestAws: liveState.latestAws,
        latestStatus: liveState.latestStatus,
        controlConfig: liveState.controlConfig,
        minMax24h: liveState.minMax24h,
        mqtt: {
            connected: mqttState.connected,
            lastMessageAt: mqttState.lastMessageAt,
            totalLogged: mqttState.totalLogged
        },
        serverUptimeSec: Math.floor(process.uptime()),
        serverTime: new Date().toISOString()
    };
}

// ==============================================================================
// Utilitas Keamanan Password & Token (scrypt + HMAC-SHA256 timingSafeEqual)
// ==============================================================================
const TOKEN_SECRET = process.env.AUTH_SECRET || crypto.createHash('sha256')
    .update((process.env.DATABASE_URL || process.env.PGPASSWORD || crypto.randomBytes(32).toString('hex')) + '_tefa_auth_v2')
    .digest('hex');

function hashPassword(plain) {
    const salt = crypto.randomBytes(16).toString('hex');
    const derived = crypto.scryptSync(String(plain), salt, 64).toString('hex');
    return `scrypt:${salt}:${derived}`;
}

function verifyPassword(plain, stored) {
    if (!stored || typeof stored !== 'string') return false;
    if (stored.startsWith('scrypt:')) {
        const parts = stored.split(':');
        if (parts.length !== 3) return false;
        const salt = parts[1];
        const expectedHex = parts[2];
        const derivedBuf = crypto.scryptSync(String(plain), salt, 64);
        const expectedBuf = Buffer.from(expectedHex, 'hex');
        if (derivedBuf.length !== expectedBuf.length) return false;
        return crypto.timingSafeEqual(derivedBuf, expectedBuf);
    }
    return false;
}

function safeStringEqual(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
    const bufA = Buffer.from(a);
    const bufB = Buffer.from(b);
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
}

function createAuthToken(user) {
    const payload = {
        id: Number(user.id),
        username: user.username,
        role: user.role,
        iat: Date.now(),
        exp: Date.now() + 24 * 60 * 60 * 1000 // 24 jam
    };
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(body).digest('base64url');
    return `${body}.${sig}`;
}

function verifyAuthToken(token) {
    if (!token || typeof token !== 'string' || !token.includes('.')) return null;
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [body, sig] = parts;
    if (!body || !sig) return null;
    const expectedSig = crypto.createHmac('sha256', TOKEN_SECRET).update(body).digest('base64url');
    if (!safeStringEqual(sig, expectedSig)) return null;
    try {
        const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
        if (!parsed.exp || Date.now() > parsed.exp) return null;
        return parsed;
    } catch {
        return null;
    }
}

function extractBearerToken(req) {
    const authHeader = String(req.headers.authorization || '');
    return authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
}

function requireAdminAuth(req, res, next) {
    const token = extractBearerToken(req);
    const user = verifyAuthToken(token);
    if (!user || user.role !== 'admin') {
        return res.status(401).json({ ok: false, error: 'Akses ditolak. Login admin diperlukan.' });
    }
    req.authUser = user;
    return next();
}

function requireIngestOrAdmin(req, res, next) {
    const apiKey = String(req.headers['x-api-key'] || '').trim();
    if (INGEST_API_KEY && safeStringEqual(apiKey, INGEST_API_KEY)) {
        return next();
    }
    return requireAdminAuth(req, res, next);
}

// ==============================================================================
// Format Baris PostgreSQL
// ==============================================================================
function formatSensorRow(r) {
    return {
        id: Number(r.id),
        device_id: sanitizeDeviceId(r.device_id),
        waktu: r.waktu,
        ph: r.ph !== null ? Number(r.ph) : null,
        ec: r.ec !== null ? Number(r.ec) : null,
        suhu_air: r.suhu_air !== null ? Number(r.suhu_air) : null,
        cahaya: r.cahaya !== null ? Number(r.cahaya) : null,
        kelembapan: r.kelembapan !== null ? Number(r.kelembapan) : null,
        rssi: r.rssi !== null ? Number(r.rssi) : null,
        status: Boolean(r.status)
    };
}

function formatAwsRow(r) {
    return {
        id: Number(r.id),
        device_id: sanitizeDeviceId(r.device_id),
        waktu: r.waktu,
        temperatur: r.temperatur !== null ? Number(r.temperatur) : null,
        kelembapan: r.kelembapan !== null ? Number(r.kelembapan) : null,
        radiasi: r.radiasi !== null ? Number(r.radiasi) : null,
        par: r.par !== null ? Number(r.par) : null
    };
}

// ==============================================================================
// Inisialisasi Schema, Seed Admin, & Hydrate RAM 24/7 dari PostgreSQL
// ==============================================================================
let activeThresholds = {
    phMin: 5.5,
    phMax: 6.5,
    ecMin: 1.0,
    ecMax: 2.5,
    tempMin: 20,
    tempMax: 30,
    humMin: 50,
    humMax: 85
};

function applyThresholdUpdate(obj) {
    if (!obj || typeof obj !== 'object') return;
    const t = obj.threshold && typeof obj.threshold === 'object' ? obj.threshold : obj;
    const num = (v, min, max) => {
        const n = Number(String(v ?? '').replace(',', '.'));
        return Number.isFinite(n) && n >= min && n <= max ? n : null;
    };
    const phMin = num(t.ph_min ?? t.phMin, 0, 14);
    const phMax = num(t.ph_max ?? t.phMax, 0, 14);
    const ecMin = num(t.ec_min ?? t.ecMin, 0, 20);
    const ecMax = num(t.ec_max ?? t.ecMax, 0, 20);
    const tempMin = num(t.temp_min ?? t.tempMin, -10, 80);
    const tempMax = num(t.temp_max ?? t.tempMax, -10, 80);
    const humMin = num(t.hum_min ?? t.humMin, 0, 100);
    const humMax = num(t.hum_max ?? t.humMax, 0, 100);

    if (phMin !== null) activeThresholds.phMin = phMin;
    if (phMax !== null) activeThresholds.phMax = phMax;
    if (ecMin !== null) activeThresholds.ecMin = ecMin;
    if (ecMax !== null) activeThresholds.ecMax = ecMax;
    if (tempMin !== null) activeThresholds.tempMin = tempMin;
    if (tempMax !== null) activeThresholds.tempMax = tempMax;
    if (humMin !== null) activeThresholds.humMin = humMin;
    if (humMax !== null) activeThresholds.humMax = humMax;
}

async function hydrateLiveStateFromDb() {
    const [sensorRes, awsRes, settingsRes, mmSensorRes, mmAwsRes] = await Promise.all([
        pool.query(
            `SELECT id, device_id, waktu, ph, ec, suhu_air, cahaya, kelembapan, rssi, status
             FROM data_sensor
             ORDER BY id DESC
             LIMIT $1`,
            [MAX_CACHE_SENSORS]
        ),
        pool.query(
            `SELECT id, device_id, waktu, temperatur, kelembapan, radiasi, par
             FROM data_aws
             ORDER BY id DESC
             LIMIT $1`,
            [MAX_CACHE_AWS]
        ),
        pool.query(`SELECT key, value FROM device_settings`),
        pool.query(
            `SELECT MIN(suhu_air) AS min_wt, MAX(suhu_air) AS max_wt
             FROM data_sensor
             WHERE waktu >= NOW() - INTERVAL '24 hours' AND suhu_air IS NOT NULL`
        ),
        pool.query(
            `SELECT MIN(temperatur) AS min_at, MAX(temperatur) AS max_at
             FROM data_aws
             WHERE waktu >= NOW() - INTERVAL '24 hours' AND temperatur IS NOT NULL AND temperatur > 0`
        )
    ]);

    liveState.recentSensors = sensorRes.rows.map(formatSensorRow);
    liveState.recentAws = awsRes.rows.map(formatAwsRow);
    liveState.latestSensor = liveState.recentSensors[0] || null;
    liveState.latestAws = liveState.recentAws[0] || null;

    liveState.settings = {};
    for (const row of settingsRes.rows) {
        liveState.settings[row.key] = row.value;
        if (row.key === 'control_config') {
            liveState.controlConfig = row.value;
            applyThresholdUpdate(row.value);
        } else if (row.key === 'dashboard_settings') {
            applyThresholdUpdate(row.value);
        } else if (row.key === 'last_device_status') {
            liveState.latestStatus = row.value;
        }
    }

    const mmS = mmSensorRes.rows[0] || {};
    const mmA = mmAwsRes.rows[0] || {};
    liveState.minMax24h = {
        minWaterTemp: mmS.min_wt !== null && mmS.min_wt !== undefined ? Number(mmS.min_wt) : (liveState.latestSensor?.suhu_air ?? null),
        maxWaterTemp: mmS.max_wt !== null && mmS.max_wt !== undefined ? Number(mmS.max_wt) : (liveState.latestSensor?.suhu_air ?? null),
        minAirTemp: mmA.min_at !== null && mmA.min_at !== undefined ? Number(mmA.min_at) : (liveState.latestAws?.temperatur ?? null),
        maxAirTemp: mmA.max_at !== null && mmA.max_at !== undefined ? Number(mmA.max_at) : (liveState.latestAws?.temperatur ?? null)
    };

    liveState.ready = true;
    console.log(
        `[TeFa RAM State] Siap 24/7 (${liveState.recentSensors.length} sensor, ${liveState.recentAws.length} AWS ter-cache di RAM).`
    );
}

async function initDatabase() {
    await pool.query(`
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
    `);

    const defaultAdmins = [
        { username: 'admin', email: 'admin@tefa.id', password: process.env.ADMIN_DEFAULT_PASSWORD || 'admin123' },
        { username: 'tefa', email: 'tefa@tefa.id', password: process.env.TEFA_DEFAULT_PASSWORD || 'mappi32' }
    ];

    for (const acc of defaultAdmins) {
        const hash = hashPassword(acc.password);
        await pool.query(
            `INSERT INTO users (username, email, password_hash, role, is_active)
             VALUES ($1, $2, $3, 'admin', TRUE)
             ON CONFLICT (username) DO NOTHING`,
            [acc.username, acc.email, hash]
        );
    }

    await hydrateLiveStateFromDb();
    console.log('[TeFa DB] PostgreSQL siap & akun admin terverifikasi.');
}

// ==============================================================================
// Parser & Validasi Ketat Payload Sensor (Anti-Poisoning / Anti-Spam)
// ==============================================================================
function toBoundedNumber(v, min, max) {
    if (v === undefined || v === null || v === '') return null;
    const n = Number(String(v).replace(',', '.'));
    if (!Number.isFinite(n) || n < min || n > max) return null;
    return n;
}

function resolveReliableTimestamp(rawTs) {
    const now = Date.now();
    if (!rawTs) return new Date(now);
    const parsed = new Date(rawTs);
    if (Number.isNaN(parsed.getTime())) return new Date(now);
    if (Math.abs(now - parsed.getTime()) > 24 * 60 * 60 * 1000) {
        return new Date(now);
    }
    return parsed;
}

function parseSensorPayload(raw) {
    if (!raw || typeof raw !== 'object' || containsDangerousPayload(raw)) return null;
    let payload = raw;
    if (payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)) {
        payload = { ...payload, ...payload.data };
    } else if (payload.d && typeof payload.d === 'object' && !Array.isArray(payload.d)) {
        payload = { ...payload, ...payload.d };
    }

    const deviceId = sanitizeDeviceId(payload.device_id || payload.clientId || 'DEV-TSK-01');
    const waktu = resolveReliableTimestamp(payload.timestamp || payload.time);

    let ph = null;
    let ec = null;
    let waterTemp = null;
    let light = null;
    let airTemp = null;
    let airHum = null;
    let rssi = null;

    if (Array.isArray(payload.sensors)) {
        const map = {};
        for (const s of payload.sensors.slice(0, 32)) {
            if (s && typeof s.id === 'string') map[s.id] = s;
        }
        const pick = (ids, min, max) => {
            for (const id of ids) {
                if (map[id]) {
                    const n = toBoundedNumber(map[id].value, min, max);
                    if (n !== null) return n;
                }
            }
            return null;
        };

        ph = pick(['SNS-PH-001', '001pH'], 0, 14);
        ec = pick(['SNS-EC-002', '002EC'], 0, 30);
        light = pick(['SNS-BH-003', '003bh1750'], 0, 200000);
        waterTemp = pick(['SNS-WT-005', '005sensorair', 'SNS-WT-006'], -20, 100);
        rssi = pick(['TEL-WIFI-001', 'kekuatan_wiFi'], -130, 0);

        const aht = map['SNS-AHT-004'];
        if (aht) {
            airTemp = toBoundedNumber(aht.temperature !== undefined ? aht.temperature : aht.value, -40, 90);
            airHum = toBoundedNumber(aht.humidity, 0, 100);
        }
        if (airTemp === null) airTemp = pick(['004aht20_temp'], -40, 90);
        if (airHum === null) airHum = pick(['004aht20_hum'], 0, 100);
    } else {
        const getFirst = (keys, min, max) => {
            for (const k of keys) {
                const n = toBoundedNumber(payload[k], min, max);
                if (n !== null) return n;
            }
            return null;
        };

        ph = getFirst(['ph', 'pH', 'PH', 'ph_value', '001pH', 'sensor_ph'], 0, 14);
        ec = getFirst(['ec', 'EC', 'ec_value', '002EC', 'sensor_ec'], 0, 30);
        if (ec === null) {
            const tds = getFirst(['tds', 'TDS', 'ppm', 'PPM'], 0, 20000);
            if (tds !== null) ec = tds > 15 ? Number((tds / 640).toFixed(2)) : tds;
        }
        light = getFirst(['light', 'lux', 'Lux', 'bh1750', 'cahaya', '003bh1750', 'intensitas_cahaya'], 0, 200000);
        airTemp = getFirst(['air_temp', 'airTemp', 'temp', 'temperature', 'temperatur', 'suhu_udara', 'suhu', '004aht20_temp'], -40, 90);
        airHum = getFirst(['hum', 'humidity', 'air_hum', 'airHum', 'kelembapan', 'kelembaban', '004aht20_hum'], 0, 100);
        waterTemp = getFirst(['water_temp', 'waterTemp', 'temp_water', 'suhu_air', '005sensorair', 'tandon_temp'], -20, 100);
        rssi = getFirst(['wifi', 'wifi_rssi', 'rssi', 'kekuatan_wiFi', 'signal'], -130, 0);
    }

    const hasAnySensor = [ph, ec, waterTemp, light, airTemp, airHum].some((v) => v !== null);
    if (!hasAnySensor) return null;

    const isWarn =
        (ph !== null && (ph < activeThresholds.phMin || ph > activeThresholds.phMax)) ||
        (ec !== null && (ec < activeThresholds.ecMin || ec > activeThresholds.ecMax)) ||
        (waterTemp !== null && (waterTemp < activeThresholds.tempMin || waterTemp > activeThresholds.tempMax)) ||
        (airHum !== null && (airHum < activeThresholds.humMin || airHum > activeThresholds.humMax));

    return {
        deviceId,
        waktu,
        ph: ph !== null ? Number(ph.toFixed(2)) : null,
        ec: ec !== null ? Number(ec.toFixed(2)) : null,
        suhuAir: waterTemp !== null ? Number(waterTemp.toFixed(2)) : null,
        cahaya: light !== null ? Number(light.toFixed(2)) : null,
        airTemp: airTemp !== null ? Number(airTemp.toFixed(2)) : null,
        kelembapan: airHum !== null ? Number(airHum.toFixed(2)) : null,
        radiasi: light !== null ? Number((light * 0.0079).toFixed(2)) : null,
        par: light !== null ? Number((light * 0.0185).toFixed(2)) : null,
        rssi: rssi !== null ? Math.round(rssi) : null,
        status: !isWarn
    };
}

async function saveParsedTelemetry(parsed) {
    const sensorRes = await pool.query(
        `INSERT INTO data_sensor (device_id, waktu, ph, ec, suhu_air, cahaya, kelembapan, rssi, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING id, device_id, waktu, ph, ec, suhu_air, cahaya, kelembapan, rssi, status`,
        [
            parsed.deviceId,
            parsed.waktu,
            parsed.ph,
            parsed.ec,
            parsed.suhuAir,
            parsed.cahaya,
            parsed.kelembapan,
            parsed.rssi,
            parsed.status
        ]
    );
    const formattedSensor = formatSensorRow(sensorRes.rows[0]);

    let formattedAws = null;
    if (parsed.airTemp !== null || parsed.kelembapan !== null || parsed.radiasi !== null) {
        const awsRes = await pool.query(
            `INSERT INTO data_aws (device_id, waktu, temperatur, kelembapan, radiasi, par)
             VALUES ($1, $2, $3, $4, $5, $6)
             RETURNING id, device_id, waktu, temperatur, kelembapan, radiasi, par`,
            [
                parsed.deviceId,
                parsed.waktu,
                parsed.airTemp,
                parsed.kelembapan,
                parsed.radiasi,
                parsed.par
            ]
        );
        formattedAws = formatAwsRow(awsRes.rows[0]);
    }

    liveState.latestSensor = formattedSensor;
    liveState.recentSensors.unshift(formattedSensor);
    if (liveState.recentSensors.length > MAX_CACHE_SENSORS) {
        liveState.recentSensors.length = MAX_CACHE_SENSORS;
    }

    if (formattedAws) {
        liveState.latestAws = formattedAws;
        liveState.recentAws.unshift(formattedAws);
        if (liveState.recentAws.length > MAX_CACHE_AWS) {
            liveState.recentAws.length = MAX_CACHE_AWS;
        }
    }

    updateMinMax24h(formattedSensor.suhu_air, formattedAws ? formattedAws.temperatur : parsed.airTemp);

    broadcastSse('sensor', {
        sensor: formattedSensor,
        aws: formattedAws,
        minMax24h: liveState.minMax24h,
        serverTime: new Date().toISOString()
    });

    return { sensor: formattedSensor, aws: formattedAws };
}

// ==============================================================================
// Service Pencatat MQTT -> PostgreSQL 24/7 + Auto-Reconnect Watchdog
// ==============================================================================
let mqttState = {
    connected: false,
    brokerUrl: MQTT_CONFIG.brokerUrl,
    lastMessageAt: null,
    totalLogged: 0
};

let mqttClientRef = null;
let mqttDisconnectedSince = 0;
let lastSensorInsertAt = 0;
const MIN_LOG_INTERVAL_MS = parseInt(process.env.MQTT_MIN_LOG_INTERVAL_MS || '1500', 10);

function startMqttLogger() {
    console.log(`[TeFa MQTT Logger] Menghubungkan 24/7 ke ${MQTT_CONFIG.brokerUrl}...`);

    const client = mqtt.connect(MQTT_CONFIG.brokerUrl, {
        clientId: `tefa_pg_logger_${crypto.randomBytes(4).toString('hex')}`,
        protocolId: 'MQTT',
        protocolVersion: 4,
        clean: true,
        keepalive: 30,
        reconnectPeriod: 4000,
        connectTimeout: 15000
    });
    mqttClientRef = client;

    client.on('connect', () => {
        mqttState.connected = true;
        mqttDisconnectedSince = 0;
        console.log(`[TeFa MQTT Logger] Terhubung ke ${MQTT_CONFIG.brokerUrl}`);
        const topics = [MQTT_CONFIG.sensorTopic, MQTT_CONFIG.statusTopic, MQTT_CONFIG.controlTopic];
        client.subscribe(topics, { qos: 0 }, (err) => {
            if (err) {
                console.error('[TeFa MQTT Logger] Gagal subscribe:', err.message);
            } else {
                console.log('[TeFa MQTT Logger] Subscribed 24/7:', topics.join(', '));
            }
        });
    });

    client.on('reconnect', () => {
        mqttState.connected = false;
        if (!mqttDisconnectedSince) mqttDisconnectedSince = Date.now();
    });

    client.on('offline', () => {
        mqttState.connected = false;
        if (!mqttDisconnectedSince) mqttDisconnectedSince = Date.now();
    });

    client.on('error', (err) => {
        console.error('[TeFa MQTT Logger] Error:', err.message);
    });

    client.on('message', async (topic, message, packet) => {
        try {
            if (message.length > 16384) return;
            const rawStr = message.toString('utf8').trim();
            if (!rawStr) return;
            const data = JSON.parse(rawStr);
            if (!data || typeof data !== 'object' || containsDangerousPayload(data)) {
                console.warn(`[TeFa SECURITY] Payload MQTT mencurigakan ditolak pada [${topic}]`);
                return;
            }

            if (topic === MQTT_CONFIG.controlTopic) {
                applyThresholdUpdate(data);
                liveState.controlConfig = data;
                liveState.settings.control_config = data;
                await pool.query(
                    `INSERT INTO device_settings (key, value, updated_at)
                     VALUES ('control_config', $1::jsonb, NOW())
                     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
                    [JSON.stringify(data)]
                );
                broadcastSse('control', data);
                return;
            }

            if (packet && packet.retain) return;

            if (topic === MQTT_CONFIG.statusTopic) {
                const safeStatus = {
                    device_id: sanitizeDeviceId(data.device_id),
                    status_message: String(data.status_message || 'OK').slice(0, 120),
                    active_interval_minutes: toBoundedNumber(data.active_interval_minutes, 1, 1440),
                    pumps_status: data.pumps_status && typeof data.pumps_status === 'object' ? data.pumps_status : undefined,
                    received_at: new Date().toISOString()
                };
                liveState.latestStatus = safeStatus;
                liveState.settings.last_device_status = safeStatus;
                await pool.query(
                    `INSERT INTO device_settings (key, value, updated_at)
                     VALUES ('last_device_status', $1::jsonb, NOW())
                     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
                    [JSON.stringify(safeStatus)]
                );
                broadcastSse('status', safeStatus);
                return;
            }

            if (topic === MQTT_CONFIG.sensorTopic) {
                const nowMs = Date.now();
                if (nowMs - lastSensorInsertAt < MIN_LOG_INTERVAL_MS) return;

                const parsed = parseSensorPayload(data);
                if (!parsed) return;

                lastSensorInsertAt = nowMs;
                await saveParsedTelemetry(parsed);
                mqttState.lastMessageAt = new Date().toISOString();
                mqttState.totalLogged += 1;
                console.log(
                    `[TeFa MQTT Logger] Tersimpan #${mqttState.totalLogged} (${parsed.deviceId}) pH=${parsed.ph} EC=${parsed.ec} Tair=${parsed.suhuAir} RH=${parsed.kelembapan}`
                );
            }
        } catch (err) {
            console.error(`[TeFa MQTT Logger] Gagal memproses pesan [${topic}]:`, err.message);
        }
    });
}

setInterval(async () => {
    try {
        await pool.query('SELECT 1');
    } catch (err) {
        console.error('[TeFa Keepalive] PostgreSQL ping gagal:', err.message);
    }

    if (!mqttState.connected && mqttDisconnectedSince && Date.now() - mqttDisconnectedSince > 45000) {
        console.warn('[TeFa Keepalive] MQTT terputus > 45 detik, memaksa reconnect...');
        mqttDisconnectedSince = Date.now();
        try {
            if (mqttClientRef) mqttClientRef.reconnect();
        } catch (err) {
            console.error('[TeFa Keepalive] Reconnect gagal:', err.message);
        }
    }
}, 60000);

setInterval(() => {
    if (sseClients.size === 0) return;
    for (const res of sseClients) {
        try {
            res.write(': ping\n\n');
        } catch {
            sseClients.delete(res);
        }
    }
}, 25000);

// ==============================================================================
// Express REST API + Security Middleware
// ==============================================================================
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

// Header keamanan tambahan pada semua respons API
app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), geolocation=(), payment=(), usb=()');
    next();
});

app.use(
    cors({
        origin: true,
        credentials: false,
        methods: ['GET', 'POST', 'PUT', 'OPTIONS'],
        allowedHeaders: ['Content-Type', 'Authorization', 'X-API-Key']
    })
);

// Rate limiter global per IP (120 req/menit)
app.use((req, res, next) => {
    if (req.path === '/api/stream') return next();
    const ip = getClientIp(req);
    const rl = checkRateLimit(apiRateMap, ip, 120, 60 * 1000);
    if (!rl.allowed) {
        res.setHeader('Retry-After', String(rl.retryAfterSec));
        return res.status(429).json({ ok: false, error: 'Terlalu banyak permintaan. Coba lagi sebentar.' });
    }
    return next();
});

// WAF ringan di Express: tolak URL / query SQLi, XSS, webshell, dan judol
app.use((req, res, next) => {
    let decodedUrl = req.originalUrl || '';
    try {
        decodedUrl = decodeURIComponent(decodedUrl);
    } catch {
        return res.status(400).json({ ok: false, error: 'URL tidak valid.' });
    }
    if (SUSPICIOUS_PROBE_RE.test(decodedUrl)) {
        console.warn(`[TeFa SECURITY] Permintaan mencurigakan diblokir dari ${getClientIp(req)}: ${decodedUrl.slice(0, 160)}`);
        return res.status(403).json({ ok: false, error: 'Permintaan diblokir oleh kebijakan keamanan.' });
    }
    return next();
});

app.use(express.json({ limit: '32kb', strict: true }));

// Tolak JSON tidak valid atau payload berbahaya / prototype pollution
app.use((err, _req, res, next) => {
    if (err && err.type === 'entity.parse.failed') {
        return res.status(400).json({ ok: false, error: 'Format JSON tidak valid.' });
    }
    if (err && err.type === 'entity.too.large') {
        return res.status(413).json({ ok: false, error: 'Payload terlalu besar.' });
    }
    return next(err);
});

app.use((req, res, next) => {
    if (req.body && typeof req.body === 'object' && containsDangerousPayload(req.body)) {
        console.warn(`[TeFa SECURITY] Body mencurigakan diblokir dari ${getClientIp(req)} pada ${req.path}`);
        return res.status(403).json({ ok: false, error: 'Konten tidak diizinkan oleh filter keamanan.' });
    }
    return next();
});

// Health check
app.get('/api/health', async (_req, res) => {
    try {
        const counts = await pool.query(`
            SELECT
                (SELECT COUNT(*)::int FROM data_sensor) AS sensor_count,
                (SELECT COUNT(*)::int FROM data_aws) AS aws_count
        `);
        res.json({
            ok: true,
            mode: '24/7-hardened',
            database: 'postgresql',
            dbStatus: 'connected',
            mqtt: {
                connected: mqttState.connected,
                lastMessageAt: mqttState.lastMessageAt,
                totalLogged: mqttState.totalLogged
            },
            sseClients: sseClients.size,
            uptimeSec: Math.floor(process.uptime()),
            counts: counts.rows[0],
            serverTime: new Date().toISOString()
        });
    } catch {
        res.status(500).json({ ok: false, dbStatus: 'error' });
    }
});

// Snapshot live langsung dari RAM (< 2ms)
app.get('/api/live', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(buildLiveSnapshot());
});

// Server-Sent Events (SSE) 24/7 dengan batas koneksi anti-DoS
app.get('/api/stream', (req, res) => {
    if (sseClients.size >= MAX_SSE_CLIENTS) {
        return res.status(503).json({ ok: false, error: 'Batas koneksi live stream tercapai.' });
    }
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') res.flushHeaders();

    res.write(`event: init\ndata: ${JSON.stringify(buildLiveSnapshot())}\n\n`);
    sseClients.add(res);

    req.on('close', () => {
        sseClients.delete(res);
    });
});

// Gabungan riwayat + snapshot live dari RAM
app.get('/api/history', async (req, res) => {
    try {
        const sensorLimit = Math.min(Math.max(parseInt(String(req.query.sensorLimit || '600'), 10) || 600, 1), 2000);
        const awsLimit = Math.min(Math.max(parseInt(String(req.query.awsLimit || '500'), 10) || 500, 1), 2000);

        res.setHeader('Cache-Control', 'no-store');

        if (liveState.ready && sensorLimit <= MAX_CACHE_SENSORS && awsLimit <= MAX_CACHE_AWS) {
            return res.json({
                ok: true,
                source: 'ram-cache-24x7',
                latest: {
                    sensor: liveState.latestSensor,
                    aws: liveState.latestAws,
                    status: liveState.latestStatus,
                    minMax24h: liveState.minMax24h
                },
                sensors: liveState.recentSensors.slice(0, sensorLimit),
                aws: liveState.recentAws.slice(0, awsLimit),
                settings: liveState.settings,
                mqtt: {
                    connected: mqttState.connected,
                    lastMessageAt: mqttState.lastMessageAt,
                    totalLogged: mqttState.totalLogged
                },
                serverTime: new Date().toISOString()
            });
        }

        const [sensorRes, awsRes, settingsRes] = await Promise.all([
            pool.query(
                `SELECT id, device_id, waktu, ph, ec, suhu_air, cahaya, kelembapan, rssi, status
                 FROM data_sensor
                 ORDER BY id DESC
                 LIMIT $1`,
                [sensorLimit]
            ),
            pool.query(
                `SELECT id, device_id, waktu, temperatur, kelembapan, radiasi, par
                 FROM data_aws
                 ORDER BY id DESC
                 LIMIT $1`,
                [awsLimit]
            ),
            pool.query(`SELECT key, value FROM device_settings`)
        ]);

        const sensors = sensorRes.rows.map(formatSensorRow);
        const aws = awsRes.rows.map(formatAwsRow);
        const settings = {};
        for (const row of settingsRes.rows) {
            settings[row.key] = row.value;
        }

        res.json({
            ok: true,
            source: 'postgresql',
            latest: {
                sensor: sensors[0] || liveState.latestSensor,
                aws: aws[0] || liveState.latestAws,
                status: settings.last_device_status || liveState.latestStatus,
                minMax24h: liveState.minMax24h
            },
            sensors,
            aws,
            settings,
            serverTime: new Date().toISOString()
        });
    } catch (err) {
        console.error('[TeFa API] GET /api/history error:', err.message);
        res.status(500).json({ ok: false, error: 'Gagal memuat riwayat dari PostgreSQL.' });
    }
});

// Daftar riwayat sensor
app.get('/api/sensors', async (req, res) => {
    try {
        const limit = Math.min(Math.max(parseInt(String(req.query.limit || '600'), 10) || 600, 1), 2000);
        if (liveState.ready && limit <= MAX_CACHE_SENSORS) {
            return res.json({ ok: true, data: liveState.recentSensors.slice(0, limit) });
        }
        const result = await pool.query(
            `SELECT id, device_id, waktu, ph, ec, suhu_air, cahaya, kelembapan, rssi, status
             FROM data_sensor
             ORDER BY id DESC
             LIMIT $1`,
            [limit]
        );
        res.json({ ok: true, data: result.rows.map(formatSensorRow) });
    } catch {
        res.status(500).json({ ok: false, error: 'Gagal memuat data sensor.' });
    }
});

// Insert sensor manual / HTTP (WAJIB autentikasi X-API-Key atau Admin Bearer Token!)
app.post('/api/sensors', requireIngestOrAdmin, async (req, res) => {
    try {
        const parsed = parseSensorPayload(req.body);
        if (!parsed) {
            return res.status(400).json({ ok: false, error: 'Payload sensor tidak valid.' });
        }
        const saved = await saveParsedTelemetry(parsed);
        res.status(201).json({
            ok: true,
            sensor: saved.sensor,
            aws: saved.aws
        });
    } catch {
        res.status(500).json({ ok: false, error: 'Gagal menyimpan data sensor.' });
    }
});

// Daftar riwayat AWS
app.get('/api/aws', async (req, res) => {
    try {
        const limit = Math.min(Math.max(parseInt(String(req.query.limit || '500'), 10) || 500, 1), 2000);
        if (liveState.ready && limit <= MAX_CACHE_AWS) {
            return res.json({ ok: true, data: liveState.recentAws.slice(0, limit) });
        }
        const result = await pool.query(
            `SELECT id, device_id, waktu, temperatur, kelembapan, radiasi, par
             FROM data_aws
             ORDER BY id DESC
             LIMIT $1`,
            [limit]
        );
        res.json({ ok: true, data: result.rows.map(formatAwsRow) });
    } catch {
        res.status(500).json({ ok: false, error: 'Gagal memuat data AWS.' });
    }
});

// Pengaturan perangkat (GET publik untuk sinkronisasi threshold; PUT WAJIB Admin Auth!)
app.get('/api/settings', async (_req, res) => {
    try {
        if (liveState.ready) {
            return res.json({ ok: true, settings: liveState.settings });
        }
        const result = await pool.query(`SELECT key, value FROM device_settings`);
        const settings = {};
        for (const row of result.rows) {
            settings[row.key] = row.value;
        }
        res.json({ ok: true, settings });
    } catch {
        res.status(500).json({ ok: false, error: 'Gagal memuat pengaturan.' });
    }
});

app.put('/api/settings/:key', requireAdminAuth, async (req, res) => {
    try {
        const key = String(req.params.key || '').trim();
        if (!ALLOWED_SETTINGS_KEYS.has(key)) {
            return res.status(400).json({ ok: false, error: 'Key pengaturan tidak diizinkan.' });
        }
        const val = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : null;
        if (!val) {
            return res.status(400).json({ ok: false, error: 'Format pengaturan tidak valid.' });
        }

        // Hapus apiKey AI jika masih terbawa agar tidak tersimpan di DB publik
        const sanitizedVal = { ...val };
        delete sanitizedVal.apiKey;

        applyThresholdUpdate(sanitizedVal);
        if (key === 'control_config') liveState.controlConfig = sanitizedVal;
        liveState.settings[key] = sanitizedVal;

        await pool.query(
            `INSERT INTO device_settings (key, value, updated_at)
             VALUES ($1, $2::jsonb, NOW())
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
            [key, JSON.stringify(sanitizedVal)]
        );
        res.json({ ok: true, key, value: sanitizedVal });
    } catch {
        res.status(500).json({ ok: false, error: 'Gagal menyimpan pengaturan.' });
    }
});

// Autentikasi Admin berbasis PostgreSQL + Proteksi Brute-Force (5x gagal -> kunci 15 menit)
app.post('/api/auth/login', async (req, res) => {
    try {
        const ip = getClientIp(req);
        const failKey = `login:${ip}`;
        const existingFail = loginFailMap.get(failKey);
        if (existingFail && Date.now() < existingFail.resetAt && existingFail.count >= 5) {
            const waitSec = Math.ceil((existingFail.resetAt - Date.now()) / 1000);
            res.setHeader('Retry-After', String(waitSec));
            return res.status(429).json({
                ok: false,
                error: `Terlalu banyak percobaan login gagal. Coba lagi dalam ${Math.ceil(waitSec / 60)} menit.`
            });
        }

        const username = String(req.body?.username || '').trim();
        const password = String(req.body?.password || '');

        if (!username || !password || !/^[A-Za-z0-9_.@-]{1,64}$/.test(username) || password.length > 128) {
            return res.status(400).json({ ok: false, error: 'Format username atau password tidak valid.' });
        }

        const result = await pool.query(
            `SELECT id, username, email, password_hash, role, is_active
             FROM users
             WHERE LOWER(username) = LOWER($1) OR LOWER(email) = LOWER($1)
             LIMIT 1`,
            [username]
        );

        const user = result.rows[0];
        if (!user || !user.is_active || !verifyPassword(password, user.password_hash)) {
            checkRateLimit(loginFailMap, failKey, 5, 15 * 60 * 1000);
            console.warn(`[TeFa SECURITY] Login gagal untuk '${username}' dari ${ip}`);
            return res.status(401).json({ ok: false, error: 'Username atau Kata Sandi salah.' });
        }

        loginFailMap.delete(failKey);
        const token = createAuthToken(user);
        res.json({
            ok: true,
            token,
            user: {
                id: Number(user.id),
                username: user.username,
                email: user.email,
                role: user.role
            }
        });
    } catch (err) {
        console.error('[TeFa API] POST /api/auth/login error:', err.message);
        res.status(500).json({ ok: false, error: 'Gagal memverifikasi login.' });
    }
});

app.get('/api/auth/verify', requireAdminAuth, (req, res) => {
    res.json({ ok: true, user: req.authUser });
});

// Ganti password admin secara aman di PostgreSQL
app.post('/api/auth/change-password', requireAdminAuth, async (req, res) => {
    try {
        const currentPassword = String(req.body?.currentPassword || '');
        const newPassword = String(req.body?.newPassword || '');
        if (!currentPassword || newPassword.length < 8 || newPassword.length > 128) {
            return res.status(400).json({ ok: false, error: 'Password baru minimal 8 karakter.' });
        }

        const result = await pool.query(
            `SELECT id, password_hash FROM users WHERE id = $1 AND is_active = TRUE LIMIT 1`,
            [req.authUser.id]
        );
        const user = result.rows[0];
        if (!user || !verifyPassword(currentPassword, user.password_hash)) {
            return res.status(401).json({ ok: false, error: 'Password lama tidak sesuai.' });
        }

        const nextHash = hashPassword(newPassword);
        await pool.query(
            `UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2`,
            [nextHash, user.id]
        );
        res.json({ ok: true, message: 'Password admin berhasil diperbarui.' });
    } catch {
        res.status(500).json({ ok: false, error: 'Gagal memperbarui password.' });
    }
});

// Fallback 404 bersih (tidak membocorkan path internal)
app.use((_req, res) => {
    res.status(404).json({ ok: false, error: 'Endpoint tidak ditemukan.' });
});

// ==============================================================================
// Start Service 24/7
// ==============================================================================
async function boot() {
    let retries = 15;
    while (retries > 0) {
        try {
            await initDatabase();
            break;
        } catch (err) {
            retries -= 1;
            console.error(`[TeFa DB] Gagal terhubung ke PostgreSQL (${retries} percobaan tersisa):`, err.message);
            if (retries === 0) process.exit(1);
            await new Promise((r) => setTimeout(r, 2000));
        }
    }

    startMqttLogger();

    app.listen(PORT, HOST, () => {
        console.log(`[TeFa API] Server 24/7 Hardened aktif di http://${HOST}:${PORT}/api/health`);
    });
}

boot();
