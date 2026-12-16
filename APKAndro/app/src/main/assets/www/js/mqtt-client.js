(function () {
    // Konfigurasi MQTT Broker (EMQX Public Broker - Test Sementara)
    // Catatan: Browser menggunakan WebSocket (wss:// port 8084) untuk terhubung ke broker yang sama
    // dengan port TCP 1883 pada ESP32 menggunakan protokol MQTT v3.1.1 (protocolVersion: 4).
    var DEFAULT_MQTT_CONFIG = {
        brokerUrl: 'wss://broker.emqx.io:8084/mqtt',
        topic: 'tefa/hidroponik/sensor',
        publishTopic: 'tefa/hidroponik/control',
        statusTopic: 'tefa/hidroponik/status'
    };

    var POSTGRES_API_CONFIG = {
        baseUrl: ''
    };

    function normalizeApiBaseUrl(input) {
        var raw = String(input || '').trim();
        if (!raw) return '';
        raw = raw.replace(/\/+$/, '');
        if (!/^https?:\/\//i.test(raw) && raw.indexOf('/') !== 0) {
            raw = 'https://' + raw;
        }
        if (!/\/api$/i.test(raw)) {
            raw += '/api';
        }
        return raw;
    }

    function resolveApiBaseUrl() {
        try {
            var saved = JSON.parse(localStorage.getItem('tefa_dashboard_settings') || '{}');
            if (saved && saved.apiBaseUrl && String(saved.apiBaseUrl).trim()) {
                return normalizeApiBaseUrl(saved.apiBaseUrl);
            }
        } catch (e) { }

        if (typeof window !== 'undefined' && window.TEFA_API_BASE_URL && String(window.TEFA_API_BASE_URL).trim()) {
            return normalizeApiBaseUrl(window.TEFA_API_BASE_URL);
        }

        if (typeof window !== 'undefined' && window.location && (window.location.protocol === 'http:' || window.location.protocol === 'https:')) {
            return window.location.origin.replace(/\/+$/, '') + '/api';
        }

        return '';
    }

    function loadSavedApiConfig() {
        POSTGRES_API_CONFIG.baseUrl = resolveApiBaseUrl();
    }

    function escapeHtml(str) {
        return String(str == null ? '' : str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    var MQTT_CONFIG = {
        brokerUrl: DEFAULT_MQTT_CONFIG.brokerUrl,
        topic: DEFAULT_MQTT_CONFIG.topic,
        publishTopic: DEFAULT_MQTT_CONFIG.publishTopic,
        statusTopic: DEFAULT_MQTT_CONFIG.statusTopic,
        options: {
            clientId: 'tefa_web_' + Math.random().toString(16).slice(2, 10),
            protocolId: 'MQTT',
            protocolVersion: 4, // MQTT v3.1.1
            clean: true,
            reconnectPeriod: 4000,
            connectTimeout: 10000
        }
    };

    function isLocalHost(host) {
        var h = (host || '').split(':')[0].toLowerCase();
        if (h === 'localhost' || h === '127.0.0.1') return true;
        if (/^(192\.168\.|10\.|172\.(1[6-9]|2[0-9]|3[0-1])\.)/.test(h)) return true;
        return false;
    }

    function normalizeBrokerUrl(input) {
        if (!input || typeof input !== 'string') return DEFAULT_MQTT_CONFIG.brokerUrl;
        var raw = input.trim();
        if (!raw) return DEFAULT_MQTT_CONFIG.brokerUrl;

        if (/^wss?:\/\//i.test(raw)) {
            var m = raw.match(/^(wss?:\/\/)([^\/]+)(\/.*)?$/i);
            if (m) {
                var hostPart = m[2];
                var pathPart = m[3] || '';
                if (!pathPart && /emqx|hivemq/i.test(hostPart)) {
                    pathPart = '/mqtt';
                }
                return m[1].toLowerCase() + hostPart + pathPart;
            }
            return raw;
        }

        raw = raw.replace(/^(mqtt|tcp):\/\//i, '');
        var slashIdx = raw.indexOf('/');
        var hostPort = slashIdx === -1 ? raw : raw.slice(0, slashIdx);
        var pathStr = slashIdx === -1 ? '/mqtt' : (raw.slice(slashIdx) || '/mqtt');

        if (hostPort.indexOf(':') === -1) {
            hostPort += ':8084';
        } else if (/:1883$/.test(hostPort)) {
            hostPort = hostPort.replace(/:1883$/, ':8084');
        }

        var scheme = isLocalHost(hostPort) ? 'ws://' : 'wss://';
        return scheme + hostPort + pathStr;
    }

    function loadSavedMqttConfig() {
        try {
            var saved = JSON.parse(localStorage.getItem('tefa_dashboard_settings') || '{}');
            MQTT_CONFIG.brokerUrl = normalizeBrokerUrl(saved.mqttBroker || DEFAULT_MQTT_CONFIG.brokerUrl);
            MQTT_CONFIG.topic = (saved.mqttTopicSub && saved.mqttTopicSub.trim()) || DEFAULT_MQTT_CONFIG.topic;
            var savedPub = saved.mqttTopicPub && saved.mqttTopicPub.trim();
            if (savedPub === 'tefa/hidroponik/aktuator') {
                savedPub = DEFAULT_MQTT_CONFIG.publishTopic;
            }
            MQTT_CONFIG.publishTopic = savedPub || DEFAULT_MQTT_CONFIG.publishTopic;
            MQTT_CONFIG.statusTopic = (saved.mqttTopicStatus && saved.mqttTopicStatus.trim()) || DEFAULT_MQTT_CONFIG.statusTopic;
        } catch (e) {
            MQTT_CONFIG.brokerUrl = DEFAULT_MQTT_CONFIG.brokerUrl;
            MQTT_CONFIG.topic = DEFAULT_MQTT_CONFIG.topic;
            MQTT_CONFIG.publishTopic = DEFAULT_MQTT_CONFIG.publishTopic;
            MQTT_CONFIG.statusTopic = DEFAULT_MQTT_CONFIG.statusTopic;
        }
    }

    var STORAGE_KEY_LOG = 'tefa_telemetry_log_v1';
    var STORAGE_KEY_AWS_LOG = 'tefa_aws_log_v1';
    var STORAGE_KEY_SNAPSHOT = 'tefa_latest_snapshot_v1';
    var minWaterTemp = null;
    var maxWaterTemp = null;
    var minAirTemp = null;
    var maxAirTemp = null;
    var lastDeviceStatus = null;
    var lastNotifStatus = null;
    var lastTelemetryAt = 0;
    var lastLivePacketAt = 0;
    var hasRenderedSensorData = false;
    var sseSource = null;
    var activeIntervalMin = 1;
    var telemetryHistory = []; // live short buffer for AWS bars
    var telemetryLog = loadTelemetryLog();
    var awsLog = loadAwsLog();
    var pendingSettingsPayload = null;
    var CHART_SERIES_META = {
        ec: { label: 'EC', unit: 'mS/cm', shortUnit: 'mS', color: '#059669', decimals: 2, defaultMin: 0, defaultMax: 3.0 },
        ph: { label: 'pH', unit: 'pH', shortUnit: 'pH', color: '#D97706', decimals: 2, defaultMin: 0, defaultMax: 14.0 },
        temp: { label: 'Suhu Air', unit: '°C', shortUnit: '°C', color: '#2563EB', decimals: 1, defaultMin: 15, defaultMax: 40 }
    };

    var chartState = {
        initialized: false,
        animFrameId: null,
        currPoints: null,
        displayedPoints: [],
        hoverIdx: -1,
        activeRange: '24J',
        focusSeries: 'all', // 'all' | 'ec' | 'ph' | 'temp'
        visibleSeries: { ec: true, ph: true, temp: true },
        paths: {},
        safeBand: null,
        nodesLayer: null,
        endLabelsLayer: null,
        metricBar: null,
        scaleNote: null
    };

    function loadTelemetryLog() {
        try {
            var raw = localStorage.getItem(STORAGE_KEY_LOG);
            if (!raw) return [];
            var arr = JSON.parse(raw);
            if (!Array.isArray(arr)) return [];
            var cutoff = Date.now() - 30 * 24 * 3600 * 1000;
            return arr.filter(function (item) { return item && item.ts >= cutoff; }).slice(-600);
        } catch (e) {
            return [];
        }
    }

    function loadAwsLog() {
        try {
            var raw = localStorage.getItem(STORAGE_KEY_AWS_LOG);
            if (!raw) return [];
            var arr = JSON.parse(raw);
            if (!Array.isArray(arr)) return [];
            var cutoff = Date.now() - 30 * 24 * 3600 * 1000;
            return arr.filter(function (item) { return item && item.ts >= cutoff; }).slice(-600);
        } catch (e) {
            return [];
        }
    }

    var saveTelemetryTimer = null;
    function flushTelemetryLog() {
        saveTelemetryTimer = null;
        try {
            localStorage.setItem(STORAGE_KEY_LOG, JSON.stringify(telemetryLog.slice(-600)));
            localStorage.setItem(STORAGE_KEY_AWS_LOG, JSON.stringify(awsLog.slice(-600)));
        } catch (e) {
            // ignore quota errors
        }
    }

    function saveTelemetryLog(immediate) {
        if (immediate) {
            if (saveTelemetryTimer) {
                clearTimeout(saveTelemetryTimer);
                saveTelemetryTimer = null;
            }
            flushTelemetryLog();
            return;
        }
        if (saveTelemetryTimer) return;
        saveTelemetryTimer = setTimeout(flushTelemetryLog, 3000);
    }

    function getWibDateParts(ts) {
        var d = new Date(ts);
        if (isNaN(d.getTime())) d = new Date();
        try {
            var parts = new Intl.DateTimeFormat('en-GB', {
                timeZone: 'Asia/Jakarta',
                year: 'numeric',
                day: '2-digit',
                month: '2-digit',
                hour: '2-digit',
                minute: '2-digit',
                second: '2-digit',
                hour12: false
            }).formatToParts(d);
            var map = {};
            parts.forEach(function (p) { map[p.type] = p.value; });
            var ddStr = map.day || '01';
            var mmStr = map.month || '01';
            var yyyyStr = map.year || String(d.getUTCFullYear());
            return {
                dd: ddStr,
                mm: mmStr,
                yyyy: yyyyStr,
                day: parseInt(ddStr, 10) || 1,
                month: parseInt(mmStr, 10) || 1,
                year: parseInt(yyyyStr, 10) || d.getUTCFullYear(),
                hh: map.hour === '24' ? '00' : (map.hour || '00'),
                mi: map.minute || '00',
                ss: map.second || '00'
            };
        } catch (e) {
            var wib = new Date(d.getTime() + 7 * 3600 * 1000);
            var ddNum = wib.getUTCDate();
            var mmNum = wib.getUTCMonth() + 1;
            var yyyyNum = wib.getUTCFullYear();
            return {
                dd: String(ddNum).padStart(2, '0'),
                mm: String(mmNum).padStart(2, '0'),
                yyyy: String(yyyyNum),
                day: ddNum,
                month: mmNum,
                year: yyyyNum,
                hh: String(wib.getUTCHours()).padStart(2, '0'),
                mi: String(wib.getUTCMinutes()).padStart(2, '0'),
                ss: String(wib.getUTCSeconds()).padStart(2, '0')
            };
        }
    }

    function formatShortDate(ts) {
        var p = getWibDateParts(ts);
        return p.dd + '/' + p.mm;
    }

    function formatClock(ts, withSec) {
        var p = getWibDateParts(ts);
        return withSec ? (p.hh + ':' + p.mi + ':' + p.ss) : (p.hh + ':' + p.mi);
    }

    function getActiveRangeFromDOM() {
        var onBtn = document.querySelector('#rangeTabs button.on');
        return onBtn ? onBtn.textContent.trim().toUpperCase() : '24J';
    }

    function getSeriesForRange(rangeKey) {
        if (telemetryLog.length === 0) return { points: [], label: '' };
        var latestTs = telemetryLog[telemetryLog.length - 1].ts;
        var windowMs = 24 * 3600 * 1000;
        var desc = '24 Jam Terakhir';

        if (rangeKey === '1J') {
            windowMs = 1 * 3600 * 1000;
            desc = '1 Jam Terakhir (Detail)';
        } else if (rangeKey === '24J') {
            windowMs = 24 * 3600 * 1000;
            desc = '24 Jam Terakhir';
        } else if (rangeKey === '7H') {
            windowMs = 7 * 24 * 3600 * 1000;
            desc = '7 Hari Terakhir';
        } else if (rangeKey === '30H') {
            windowMs = 30 * 24 * 3600 * 1000;
            desc = '30 Hari Terakhir';
        }

        var filtered = telemetryLog.filter(function (p) {
            return p.ts >= (latestTs - windowMs) && p.ts <= (latestTs + 60 * 1000);
        });
        if (filtered.length === 0) filtered = telemetryLog.slice(-20);

        if (rangeKey === '1J') {
            var rawPts = filtered.slice(-20).map(function (p) {
                return {
                    ts: p.ts,
                    time: p.time || formatClock(p.ts, true),
                    axisLabel: p.time || formatClock(p.ts, true),
                    ph: p.ph,
                    ec: p.ec,
                    waterTemp: p.waterTemp
                };
            });
            return { points: rawPts, label: desc + ' · ' + rawPts.length + ' titik' };
        }

        var span = Math.max(0, filtered[filtered.length - 1].ts - filtered[0].ts);
        if (span <= 1000 && filtered.length > 1) {
            var fallbackPts = filtered.slice(-20).map(function (p) {
                return {
                    ts: p.ts,
                    time: p.time || formatClock(p.ts, true),
                    axisLabel: p.time || formatClock(p.ts, true),
                    ph: p.ph,
                    ec: p.ec,
                    waterTemp: p.waterTemp
                };
            });
            return { points: fallbackPts, label: desc + ' · ' + fallbackPts.length + ' titik' };
        }
        span = Math.max(1, span);
        var bucketMs = 60 * 1000;

        if (rangeKey === '24J') {
            if (span > 3 * 3600 * 1000) bucketMs = 15 * 60 * 1000;
            else if (span > 30 * 60 * 1000) bucketMs = 2 * 60 * 1000;
            else if (span > 2 * 60 * 1000) bucketMs = 30 * 1000;
            else bucketMs = 10 * 1000;
        } else if (rangeKey === '7H') {
            if (span > 24 * 3600 * 1000) bucketMs = 3 * 3600 * 1000;
            else if (span > 2 * 3600 * 1000) bucketMs = 30 * 60 * 1000;
            else bucketMs = 60 * 1000;
        } else if (rangeKey === '30H') {
            if (span > 48 * 3600 * 1000) bucketMs = 24 * 3600 * 1000;
            else if (span > 6 * 3600 * 1000) bucketMs = 4 * 3600 * 1000;
            else bucketMs = 5 * 60 * 1000;
        }

        var buckets = {};
        var order = [];
        filtered.forEach(function (p) {
            var bKey = Math.floor(p.ts / bucketMs) * bucketMs;
            if (!buckets[bKey]) {
                buckets[bKey] = { sumPh: 0, sumEc: 0, sumTemp: 0, count: 0, ts: bKey, lastTs: p.ts, lastTime: p.time };
                order.push(bKey);
            }
            buckets[bKey].sumPh += (p.ph || 0);
            buckets[bKey].sumEc += (p.ec || 0);
            buckets[bKey].sumTemp += (p.waterTemp || 0);
            buckets[bKey].count += 1;
            if (p.ts >= buckets[bKey].lastTs) {
                buckets[bKey].lastTs = p.ts;
                buckets[bKey].lastTime = p.time;
            }
        });

        var agg = order.slice(-35).map(function (k) {
            var b = buckets[k];
            var refTs = b.lastTs || b.ts;
            var axisLbl = '';
            var fullTime = '';
            if (rangeKey === '24J') {
                axisLbl = span < 2 * 60 * 1000 ? formatClock(refTs, true) : formatClock(refTs, false);
                fullTime = formatClock(refTs, true);
            } else if (rangeKey === '7H') {
                axisLbl = formatShortDate(refTs) + ' ' + formatClock(refTs, false);
                fullTime = formatShortDate(refTs) + ' · ' + formatClock(refTs, false);
            } else {
                axisLbl = span > 48 * 3600 * 1000 ? formatShortDate(refTs) : (formatShortDate(refTs) + ' ' + formatClock(refTs, false));
                fullTime = formatShortDate(refTs) + ' · ' + formatClock(refTs, false);
            }
            return {
                ts: refTs,
                time: fullTime,
                axisLabel: axisLbl,
                ph: b.sumPh / b.count,
                ec: b.sumEc / b.count,
                waterTemp: b.sumTemp / b.count
            };
        });

        return { points: agg, label: desc + ' · ' + agg.length + ' interval' };
    }

    function injectChartStyles() {
        if (document.getElementById('tefa-live-chart-styles')) return;
        var style = document.createElement('style');
        style.id = 'tefa-live-chart-styles';
        style.textContent = [
            '#telemetri .chartbox { position: relative; cursor: crosshair; grid-template-columns: 56px 1fr; grid-template-rows: 270px 24px; column-gap: 8px; }',
            '#telemetri .chartbox svg.plot { height: 270px; }',
            '#telemetri .yax { width: 56px; text-align: right; padding-right: 4px; font-size: 11px; font-weight: 600; color: #52685B; font-variant-numeric: tabular-nums; line-height: 1; }',
            '#telemetri .xax { position: relative; display: block; height: 24px; padding-top: 0; font-size: 11px; font-weight: 500; color: #52685B; }',
            '#telemetri .xax span { position: absolute; top: 6px; white-space: nowrap; font-variant-numeric: tabular-nums; }',
            '#telemetri .legend span { cursor: pointer; user-select: none; transition: opacity 0.2s ease, transform 0.15s ease; }',
            '#telemetri .legend span:hover { opacity: 0.85; }',
            '#telemetri .legend span.dimmed { opacity: 0.32; text-decoration: line-through; }',
            '.chart-metric-bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; margin: -4px 0 4px; }',
            '.chart-metric-pills { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }',
            '.chart-pill { display: inline-flex; align-items: center; gap: 6px; padding: 6px 11px; border-radius: 999px; border: 1px solid #DDE7E1; background: #F7FAF8; color: #2F483A; font-size: 12px; font-weight: 600; cursor: pointer; transition: all 0.18s ease; font-variant-numeric: tabular-nums; }',
            '.chart-pill:hover { border-color: #B4C9BD; background: #EEF5F0; }',
            '.chart-pill.active { background: #0D2818; border-color: #0D2818; color: #FFFFFF; box-shadow: 0 4px 12px rgba(13,40,24,0.16); }',
            '.chart-pill.active .chart-pill-val { color: #D8F3DC; }',
            '.chart-pill-dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; }',
            '.chart-pill-val { font-weight: 700; color: #0D2818; }',
            '.chart-scale-note { font-size: 11px; color: #5C7466; font-weight: 500; }',
            '.chart-hover-layer { position: absolute; pointer-events: none; z-index: 5; overflow: visible; }',
            '.chart-nodes-layer { position: absolute; inset: 0; pointer-events: none; z-index: 3; overflow: visible; }',
            '.chart-node-pt { position: absolute; width: 6px; height: 6px; border-radius: 50%; border: 1.5px solid #fff; transform: translate(-50%, -50%); box-shadow: 0 1px 3px rgba(0,0,0,0.18); }',
            '.chart-end-labels { position: absolute; inset: 0; pointer-events: none; z-index: 4; overflow: visible; }',
            '.chart-end-tag { position: absolute; right: 6px; transform: translateY(-50%); padding: 2px 7px; border-radius: 999px; font-size: 10.5px; font-weight: 700; color: #fff; white-space: nowrap; font-variant-numeric: tabular-nums; box-shadow: 0 2px 6px rgba(0,0,0,0.16); }',
            '.chart-crosshair { position: absolute; top: 0; bottom: 0; width: 1.5px; background: repeating-linear-gradient(to bottom, rgba(13,40,24,0.45) 0 4px, transparent 4px 8px); opacity: 0; transition: left 0.08s ease-out, opacity 0.15s ease; }',
            '.chart-dot { position: absolute; width: 11px; height: 11px; border-radius: 50%; border: 2.5px solid #fff; transform: translate(-50%, -50%); opacity: 0; transition: left 0.08s ease-out, top 0.08s ease-out, opacity 0.15s ease; box-shadow: 0 2px 6px rgba(2,2,2,0.22); }',
            '.chart-tooltip { position: absolute; min-width: 198px; background: rgba(255,255,255,0.98); border: 1px solid #E2ECE6; border-radius: 12px; padding: 10px 13px; box-shadow: 0 12px 28px rgba(9,24,15,0.18), 0 4px 10px rgba(2,2,2,0.08); font-size: 12px; color: #0D2818; pointer-events: none; z-index: 10; opacity: 0; transition: left 0.08s ease-out, top 0.08s ease-out, opacity 0.15s ease; }',
            '.chart-tooltip-time { font-weight: 700; font-size: 11px; color: #0D2818; margin-bottom: 6px; padding-bottom: 5px; border-bottom: 1px solid #EBF0ED; letter-spacing: 0.3px; }',
            '.chart-tooltip-row { display: flex; align-items: center; justify-content: space-between; gap: 14px; margin: 4px 0; font-weight: 500; }',
            '.chart-tooltip-label { display: flex; align-items: center; gap: 6px; color: #4A5D52; }',
            '.chart-tooltip-swatch { width: 8px; height: 8px; border-radius: 50%; display: inline-block; }',
            '.chart-tooltip-val { font-weight: 700; color: #0D2818; font-variant-numeric: tabular-nums; display: flex; align-items: center; gap: 5px; }',
            '.chart-tooltip-badge { font-size: 9.5px; font-weight: 700; padding: 1px 5px; border-radius: 99px; }',
            '.chart-tooltip-badge.ok { background: #E6F4EA; color: #166534; }',
            '.chart-tooltip-badge.warn { background: #FEF3C7; color: #B45309; }',
            '@media (max-width: 600px) { #telemetri .chartbox { grid-template-columns: 46px 1fr; grid-template-rows: 220px 22px; } #telemetri .chartbox svg.plot { height: 220px; } #telemetri .yax { width: 46px; font-size: 10px; } .chart-pill { padding: 5px 9px; font-size: 11px; } .chart-end-tag { font-size: 9.5px; padding: 1.5px 5px; } }'
        ].join('\n');
        document.head.appendChild(style);
    }

    function getActiveSeriesKeys() {
        return ['ec', 'ph', 'temp'].filter(function (k) { return !!chartState.visibleSeries[k]; });
    }

    function getSingleFocusKey() {
        var active = getActiveSeriesKeys();
        return active.length === 1 ? active[0] : null;
    }

    function computeDynamicDomain(dataList, key, thr) {
        var meta = CHART_SERIES_META[key];
        var minV = Infinity;
        var maxV = -Infinity;
        dataList.forEach(function (item) {
            var v = key === 'temp' ? item.waterTemp : item[key];
            if (typeof v === 'number' && !isNaN(v)) {
                if (v < minV) minV = v;
                if (v > maxV) maxV = v;
            }
        });
        if (!isFinite(minV) || !isFinite(maxV)) {
            return { min: meta.defaultMin, max: meta.defaultMax };
        }
        // Ikutkan batas aman agar pita hijau selalu terlihat rapi
        var safeMin = key === 'ec' ? thr.ecMin : (key === 'ph' ? thr.phMin : thr.tempMin);
        var safeMax = key === 'ec' ? thr.ecMax : (key === 'ph' ? thr.phMax : thr.tempMax);
        minV = Math.min(minV, safeMin);
        maxV = Math.max(maxV, safeMax);

        var span = Math.max(maxV - minV, key === 'temp' ? 4 : (key === 'ph' ? 1.2 : 0.6));
        var pad = span * 0.22;
        var domMin = Math.max(0, minV - pad);
        var domMax = maxV + pad;
        if (key === 'ph') domMax = Math.min(14, domMax);

        // Pembulatan rapi ke kelipatan 0.5 atau 1
        var step = key === 'temp' ? 1 : 0.5;
        domMin = Math.floor(domMin / step) * step;
        domMax = Math.ceil(domMax / step) * step;
        if (domMax <= domMin) domMax = domMin + step * 4;
        return { min: domMin, max: domMax };
    }

    function buildSmoothPath(pts, h, closeArea) {
        if (!pts || pts.length === 0) return '';
        if (pts.length === 1) {
            var p = pts[0];
            var dSingle = 'M0 ' + p.y.toFixed(2) + ' L1260 ' + p.y.toFixed(2);
            return closeArea ? (dSingle + ' L1260 ' + h + ' L0 ' + h + ' Z') : dSingle;
        }
        var d = 'M' + pts[0].x.toFixed(2) + ' ' + pts[0].y.toFixed(2);
        for (var i = 0; i < pts.length - 1; i++) {
            var p0 = pts[Math.max(0, i - 1)];
            var p1 = pts[i];
            var p2 = pts[i + 1];
            var p3 = Math.min(pts.length - 1, i + 2);
            var p3pt = pts[p3];

            var cp1x = p1.x + (p2.x - p0.x) / 6;
            var cp1y = Math.min(h - 8, Math.max(8, p1.y + (p2.y - p0.y) / 6));
            var cp2x = p2.x - (p3pt.x - p1.x) / 6;
            var cp2y = Math.min(h - 8, Math.max(8, p2.y - (p3pt.y - p1.y) / 6));

            d += ' C' + cp1x.toFixed(2) + ' ' + cp1y.toFixed(2) + ',' +
                cp2x.toFixed(2) + ' ' + cp2y.toFixed(2) + ',' +
                p2.x.toFixed(2) + ' ' + p2.y.toFixed(2);
        }
        if (closeArea) {
            d += ' L' + pts[pts.length - 1].x.toFixed(2) + ' ' + h +
                ' L' + pts[0].x.toFixed(2) + ' ' + h + ' Z';
        }
        return d;
    }

    function computeSeriesCoords(dataList, w, h, soloKey, thr) {
        var n = dataList.length;
        var domains = {
            ec: { min: 0, max: 3.0 },
            ph: { min: 0, max: 14.0 },
            temp: { min: 15, max: 40 }
        };
        if (soloKey) {
            domains[soloKey] = computeDynamicDomain(dataList, soloKey, thr);
        }
        function mapSeries(key, getter) {
            var dom = domains[key];
            var span = Math.max(0.001, dom.max - dom.min);
            return dataList.map(function (item, idx) {
                var x = n === 1 ? w / 2 : (idx / (n - 1)) * w;
                var val = getter(item);
                var ratio = Math.min(1, Math.max(0, (val - dom.min) / span));
                var y = h - 16 - ratio * (h - 32);
                return { x: x, y: y };
            });
        }
        return {
            domains: domains,
            ec: mapSeries('ec', function (p) { return p.ec || 0; }),
            ph: mapSeries('ph', function (p) { return p.ph || 0; }),
            temp: mapSeries('temp', function (p) { return p.waterTemp || 0; })
        };
    }

    function resamplePoints(oldPts, newLen, w) {
        if (!oldPts || oldPts.length === 0) return null;
        if (oldPts.length === newLen) return oldPts;
        var res = [];
        for (var i = 0; i < newLen; i++) {
            var x = newLen === 1 ? w / 2 : (i / (newLen - 1)) * w;
            var srcIdx = Math.min(oldPts.length - 1, Math.round((i / Math.max(1, newLen - 1)) * (oldPts.length - 1)));
            res.push({ x: x, y: oldPts[srcIdx].y });
        }
        return res;
    }

    function ensureChartMetricBar() {
        var chartSec = document.getElementById('telemetri');
        if (!chartSec || chartState.metricBar) return;
        var head = chartSec.querySelector('.chart-head');
        if (!head) return;

        var bar = document.createElement('div');
        bar.className = 'chart-metric-bar';
        bar.innerHTML =
            '<div class="chart-metric-pills" role="tablist" aria-label="Filter Parameter Grafik">' +
                '<button type="button" class="chart-pill active" data-series="all">Semua</button>' +
                '<button type="button" class="chart-pill" data-series="ec"><i class="chart-pill-dot" style="background:#059669"></i>EC <span class="chart-pill-val" data-val="ec">-</span></button>' +
                '<button type="button" class="chart-pill" data-series="ph"><i class="chart-pill-dot" style="background:#D97706"></i>pH <span class="chart-pill-val" data-val="ph">-</span></button>' +
                '<button type="button" class="chart-pill" data-series="temp"><i class="chart-pill-dot" style="background:#2563EB"></i>Suhu Air <span class="chart-pill-val" data-val="temp">-</span></button>' +
            '</div>' +
            '<div class="chart-scale-note" id="chartScaleNote">Skala gabungan (%) · Klik parameter untuk skala asli</div>';

        head.insertAdjacentElement('afterend', bar);
        chartState.metricBar = bar;
        chartState.scaleNote = bar.querySelector('#chartScaleNote');

        bar.addEventListener('click', function (e) {
            var btn = e.target && e.target.closest ? e.target.closest('.chart-pill') : null;
            if (!btn) return;
            var target = btn.getAttribute('data-series') || 'all';
            // Jika klik tombol parameter yang sudah aktif, kembali ke Semua
            if (target !== 'all' && chartState.focusSeries === target) {
                target = 'all';
            }
            setChartFocusSeries(target);
        });
    }

    function setChartFocusSeries(mode) {
        chartState.focusSeries = mode || 'all';
        if (chartState.focusSeries === 'all') {
            chartState.visibleSeries = { ec: true, ph: true, temp: true };
        } else {
            chartState.visibleSeries = {
                ec: chartState.focusSeries === 'ec',
                ph: chartState.focusSeries === 'ph',
                temp: chartState.focusSeries === 'temp'
            };
        }
        syncChartControlsUI();
        renderTelemetryChart();
    }

    function syncChartControlsUI() {
        var solo = getSingleFocusKey();
        chartState.focusSeries = solo || 'all';

        if (chartState.metricBar) {
            chartState.metricBar.querySelectorAll('.chart-pill').forEach(function (btn) {
                var s = btn.getAttribute('data-series');
                btn.classList.toggle('active', s === chartState.focusSeries);
            });
        }
        var legendSpans = document.querySelectorAll('#telemetri .legend span');
        var keys = ['ec', 'ph', 'temp'];
        legendSpans.forEach(function (span, idx) {
            var k = keys[idx];
            if (!k) return;
            span.classList.toggle('dimmed', !chartState.visibleSeries[k]);
            var swatch = span.querySelector('i');
            if (swatch && CHART_SERIES_META[k]) {
                swatch.style.background = CHART_SERIES_META[k].color;
            }
        });
    }

    function updateChartMetricSummary(pts) {
        if (!chartState.metricBar || !pts || pts.length === 0) return;
        var last = pts[pts.length - 1];
        var elEc = chartState.metricBar.querySelector('[data-val="ec"]');
        var elPh = chartState.metricBar.querySelector('[data-val="ph"]');
        var elTemp = chartState.metricBar.querySelector('[data-val="temp"]');
        if (elEc) elEc.textContent = (last.ec || 0).toFixed(2) + ' mS';
        if (elPh) elPh.textContent = (last.ph || 0).toFixed(2);
        if (elTemp) elTemp.textContent = (last.waterTemp || 0).toFixed(1) + '°C';
    }

    function ensureChartInteractive(chartBox, svg) {
        if (chartState.initialized) return;
        chartState.initialized = true;
        injectChartStyles();
        ensureChartMetricBar();

        var ns = 'http://www.w3.org/2000/svg';

        // Perbarui warna gradient area agar sinkron dinamis
        var gradStops = svg.querySelectorAll('#gr stop');
        if (gradStops.length >= 2) {
            gradStops[0].setAttribute('stop-color', CHART_SERIES_META.ec.color);
            gradStops[0].setAttribute('stop-opacity', '0.20');
            gradStops[1].setAttribute('stop-color', CHART_SERIES_META.ec.color);
            gradStops[1].setAttribute('stop-opacity', '0');
        }

        // Zona hijau batas aman (tampil saat mode fokus 1 parameter)
        var safeBand = document.createElementNS(ns, 'rect');
        safeBand.setAttribute('x', '0');
        safeBand.setAttribute('width', '1260');
        safeBand.setAttribute('y', '0');
        safeBand.setAttribute('height', '0');
        safeBand.setAttribute('fill', 'rgba(16, 185, 129, 0.10)');
        safeBand.setAttribute('stroke', 'rgba(16, 185, 129, 0.35)');
        safeBand.setAttribute('stroke-width', '1');
        safeBand.setAttribute('stroke-dasharray', '6 4');
        safeBand.setAttribute('vector-effect', 'non-scaling-stroke');
        safeBand.style.display = 'none';

        var areaPath = document.createElementNS(ns, 'path');
        areaPath.setAttribute('class', 'live-line');
        areaPath.setAttribute('fill', 'url(#gr)');
        areaPath.setAttribute('stroke', 'none');

        function makeLine(color) {
            var p = document.createElementNS(ns, 'path');
            p.setAttribute('class', 'live-line');
            p.setAttribute('stroke', color);
            p.setAttribute('stroke-width', '2.6');
            p.setAttribute('stroke-linecap', 'round');
            p.setAttribute('stroke-linejoin', 'round');
            p.setAttribute('vector-effect', 'non-scaling-stroke');
            p.setAttribute('fill', 'none');
            return p;
        }

        var pathEc = makeLine(CHART_SERIES_META.ec.color);
        var pathPh = makeLine(CHART_SERIES_META.ph.color);
        var pathTemp = makeLine(CHART_SERIES_META.temp.color);

        svg.appendChild(safeBand);
        svg.appendChild(areaPath);
        svg.appendChild(pathTemp);
        svg.appendChild(pathPh);
        svg.appendChild(pathEc);

        chartState.safeBand = safeBand;
        chartState.paths = { area: areaPath, ec: pathEc, ph: pathPh, temp: pathTemp };

        // Buat HTML overlay di atas svg.plot untuk nodes, end-labels, crosshair, dots, dan tooltip anti-distorsi
        var hoverLayer = document.createElement('div');
        hoverLayer.className = 'chart-hover-layer';

        var nodesLayer = document.createElement('div');
        nodesLayer.className = 'chart-nodes-layer';

        var endLabelsLayer = document.createElement('div');
        endLabelsLayer.className = 'chart-end-labels';

        var crosshair = document.createElement('div');
        crosshair.className = 'chart-crosshair';

        var dotEc = document.createElement('div');
        dotEc.className = 'chart-dot';
        dotEc.style.background = CHART_SERIES_META.ec.color;

        var dotPh = document.createElement('div');
        dotPh.className = 'chart-dot';
        dotPh.style.background = CHART_SERIES_META.ph.color;

        var dotTemp = document.createElement('div');
        dotTemp.className = 'chart-dot';
        dotTemp.style.background = CHART_SERIES_META.temp.color;

        var tooltip = document.createElement('div');
        tooltip.className = 'chart-tooltip';

        hoverLayer.appendChild(nodesLayer);
        hoverLayer.appendChild(endLabelsLayer);
        hoverLayer.appendChild(crosshair);
        hoverLayer.appendChild(dotTemp);
        hoverLayer.appendChild(dotPh);
        hoverLayer.appendChild(dotEc);
        chartBox.appendChild(hoverLayer);
        chartBox.appendChild(tooltip);

        chartState.nodesLayer = nodesLayer;
        chartState.endLabelsLayer = endLabelsLayer;
        chartState.hoverLayer = hoverLayer;

        function syncLayerBounds() {
            var boxRect = chartBox.getBoundingClientRect();
            var svgRect = svg.getBoundingClientRect();
            hoverLayer.style.left = (svgRect.left - boxRect.left) + 'px';
            hoverLayer.style.top = (svgRect.top - boxRect.top) + 'px';
            hoverLayer.style.width = svgRect.width + 'px';
            hoverLayer.style.height = svgRect.height + 'px';
            return { boxRect: boxRect, svgRect: svgRect };
        }
        chartState.syncLayerBounds = syncLayerBounds;

        function showHoverAt(clientX, clientY) {
            var pts = chartState.displayedPoints;
            if (!pts || pts.length === 0 || !chartState.currPoints) return;
            var bounds = syncLayerBounds();
            var svgRect = bounds.svgRect;
            var boxRect = bounds.boxRect;
            if (svgRect.width <= 0) return;

            var n = pts.length;
            var relX = Math.min(1, Math.max(0, (clientX - svgRect.left) / svgRect.width));
            var idx = n === 1 ? 0 : Math.round(relX * (n - 1));
            idx = Math.min(n - 1, Math.max(0, idx));
            chartState.hoverIdx = idx;

            var pt = pts[idx];
            var pEc = chartState.currPoints.ec[idx];
            var pPh = chartState.currPoints.ph[idx];
            var pTemp = chartState.currPoints.temp[idx];
            if (!pEc || !pPh || !pTemp) return;

            var xPct = ((pEc.x / 1260) * 100).toFixed(3) + '%';
            crosshair.style.left = xPct;
            crosshair.style.opacity = '1';

            dotEc.style.left = xPct;
            dotEc.style.top = ((pEc.y / 260) * 100).toFixed(3) + '%';
            dotEc.style.opacity = chartState.visibleSeries.ec ? '1' : '0';

            dotPh.style.left = xPct;
            dotPh.style.top = ((pPh.y / 260) * 100).toFixed(3) + '%';
            dotPh.style.opacity = chartState.visibleSeries.ph ? '1' : '0';

            dotTemp.style.left = xPct;
            dotTemp.style.top = ((pTemp.y / 260) * 100).toFixed(3) + '%';
            dotTemp.style.opacity = chartState.visibleSeries.temp ? '1' : '0';

            var thr = getThresholds();
            var ecV = pt.ec || 0;
            var phV = pt.ph || 0;
            var wtV = pt.waterTemp || 0;
            var ecOk = ecV >= thr.ecMin && ecV <= thr.ecMax;
            var phOk = phV >= thr.phMin && phV <= thr.phMax;
            var wtOk = wtV >= thr.tempMin && wtV <= thr.tempMax;

            var rowsHtml = ['<div class="chart-tooltip-time">' + escapeHtml(pt.time) + ' WIB</div>'];
            if (chartState.visibleSeries.ec) {
                rowsHtml.push('<div class="chart-tooltip-row"><span class="chart-tooltip-label"><i class="chart-tooltip-swatch" style="background:' + CHART_SERIES_META.ec.color + '"></i>EC</span><span class="chart-tooltip-val">' + ecV.toFixed(2) + ' mS/cm <i class="chart-tooltip-badge ' + (ecOk ? 'ok' : 'warn') + '">' + (ecOk ? 'Aman' : 'Warn') + '</i></span></div>');
            }
            if (chartState.visibleSeries.ph) {
                rowsHtml.push('<div class="chart-tooltip-row"><span class="chart-tooltip-label"><i class="chart-tooltip-swatch" style="background:' + CHART_SERIES_META.ph.color + '"></i>pH</span><span class="chart-tooltip-val">' + phV.toFixed(2) + ' pH <i class="chart-tooltip-badge ' + (phOk ? 'ok' : 'warn') + '">' + (phOk ? 'Aman' : 'Warn') + '</i></span></div>');
            }
            if (chartState.visibleSeries.temp) {
                rowsHtml.push('<div class="chart-tooltip-row"><span class="chart-tooltip-label"><i class="chart-tooltip-swatch" style="background:' + CHART_SERIES_META.temp.color + '"></i>Suhu Air</span><span class="chart-tooltip-val">' + wtV.toFixed(1) + ' °C <i class="chart-tooltip-badge ' + (wtOk ? 'ok' : 'warn') + '">' + (wtOk ? 'Aman' : 'Warn') + '</i></span></div>');
            }
            tooltip.innerHTML = rowsHtml.join('');

            var cursorX = clientX - boxRect.left;
            var cursorY = clientY - boxRect.top;
            var tipW = tooltip.offsetWidth || 205;
            var tipH = tooltip.offsetHeight || 110;

            var tipLeft = cursorX + 16;
            if (tipLeft + tipW > boxRect.width - 8) {
                tipLeft = cursorX - tipW - 16;
            }
            tipLeft = Math.max(8, Math.min(boxRect.width - tipW - 8, tipLeft));
            var tipTop = Math.max(8, Math.min(boxRect.height - tipH - 8, cursorY - tipH / 2));

            tooltip.style.left = tipLeft + 'px';
            tooltip.style.top = tipTop + 'px';
            tooltip.style.opacity = '1';
        }

        function hideHover() {
            chartState.hoverIdx = -1;
            crosshair.style.opacity = '0';
            dotEc.style.opacity = '0';
            dotPh.style.opacity = '0';
            dotTemp.style.opacity = '0';
            tooltip.style.opacity = '0';
        }

        chartBox.addEventListener('mousemove', function (e) {
            showHoverAt(e.clientX, e.clientY);
        });
        chartBox.addEventListener('touchmove', function (e) {
            if (e.touches && e.touches[0]) {
                showHoverAt(e.touches[0].clientX, e.touches[0].clientY);
            }
        }, { passive: true });
        chartBox.addEventListener('mouseleave', hideHover);
        chartBox.addEventListener('touchend', hideHover);

        var resizeTimer = null;
        window.addEventListener('resize', function () {
            clearTimeout(resizeTimer);
            resizeTimer = setTimeout(function () {
                if (chartState.displayedPoints && chartState.displayedPoints.length > 0) {
                    renderTelemetryChart();
                }
            }, 120);
        });

        syncChartControlsUI();
    }

    function resolveReliableTimestamp(rawTimestamp) {
        var now = Date.now();
        if (rawTimestamp) {
            var parsed = new Date(rawTimestamp);
            if (!isNaN(parsed.getTime()) && Math.abs(now - parsed.getTime()) <= 5 * 60 * 1000) {
                return parsed;
            }
        }
        return new Date(now);
    }

    function formatWibTime(isoString) {
        try {
            var d = isoString ? new Date(isoString) : new Date();
            if (isNaN(d.getTime())) d = new Date();
            return d.toLocaleTimeString('id-ID', {
                timeZone: 'Asia/Jakarta',
                hour: '2-digit',
                minute: '2-digit',
                second: '2-digit',
                hour12: false
            }).replace(/\./g, ':');
        } catch (e) {
            return new Date().toTimeString().slice(0, 8);
        }
    }

    function getThresholds() {
        try {
            var saved = JSON.parse(localStorage.getItem('tefa_dashboard_settings') || '{}');
            var rawEcMin = parseFloat(String(saved.ecMin || saved.tdsMin || '1.0').replace(',', '.'));
            var rawEcMax = parseFloat(String(saved.ecMax || saved.tdsMax || '2.5').replace(',', '.'));
            var ecMin = (!isNaN(rawEcMin) && rawEcMin >= 0 && rawEcMin <= 20) ? rawEcMin : 1.0;
            var ecMax = (!isNaN(rawEcMax) && rawEcMax > 0 && rawEcMax <= 20) ? rawEcMax : 2.5;
            return {
                phMin: parseFloat(String(saved.phMin || '5.5').replace(',', '.')) || 5.5,
                phMax: parseFloat(String(saved.phMax || '6.5').replace(',', '.')) || 6.5,
                ecMin: ecMin,
                ecMax: ecMax,
                tempMin: parseFloat(String(saved.tempMin || '20').replace(',', '.')) || 20,
                tempMax: parseFloat(String(saved.tempMax || '30').replace(',', '.')) || 30,
                humMin: parseFloat(String(saved.humMin || '50').replace(',', '.')) || 50,
                humMax: parseFloat(String(saved.humMax || '85').replace(',', '.')) || 85
            };
        } catch (e) {
            return { phMin: 5.5, phMax: 6.5, ecMin: 1.0, ecMax: 2.5, tempMin: 20, tempMax: 30, humMin: 50, humMax: 85 };
        }
    }

    function setConnectionUI(stateText, subText, isOnline) {
        var hwItems = document.querySelectorAll('.hero .hw > div');
        if (hwItems.length > 0) {
            var espV = hwItems[0].querySelector('.v');
            var espS = hwItems[0].querySelector('.s');
            if (espV) {
                espV.textContent = stateText;
                if (isOnline) espV.classList.remove('off');
                else espV.classList.add('off');
            }
            if (espS) {
                espS.textContent = subText;
                if (isOnline) espS.classList.remove('off');
                else espS.classList.add('off');
            }
        }

        var weatherDesc = document.querySelector('.card.weather .desc');
        if (weatherDesc) {
            if (isOnline) {
                weatherDesc.textContent = 'Broker terhubung · ' + subText;
                weatherDesc.style.color = '#1B4332';
            } else {
                weatherDesc.textContent = subText;
                weatherDesc.style.color = stateText === 'Connecting' ? '#E65100' : 'var(--red)';
            }
        }
    }

    function applySeriesVisibility() {
        if (!chartState.paths || !chartState.paths.ec) return;
        var solo = getSingleFocusKey();
        chartState.paths.ec.style.display = chartState.visibleSeries.ec ? '' : 'none';
        chartState.paths.ph.style.display = chartState.visibleSeries.ph ? '' : 'none';
        chartState.paths.temp.style.display = chartState.visibleSeries.temp ? '' : 'none';
        // Area fill hanya tampil di mode fokus 1 parameter (atau EC saat semua tampil agar tetap bersih)
        chartState.paths.area.style.display = (solo || chartState.visibleSeries.ec) ? '' : 'none';
    }

    function updateChartYAxis(yax, soloKey, domains, thr, h) {
        if (!yax) return;
        var spans = yax.querySelectorAll('span');
        if (spans.length < 5) return;

        if (soloKey) {
            var meta = CHART_SERIES_META[soloKey];
            var dom = domains[soloKey];
            var step = (dom.max - dom.min) / 4;
            for (var i = 0; i < 5; i++) {
                var val = dom.max - step * i;
                var txt = val.toFixed(soloKey === 'temp' ? 1 : (step < 1 ? 1 : 0));
                spans[i].textContent = i === 0 ? (txt + (soloKey === 'temp' ? '°C' : ' ' + meta.shortUnit)) : txt;
            }
            if (chartState.scaleNote) {
                var sMin = soloKey === 'ec' ? thr.ecMin : (soloKey === 'ph' ? thr.phMin : thr.tempMin);
                var sMax = soloKey === 'ec' ? thr.ecMax : (soloKey === 'ph' ? thr.phMax : thr.tempMax);
                chartState.scaleNote.textContent = meta.label + ' (' + meta.unit + ') · Zona hijau = batas aman (' + sMin + '–' + sMax + ')';
            }
            if (chartState.safeBand) {
                var safeMin = soloKey === 'ec' ? thr.ecMin : (soloKey === 'ph' ? thr.phMin : thr.tempMin);
                var safeMax = soloKey === 'ec' ? thr.ecMax : (soloKey === 'ph' ? thr.phMax : thr.tempMax);
                var spanDom = Math.max(0.001, dom.max - dom.min);
                var rTop = Math.min(1, Math.max(0, (safeMax - dom.min) / spanDom));
                var rBot = Math.min(1, Math.max(0, (safeMin - dom.min) / spanDom));
                var yTop = h - 16 - rTop * (h - 32);
                var yBot = h - 16 - rBot * (h - 32);
                chartState.safeBand.setAttribute('y', Math.min(yTop, yBot).toFixed(2));
                chartState.safeBand.setAttribute('height', Math.max(2, Math.abs(yBot - yTop)).toFixed(2));
                chartState.safeBand.style.display = '';
            }
        } else {
            var pcts = ['100%', '75%', '50%', '25%', '0%'];
            for (var j = 0; j < 5; j++) {
                spans[j].textContent = pcts[j];
            }
            if (chartState.scaleNote) {
                chartState.scaleNote.textContent = 'Skala relatif (EC 0–3 · pH 0–14 · Suhu 15–40°C) · Klik parameter untuk zoom skala asli';
            }
            if (chartState.safeBand) {
                chartState.safeBand.style.display = 'none';
            }
        }
    }

    function renderChartNodesAndEndTags(pts, target, h) {
        if (chartState.syncLayerBounds) chartState.syncLayerBounds();
        var activeKeys = getActiveSeriesKeys();

        // Render titik data halus saat titik tidak terlalu padat (<= 24 titik)
        if (chartState.nodesLayer) {
            if (pts.length <= 24) {
                var nodesHtml = '';
                activeKeys.forEach(function (k) {
                    var color = CHART_SERIES_META[k].color;
                    var arr = target[k];
                    for (var i = 0; i < arr.length; i++) {
                        var leftPct = ((arr[i].x / 1260) * 100).toFixed(2);
                        var topPct = ((arr[i].y / h) * 100).toFixed(2);
                        nodesHtml += '<span class="chart-node-pt" style="left:' + leftPct + '%;top:' + topPct + '%;background:' + color + '"></span>';
                    }
                });
                chartState.nodesLayer.innerHTML = nodesHtml;
            } else {
                chartState.nodesLayer.innerHTML = '';
            }
        }

        // Render label nilai terakhir di sisi kanan (dengan anti-tabrakan vertikal!)
        if (chartState.endLabelsLayer) {
            var lastIdx = pts.length - 1;
            var lastPt = pts[lastIdx];
            var tags = [];
            activeKeys.forEach(function (k) {
                var arr = target[k];
                if (!arr || !arr[lastIdx]) return;
                var rawVal = k === 'temp' ? (lastPt.waterTemp || 0) : (lastPt[k] || 0);
                var meta = CHART_SERIES_META[k];
                var labelTxt = k === 'temp'
                    ? (rawVal.toFixed(1) + '°C')
                    : (meta.label + ' ' + rawVal.toFixed(meta.decimals));
                tags.push({
                    key: k,
                    yPct: (arr[lastIdx].y / h) * 100,
                    color: meta.color,
                    text: labelTxt
                });
            });
            tags.sort(function (a, b) { return a.yPct - b.yPct; });
            var minGapPct = 11.5;
            for (var t = 1; t < tags.length; t++) {
                if (tags[t].yPct - tags[t - 1].yPct < minGapPct) {
                    tags[t].yPct = Math.min(92, tags[t - 1].yPct + minGapPct);
                }
            }
            for (var r = tags.length - 2; r >= 0; r--) {
                if (tags[r + 1].yPct - tags[r].yPct < minGapPct) {
                    tags[r].yPct = Math.max(8, tags[r + 1].yPct - minGapPct);
                }
            }
            chartState.endLabelsLayer.innerHTML = tags.map(function (tg) {
                var clamped = Math.max(7, Math.min(93, tg.yPct));
                return '<span class="chart-end-tag" style="top:' + clamped.toFixed(2) + '%;background:' + tg.color + '">' + escapeHtml(tg.text) + '</span>';
            }).join('');
        }
    }

    function renderTelemetryChart() {
        var chartBox = document.querySelector('#telemetri .chartbox');
        var chartEmpty = document.querySelector('#telemetri .chart-empty-msg');
        var svg = document.querySelector('#telemetri svg.plot');
        var yax = document.querySelector('#telemetri .yax');
        var xax = document.querySelector('#telemetri .xax');
        if (!chartBox || !svg) return;

        chartState.activeRange = getActiveRangeFromDOM();
        var rangeResult = getSeriesForRange(chartState.activeRange);
        var pts = rangeResult.points;
        chartState.displayedPoints = pts;

        if (pts.length === 0) {
            if (chartEmpty) chartEmpty.style.display = '';
            if (chartState.animFrameId) {
                cancelAnimationFrame(chartState.animFrameId);
                chartState.animFrameId = null;
            }
            if (chartState.paths && chartState.paths.ec) {
                chartState.paths.ec.setAttribute('d', '');
                chartState.paths.area.setAttribute('d', '');
                chartState.paths.ph.setAttribute('d', '');
                chartState.paths.temp.setAttribute('d', '');
            }
            if (chartState.nodesLayer) chartState.nodesLayer.innerHTML = '';
            if (chartState.endLabelsLayer) chartState.endLabelsLayer.innerHTML = '';
            if (chartState.safeBand) chartState.safeBand.style.display = 'none';
            chartState.currPoints = null;
            return;
        }

        if (chartEmpty) chartEmpty.style.display = 'none';
        ensureChartInteractive(chartBox, svg);
        syncChartControlsUI();
        applySeriesVisibility();
        updateChartMetricSummary(pts);

        var w = 1260;
        var h = 260;
        var n = pts.length;
        var soloKey = getSingleFocusKey();
        var thr = getThresholds();
        var target = computeSeriesCoords(pts, w, h, soloKey, thr);

        // Sinkronkan warna area fill dengan seri fokus
        var areaKey = soloKey || 'ec';
        var gradStops = svg.querySelectorAll('#gr stop');
        if (gradStops.length >= 2) {
            gradStops[0].setAttribute('stop-color', CHART_SERIES_META[areaKey].color);
            gradStops[0].setAttribute('stop-opacity', soloKey ? '0.22' : '0.12');
            gradStops[1].setAttribute('stop-color', CHART_SERIES_META[areaKey].color);
            gradStops[1].setAttribute('stop-opacity', '0');
        }

        updateChartYAxis(yax, soloKey, target.domains, thr, h);

        var fromPts = chartState.currPoints ? {
            ec: resamplePoints(chartState.currPoints.ec, n, w),
            ph: resamplePoints(chartState.currPoints.ph, n, w),
            temp: resamplePoints(chartState.currPoints.temp, n, w)
        } : null;

        chartState.currPoints = target;

        if (chartState.animFrameId) {
            cancelAnimationFrame(chartState.animFrameId);
        }

        if (!fromPts || document.hidden) {
            chartState.paths.ec.setAttribute('d', buildSmoothPath(target.ec, h, false));
            chartState.paths.area.setAttribute('d', buildSmoothPath(target[areaKey], h, true));
            chartState.paths.ph.setAttribute('d', buildSmoothPath(target.ph, h, false));
            chartState.paths.temp.setAttribute('d', buildSmoothPath(target.temp, h, false));
            renderChartNodesAndEndTags(pts, target, h);
        } else {
            var startTime = null;
            var duration = 260;

            function step(ts) {
                if (!startTime) startTime = ts;
                var rawT = Math.min(1, (ts - startTime) / duration);
                var ease = 1 - Math.pow(1 - rawT, 3);

                function interp(a, b) {
                    return b.map(function (pt, i) {
                        var src = a[i] || pt;
                        return {
                            x: src.x + (pt.x - src.x) * ease,
                            y: src.y + (pt.y - src.y) * ease
                        };
                    });
                }

                var cur = {
                    ec: interp(fromPts.ec, target.ec),
                    ph: interp(fromPts.ph, target.ph),
                    temp: interp(fromPts.temp, target.temp)
                };

                chartState.paths.ec.setAttribute('d', buildSmoothPath(cur.ec, h, false));
                chartState.paths.area.setAttribute('d', buildSmoothPath(cur[areaKey], h, true));
                chartState.paths.ph.setAttribute('d', buildSmoothPath(cur.ph, h, false));
                chartState.paths.temp.setAttribute('d', buildSmoothPath(cur.temp, h, false));

                if (rawT < 1) {
                    chartState.animFrameId = requestAnimationFrame(step);
                } else {
                    chartState.animFrameId = null;
                    renderChartNodesAndEndTags(pts, target, h);
                }
            }
            chartState.animFrameId = requestAnimationFrame(step);
        }

        if (xax && n >= 1) {
            var spans = xax.querySelectorAll('span');
            if (n === 1) {
                spans.forEach(function (sp, i) {
                    if (i === 0) {
                        sp.textContent = pts[0].axisLabel;
                        sp.style.display = '';
                        sp.style.left = '50%';
                        sp.style.transform = 'translateX(-50%)';
                    } else {
                        sp.textContent = '';
                        sp.style.display = 'none';
                    }
                });
            } else {
                var boxW = chartBox.clientWidth || 640;
                var maxTicks = boxW < 460 ? 3 : (boxW < 760 ? 4 : 5);
                var rawIndices = [];
                if (n <= maxTicks) {
                    for (var ii = 0; ii < n; ii++) rawIndices.push(ii);
                } else {
                    for (var ti = 0; ti < maxTicks; ti++) {
                        rawIndices.push(Math.round((n - 1) * (ti / (maxTicks - 1))));
                    }
                }
                var indices = [];
                rawIndices.forEach(function (idx) {
                    if (indices.indexOf(idx) === -1) indices.push(idx);
                });

                spans.forEach(function (sp, i) {
                    if (i < indices.length && pts[indices[i]]) {
                        var idx = indices[i];
                        var xPct = ((idx / (n - 1)) * 100).toFixed(3) + '%';
                        sp.textContent = pts[idx].axisLabel;
                        sp.style.display = '';
                        sp.style.left = xPct;
                        if (idx === 0) {
                            sp.style.transform = 'translateX(0)';
                        } else if (idx === n - 1) {
                            sp.style.transform = 'translateX(-100%)';
                        } else {
                            sp.style.transform = 'translateX(-50%)';
                        }
                    } else {
                        sp.textContent = '';
                        sp.style.display = 'none';
                    }
                });
            }
        }
    }

    function toSensorNumber(val) {
        if (val === null || val === undefined || val === '') return null;
        var num = Number(val);
        return isNaN(num) ? null : num;
    }

    function pickSensorValue(sensorMap, ids, defaultSatuan) {
        for (var i = 0; i < ids.length; i++) {
            var item = sensorMap[ids[i]];
            if (item) {
                var num = toSensorNumber(item.value);
                if (num !== null) {
                    return {
                        id: item.id,
                        name: item.name || item.id,
                        value: num,
                        satuan: item.satuan || defaultSatuan || ''
                    };
                }
            }
        }
        return null;
    }

    function normalizePayload(payload) {
        if (!payload || typeof payload !== 'object') return null;

        // Unpack if wrapped in data or d
        if (payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)) {
            payload = Object.assign({}, payload, payload.data);
        } else if (payload.d && typeof payload.d === 'object' && !Array.isArray(payload.d)) {
            payload = Object.assign({}, payload, payload.d);
        }

        // 1. If already standard array format
        if (Array.isArray(payload.sensors)) {
            return payload;
        }

        // 2. If flat JSON format (common in MQTTX / manual publish)
        var normalizedSensors = [];

        function getVal(keys) {
            for (var i = 0; i < keys.length; i++) {
                var k = keys[i];
                if (payload[k] !== undefined && payload[k] !== null && payload[k] !== '') {
                    var num = Number(payload[k]);
                    if (!isNaN(num)) return num;
                }
            }
            return null;
        }

        // WiFi
        var wifiVal = getVal(['wifi', 'wifi_rssi', 'rssi', 'kekuatan_wiFi', 'signal', 'wifi_speed']);
        if (wifiVal !== null) {
            normalizedSensors.push({ id: 'kekuatan_wiFi', value: wifiVal, satuan: 'dBm' });
        }

        // pH
        var phVal = getVal(['ph', 'pH', 'PH', 'ph_value', '001pH', 'sensor_ph']);
        if (phVal !== null) {
            normalizedSensors.push({ id: '001pH', value: phVal, satuan: 'pH' });
        }

        // EC
        var ecVal = getVal(['ec', 'EC', 'ec_value', '002EC', 'sensor_ec']);
        var tdsVal = getVal(['tds', 'TDS', 'ppm', 'PPM']);
        if (ecVal !== null) {
            normalizedSensors.push({ id: '002EC', value: ecVal, satuan: 'mS/cm' });
        } else if (tdsVal !== null) {
            var convertedEc = tdsVal > 15 ? tdsVal / 640 : tdsVal;
            normalizedSensors.push({ id: '002EC', value: convertedEc, satuan: 'mS/cm' });
        }

        // Light / Lux
        var lightVal = getVal(['light', 'lux', 'Lux', 'bh1750', 'cahaya', '003bh1750', 'intensitas_cahaya']);
        if (lightVal !== null) {
            normalizedSensors.push({ id: '003bh1750', value: lightVal, satuan: 'Lux' });
        }

        // Air Temperature
        var airTempVal = getVal(['air_temp', 'airTemp', 'temp', 'temperature', 'suhu_udara', 'suhu', '004aht20_temp']);
        if (airTempVal !== null) {
            normalizedSensors.push({ id: '004aht20_temp', value: airTempVal, satuan: '°C' });
        }

        // Air Humidity
        var airHumVal = getVal(['hum', 'humidity', 'air_hum', 'airHum', 'kelembaban', '004aht20_hum']);
        if (airHumVal !== null) {
            normalizedSensors.push({ id: '004aht20_hum', value: airHumVal, satuan: '%' });
        }

        // Water Temperature
        var waterTempVal = getVal(['water_temp', 'waterTemp', 'temp_water', 'suhu_air', '005sensorair', 'tandon_temp', 'water_temperature']);
        if (waterTempVal !== null) {
            normalizedSensors.push({ id: '005sensorair', value: waterTempVal, satuan: '°C' });
        } else if (airTempVal !== null && normalizedSensors.length > 0) {
            normalizedSensors.push({ id: '005sensorair', value: Math.max(18, airTempVal - 1.5), satuan: '°C' });
        }

        if (normalizedSensors.length === 0) return null;

        return {
            device_id: payload.device_id || payload.clientId || 'MQTTX',
            timestamp: payload.timestamp || payload.time || new Date().toISOString(),
            sensors: normalizedSensors,
            system_status: payload.system_status || { pompa: payload.pompa || 'Standby' }
        };
    }

    function updateDashboardUI(payload, options) {
        if (!payload || !Array.isArray(payload.sensors)) return;
        var isSnapshot = !!(options && options.isSnapshot);
        hasRenderedSensorData = true;

        var sensorMap = {};
        payload.sensors.forEach(function (s) {
            if (s && s.id) sensorMap[s.id] = s;
        });

        var wifi = pickSensorValue(sensorMap, ['TEL-WIFI-001', 'kekuatan_wiFi'], 'dBm');
        var ph = pickSensorValue(sensorMap, ['SNS-PH-001', '001pH'], 'pH');
        var ec = pickSensorValue(sensorMap, ['SNS-EC-002', '002EC'], 'mS/cm');
        var light = pickSensorValue(sensorMap, ['SNS-BH-003', '003bh1750'], 'Lux');
        var waterTemp = pickSensorValue(sensorMap, ['SNS-WT-005', '005sensorair', 'SNS-WT-006'], '°C');
        var reservoirTemp = pickSensorValue(sensorMap, ['SNS-WT-006'], '°C');

        var airTemp = null;
        var airHum = null;
        var ahtCombo = sensorMap['SNS-AHT-004'];
        if (ahtCombo) {
            var tVal = toSensorNumber(ahtCombo.temperature !== undefined ? ahtCombo.temperature : ahtCombo.value);
            var hVal = toSensorNumber(ahtCombo.humidity);
            if (tVal !== null) airTemp = { value: tVal, satuan: ahtCombo.satuan_temp || '°C' };
            if (hVal !== null) airHum = { value: hVal, satuan: ahtCombo.satuan_hum || '% RH' };
        }
        if (!airTemp) airTemp = pickSensorValue(sensorMap, ['004aht20_temp'], '°C');
        if (!airHum) airHum = pickSensorValue(sensorMap, ['004aht20_hum'], '%');

        var thr = getThresholds();
        var effectiveDate = resolveReliableTimestamp(payload.timestamp);
        var effectiveIso = effectiveDate.toISOString();
        var wibTime = formatWibTime(effectiveIso);

        // Evaluasi status Normal / Warning
        var isPhWarn = ph && (ph.value < thr.phMin || ph.value > thr.phMax);
        var isEcWarn = ec && (ec.value < thr.ecMin || ec.value > thr.ecMax);
        var isWaterWarn = waterTemp && (waterTemp.value < thr.tempMin || waterTemp.value > thr.tempMax);
        var isHumWarn = airHum && (airHum.value < thr.humMin || airHum.value > thr.humMax);
        var overallStatus = (isPhWarn || isEcWarn || isWaterWarn || isHumWarn) ? 'Warning' : 'Normal';

        // 1. Update Hero Uptime & Hardware Health
        var uptimeEl = document.getElementById('uptime');
        if (uptimeEl) uptimeEl.textContent = wibTime + ' WIB';

        var hwItems = document.querySelectorAll('.hero .hw > div');
        if (hwItems.length >= 5) {
            // ESP32 & WiFi
            var v0 = hwItems[0].querySelector('.v');
            var s0 = hwItems[0].querySelector('.s');
            if (v0) { v0.textContent = 'Online'; v0.classList.remove('off'); }
            if (s0) {
                if (wifi) {
                    var wifiUnit = wifi.satuan || 'dBm';
                    var wifiValStr = wifiUnit.toLowerCase() === 'dbm' ? wifi.value.toFixed(0) : wifi.value.toFixed(1);
                    s0.textContent = 'WiFi ' + wifiValStr + ' ' + wifiUnit;
                } else {
                    s0.textContent = payload.device_id || 'Terhubung';
                }
                s0.classList.remove('off');
            }

            // Sensor pH
            if (ph) {
                var v1 = hwItems[1].querySelector('.v');
                var s1 = hwItems[1].querySelector('.s');
                if (v1) { v1.textContent = ph.value.toFixed(2) + ' pH'; v1.classList.remove('off'); }
                if (s1) { s1.textContent = isPhWarn ? 'Warning' : 'Normal'; s1.classList.remove('off'); }
            }

            // Sensor EC
            if (ec) {
                var v2 = hwItems[2].querySelector('.v');
                var s2 = hwItems[2].querySelector('.s');
                if (v2) { v2.textContent = ec.value.toFixed(2) + ' ' + (ec.satuan || 'mS/cm'); v2.classList.remove('off'); }
                if (s2) { s2.textContent = isEcWarn ? 'Warning' : 'Normal'; s2.classList.remove('off'); }
            }

            // BH1750 Light
            if (light) {
                var v3 = hwItems[3].querySelector('.v');
                var s3 = hwItems[3].querySelector('.s');
                if (v3) { v3.textContent = light.value.toFixed(1) + ' lx'; v3.classList.remove('off'); }
                if (s3) { s3.textContent = 'Aktif'; s3.classList.remove('off'); }
            }

            // Relay 8CH / Device Status
            if (lastDeviceStatus) {
                renderHeroRelayStatus(lastDeviceStatus);
            } else {
                var v4 = hwItems[4].querySelector('.v');
                var s4 = hwItems[4].querySelector('.s');
                var sys = payload.system_status || null;
                if (v4) {
                    v4.textContent = (sys && sys.pompa) ? ('Pompa ' + String(sys.pompa).toUpperCase()) : 'Standby';
                    v4.classList.remove('off');
                }
                if (s4) {
                    s4.textContent = (sys && sys.deepsleep_sec !== undefined) ? ('DeepSleep ' + sys.deepsleep_sec + 's') : 'Terhubung';
                    s4.classList.remove('off');
                }
            }
        }

        // 2. Update Air Temp & Time Card
        var weatherTempEl = document.querySelector('.card.weather .temp');
        var weatherDescEl = document.querySelector('.card.weather .desc');
        var wstatsItems = document.querySelectorAll('.card.weather .wstats > div > div');

        if (airTemp) {
            if (minAirTemp === null || airTemp.value < minAirTemp) minAirTemp = airTemp.value;
            if (maxAirTemp === null || airTemp.value > maxAirTemp) maxAirTemp = airTemp.value;
            if (weatherTempEl) {
                weatherTempEl.textContent = airTemp.value.toFixed(1) + '°C';
                weatherTempEl.style.fontSize = '';
                weatherTempEl.style.color = 'var(--ink)';
            }
            if (wstatsItems.length >= 3) {
                wstatsItems[1].innerHTML = '<small>Suhu Min</small>' + minAirTemp.toFixed(1) + '°C';
                wstatsItems[2].innerHTML = '<small>Suhu Maks</small>' + maxAirTemp.toFixed(1) + '°C';
            }
        }
        if (weatherDescEl) {
            weatherDescEl.textContent = 'Terhubung · ' + (payload.device_id || 'ESP32');
            weatherDescEl.style.color = '#1B4332';
        }
        if (airHum && wstatsItems.length >= 1) {
            wstatsItems[0].innerHTML = '<small>Kelembapan</small>' + airHum.value.toFixed(1) + '%';
        }

        // 3. Update 3 Sensor Cards (pH, Nutrition/EC, Light)
        var sensorCards = document.querySelectorAll('.sensors .card.sensor');
        if (sensorCards.length >= 3) {
            if (ph) {
                var phB = sensorCards[0].querySelector('.big b');
                var phBar = sensorCards[0].querySelector('.bar i');
                var phSt = sensorCards[0].querySelector('.st');
                if (phB) phB.textContent = ph.value.toFixed(2);
                if (phBar) phBar.style.width = Math.min(100, Math.max(0, (ph.value / 14) * 100)).toFixed(1) + '%';
                if (phSt) {
                    phSt.textContent = isPhWarn ? 'Warning' : 'Optimal';
                    phSt.style.color = isPhWarn ? '#E65100' : '#1B4332';
                }
            }
            if (ec) {
                var ecB = sensorCards[1].querySelector('.big b');
                var ecBar = sensorCards[1].querySelector('.bar i');
                var ecSt = sensorCards[1].querySelector('.st');
                if (ecB) ecB.innerHTML = ec.value.toFixed(2) + ' <span style="font-size:15px;font-weight:600;color:var(--mute)">' + escapeHtml(ec.satuan || 'mS/cm') + '</span>';
                if (ecBar) ecBar.style.width = Math.min(100, Math.max(5, (ec.value / 3.0) * 100)).toFixed(1) + '%';
                if (ecSt) {
                    ecSt.textContent = isEcWarn ? 'Warning' : 'Optimal';
                    ecSt.style.color = isEcWarn ? '#E65100' : '#1B4332';
                }
            }
            if (light) {
                var lxB = sensorCards[2].querySelector('.big b');
                var lxBar = sensorCards[2].querySelector('.bar i');
                var lxSt = sensorCards[2].querySelector('.st');
                if (lxB) lxB.innerHTML = light.value.toFixed(1) + ' <span style="font-size:15px;font-weight:600;color:var(--mute)">' + escapeHtml(light.satuan || 'lx') + '</span>';
                if (lxBar) lxBar.style.width = Math.min(100, Math.max(5, (light.value / 30000) * 100)).toFixed(1) + '%';
                if (lxSt) {
                    lxSt.textContent = light.value > 200 ? 'Terang' : 'Redup';
                    lxSt.style.color = '#1B4332';
                }
            }
        }

        // 4. Update Water Temp Donut Card
        if (waterTemp) {
            var wtVal = waterTemp.value;
            if (minWaterTemp === null || wtVal < minWaterTemp) minWaterTemp = wtVal;
            if (maxWaterTemp === null || wtVal > maxWaterTemp) maxWaterTemp = wtVal;

            var donut = document.querySelector('.row3 .donut');
            var donutB = document.querySelector('.row3 .donut b');
            var minmaxSpans = document.querySelectorAll('.row3 .minmax span');

            if (donut) {
                donut.classList.remove('disconnected');
                var deg = Math.min(360, Math.max(0, (wtVal / 50) * 360)).toFixed(1);
                donut.style.background = 'conic-gradient(var(--g5) 0 ' + deg + 'deg, var(--g1) ' + deg + 'deg 360deg)';
                donut.title = reservoirTemp
                    ? ('Tangki Nutrisi: ' + wtVal.toFixed(1) + ' °C · Tangki Reservoir: ' + reservoirTemp.value.toFixed(1) + ' °C')
                    : ('Tangki Nutrisi: ' + wtVal.toFixed(1) + ' °C');
            }
            if (donutB) {
                donutB.textContent = wtVal.toFixed(1) + '°';
                donutB.style.fontSize = '36px';
                donutB.style.color = 'var(--ink)';
            }
            if (minmaxSpans.length >= 3) {
                minmaxSpans[0].textContent = 'Min: ' + minWaterTemp.toFixed(1) + '°C';
                minmaxSpans[1].textContent = isWaterWarn ? 'Status: Warning' : 'Status: Normal';
                minmaxSpans[1].style.color = isWaterWarn ? '#E65100' : '#1B4332';
                minmaxSpans[2].textContent = 'Max: ' + maxWaterTemp.toFixed(1) + '°C';
            }
        }

        // 5. Update Threshold Monitor (.thr)
        var thrRows = document.querySelectorAll('.thr > div');
        if (thrRows.length >= 5) {
            var thrData = [
                { s: ph, text: ph ? ph.value.toFixed(2) + ' pH' : 'N/A', pct: ph ? (ph.value / 14) * 100 : 0 },
                { s: ec, text: ec ? ec.value.toFixed(2) + ' mS/cm' : 'N/A', pct: ec ? (ec.value / 3.0) * 100 : 0 },
                { s: waterTemp, text: waterTemp ? waterTemp.value.toFixed(1) + ' °C' : 'N/A', pct: waterTemp ? (waterTemp.value / 50) * 100 : 0 },
                { s: airHum, text: airHum ? airHum.value.toFixed(1) + ' %' : 'N/A', pct: airHum ? airHum.value : 0 },
                { s: light, text: light ? light.value.toFixed(1) + ' lx' : 'N/A', pct: light ? (light.value / 30000) * 100 : 0 }
            ];
            thrData.forEach(function (item, idx) {
                var valSpan = thrRows[idx].querySelector('.h span:last-child');
                var barI = thrRows[idx].querySelector('.bar i');
                if (valSpan && item.s) {
                    valSpan.textContent = item.text;
                    valSpan.style.color = 'var(--ink)';
                }
                if (barI && item.s) {
                    barI.style.width = Math.min(100, Math.max(3, item.pct)).toFixed(1) + '%';
                }
            });
        }

        // 6. Update Telemetry Chart & Log
        var entryTs = effectiveDate.getTime();
        if (!isSnapshot) {
            lastTelemetryAt = Date.now();
            lastLivePacketAt = Date.now();
            var logEntry = {
                ts: entryTs,
                time: wibTime,
                ph: ph ? ph.value : 0,
                ec: ec ? ec.value : 0,
                waterTemp: waterTemp ? waterTemp.value : 0,
                airTemp: airTemp ? airTemp.value : 0,
                airHum: airHum ? airHum.value : null,
                light: light ? light.value : 0
            };
            telemetryHistory.push(logEntry);
            if (telemetryHistory.length > 15) telemetryHistory.shift();

            telemetryLog.push(logEntry);
            if (telemetryLog.length > 600) telemetryLog.shift();
            saveTelemetryLog();

            try {
                localStorage.setItem(STORAGE_KEY_SNAPSHOT, JSON.stringify({
                    payload: payload,
                    minWaterTemp: minWaterTemp,
                    maxWaterTemp: maxWaterTemp,
                    minAirTemp: minAirTemp,
                    maxAirTemp: maxAirTemp,
                    lastDeviceStatus: lastDeviceStatus,
                    savedAt: Date.now()
                }));
            } catch (e) { }

            renderTelemetryChart();

            // 7. Tambah ke Tabel History Sensor (#hist) & Notifikasi Sensor
            if (typeof window.addSensorHistoryRow === 'function') {
                window.addSensorHistoryRow({
                    time: formatDisplayTimeWithDate(effectiveIso),
                    ph: ph ? ph.value.toFixed(2) : 'N/A',
                    ppm: ec ? (ec.value.toFixed(2) + ' mS/cm') : 'N/A',
                    temp: waterTemp ? waterTemp.value.toFixed(1) : 'N/A',
                    light: light ? light.value.toFixed(1) : 'N/A',
                    hum: airHum ? (airHum.value.toFixed(1) + '%') : 'N/A',
                    status: overallStatus
                });
            }
            if (typeof window.addSensorNotification === 'function') {
                var liveNotif = buildSensorNotificationItem(
                    ph ? ph.value : null,
                    ec ? ec.value : null,
                    waterTemp ? waterTemp.value : null,
                    airHum ? airHum.value : null,
                    thr,
                    wibTime + ' WIB',
                    overallStatus === 'Warning',
                    Date.now()
                );
                if (liveNotif.type === 'warning' || lastNotifStatus !== 'normal') {
                    window.addSensorNotification(liveNotif);
                }
                lastNotifStatus = liveNotif.type;
            }
        } else if (!lastTelemetryAt) {
            lastTelemetryAt = entryTs;
        }

        // 8. Update AWS (pakai data sensor yang sudah ada: AHT20 & BH1750)
        var awsCards = document.querySelectorAll('.awsgrid .card.awsc');
        if (awsCards.length >= 2) {
            // Air Monitoring
            var airCard = awsCards[0];
            var airBadge = airCard.querySelector('.awsh .badge-offline, .awsh span');
            if (airBadge && (airTemp || airHum)) {
                airBadge.textContent = 'Online';
                airBadge.classList.remove('badge-offline');
                airBadge.style.background = '#EBF0ED';
                airBadge.style.color = '#1B4332';
                airBadge.style.padding = '4px 10px';
                airBadge.style.borderRadius = '99px';
                airBadge.style.fontSize = '12px';
                airBadge.style.fontWeight = '600';
            }
            var airMetrics = airCard.querySelectorAll('.metrics .n');
            if (airMetrics.length >= 2) {
                if (airTemp) {
                    airMetrics[0].querySelector('b').textContent = airTemp.value.toFixed(1);
                    airMetrics[0].querySelector('b').style.color = 'var(--ink)';
                    airMetrics[0].querySelector('span').textContent = '°C';
                }
                if (airHum) {
                    airMetrics[1].querySelector('b').textContent = airHum.value.toFixed(1);
                    airMetrics[1].querySelector('b').style.color = 'var(--ink)';
                    airMetrics[1].querySelector('span').textContent = '%';
                }
            }
            var airBars = airCard.querySelectorAll('.bars i');
            if (airBars.length > 0 && telemetryHistory.length > 0) {
                airBars.forEach(function (bar, idx) {
                    var pt = telemetryHistory[telemetryHistory.length - airBars.length + idx];
                    if (pt && pt.airTemp) {
                        var hPx = Math.min(44, Math.max(6, (pt.airTemp / 50) * 44));
                        bar.style.height = hPx.toFixed(0) + 'px';
                        bar.style.background = 'var(--g5)';
                    }
                });
                var airCap = airCard.querySelector('.cap');
                if (airCap) airCap.textContent = 'Data tren suhu udara · Live dari AHT20';
            }

            // Lux Monitoring (dari BH1750)
            var luxCard = awsCards[1];
            var luxBadge = luxCard.querySelector('.awsh .badge-offline, .awsh span');
            if (luxBadge && light) {
                luxBadge.textContent = 'Online';
                luxBadge.classList.remove('badge-offline');
                luxBadge.style.background = '#EBF0ED';
                luxBadge.style.color = '#1B4332';
                luxBadge.style.padding = '4px 10px';
                luxBadge.style.borderRadius = '99px';
                luxBadge.style.fontSize = '12px';
                luxBadge.style.fontWeight = '600';
            }
            var solarVal = light ? (light.value * 0.0079) : 0;
            var parVal = light ? (light.value * 0.0185) : 0;
            var luxMetrics = luxCard.querySelectorAll('.metrics .n');
            if (luxMetrics.length >= 2 && light) {
                luxMetrics[0].querySelector('b').textContent = solarVal.toFixed(1);
                luxMetrics[0].querySelector('b').style.color = 'var(--ink)';
                luxMetrics[0].querySelector('span').textContent = 'W/m²';

                luxMetrics[1].querySelector('b').textContent = parVal.toFixed(1);
                luxMetrics[1].querySelector('b').style.color = 'var(--ink)';
                luxMetrics[1].querySelector('span').textContent = 'µmol/m²/s';
            }
            var luxBars = luxCard.querySelectorAll('.bars i');
            if (luxBars.length > 0 && telemetryHistory.length > 0) {
                luxBars.forEach(function (bar, idx) {
                    var pt = telemetryHistory[telemetryHistory.length - luxBars.length + idx];
                    if (pt && pt.light !== undefined) {
                        var hPx = Math.min(44, Math.max(6, (pt.light / 30000) * 44));
                        bar.style.height = hPx.toFixed(0) + 'px';
                        bar.style.background = 'var(--g5)';
                    }
                });
                var luxCap = luxCard.querySelector('.cap');
                if (luxCap && light) luxCap.textContent = 'Estimasi dari BH1750 (' + light.value.toFixed(0) + ' lux)';
            }
        }

        // Tambah ke Tabel History AWS (Daily) & perbarui agregasi Weekly / Monthly dari awsLog khusus
        if (!isSnapshot) {
            if (airTemp || airHum || light) {
                var radVal = light ? Number((light.value * 0.0079).toFixed(2)) : null;
                awsLog.push({
                    ts: entryTs,
                    time: formatDisplayTimeWithDate(effectiveIso),
                    airTemp: airTemp ? airTemp.value : null,
                    airHum: airHum ? airHum.value : null,
                    light: light ? light.value : null,
                    radiasi: radVal
                });
                if (awsLog.length > 600) awsLog.shift();
                saveTelemetryLog();
            }
            if (typeof window.addAwsHistoryRow === 'function') {
                var solarTxt = light ? ((light.value * 0.0079).toFixed(1) + ' W/m² · ' + (light.value * 0.0185).toFixed(0) + ' PAR') : '-';
                window.addAwsHistoryRow({
                    time: wibTime + ' WIB',
                    temp: airTemp ? (airTemp.value.toFixed(1) + ' °C') : '-',
                    hum: airHum ? (airHum.value.toFixed(1) + '%') : '-',
                    solar: solarTxt
                }, 'daily');
            }
            syncAwsHistoryTables(false);
        }
    }

    function formatDisplayTimeWithDate(isoString) {
        var d = isoString ? new Date(isoString) : new Date();
        if (isNaN(d.getTime())) return '--:--:--';
        var t = formatWibTime(isoString);
        return formatShortDate(d.getTime()) + ' ' + t;
    }

    function buildSensorNotificationItem(phVal, ecVal, wtVal, humVal, thr, timeText, forceWarn, tsMs) {
        var issues = [];
        var details = [];
        if (phVal !== null && (phVal < thr.phMin || phVal > thr.phMax)) {
            issues.push('pH');
            details.push('pH ' + phVal.toFixed(2) + ' (batas ' + thr.phMin + '–' + thr.phMax + ')');
        }
        if (ecVal !== null && (ecVal < thr.ecMin || ecVal > thr.ecMax)) {
            issues.push('EC');
            details.push('EC ' + ecVal.toFixed(2) + ' mS/cm (batas ' + thr.ecMin + '–' + thr.ecMax + ')');
        }
        if (wtVal !== null && (wtVal < thr.tempMin || wtVal > thr.tempMax)) {
            issues.push('Suhu Air');
            details.push('Suhu air ' + wtVal.toFixed(1) + '°C (batas ' + thr.tempMin + '–' + thr.tempMax + '°C)');
        }
        if (humVal !== null && (humVal < thr.humMin || humVal > thr.humMax)) {
            issues.push('Kelembapan');
            details.push('Kelembapan ' + humVal.toFixed(1) + '% (batas ' + thr.humMin + '–' + thr.humMax + '%)');
        }

        var parts = [];
        if (phVal !== null) parts.push('pH: ' + phVal.toFixed(2));
        if (ecVal !== null) parts.push('EC: ' + ecVal.toFixed(2) + ' mS/cm');
        if (wtVal !== null) parts.push('Air: ' + wtVal.toFixed(1) + '°C');
        if (humVal !== null) parts.push('RH: ' + humVal.toFixed(1) + '%');
        var valSummary = parts.length ? parts.join(' · ') : 'N/A';

        var numericTs = (typeof tsMs === 'number' && !isNaN(tsMs) && tsMs > 0) ? tsMs : Date.now();
        var notifType = (issues.length > 0 || forceWarn) ? 'warning' : 'normal';
        var stableId = numericTs + '|' + notifType + '|' + valSummary;

        if (notifType === 'warning') {
            return {
                id: stableId,
                ts: numericTs,
                type: 'warning',
                tag: issues.length > 0 ? issues.join(' & ') : 'Parameter Kritis',
                time: timeText,
                title: issues.length > 0
                    ? ('Peringatan: ' + issues.join(' & ') + ' di luar batas aman')
                    : 'Peringatan Parameter Sensor',
                desc: details.length > 0
                    ? details.join(' · ')
                    : 'Salah satu pembacaan sensor melewati ambang batas yang ditentukan.',
                value: valSummary
            };
        }

        return {
            id: stableId,
            ts: numericTs,
            type: 'normal',
            tag: 'Parameter Normal',
            time: timeText,
            title: 'Kondisi Sensor Normal',
            desc: 'Semua parameter berada dalam batas ambang aman.',
            value: valSummary
        };
    }

    function getWibWeekStartYmd(ts) {
        var p = getWibDateParts(ts);
        var utcMid = new Date(Date.UTC(p.year, p.month - 1, p.day));
        var dow = utcMid.getUTCDay();
        var diff = dow === 0 ? -6 : (1 - dow);
        utcMid.setUTCDate(utcMid.getUTCDate() + diff);
        return {
            year: utcMid.getUTCFullYear(),
            month: utcMid.getUTCMonth() + 1,
            day: utcMid.getUTCDate()
        };
    }

    function hydrateLocalHistoryTables() {
        var thr = getThresholds();
        if (telemetryLog.length > 0 && typeof window.setSensorHistoryData === 'function') {
            var rows = telemetryLog.slice(-200).reverse().map(function (pt) {
                var phVal = typeof pt.ph === 'number' ? pt.ph : null;
                var ecVal = typeof pt.ec === 'number' ? pt.ec : null;
                var wtVal = typeof pt.waterTemp === 'number' ? pt.waterTemp : null;
                var lxVal = typeof pt.light === 'number' ? pt.light : null;
                var humVal = typeof pt.airHum === 'number' ? pt.airHum : null;
                var isWarn = (phVal !== null && (phVal < thr.phMin || phVal > thr.phMax)) ||
                    (ecVal !== null && (ecVal < thr.ecMin || ecVal > thr.ecMax)) ||
                    (wtVal !== null && (wtVal < thr.tempMin || wtVal > thr.tempMax)) ||
                    (humVal !== null && (humVal < thr.humMin || humVal > thr.humMax));
                return {
                    time: formatDisplayTimeWithDate(new Date(pt.ts).toISOString()),
                    ph: phVal !== null ? phVal.toFixed(2) : 'N/A',
                    ppm: ecVal !== null ? (ecVal.toFixed(2) + ' mS/cm') : 'N/A',
                    temp: wtVal !== null ? wtVal.toFixed(1) : 'N/A',
                    light: lxVal !== null ? lxVal.toFixed(1) : 'N/A',
                    hum: humVal !== null ? (humVal.toFixed(1) + '%') : 'N/A',
                    status: isWarn ? 'Warning' : 'Normal'
                };
            });
            window.setSensorHistoryData(rows);
        }
        if (telemetryLog.length > 0 && typeof window.setSensorNotifications === 'function') {
            var notifs = telemetryLog.slice(-50).reverse().map(function (pt) {
                var phVal = typeof pt.ph === 'number' ? pt.ph : null;
                var ecVal = typeof pt.ec === 'number' ? pt.ec : null;
                var wtVal = typeof pt.waterTemp === 'number' ? pt.waterTemp : null;
                var humVal = typeof pt.airHum === 'number' ? pt.airHum : null;
                return buildSensorNotificationItem(
                    phVal, ecVal, wtVal, humVal, thr,
                    formatDisplayTimeWithDate(new Date(pt.ts).toISOString()) + ' WIB',
                    false,
                    pt.ts
                );
            });
            window.setSensorNotifications(notifs);
        }
        if (awsLog.length > 0 || telemetryLog.length > 0) {
            syncAwsHistoryTables(true);
        }
    }

    function formatAwsAvgRow(items, label) {
        var tempSum = 0, tempCount = 0;
        var humSum = 0, humCount = 0;
        var lightSum = 0, lightCount = 0;
        items.forEach(function (it) {
            if (typeof it.airTemp === 'number' && !isNaN(it.airTemp) && it.airTemp > 0) {
                tempSum += it.airTemp;
                tempCount++;
            }
            if (typeof it.airHum === 'number' && !isNaN(it.airHum)) {
                humSum += it.airHum;
                humCount++;
            }
            if (typeof it.light === 'number' && !isNaN(it.light)) {
                lightSum += it.light;
                lightCount++;
            }
        });
        var avgLight = lightCount > 0 ? (lightSum / lightCount) : null;
        return {
            time: label,
            temp: tempCount > 0 ? ((tempSum / tempCount).toFixed(1) + ' °C') : '-',
            hum: humCount > 0 ? ((humSum / humCount).toFixed(1) + '%') : '-',
            wind: '-',
            solar: avgLight !== null ? ((avgLight * 0.0079).toFixed(1) + ' W/m² · ' + (avgLight * 0.0185).toFixed(0) + ' PAR') : '-',
            soil: '-'
        };
    }

    function buildGroupedAwsRows(entries, keyFn, labelFn) {
        var order = [];
        var map = {};
        entries.forEach(function (pt) {
            var k = keyFn(pt);
            if (!map[k]) {
                map[k] = { key: k, label: labelFn(pt), items: [], maxTs: pt.ts };
                order.push(map[k]);
            }
            map[k].items.push(pt);
            if (pt.ts > map[k].maxTs) map[k].maxTs = pt.ts;
        });
        order.sort(function (a, b) { return b.maxTs - a.maxTs; });
        return order.map(function (g) {
            return formatAwsAvgRow(g.items, g.label + ' · Rata-rata (' + g.items.length + ' data)');
        });
    }

    function syncAwsHistoryTables(includeDaily) {
        if (typeof window.setAwsHistoryData !== 'function') return;
        var source = awsLog.length > 0 ? awsLog : telemetryLog;
        var now = Date.now();
        var monthsShort = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
        var pad2 = function (n) { return String(n).padStart(2, '0'); };

        if (includeDaily) {
            var dailyEntries = source.filter(function (pt) {
                return now - pt.ts <= 24 * 60 * 60 * 1000;
            }).slice(-200).reverse();
            var dailyRows = dailyEntries.map(function (pt) {
                var radVal = (typeof pt.radiasi === 'number') ? pt.radiasi : (typeof pt.light === 'number' ? pt.light * 0.0079 : null);
                var solarTxt = radVal !== null
                    ? (radVal.toFixed(1) + ' W/m² · ' + ((radVal / 0.0079) * 0.0185).toFixed(0) + ' PAR')
                    : '-';
                var tStr = pt.time || '--:--:--';
                return {
                    time: tStr.indexOf('WIB') !== -1 ? tStr : (tStr + ' WIB'),
                    temp: (typeof pt.airTemp === 'number' && !isNaN(pt.airTemp)) ? (pt.airTemp.toFixed(1) + ' °C') : '-',
                    hum: (typeof pt.airHum === 'number' && !isNaN(pt.airHum)) ? (pt.airHum.toFixed(1) + '%') : '-',
                    solar: solarTxt
                };
            });
            window.setAwsHistoryData('daily', dailyRows);
        }

        // Weekly: agregasi per hari (timezone WIB) dalam 7 hari terakhir
        var weekWindow = source.filter(function (pt) {
            return now - pt.ts <= 7 * 24 * 60 * 60 * 1000;
        });
        var weeklyRows = buildGroupedAwsRows(
            weekWindow,
            function (pt) {
                var d = getWibDateParts(pt.ts);
                return d.year + '-' + pad2(d.month) + '-' + pad2(d.day);
            },
            function (pt) {
                var d = getWibDateParts(pt.ts);
                return pad2(d.day) + ' ' + monthsShort[d.month - 1] + ' ' + d.year;
            }
        );
        window.setAwsHistoryData('weekly', weeklyRows);

        // Monthly: agregasi per minggu (timezone WIB) dalam 30 hari terakhir
        var monthWindow = source.filter(function (pt) {
            return now - pt.ts <= 30 * 24 * 60 * 60 * 1000;
        });
        var monthlyRows = buildGroupedAwsRows(
            monthWindow,
            function (pt) {
                var ws = getWibWeekStartYmd(pt.ts);
                return ws.year + '-' + pad2(ws.month) + '-' + pad2(ws.day);
            },
            function (pt) {
                var ws = getWibWeekStartYmd(pt.ts);
                var weDate = new Date(Date.UTC(ws.year, ws.month - 1, ws.day + 6));
                var weDay = weDate.getUTCDate();
                var weMonth = weDate.getUTCMonth() + 1;
                var weYear = weDate.getUTCFullYear();
                if (ws.month === weMonth) {
                    return pad2(ws.day) + ' - ' + pad2(weDay) + ' ' + monthsShort[weMonth - 1] + ' ' + weYear;
                }
                return pad2(ws.day) + ' ' + monthsShort[ws.month - 1] + ' - ' + pad2(weDay) + ' ' + monthsShort[weMonth - 1] + ' ' + weYear;
            }
        );
        window.setAwsHistoryData('monthly', monthlyRows);
    }

    function renderHeroRelayStatus(payload) {
        if (!payload || typeof payload !== 'object') return;
        var hwItems = document.querySelectorAll('.hero .hw > div');
        if (hwItems.length < 5) return;

        var v4 = hwItems[4].querySelector('.v');
        var s4 = hwItems[4].querySelector('.s');
        var ps = (payload.pumps_status && typeof payload.pumps_status === 'object') ? payload.pumps_status : null;

        if (v4) {
            if (ps) {
                var pumpKeys = Object.keys(ps);
                var activeCount = 0;
                pumpKeys.forEach(function (k) {
                    if (String(ps[k]).toUpperCase() === 'ON') activeCount++;
                });
                var onlyBigOn = activeCount === 1 && String(ps.pump_big).toUpperCase() === 'ON';
                if (activeCount === 0) {
                    v4.textContent = 'Semua OFF';
                } else if (onlyBigOn) {
                    v4.textContent = 'Pump Big ON';
                } else {
                    v4.textContent = activeCount + '/' + pumpKeys.length + ' Pompa ON';
                }
            } else {
                v4.textContent = 'Terhubung';
            }
            v4.classList.remove('off');
        }

        if (s4) {
            if (payload.active_interval_minutes !== undefined && payload.active_interval_minutes !== null) {
                s4.textContent = 'Interval ' + payload.active_interval_minutes + ' mnt';
            } else {
                s4.textContent = payload.status_message || 'Terhubung';
            }
            s4.classList.remove('off');
        }

        if (ps) {
            hwItems[4].title = (payload.status_message ? payload.status_message + ' · ' : '') +
                'A:' + (ps.pump_A || '-') +
                ' B:' + (ps.pump_B || '-') +
                ' UP:' + (ps.pump_up || '-') +
                ' DN:' + (ps.pump_down || '-') +
                ' BIG:' + (ps.pump_big || '-');
        } else if (payload.status_message) {
            hwItems[4].title = payload.status_message;
        }
    }

    function updateDeviceStatusUI(payload, options) {
        if (!payload || typeof payload !== 'object') return;
        var isSnapshot = !!(options && options.isSnapshot);
        lastDeviceStatus = payload;
        if (!isSnapshot) {
            lastTelemetryAt = Date.now();
        }
        if (payload.active_interval_minutes !== undefined && Number(payload.active_interval_minutes) > 0) {
            activeIntervalMin = Number(payload.active_interval_minutes);
        }

        var uptimeEl = document.getElementById('uptime');
        if (uptimeEl && (!isSnapshot || uptimeEl.textContent === '00:00:00' || uptimeEl.textContent === '--:--:--')) {
            uptimeEl.textContent = formatWibTime(resolveReliableTimestamp(payload.timestamp || payload.received_at).toISOString()) + ' WIB';
        }

        var hwItems = document.querySelectorAll('.hero .hw > div');
        if (hwItems.length > 0) {
            var v0 = hwItems[0].querySelector('.v');
            var s0 = hwItems[0].querySelector('.s');
            if (v0) {
                v0.textContent = 'Online';
                v0.classList.remove('off');
            }
            if (s0) {
                if (s0.textContent.indexOf('WiFi ') !== 0) {
                    s0.textContent = payload.device_id || 'Terhubung';
                }
                s0.classList.remove('off');
            }
        }

        renderHeroRelayStatus(payload);

        if (typeof window.syncAdminPumpsUI === 'function') {
            window.syncAdminPumpsUI(payload.pumps_status, payload.active_interval_minutes, payload);
        }
    }

    function applyControlSettingsFromMqtt(data) {
        if (!data || typeof data !== 'object') return;
        try {
            var saved = JSON.parse(localStorage.getItem('tefa_dashboard_settings') || '{}') || {};
            var prevThrSig = [saved.phMin, saved.phMax, saved.ecMin, saved.ecMax, saved.tempMin, saved.tempMax, saved.humMin, saved.humMax].join(',');

            if (data.interval_minutes !== undefined && data.interval_minutes !== null && !isNaN(Number(data.interval_minutes))) {
                saved.intervalMinutes = String(data.interval_minutes);
            }

            if (data.threshold && typeof data.threshold === 'object') {
                var t = data.threshold;
                if (t.ph_min !== undefined && t.ph_min !== null && !isNaN(Number(t.ph_min))) saved.phMin = String(t.ph_min);
                if (t.ph_max !== undefined && t.ph_max !== null && !isNaN(Number(t.ph_max))) saved.phMax = String(t.ph_max);
                if (t.ec_target !== undefined && t.ec_target !== null && !isNaN(Number(t.ec_target))) saved.ecTarget = String(t.ec_target);
                if (t.ph_up_dose_sec !== undefined && t.ph_up_dose_sec !== null && !isNaN(Number(t.ph_up_dose_sec))) saved.phUpDose = String(t.ph_up_dose_sec);
                if (t.ph_down_dose_sec !== undefined && t.ph_down_dose_sec !== null && !isNaN(Number(t.ph_down_dose_sec))) saved.phDownDose = String(t.ph_down_dose_sec);
                if (t.ec_min !== undefined && t.ec_min !== null && !isNaN(Number(t.ec_min))) saved.ecMin = String(t.ec_min);
                if (t.ec_max !== undefined && t.ec_max !== null && !isNaN(Number(t.ec_max))) saved.ecMax = String(t.ec_max);
                if (t.temp_min !== undefined && t.temp_min !== null && !isNaN(Number(t.temp_min))) saved.tempMin = String(t.temp_min);
                if (t.temp_max !== undefined && t.temp_max !== null && !isNaN(Number(t.temp_max))) saved.tempMax = String(t.temp_max);
                if (t.hum_min !== undefined && t.hum_min !== null && !isNaN(Number(t.hum_min))) saved.humMin = String(t.hum_min);
                if (t.hum_max !== undefined && t.hum_max !== null && !isNaN(Number(t.hum_max))) saved.humMax = String(t.hum_max);
            }

            if (data.pumps && typeof data.pumps === 'object') {
                ['pump_A', 'pump_B', 'pump_up', 'pump_down', 'pump_big'].forEach(function (k) {
                    if (data.pumps[k] !== undefined && data.pumps[k] !== null) {
                        saved[k] = String(data.pumps[k]).toLowerCase() === 'on' ? 'on' : 'off';
                    }
                });
            }

            localStorage.setItem('tefa_dashboard_settings', JSON.stringify(saved));
            window.dispatchEvent(new CustomEvent('tefa:control-settings-sync', { detail: saved }));

            var nextThrSig = [saved.phMin, saved.phMax, saved.ecMin, saved.ecMax, saved.tempMin, saved.tempMax, saved.humMin, saved.humMax].join(',');
            if (nextThrSig !== prevThrSig) {
                hydrateLocalHistoryTables();
            }
        } catch (e) {
            console.warn('[TeFa MQTT] Gagal sinkronisasi setting dari control JSON:', e);
        }
    }

    function initMqttClient() {
        if (typeof mqtt === 'undefined') {
            console.warn('[TeFa MQTT] Library mqtt.min.js belum termuat.');
            return;
        }

        if (window.tefaMqttClient) {
            try {
                if (typeof window.tefaMqttClient.removeAllListeners === 'function') {
                    window.tefaMqttClient.removeAllListeners();
                }
                if (typeof window.tefaMqttClient.end === 'function') {
                    window.tefaMqttClient.end(true);
                }
            } catch (e) { }
            window.tefaMqttClient = null;
        }

        MQTT_CONFIG.options.clientId = 'tefa_web_' + Math.random().toString(16).slice(2, 10);
        console.log('[TeFa MQTT] Menghubungkan ke ' + MQTT_CONFIG.brokerUrl + ' (MQTT v3.1.1)...');
        if (!hasRenderedSensorData) {
            setConnectionUI('Connecting', 'Menghubungkan MQTT...', false);
        }

        var client = mqtt.connect(MQTT_CONFIG.brokerUrl, MQTT_CONFIG.options);

        client.on('connect', function () {
            console.log('[TeFa MQTT] Terhubung ke ' + MQTT_CONFIG.brokerUrl + '! Mendaftarkan subscriptions...');
            if (!hasRenderedSensorData) {
                setConnectionUI('Online', 'Menunggu data...', true);
            }

            var topics = [MQTT_CONFIG.topic, MQTT_CONFIG.statusTopic, MQTT_CONFIG.publishTopic].filter(Boolean);
            var seen = {};
            topics.forEach(function (top) {
                if (seen[top]) return;
                seen[top] = true;
                client.subscribe(top, { qos: 0 }, function (err) {
                    if (err) {
                        console.error('[TeFa MQTT] Gagal subscribe ' + top + ':', err);
                    } else {
                        console.log('[TeFa MQTT] Berhasil subscribe ke ' + top);
                    }
                });
            });

            if (pendingSettingsPayload !== null) {
                var queuedPayload = pendingSettingsPayload;
                pendingSettingsPayload = null;
                sendSettingsPayload(client, queuedPayload);
            }
        });

        client.on('message', function (topic, message, packet) {
            try {
                // Topik control memakai retained message agar setting terbaru (pH min/max, EC, dll.)
                // otomatis tersinkron di semua web & HP yang baru dibuka
                if (topic === MQTT_CONFIG.publishTopic) {
                    var ctrlRaw = message.toString();
                    if (!ctrlRaw) return;
                    var ctrlData = JSON.parse(ctrlRaw);
                    console.log('[TeFa MQTT] Setting control tersinkron dari [' + topic + ']:', ctrlData);
                    applyControlSettingsFromMqtt(ctrlData);
                    return;
                }

                // Abaikan pesan retained lama dari broker untuk sensor/status agar tidak muncul saat sensor mati
                if (packet && packet.retain) {
                    console.log('[TeFa MQTT] Mengabaikan pesan retained lama dari [' + topic + ']');
                    return;
                }

                // Hanya proses pesan dari topik sensor & status yang dikonfigurasi
                if (topic !== MQTT_CONFIG.topic && topic !== MQTT_CONFIG.statusTopic) {
                    return;
                }

                var raw = message.toString();
                var data = JSON.parse(raw);
                console.log('[TeFa MQTT] Data diterima dari [' + topic + ']:', data);
                if (topic === MQTT_CONFIG.statusTopic || (data && (data.pumps_status || data.status_message !== undefined))) {
                    updateDeviceStatusUI(data);
                }

                if (topic === MQTT_CONFIG.topic) {
                    var normalized = normalizePayload(data);
                    if (normalized && Array.isArray(normalized.sensors)) {
                        updateDashboardUI(normalized);
                    } else if (!data || (!data.pumps_status && data.status_message === undefined)) {
                        console.warn('[TeFa MQTT] Format data belum sesuai (harus ada nilai sensor seperti ph, ec, temp):', data);
                    }
                }
            } catch (e) {
                console.error('[TeFa MQTT] Gagal parsing JSON pesan dari ' + topic + ':', e);
            }
        });

        client.on('reconnect', function () {
            console.log('[TeFa MQTT] Mencoba menyambung ulang...');
            setConnectionUI('Reconnect', 'Menyambung ulang...', false);
        });

        client.on('error', function (err) {
            console.error('[TeFa MQTT] Error koneksi:', err);
            setConnectionUI('Offline', 'Koneksi Error', false);
        });

        client.on('offline', function () {
            console.warn('[TeFa MQTT] Klien offline.');
            setConnectionUI('Offline', 'Terputus', false);
        });

        window.tefaMqttClient = client;
    }

    function sendSettingsPayload(client, payload) {
        var jsonStr = JSON.stringify(payload);
        client.publish(MQTT_CONFIG.publishTopic, jsonStr, { qos: 1, retain: true }, function (err) {
            if (err) {
                console.error('[TeFa MQTT] Gagal publish setting:', err);
            } else {
                console.log('[TeFa MQTT] Setting berhasil dipublish ke ' + MQTT_CONFIG.publishTopic + ':', payload);
            }
        });
    }

    window.publishMqttSettings = function (payload) {
        if (window.tefaMqttClient && window.tefaMqttClient.connected) {
            sendSettingsPayload(window.tefaMqttClient, payload);
            return 'sent';
        } else {
            pendingSettingsPayload = payload;
            console.warn('[TeFa MQTT] Belum terhubung ke broker, payload diantrekan ke ' + MQTT_CONFIG.publishTopic + ':', payload);
            if (window.tefaMqttClient && typeof window.tefaMqttClient.reconnect === 'function' && !window.tefaMqttClient.reconnecting) {
                try {
                    window.tefaMqttClient.reconnect();
                } catch (e) { }
            }
            return 'queued';
        }
    };

    window.updateMqttConnectionConfig = function (cfg) {
        var nextBroker = normalizeBrokerUrl((cfg && cfg.brokerUrl) || DEFAULT_MQTT_CONFIG.brokerUrl);
        var nextSub = (cfg && cfg.topic ? String(cfg.topic).trim() : '') || DEFAULT_MQTT_CONFIG.topic;
        var nextPub = (cfg && cfg.publishTopic ? String(cfg.publishTopic).trim() : '') || DEFAULT_MQTT_CONFIG.publishTopic;
        var nextStatus = (cfg && cfg.statusTopic ? String(cfg.statusTopic).trim() : '') || DEFAULT_MQTT_CONFIG.statusTopic;

        var prevBroker = MQTT_CONFIG.brokerUrl;
        var prevSub = MQTT_CONFIG.topic;
        var prevPub = MQTT_CONFIG.publishTopic;
        var prevStatus = MQTT_CONFIG.statusTopic;

        MQTT_CONFIG.brokerUrl = nextBroker;
        MQTT_CONFIG.topic = nextSub;
        MQTT_CONFIG.publishTopic = nextPub;
        MQTT_CONFIG.statusTopic = nextStatus;

        if (!window.tefaMqttClient || prevBroker !== nextBroker) {
            initMqttClient();
            return;
        }

        if (window.tefaMqttClient.connected) {
            if (prevSub !== nextSub) {
                try {
                    if (typeof window.tefaMqttClient.unsubscribe === 'function') {
                        window.tefaMqttClient.unsubscribe(prevSub);
                    }
                    window.tefaMqttClient.subscribe(nextSub, { qos: 0 }, function (err) {
                        if (err) {
                            console.error('[TeFa MQTT] Gagal subscribe ke topik baru:', err);
                            setConnectionUI('Error', 'Gagal subscribe', false);
                        } else {
                            console.log('[TeFa MQTT] Topik subscribe diganti ke ' + nextSub);
                            if (!hasRenderedSensorData) {
                                setConnectionUI('Online', 'Menunggu data...', true);
                            }
                        }
                    });
                } catch (e) {
                    initMqttClient();
                    return;
                }
            }
            if (prevStatus !== nextStatus) {
                try {
                    if (prevStatus && typeof window.tefaMqttClient.unsubscribe === 'function') {
                        window.tefaMqttClient.unsubscribe(prevStatus);
                    }
                    if (nextStatus && nextStatus !== nextSub) {
                        window.tefaMqttClient.subscribe(nextStatus, { qos: 0 }, function (err) {
                            if (err) {
                                console.error('[TeFa MQTT] Gagal subscribe ke topik status baru:', err);
                            } else {
                                console.log('[TeFa MQTT] Topik status diganti ke ' + nextStatus);
                            }
                        });
                    }
                } catch (e) {
                    initMqttClient();
                }
            }
            if (prevPub !== nextPub) {
                try {
                    if (prevPub && prevPub !== nextSub && prevPub !== nextStatus && typeof window.tefaMqttClient.unsubscribe === 'function') {
                        window.tefaMqttClient.unsubscribe(prevPub);
                    }
                    if (nextPub && nextPub !== nextSub && nextPub !== nextStatus) {
                        window.tefaMqttClient.subscribe(nextPub, { qos: 0 }, function (err) {
                            if (err) {
                                console.error('[TeFa MQTT] Gagal subscribe ke topik control baru:', err);
                            } else {
                                console.log('[TeFa MQTT] Topik control diganti ke ' + nextPub);
                            }
                        });
                    }
                } catch (e) {
                    initMqttClient();
                }
            }
        }
    };

    function initChartControls() {
        var rangeTabs = document.getElementById('rangeTabs');
        if (rangeTabs) {
            rangeTabs.addEventListener('click', function (e) {
                if (e.target.tagName !== 'BUTTON') return;
                setTimeout(function () {
                    renderTelemetryChart();
                }, 0);
            });
        }

        var legendSpans = document.querySelectorAll('#telemetri .legend span');
        var keys = ['ec', 'ph', 'temp'];
        legendSpans.forEach(function (span, idx) {
            var key = keys[idx];
            if (!key) return;
            span.title = 'Klik untuk tampil/sembunyikan garis (1 garis aktif = skala satuan asli)';
            span.addEventListener('click', function () {
                var activeCount = Object.keys(chartState.visibleSeries).filter(function (k) {
                    return chartState.visibleSeries[k];
                }).length;
                if (chartState.visibleSeries[key] && activeCount <= 1) {
                    // Jika sudah tinggal 1 garis dan diklik lagi, tampilkan semua kembali
                    setChartFocusSeries('all');
                    return;
                }

                chartState.visibleSeries[key] = !chartState.visibleSeries[key];
                syncChartControlsUI();
                renderTelemetryChart();
            });
        });

        // Jika sudah ada data tersimpan sebelumnya dari localStorage, langsung tampilkan
        if (telemetryLog.length > 0) {
            renderTelemetryChart();
            syncAwsHistoryTables(true);
        }
    }

    function parseDbNumber(v) {
        if (v === undefined || v === null || v === '') return null;
        var n = Number(v);
        return isNaN(n) ? null : n;
    }

    function buildPayloadFromDbRows(sensorRow, awsRow) {
        if (!sensorRow && !awsRow) return null;
        var sensors = [];
        var phVal = sensorRow ? parseDbNumber(sensorRow.ph) : null;
        var ecVal = sensorRow ? parseDbNumber(sensorRow.ec) : null;
        var wtVal = sensorRow ? parseDbNumber(sensorRow.suhu_air) : null;
        var lxVal = sensorRow ? parseDbNumber(sensorRow.cahaya) : null;
        var rssiVal = sensorRow ? parseDbNumber(sensorRow.rssi) : null;
        var airTempVal = awsRow ? parseDbNumber(awsRow.temperatur) : null;
        var airHumVal = sensorRow ? parseDbNumber(sensorRow.kelembapan) : (awsRow ? parseDbNumber(awsRow.kelembapan) : null);

        if (lxVal === null && awsRow) {
            var radVal = parseDbNumber(awsRow.radiasi);
            if (radVal !== null) lxVal = radVal / 0.0079;
        }

        if (rssiVal !== null) sensors.push({ id: 'TEL-WIFI-001', value: rssiVal, satuan: 'dBm' });
        if (phVal !== null) sensors.push({ id: 'SNS-PH-001', value: phVal, satuan: 'pH' });
        if (ecVal !== null) sensors.push({ id: 'SNS-EC-002', value: ecVal, satuan: 'mS/cm' });
        if (lxVal !== null) sensors.push({ id: 'SNS-BH-003', value: lxVal, satuan: 'Lux' });
        if (airTempVal !== null || airHumVal !== null) {
            sensors.push({
                id: 'SNS-AHT-004',
                temperature: airTempVal,
                humidity: airHumVal,
                satuan_temp: '°C',
                satuan_hum: '% RH'
            });
        }
        if (wtVal !== null) sensors.push({ id: 'SNS-WT-005', value: wtVal, satuan: '°C' });

        if (sensors.length === 0) return null;
        return {
            device_id: (sensorRow && sensorRow.device_id) || (awsRow && awsRow.device_id) || 'DEV-TSK-01',
            timestamp: (sensorRow && sensorRow.waktu) || (awsRow && awsRow.waktu) || new Date().toISOString(),
            sensors: sensors
        };
    }

    function applyServerSnapshot(latest) {
        if (!latest || typeof latest !== 'object') return;
        var mm = latest.minMax24h;
        if (mm && typeof mm === 'object') {
            var minW = parseDbNumber(mm.minWaterTemp);
            var maxW = parseDbNumber(mm.maxWaterTemp);
            var minA = parseDbNumber(mm.minAirTemp);
            var maxA = parseDbNumber(mm.maxAirTemp);
            if (minW !== null) minWaterTemp = minW;
            if (maxW !== null) maxWaterTemp = maxW;
            if (minA !== null) minAirTemp = minA;
            if (maxA !== null) maxAirTemp = maxA;
        }

        if (latest.status && typeof latest.status === 'object') {
            updateDeviceStatusUI(latest.status, { isSnapshot: true });
        }

        var snapPayload = buildPayloadFromDbRows(latest.sensor || latest.latestSensor, latest.aws || latest.latestAws);
        if (snapPayload) {
            updateDashboardUI(snapPayload, { isSnapshot: true });
            try {
                localStorage.setItem(STORAGE_KEY_SNAPSHOT, JSON.stringify({
                    payload: snapPayload,
                    minWaterTemp: minWaterTemp,
                    maxWaterTemp: maxWaterTemp,
                    minAirTemp: minAirTemp,
                    maxAirTemp: maxAirTemp,
                    lastDeviceStatus: lastDeviceStatus,
                    savedAt: Date.now()
                }));
            } catch (e) { }
        }
    }

    function hydrateInstantLocalSnapshot() {
        try {
            var raw = localStorage.getItem(STORAGE_KEY_SNAPSHOT);
            if (!raw) return;
            var snap = JSON.parse(raw);
            if (!snap || typeof snap !== 'object') return;
            if (typeof snap.minWaterTemp === 'number') minWaterTemp = snap.minWaterTemp;
            if (typeof snap.maxWaterTemp === 'number') maxWaterTemp = snap.maxWaterTemp;
            if (typeof snap.minAirTemp === 'number') minAirTemp = snap.minAirTemp;
            if (typeof snap.maxAirTemp === 'number') maxAirTemp = snap.maxAirTemp;
            if (snap.lastDeviceStatus) {
                updateDeviceStatusUI(snap.lastDeviceStatus, { isSnapshot: true });
            }
            if (snap.payload && Array.isArray(snap.payload.sensors)) {
                updateDashboardUI(snap.payload, { isSnapshot: true });
            }
        } catch (e) { }
    }

    function initServerSseStream() {
        if (typeof EventSource === 'undefined') return;
        loadSavedApiConfig();
        var baseUrl = POSTGRES_API_CONFIG.baseUrl;
        if (!baseUrl) return;

        if (sseSource) {
            try { sseSource.close(); } catch (e) { }
            sseSource = null;
        }

        try {
            var streamUrl = baseUrl + '/stream';
            var es = new EventSource(streamUrl);
            sseSource = es;

            es.addEventListener('init', function (e) {
                try {
                    var snap = JSON.parse(e.data);
                    if (snap && snap.ok) {
                        if (snap.controlConfig) applyControlSettingsFromMqtt(snap.controlConfig);
                        applyServerSnapshot({
                            sensor: snap.latestSensor,
                            aws: snap.latestAws,
                            status: snap.latestStatus,
                            minMax24h: snap.minMax24h
                        });
                    }
                } catch (err) { }
            });

            es.addEventListener('sensor', function (e) {
                try {
                    // Jika baru saja menerima paket langsung dari MQTT (< 1.2 detik), hindari duplikasi
                    if (Date.now() - lastLivePacketAt < 1200) return;
                    var evt = JSON.parse(e.data);
                    if (evt && evt.minMax24h) {
                        var minW = parseDbNumber(evt.minMax24h.minWaterTemp);
                        var maxW = parseDbNumber(evt.minMax24h.maxWaterTemp);
                        var minA = parseDbNumber(evt.minMax24h.minAirTemp);
                        var maxA = parseDbNumber(evt.minMax24h.maxAirTemp);
                        if (minW !== null) minWaterTemp = minW;
                        if (maxW !== null) maxWaterTemp = maxW;
                        if (minA !== null) minAirTemp = minA;
                        if (maxA !== null) maxAirTemp = maxA;
                    }
                    var payload = buildPayloadFromDbRows(evt && evt.sensor, evt && evt.aws);
                    if (payload) {
                        updateDashboardUI(payload);
                    }
                } catch (err) { }
            });

            es.addEventListener('status', function (e) {
                try {
                    var st = JSON.parse(e.data);
                    if (st) updateDeviceStatusUI(st);
                } catch (err) { }
            });

            es.addEventListener('control', function (e) {
                try {
                    var ctrl = JSON.parse(e.data);
                    if (ctrl) applyControlSettingsFromMqtt(ctrl);
                } catch (err) { }
            });

            es.onerror = function () {
                // EventSource otomatis reconnect sendiri; diamkan agar tidak memenuhi console saat offline
            };
        } catch (err) { }
    }

    function fetchHistoryFromPostgres() {
        loadSavedApiConfig();
        var baseUrl = POSTGRES_API_CONFIG.baseUrl;
        if (!baseUrl || typeof fetch !== 'function') return;

        var url = baseUrl + '/history?sensorLimit=600&awsLimit=500';
        console.log('[TeFa PostgreSQL API] Memuat riwayat dari ' + url + '...');

        fetch(url, {
            method: 'GET',
            headers: { 'Accept': 'application/json' },
            cache: 'no-store'
        })
            .then(function (res) {
                if (!res.ok) throw new Error('HTTP ' + res.status);
                return res.json();
            })
            .then(function (data) {
                if (!data || !data.ok) return;

                var sensors = Array.isArray(data.sensors) ? data.sensors : [];
                var awsRows = Array.isArray(data.aws) ? data.aws : [];
                var thr = getThresholds();

                // Sinkronkan control_config dari PostgreSQL jika ada
                if (data.settings && data.settings.control_config) {
                    applyControlSettingsFromMqtt(data.settings.control_config);
                    thr = getThresholds();
                }

                if (sensors.length > 0) {
                    // API mengembalikan terbaru dulu (ORDER BY id DESC), balik jadi kronologis untuk grafik
                    var chronological = sensors.slice().reverse();
                    var dbLog = [];
                    chronological.forEach(function (r) {
                        var d = r.waktu ? new Date(r.waktu) : new Date();
                        var ts = isNaN(d.getTime()) ? Date.now() : d.getTime();
                        dbLog.push({
                            ts: ts,
                            time: formatDisplayTimeWithDate(new Date(ts).toISOString()),
                            ph: parseDbNumber(r.ph),
                            ec: parseDbNumber(r.ec),
                            waterTemp: parseDbNumber(r.suhu_air),
                            light: parseDbNumber(r.cahaya),
                            airHum: parseDbNumber(r.kelembapan),
                            airTemp: null,
                            statusBool: typeof r.status === 'boolean' ? r.status : null
                        });
                    });

                    // Gabungkan data PostgreSQL dengan data lokal yang lebih baru (jika ada)
                    var latestDbTs = dbLog.length ? dbLog[dbLog.length - 1].ts : 0;
                    var newerLocal = telemetryLog.filter(function (pt) { return pt && pt.ts > latestDbTs + 1000; });
                    telemetryLog = dbLog.concat(newerLocal).slice(-600);

                    // Isi buffer mini bars dari 20 data terakhir
                    telemetryHistory = telemetryLog.slice(-20).map(function (pt) {
                        return {
                            airTemp: pt.airTemp,
                            light: pt.light
                        };
                    });

                    saveTelemetryLog();

                    // Perbarui tabel riwayat sensor (#hist)
                    if (typeof window.setSensorHistoryData === 'function') {
                        var tableRows = sensors.slice(0, 200).map(function (r) {
                            var phVal = parseDbNumber(r.ph);
                            var ecVal = parseDbNumber(r.ec);
                            var wtVal = parseDbNumber(r.suhu_air);
                            var lxVal = parseDbNumber(r.cahaya);
                            var humVal = parseDbNumber(r.kelembapan);
                            var isWarn = typeof r.status === 'boolean'
                                ? !r.status
                                : ((phVal !== null && (phVal < thr.phMin || phVal > thr.phMax)) ||
                                    (ecVal !== null && (ecVal < thr.ecMin || ecVal > thr.ecMax)) ||
                                    (wtVal !== null && (wtVal < thr.tempMin || wtVal > thr.tempMax)) ||
                                    (humVal !== null && (humVal < thr.humMin || humVal > thr.humMax)));
                            return {
                                time: formatDisplayTimeWithDate(r.waktu),
                                ph: phVal !== null ? phVal.toFixed(2) : 'N/A',
                                ppm: ecVal !== null ? (ecVal.toFixed(2) + ' mS/cm') : 'N/A',
                                temp: wtVal !== null ? wtVal.toFixed(1) : 'N/A',
                                light: lxVal !== null ? lxVal.toFixed(1) : 'N/A',
                                hum: humVal !== null ? (humVal.toFixed(1) + '%') : 'N/A',
                                status: isWarn ? 'Warning' : 'Normal'
                            };
                        });
                        window.setSensorHistoryData(tableRows);
                    }

                    // Perbarui notifikasi riwayat
                    if (typeof window.setSensorNotifications === 'function') {
                        var notifs = sensors.slice(0, 50).map(function (r) {
                            var d = r.waktu ? new Date(r.waktu) : new Date();
                            var ts = isNaN(d.getTime()) ? Date.now() : d.getTime();
                            var phVal = parseDbNumber(r.ph);
                            var ecVal = parseDbNumber(r.ec);
                            var wtVal = parseDbNumber(r.suhu_air);
                            var humVal = parseDbNumber(r.kelembapan);
                            var forceWarn = typeof r.status === 'boolean' ? !r.status : false;
                            return buildSensorNotificationItem(
                                phVal, ecVal, wtVal, humVal, thr,
                                formatDisplayTimeWithDate(r.waktu) + ' WIB',
                                forceWarn,
                                ts
                            );
                        });
                        window.setSensorNotifications(notifs);
                    }

                    renderTelemetryChart();
                }

                if (awsRows.length > 0) {
                    var chronoAws = awsRows.slice().reverse();
                    awsLog = chronoAws.map(function (r) {
                        var d = r.waktu ? new Date(r.waktu) : new Date();
                        var ts = isNaN(d.getTime()) ? Date.now() : d.getTime();
                        var rad = parseDbNumber(r.radiasi);
                        return {
                            ts: ts,
                            time: formatDisplayTimeWithDate(new Date(ts).toISOString()),
                            airTemp: parseDbNumber(r.temperatur),
                            airHum: parseDbNumber(r.kelembapan),
                            radiasi: rad,
                            light: rad !== null ? (rad / 0.0079) : null
                        };
                    }).slice(-600);
                    saveTelemetryLog();
                    syncAwsHistoryTables(true);

                    // Isi juga airTemp di buffer mini bars dari AWS terbaru
                    if (awsLog.length > 0) {
                        telemetryHistory = awsLog.slice(-15).map(function (pt) {
                            return { airTemp: pt.airTemp, light: pt.light };
                        });
                    }
                }

                // Langsung render seluruh kartu sensor, weather, donut, threshold, AWS, & relay dari snapshot 24/7 server
                if (data.latest) {
                    applyServerSnapshot(data.latest);
                } else if (sensors.length > 0 || awsRows.length > 0) {
                    applyServerSnapshot({
                        sensor: sensors[0] || null,
                        aws: awsRows[0] || null,
                        status: data.settings ? data.settings.last_device_status : null
                    });
                }

                console.log('[TeFa PostgreSQL API] Riwayat & snapshot live 24/7 sinkron (' + sensors.length + ' sensor, ' + awsRows.length + ' AWS).');
            })
            .catch(function (err) {
                console.warn('[TeFa PostgreSQL API] Belum dapat terhubung ke ' + baseUrl + ' (mode cache/MQTT lokal aktif):', err && err.message ? err.message : err);
            });
    }

    window.refreshPostgresHistory = fetchHistoryFromPostgres;

    window.updatePostgresApiConfig = function (apiBaseUrl) {
        POSTGRES_API_CONFIG.baseUrl = normalizeApiBaseUrl(apiBaseUrl) || resolveApiBaseUrl();
        fetchHistoryFromPostgres();
        initServerSseStream();
    };

    window.syncSettingsToPostgres = function (settingsObj) {
        loadSavedApiConfig();
        var baseUrl = POSTGRES_API_CONFIG.baseUrl;
        if (!baseUrl || typeof fetch !== 'function' || !settingsObj) return;
        try {
            var safeCopy = Object.assign({}, settingsObj);
            // Jangan kirim API Key AI pribadi ke database bersama
            delete safeCopy.apiKey;
            fetch(baseUrl + '/settings/dashboard_settings', {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(safeCopy)
            }).catch(function () { });
        } catch (e) { }
    };

    function init() {
        loadSavedApiConfig();
        loadSavedMqttConfig();
        initChartControls();
        hydrateLocalHistoryTables();
        hydrateInstantLocalSnapshot();
        fetchHistoryFromPostgres();
        initServerSseStream();
        // Watchdog ESP32: tandai tidak merespons jika telemetri berhenti melewati 3x interval (min 3 menit)
        setInterval(function () {
            if (!lastTelemetryAt) return;
            var maxSilentMs = Math.max(3, activeIntervalMin * 3) * 60 * 1000;
            if (Date.now() - lastTelemetryAt > maxSilentMs && window.tefaMqttClient && window.tefaMqttClient.connected) {
                setConnectionUI('Timeout', 'ESP32 tidak merespons', false);
            }
        }, 15000);
        initMqttClient();

        window.addEventListener('storage', function (e) {
            if (e.key === 'tefa_dashboard_settings') {
                try {
                    var updated = JSON.parse(e.newValue || '{}');
                    if (typeof window.updateMqttConnectionConfig === 'function') {
                        window.updateMqttConnectionConfig({
                            brokerUrl: updated.mqttBroker,
                            topic: updated.mqttTopicSub,
                            publishTopic: updated.mqttTopicPub,
                            statusTopic: updated.mqttTopicStatus
                        });
                    }
                    if (typeof window.updatePostgresApiConfig === 'function') {
                        window.updatePostgresApiConfig(updated.apiBaseUrl);
                    }
                } catch (err) { }
            }
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();

