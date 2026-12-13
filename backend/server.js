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
// Konfigurasi Server, Database PostgreSQL, dan MQTT Broker
// ==============================================================================
const PORT = parseInt(process.env.API_PORT || '3001', 10);
const HOST = process.env.API_HOST || '127.0.0.1';

const MQTT_CONFIG = {
    brokerUrl: process.env.MQTT_BROKER_URL || 'wss://broker.emqx.io:8084/mqtt',
    sensorTopic: process.env.MQTT_TOPIC_SENSOR || 'tefa/hidroponik/sensor',
    controlTopic: process.env.MQTT_TOPIC_CONTROL || 'tefa/hidroponik/control',
    statusTopic: process.env.MQTT_TOPIC_STATUS || 'tefa/hidroponik/status'
};

const pool = new Pool(
    process.env.DATABASE_URL
        ? { connectionString: process.env.DATABASE_URL }
        : {
              host: process.env.PGHOST || 'localhost',
              port: parseInt(process.env.PGPORT || '5432', 10),
              database: process.env.PGDATABASE || 'tefa_iot',
              user: process.env.PGUSER || 'tefa_user',
              password: process.env.PGPASSWORD || 'tefa_secure_pass_2026'
          }
);

pool.on('error', (err) => {
    console.error('[TeFa DB] Pool error:', err.message);
});

// ==============================================================================
// Utilitas Keamanan Password (scrypt bawaan Node.js — tanpa native build)
// ==============================================================================
const TOKEN_SECRET = process.env.AUTH_SECRET || crypto.createHash('sha256')
    .update((process.env.DATABASE_URL || process.env.PGPASSWORD || 'tefa_secret') + '_tefa_auth_v1')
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

function createAuthToken(user) {
    const payload = {
        id: user.id,
        username: user.username,
        role: user.role,
        exp: Date.now() + 7 * 24 * 60 * 60 * 1000 // 7 hari
    };
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(body).digest('base64url');
    return `${body}.${sig}`;
}

function verifyAuthToken(token) {
    if (!token || typeof token !== 'string' || !token.includes('.')) return null;
    const [body, sig] = token.split('.');
    if (!body || !sig) return null;
    const expectedSig = crypto.createHmac('sha256', TOKEN_SECRET).update(body).digest('base64url');
    const sigBuf = Buffer.from(sig);
    const expBuf = Buffer.from(expectedSig);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return null;
    try {
        const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
        if (!parsed.exp || Date.now() > parsed.exp) return null;
        return parsed;
    } catch {
        return null;
    }
}

// ==============================================================================
// Inisialisasi Schema & Seed Akun Admin Default di PostgreSQL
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

    // Seed akun admin default jika belum ada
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

    // Muat threshold terakhir dari device_settings jika tersedia
    try {
        const res = await pool.query(`SELECT key, value FROM device_settings WHERE key IN ('control_config', 'dashboard_settings')`);
        for (const row of res.rows) {
            applyThresholdUpdate(row.value);
        }
    } catch (err) {
        console.warn('[TeFa DB] Gagal memuat threshold awal:', err.message);
    }

    console.log('[TeFa DB] PostgreSQL siap & akun admin default terverifikasi.');
}

function applyThresholdUpdate(obj) {
    if (!obj || typeof obj !== 'object') return;
    const t = obj.threshold && typeof obj.threshold === 'object' ? obj.threshold : obj;
    const num = (v) => {
        const n = Number(String(v ?? '').replace(',', '.'));
        return Number.isFinite(n) ? n : null;
    };
    const phMin = num(t.ph_min ?? t.phMin);
    const phMax = num(t.ph_max ?? t.phMax);
    const ecMin = num(t.ec_min ?? t.ecMin);
    const ecMax = num(t.ec_max ?? t.ecMax);
    const tempMin = num(t.temp_min ?? t.tempMin);
    const tempMax = num(t.temp_max ?? t.tempMax);
    const humMin = num(t.hum_min ?? t.humMin);
    const humMax = num(t.hum_max ?? t.humMax);

    if (phMin !== null) activeThresholds.phMin = phMin;
    if (phMax !== null) activeThresholds.phMax = phMax;
    if (ecMin !== null) activeThresholds.ecMin = ecMin;
    if (ecMax !== null) activeThresholds.ecMax = ecMax;
    if (tempMin !== null) activeThresholds.tempMin = tempMin;
    if (tempMax !== null) activeThresholds.tempMax = tempMax;
    if (humMin !== null) activeThresholds.humMin = humMin;
    if (humMax !== null) activeThresholds.humMax = humMax;
}

// ==============================================================================
// Parser Payload MQTT (Mendukung format array sensors[], legacy ID, & flat JSON)
// ==============================================================================
function toNumberOrNull(v) {
    if (v === undefined || v === null || v === '') return null;
    const n = Number(String(v).replace(',', '.'));
    return Number.isFinite(n) ? n : null;
}

function resolveReliableTimestamp(rawTs) {
    const now = Date.now();
    if (!rawTs) return new Date(now);
    const parsed = new Date(rawTs);
    if (Number.isNaN(parsed.getTime())) return new Date(now);
    // Jika jam ESP32 melenceng > 1 hari (misal RTC belum sinkron NTP), pakai waktu server
    if (Math.abs(now - parsed.getTime()) > 24 * 60 * 60 * 1000) {
        return new Date(now);
    }
    return parsed;
}

function parseSensorPayload(raw) {
    if (!raw || typeof raw !== 'object') return null;
    let payload = raw;
    if (payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)) {
        payload = { ...payload, ...payload.data };
    } else if (payload.d && typeof payload.d === 'object' && !Array.isArray(payload.d)) {
        payload = { ...payload, ...payload.d };
    }

    const deviceId = String(payload.device_id || payload.clientId || 'DEV-TSK-01').slice(0, 64);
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
        for (const s of payload.sensors) {
            if (s && s.id) map[s.id] = s;
        }
        const pick = (ids) => {
            for (const id of ids) {
                if (map[id]) {
                    const n = toNumberOrNull(map[id].value);
                    if (n !== null) return n;
                }
            }
            return null;
        };

        ph = pick(['SNS-PH-001', '001pH']);
        ec = pick(['SNS-EC-002', '002EC']);
        light = pick(['SNS-BH-003', '003bh1750']);
        waterTemp = pick(['SNS-WT-005', '005sensorair', 'SNS-WT-006']);
        rssi = pick(['TEL-WIFI-001', 'kekuatan_wiFi']);

        const aht = map['SNS-AHT-004'];
        if (aht) {
            airTemp = toNumberOrNull(aht.temperature !== undefined ? aht.temperature : aht.value);
            airHum = toNumberOrNull(aht.humidity);
        }
        if (airTemp === null) airTemp = pick(['004aht20_temp']);
        if (airHum === null) airHum = pick(['004aht20_hum']);
    } else {
        const getFirst = (keys) => {
            for (const k of keys) {
                const n = toNumberOrNull(payload[k]);
                if (n !== null) return n;
            }
            return null;
        };

        ph = getFirst(['ph', 'pH', 'PH', 'ph_value', '001pH', 'sensor_ph']);
        ec = getFirst(['ec', 'EC', 'ec_value', '002EC', 'sensor_ec']);
        if (ec === null) {
            const tds = getFirst(['tds', 'TDS', 'ppm', 'PPM']);
            if (tds !== null) ec = tds > 15 ? Number((tds / 640).toFixed(2)) : tds;
        }
        light = getFirst(['light', 'lux', 'Lux', 'bh1750', 'cahaya', '003bh1750', 'intensitas_cahaya']);
        airTemp = getFirst(['air_temp', 'airTemp', 'temp', 'temperature', 'temperatur', 'suhu_udara', 'suhu', '004aht20_temp']);
        airHum = getFirst(['hum', 'humidity', 'air_hum', 'airHum', 'kelembapan', 'kelembaban', '004aht20_hum']);
        waterTemp = getFirst(['water_temp', 'waterTemp', 'temp_water', 'suhu_air', '005sensorair', 'tandon_temp']);
        rssi = getFirst(['wifi', 'wifi_rssi', 'rssi', 'kekuatan_wiFi', 'signal']);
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
    // 1. Simpan ke tabel data_sensor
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

    // 2. Simpan ke tabel data_aws jika ada pembacaan suhu udara / kelembapan / cahaya
    let awsRow = null;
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
        awsRow = awsRes.rows[0];
    }

    return { sensor: sensorRes.rows[0], aws: awsRow };
}

// ==============================================================================
// Service Pencatat MQTT -> PostgreSQL (Berjalan Terus di Background)
// ==============================================================================
let mqttState = {
    connected: false,
    brokerUrl: MQTT_CONFIG.brokerUrl,
    lastMessageAt: null,
    totalLogged: 0
};

let lastSensorInsertAt = 0;
const MIN_LOG_INTERVAL_MS = parseInt(process.env.MQTT_MIN_LOG_INTERVAL_MS || '1500', 10);

function startMqttLogger() {
    console.log(`[TeFa MQTT Logger] Menghubungkan ke ${MQTT_CONFIG.brokerUrl}...`);

    const client = mqtt.connect(MQTT_CONFIG.brokerUrl, {
        clientId: `tefa_pg_logger_${crypto.randomBytes(4).toString('hex')}`,
        protocolId: 'MQTT',
        protocolVersion: 4,
        clean: true,
        reconnectPeriod: 5000,
        connectTimeout: 15000
    });

    client.on('connect', () => {
        mqttState.connected = true;
        console.log(`[TeFa MQTT Logger] Terhubung ke ${MQTT_CONFIG.brokerUrl}`);
        const topics = [MQTT_CONFIG.sensorTopic, MQTT_CONFIG.statusTopic, MQTT_CONFIG.controlTopic];
        client.subscribe(topics, { qos: 0 }, (err) => {
            if (err) {
                console.error('[TeFa MQTT Logger] Gagal subscribe:', err.message);
            } else {
                console.log('[TeFa MQTT Logger] Subscribed:', topics.join(', '));
            }
        });
    });

    client.on('reconnect', () => {
        mqttState.connected = false;
        console.log('[TeFa MQTT Logger] Menyambung ulang ke broker MQTT...');
    });

    client.on('offline', () => {
        mqttState.connected = false;
    });

    client.on('error', (err) => {
        console.error('[TeFa MQTT Logger] Error:', err.message);
    });

    client.on('message', async (topic, message, packet) => {
        try {
            const rawStr = message.toString('utf8').trim();
            if (!rawStr) return;
            const data = JSON.parse(rawStr);

            // Topik control (retained) -> simpan ke device_settings
            if (topic === MQTT_CONFIG.controlTopic) {
                applyThresholdUpdate(data);
                await pool.query(
                    `INSERT INTO device_settings (key, value, updated_at)
                     VALUES ('control_config', $1::jsonb, NOW())
                     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
                    [JSON.stringify(data)]
                );
                return;
            }

            // Abaikan pesan retained lama pada topik sensor & status
            if (packet && packet.retain) return;

            if (topic === MQTT_CONFIG.statusTopic) {
                await pool.query(
                    `INSERT INTO device_settings (key, value, updated_at)
                     VALUES ('last_device_status', $1::jsonb, NOW())
                     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
                    [JSON.stringify({ ...data, received_at: new Date().toISOString() })]
                );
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

// ==============================================================================
// Express REST API (di-proxy via Nginx /api -> HTTPS)
// ==============================================================================
const app = express();
app.set('trust proxy', 1);

app.use(
    cors({
        origin: true,
        credentials: false,
        methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
        allowedHeaders: ['Content-Type', 'Authorization']
    })
);
app.use(express.json({ limit: '1mb' }));

function formatSensorRow(r) {
    return {
        id: Number(r.id),
        device_id: r.device_id,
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
        device_id: r.device_id,
        waktu: r.waktu,
        temperatur: r.temperatur !== null ? Number(r.temperatur) : null,
        kelembapan: r.kelembapan !== null ? Number(r.kelembapan) : null,
        radiasi: r.radiasi !== null ? Number(r.radiasi) : null,
        par: r.par !== null ? Number(r.par) : null
    };
}

// Health check
app.get('/api/health', async (_req, res) => {
    try {
        const counts = await pool.query(`
            SELECT
                (SELECT COUNT(*)::int FROM data_sensor) AS sensor_count,
                (SELECT COUNT(*)::int FROM data_aws) AS aws_count,
                (SELECT COUNT(*)::int FROM users) AS user_count
        `);
        res.json({
            ok: true,
            database: 'postgresql',
            dbStatus: 'connected',
            mqtt: mqttState,
            counts: counts.rows[0],
            serverTime: new Date().toISOString()
        });
    } catch (err) {
        res.status(500).json({ ok: false, dbStatus: 'error', error: err.message });
    }
});

// Gabungan riwayat sensor + AWS + settings (1x request cepat untuk Web & APK)
app.get('/api/history', async (req, res) => {
    try {
        const sensorLimit = Math.min(Math.max(parseInt(req.query.sensorLimit || '600', 10) || 600, 1), 2000);
        const awsLimit = Math.min(Math.max(parseInt(req.query.awsLimit || '500', 10) || 500, 1), 2000);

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
            pool.query(`SELECT key, value, updated_at FROM device_settings`)
        ]);

        const settings = {};
        for (const row of settingsRes.rows) {
            settings[row.key] = row.value;
        }

        res.json({
            ok: true,
            sensors: sensorRes.rows.map(formatSensorRow),
            aws: awsRes.rows.map(formatAwsRow),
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
        const limit = Math.min(Math.max(parseInt(req.query.limit || '600', 10) || 600, 1), 2000);
        const result = await pool.query(
            `SELECT id, device_id, waktu, ph, ec, suhu_air, cahaya, kelembapan, rssi, status
             FROM data_sensor
             ORDER BY id DESC
             LIMIT $1`,
            [limit]
        );
        res.json({ ok: true, data: result.rows.map(formatSensorRow) });
    } catch (err) {
        res.status(500).json({ ok: false, error: err.message });
    }
});

// Insert sensor manual / HTTP fallback
app.post('/api/sensors', async (req, res) => {
    try {
        const parsed = parseSensorPayload(req.body);
        if (!parsed) {
            return res.status(400).json({ ok: false, error: 'Payload sensor tidak valid.' });
        }
        const saved = await saveParsedTelemetry(parsed);
        res.status(201).json({
            ok: true,
            sensor: formatSensorRow(saved.sensor),
            aws: saved.aws ? formatAwsRow(saved.aws) : null
        });
    } catch (err) {
        res.status(500).json({ ok: false, error: err.message });
    }
});

// Daftar riwayat AWS
app.get('/api/aws', async (req, res) => {
    try {
        const limit = Math.min(Math.max(parseInt(req.query.limit || '500', 10) || 500, 1), 2000);
        const result = await pool.query(
            `SELECT id, device_id, waktu, temperatur, kelembapan, radiasi, par
             FROM data_aws
             ORDER BY id DESC
             LIMIT $1`,
            [limit]
        );
        res.json({ ok: true, data: result.rows.map(formatAwsRow) });
    } catch (err) {
        res.status(500).json({ ok: false, error: err.message });
    }
});

// Pengaturan perangkat
app.get('/api/settings', async (_req, res) => {
    try {
        const result = await pool.query(`SELECT key, value, updated_at FROM device_settings`);
        const settings = {};
        for (const row of result.rows) {
            settings[row.key] = row.value;
        }
        res.json({ ok: true, settings });
    } catch (err) {
        res.status(500).json({ ok: false, error: err.message });
    }
});

app.put('/api/settings/:key', async (req, res) => {
    try {
        const key = String(req.params.key || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
        if (!key) return res.status(400).json({ ok: false, error: 'Key tidak valid.' });
        const val = req.body && typeof req.body === 'object' ? req.body : {};

        if (key === 'control_config' || key === 'dashboard_settings') {
            applyThresholdUpdate(val);
        }

        await pool.query(
            `INSERT INTO device_settings (key, value, updated_at)
             VALUES ($1, $2::jsonb, NOW())
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
            [key, JSON.stringify(val)]
        );
        res.json({ ok: true, key, value: val });
    } catch (err) {
        res.status(500).json({ ok: false, error: err.message });
    }
});

// Autentikasi Admin berbasis tabel PostgreSQL `users`
app.post('/api/auth/login', async (req, res) => {
    try {
        const username = String(req.body?.username || '').trim();
        const password = String(req.body?.password || '');

        if (!username || !password) {
            return res.status(400).json({ ok: false, error: 'Username dan password wajib diisi.' });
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
            return res.status(401).json({ ok: false, error: 'Username atau Kata Sandi salah.' });
        }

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

app.get('/api/auth/verify', (req, res) => {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const user = verifyAuthToken(token);
    if (!user) return res.status(401).json({ ok: false, error: 'Token tidak valid atau kadaluwarsa.' });
    res.json({ ok: true, user });
});

// ==============================================================================
// Start Service
// ==============================================================================
async function boot() {
    let retries = 10;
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
        console.log(`[TeFa API] REST API aktif di http://${HOST}:${PORT}/api/health`);
    });
}

boot();
