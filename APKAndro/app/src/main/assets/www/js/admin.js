(function () {
    function escapeHtmlCell(str) {
        return String(str == null ? '' : str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function csvEscape(val) {
        return '"' + String(val == null ? '' : val).replace(/"/g, '""') + '"';
    }

    function initAdminSession() {
        var auth = null;
        try {
            var raw = sessionStorage.getItem('tefa_auth_user');
            auth = raw ? JSON.parse(raw) : null;
        } catch (e) {
            auth = null;
        }
        var isFileProto = window.location.protocol === 'file:';
        if (!auth || auth.role !== 'admin') {
            window.location.replace(isFileProto ? 'login.html' : '/login');
            return;
        }

        var labelEl = document.getElementById('adminUsernameLabel');
        if (labelEl && auth.username) {
            labelEl.textContent = auth.username + ' · Keluar';
        }
        var mobLabelEl = document.getElementById('mobileAdminUsernameLabel');
        if (mobLabelEl && auth.username) {
            mobLabelEl.textContent = auth.username + ' · Keluar (Logout)';
        }

        function handleLogout() {
            sessionStorage.removeItem('tefa_auth_user');
            window.location.replace(isFileProto ? 'indexViewer.html' : '/');
        }

        var logoutBtn = document.getElementById('adminLogoutBtn');
        if (logoutBtn) logoutBtn.addEventListener('click', handleLogout);
        var mobileLogoutBtn = document.getElementById('mobileAdminLogoutBtn');
        if (mobileLogoutBtn) mobileLogoutBtn.addEventListener('click', handleLogout);
    }
    initAdminSession();

    // Live clock for Date & Time card (selalu zona waktu WIB / Asia/Jakarta)
    var dateEl = document.getElementById('date');
    function updateClock() {
        if (!dateEl) return;
        var now = new Date();
        try {
            var fmt = new Intl.DateTimeFormat('id-ID', {
                timeZone: 'Asia/Jakarta',
                weekday: 'long',
                day: 'numeric',
                month: 'long',
                year: 'numeric',
                hour: '2-digit',
                minute: '2-digit',
                hour12: false
            });
            var parts = {};
            fmt.formatToParts(now).forEach(function (pt) { parts[pt.type] = pt.value; });
            if (parts.weekday && parts.day && parts.month && parts.year && parts.hour && parts.minute) {
                dateEl.textContent = parts.weekday + ', ' + parts.day + ' ' + parts.month + ' ' + parts.year + ' · ' + parts.hour + ':' + parts.minute + ' WIB';
                return;
            }
        } catch (e) { }
        var wib = new Date(now.getTime() + (now.getTimezoneOffset() + 420) * 60000);
        var days = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];
        var months = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
        var p = function (n) { return String(n).padStart(2, '0'); };
        dateEl.textContent = days[wib.getDay()] + ', ' + wib.getDate() + ' ' + months[wib.getMonth()] + ' ' + wib.getFullYear() + ' · ' + p(wib.getHours()) + ':' + p(wib.getMinutes()) + ' WIB';
    }
    updateClock();
    setInterval(updateClock, 30000);

    // Bars rendering for AWS (flat 0 height when disconnected)
    document.querySelectorAll('.bars').forEach(function (b) {
        b.innerHTML = '';
        var h = b.dataset.h.split(',').map(Number);
        h.forEach(function () {
            var e = document.createElement('i');
            e.style.height = '4px';
            e.style.background = 'var(--g1)';
            b.appendChild(e);
        });
    });

    // Tabs interaction
    [['rangeTabs'], ['awsTabs']].forEach(function (a) {
        var c = document.getElementById(a[0]);
        if (c) {
            c.addEventListener('click', function (e) {
                if (e.target.tagName !== 'BUTTON') return;
                c.querySelectorAll('button').forEach(function (b) { b.classList.remove('on'); });
                e.target.classList.add('on');
            });
        }
    });

    var PUMP_KEYS = ['pump_A', 'pump_B', 'pump_up', 'pump_down', 'pump_big'];

    var DEFAULT_DASHBOARD_SETTINGS = {
        phMin: '5.5', phMax: '6.5',
        ecMin: '1.0', ecMax: '2.5',
        tempMin: '20', tempMax: '30',
        humMin: '50', humMax: '85',
        mqttBroker: 'wss://broker.emqx.io:8084/mqtt',
        mqttTopicSub: 'tefa/hidroponik/sensor',
        mqttTopicPub: 'tefa/hidroponik/control',
        mqttTopicStatus: 'tefa/hidroponik/status',
        apiBaseUrl: '',
        intervalMinutes: '1',
        pump_A: 'off',
        pump_B: 'off',
        pump_up: 'off',
        pump_down: 'off',
        pump_big: 'off',
        ecTarget: '1.5',
        phUpDose: '2',
        phDownDose: '2',
        interval: '3',
        aiProvider: 'gemini',
        apiKey: ''
    };

    function normalizeEcThresholdValue(raw, fallback) {
        var num = parseFloat(String(raw || '').replace(',', '.'));
        if (isNaN(num) || num < 0 || num > 20) return fallback;
        return String(raw).trim();
    }

    function getMergedDashboardSettings() {
        var saved = {};
        try {
            saved = JSON.parse(localStorage.getItem('tefa_dashboard_settings') || '{}') || {};
        } catch (e) {
            saved = {};
        }
        var merged = Object.assign({}, DEFAULT_DASHBOARD_SETTINGS, saved);
        merged.ecMin = normalizeEcThresholdValue(saved.ecMin || saved.tdsMin, DEFAULT_DASHBOARD_SETTINGS.ecMin);
        merged.ecMax = normalizeEcThresholdValue(saved.ecMax || saved.tdsMax, DEFAULT_DASHBOARD_SETTINGS.ecMax);
        if (merged.mqttTopicPub === 'tefa/hidroponik/aktuator') {
            merged.mqttTopicPub = DEFAULT_DASHBOARD_SETTINGS.mqttTopicPub;
        }
        return merged;
    }

    function buildControlPayload(settingsObj) {
        var s = settingsObj || getMergedDashboardSettings();
        var ecParsed = parseFloat(String(s.ecTarget !== undefined ? s.ecTarget : '1.5').replace(',', '.'));
        var phMinParsed = parseFloat(String(s.phMin !== undefined ? s.phMin : '5.5').replace(',', '.'));
        var phMaxParsed = parseFloat(String(s.phMax !== undefined ? s.phMax : '6.5').replace(',', '.'));
        var ecMinParsed = parseFloat(String(s.ecMin !== undefined ? s.ecMin : '1.0').replace(',', '.'));
        var ecMaxParsed = parseFloat(String(s.ecMax !== undefined ? s.ecMax : '2.5').replace(',', '.'));
        var tempMinParsed = parseFloat(String(s.tempMin !== undefined ? s.tempMin : '20').replace(',', '.'));
        var tempMaxParsed = parseFloat(String(s.tempMax !== undefined ? s.tempMax : '30').replace(',', '.'));
        var humMinParsed = parseFloat(String(s.humMin !== undefined ? s.humMin : '50').replace(',', '.'));
        var humMaxParsed = parseFloat(String(s.humMax !== undefined ? s.humMax : '85').replace(',', '.'));
        var upDoseParsed = parseFloat(s.phUpDose);
        var downDoseParsed = parseFloat(s.phDownDose);
        var intervalParsed = parseInt(s.intervalMinutes, 10);

        return {
            interval_minutes: (!isNaN(intervalParsed) && intervalParsed > 0) ? intervalParsed : 1,
            pumps: {
                pump_A: String(s.pump_A || 'off').toLowerCase(),
                pump_B: String(s.pump_B || 'off').toLowerCase(),
                pump_up: String(s.pump_up || 'off').toLowerCase(),
                pump_down: String(s.pump_down || 'off').toLowerCase(),
                pump_big: String(s.pump_big || 'off').toLowerCase()
            },
            threshold: {
                ph_min: isNaN(phMinParsed) ? 5.5 : phMinParsed,
                ph_max: isNaN(phMaxParsed) ? 6.5 : phMaxParsed,
                ec_target: isNaN(ecParsed) ? 1.5 : ecParsed,
                ec_min: isNaN(ecMinParsed) ? 1.0 : ecMinParsed,
                ec_max: isNaN(ecMaxParsed) ? 2.5 : ecMaxParsed,
                temp_min: isNaN(tempMinParsed) ? 20 : tempMinParsed,
                temp_max: isNaN(tempMaxParsed) ? 30 : tempMaxParsed,
                hum_min: isNaN(humMinParsed) ? 50 : humMinParsed,
                hum_max: isNaN(humMaxParsed) ? 85 : humMaxParsed,
                ph_up_dose_sec: isNaN(upDoseParsed) ? 0 : upDoseParsed,
                ph_down_dose_sec: isNaN(downDoseParsed) ? 0 : downDoseParsed
            }
        };
    }

    // Relay Management Logic (All start OFF / Mati)
    var relayCards = document.querySelectorAll('.relay-card');
    function fmtTime(s) {
        var p = function (n) { return String(n).padStart(2, '0'); };
        var h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
        return p(h) + ':' + p(m) + ':' + p(sec);
    }

    function updateRelayUI(card, isOn, intervalMinutes) {
        if (!card || card.dataset.disabled === 'true' || card.classList.contains('relay-disabled')) {
            return;
        }
        var toggle = card.querySelector('.relay-toggle');
        var statusEl = card.querySelector('.relay-status');
        if (isOn) {
            card.classList.add('active');
            card.dataset.state = 'on';
            if (toggle) toggle.setAttribute('aria-checked', 'true');
            if (intervalMinutes !== undefined && intervalMinutes !== null) {
                card.dataset.intervalMin = String(intervalMinutes);
            }
            var existingSec = parseInt(card.dataset.seconds, 10) || 0;
            var sec = existingSec > 0 ? existingSec : 1;
            card.dataset.seconds = sec;
            if (statusEl) {
                statusEl.style.color = 'var(--g9)';
                statusEl.innerHTML = 'Aktif · <span class="relay-timer">' + fmtTime(sec) + '</span>' +
                    (card.dataset.intervalMin ? ' (' + card.dataset.intervalMin + ' mnt)' : '');
            }
        } else {
            card.classList.remove('active');
            card.dataset.state = 'off';
            card.dataset.seconds = '0';
            if (toggle) toggle.setAttribute('aria-checked', 'false');
            if (statusEl) {
                statusEl.style.color = 'var(--mute)';
                statusEl.textContent = 'Mati';
            }
        }
        if (card.dataset.pump === 'pump_A' || card.dataset.pump === 'pump_B') {
            syncInjectAbButtonState();
        }
    }

    function isAbMixActive() {
        var pumpA = document.querySelector('.relay-card[data-pump="pump_A"]');
        var pumpB = document.querySelector('.relay-card[data-pump="pump_B"]');
        return Boolean(pumpA && pumpB && pumpA.classList.contains('active') && pumpB.classList.contains('active'));
    }

    function syncInjectAbButtonState() {
        var btn = document.getElementById('btnInjectAb');
        if (!btn) return;
        var active = isAbMixActive();
        btn.classList.remove('is-pending');
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
        var badge = btn.querySelector('.ab-status-badge');
        if (badge) {
            badge.textContent = active ? 'ON' : 'OFF';
        }
    }

    var pendingPumpTargets = {};
    var RELAY_PENDING_TIMEOUT_MS = 8000;

    function clearRelayPending(pumpKey) {
        if (!pumpKey || !pendingPumpTargets[pumpKey]) return;
        if (pendingPumpTargets[pumpKey].timerId) {
            clearTimeout(pendingPumpTargets[pumpKey].timerId);
        }
        delete pendingPumpTargets[pumpKey];
    }

    function setRelayPendingUI(card, targetState) {
        var pumpKey = card.dataset.pump;
        var statusEl = card.querySelector('.relay-status');
        if (statusEl) {
            statusEl.style.color = '#E65100';
            statusEl.textContent = 'Menunggu status (' + (targetState ? 'ON' : 'OFF') + ')...';
        }
        if (pumpKey) {
            clearRelayPending(pumpKey);
            pendingPumpTargets[pumpKey] = {
                target: targetState ? 'on' : 'off',
                timerId: setTimeout(function () {
                    delete pendingPumpTargets[pumpKey];
                    if (statusEl) {
                        statusEl.style.color = '#B42318';
                        statusEl.textContent = 'Timeout · ESP32 belum merespons';
                    }
                    setTimeout(function () {
                        if (!pendingPumpTargets[pumpKey]) {
                            updateRelayUI(card, card.classList.contains('active'));
                        }
                    }, 2200);
                }, RELAY_PENDING_TIMEOUT_MS)
            };
        }
    }

    function applyPumpsToRelayCards(pumpMap, activeIntervalMinutes) {
        if (!pumpMap || typeof pumpMap !== 'object') return;
        relayCards.forEach(function (card) {
            var pumpKey = card.dataset.pump;
            if (!pumpKey || pumpMap[pumpKey] === undefined) return;
            clearRelayPending(pumpKey);
            var nextIsOn = String(pumpMap[pumpKey]).toLowerCase() === 'on';
            updateRelayUI(card, nextIsOn, activeIntervalMinutes);
        });
    }

    function publishPumpCommand(pumpOverrides) {
        var settings = getMergedDashboardSettings();
        var hasPumpCard = false;

        relayCards.forEach(function (card) {
            var pumpKey = card.dataset.pump;
            if (!pumpKey || PUMP_KEYS.indexOf(pumpKey) === -1) return;
            hasPumpCard = true;
            if (pumpOverrides && pumpOverrides[pumpKey] !== undefined) {
                settings[pumpKey] = pumpOverrides[pumpKey];
            } else if (pendingPumpTargets[pumpKey]) {
                settings[pumpKey] = pendingPumpTargets[pumpKey].target;
            } else {
                settings[pumpKey] = card.classList.contains('active') ? 'on' : 'off';
            }
        });

        if (!hasPumpCard) return;

        try {
            localStorage.setItem('tefa_dashboard_settings', JSON.stringify(settings));
        } catch (e) { }

        if (typeof window.publishMqttSettings === 'function') {
            window.publishMqttSettings(buildControlPayload(settings));
        }
    }

    window.syncAdminPumpsUI = function (pumpsStatus, activeIntervalMinutes) {
        var settings = getMergedDashboardSettings();
        var updated = false;
        var parsedInt = null;

        if (activeIntervalMinutes !== undefined && activeIntervalMinutes !== null && !isNaN(Number(activeIntervalMinutes))) {
            var candidateInt = parseInt(activeIntervalMinutes, 10);
            if (candidateInt > 0) {
                parsedInt = candidateInt;
                settings.intervalMinutes = String(candidateInt);
                var intEl = document.getElementById('set_interval_minutes');
                if (intEl) intEl.value = settings.intervalMinutes;
                updated = true;
            }
        }

        if (pumpsStatus && typeof pumpsStatus === 'object') {
            PUMP_KEYS.forEach(function (key) {
                if (pumpsStatus[key] !== undefined) {
                    settings[key] = String(pumpsStatus[key]).toLowerCase() === 'on' ? 'on' : 'off';
                    updated = true;
                }
            });
            applyPumpsToRelayCards(settings, parsedInt !== null ? parsedInt : activeIntervalMinutes);
        }

        if (updated) {
            try {
                localStorage.setItem('tefa_dashboard_settings', JSON.stringify(settings));
            } catch (e) { }
        }
    };

    // Click event for each relay card
    relayCards.forEach(function (card) {
        card.addEventListener('click', function () {
            if (card.dataset.disabled === 'true' || card.classList.contains('relay-disabled')) {
                return;
            }
            var pumpKey = card.dataset.pump;
            if (pumpKey && PUMP_KEYS.indexOf(pumpKey) !== -1) {
                var currentEffectiveOn = pendingPumpTargets[pumpKey]
                    ? (pendingPumpTargets[pumpKey].target === 'on')
                    : card.classList.contains('active');
                var targetIsOn = !currentEffectiveOn;
                setRelayPendingUI(card, targetIsOn);
                var overrides = {};
                overrides[pumpKey] = targetIsOn ? 'on' : 'off';
                publishPumpCommand(overrides);
            } else {
                var isOn = card.classList.contains('active');
                updateRelayUI(card, !isOn);
            }
        });
    });

    // Inject AB Mix, All ON & All OFF buttons
    function setRelaysState(isOn, targetPumpKeys) {
        var pumpAffected = false;
        var overrides = {};
        relayCards.forEach(function (card) {
            if (card.dataset.disabled === 'true' || card.classList.contains('relay-disabled')) {
                return;
            }
            var pumpKey = card.dataset.pump;
            if (targetPumpKeys && targetPumpKeys.indexOf(pumpKey) === -1) {
                return;
            }
            if (pumpKey && PUMP_KEYS.indexOf(pumpKey) !== -1) {
                pumpAffected = true;
                setRelayPendingUI(card, isOn);
                overrides[pumpKey] = isOn ? 'on' : 'off';
            } else {
                updateRelayUI(card, isOn);
            }
        });
        if (pumpAffected) {
            publishPumpCommand(overrides);
        }
    }

    var btnInjectAb = document.getElementById('btnInjectAb');
    var btnAllOn = document.getElementById('btnAllOn');
    var btnAllOff = document.getElementById('btnAllOff');

    if (btnInjectAb) {
        syncInjectAbButtonState();
        btnInjectAb.addEventListener('click', function (e) {
            e.stopPropagation();
            var nextOn = !isAbMixActive();
            btnInjectAb.classList.add('is-pending');
            var badge = btnInjectAb.querySelector('.ab-status-badge');
            if (badge) badge.textContent = '...';
            setRelaysState(nextOn, ['pump_A', 'pump_B']);
        });
    }

    if (btnAllOn) {
        btnAllOn.addEventListener('click', function (e) {
            e.stopPropagation();
            setRelaysState(true, null);
        });
    }

    if (btnAllOff) {
        btnAllOff.addEventListener('click', function (e) {
            e.stopPropagation();
            setRelaysState(false, null);
        });
    }

    // Live increment timer for active relays
    setInterval(function () {
        relayCards.forEach(function (card) {
            if (card.classList.contains('active')) {
                var sec = (parseInt(card.dataset.seconds, 10) || 0) + 1;
                card.dataset.seconds = sec;
                var timerSpan = card.querySelector('.relay-timer');
                if (timerSpan) {
                    timerSpan.textContent = fmtTime(sec);
                }
            }
        });
    }, 1000);

    // Unified Navigation Scrollspy & Sliding Indicator
    var navContainer = document.getElementById('navLinksContainer');
    var navIndicator = document.getElementById('navIndicator');
    var navLinks = document.querySelectorAll('.nav-links a');
    var spySectionIds = ['top', 'relay', 'telemetri', 'hardware', 'aws'];
    var isUserNavClick = false;
    var navClickTimer = null;
    var currentNavSection = 'top';

    function moveNavIndicator(targetLink) {
        if (!navIndicator || !navContainer) return;
        if (navContainer.offsetParent === null) return;
        var activeLink = targetLink || navContainer.querySelector('a.active') || navLinks[0];
        if (activeLink && activeLink.offsetParent !== null) {
            var cRect = navContainer.getBoundingClientRect();
            var lRect = activeLink.getBoundingClientRect();
            if (lRect.width > 0) {
                navIndicator.style.left = (lRect.left - cRect.left) + 'px';
                navIndicator.style.width = lRect.width + 'px';
            }
        }
    }

    function syncActiveSection(secId, shouldMoveIndicator) {
        currentNavSection = secId;
        var desktopLinks = document.querySelectorAll('.nav-links a');
        var mobileLinks = document.querySelectorAll('.mobile-nav-link');
        var targetDesktopLink = null;

        desktopLinks.forEach(function (l) {
            if (l.getAttribute('href') === '#' + secId) {
                l.classList.add('active');
                targetDesktopLink = l;
            } else {
                l.classList.remove('active');
            }
        });

        mobileLinks.forEach(function (ml) {
            if (ml.getAttribute('href') === '#' + secId) {
                ml.classList.add('active');
            } else {
                ml.classList.remove('active');
            }
        });

        if (shouldMoveIndicator !== false && targetDesktopLink) {
            moveNavIndicator(targetDesktopLink);
        }
    }
    window.syncActiveSection = syncActiveSection;
    window.setNavClicking = function (state) {
        isUserNavClick = state;
    };

    function releaseClickLock() {
        if (isUserNavClick) {
            isUserNavClick = false;
            clearTimeout(navClickTimer);
        }
    }
    window.addEventListener('wheel', releaseClickLock, { passive: true });
    window.addEventListener('touchmove', releaseClickLock, { passive: true });

    // Indicator initialization and resize handling
    window.addEventListener('load', function () { moveNavIndicator(); });
    window.addEventListener('resize', function () { moveNavIndicator(); });
    setTimeout(function () { moveNavIndicator(); }, 100);
    setTimeout(function () { moveNavIndicator(); }, 300);
    setTimeout(function () { moveNavIndicator(); }, 600);
    if (document.fonts && document.fonts.ready) {
        document.fonts.ready.then(function () { moveNavIndicator(); });
    }

    // Desktop nav click handling
    navLinks.forEach(function (link) {
        link.addEventListener('click', function (e) {
            var targetHref = this.getAttribute('href');
            if (targetHref && targetHref.startsWith('#')) {
                e.preventDefault();
                var secId = targetHref.substring(1);
                var targetEl = document.getElementById(secId);
                if (targetEl) {
                    isUserNavClick = true;
                    clearTimeout(navClickTimer);

                    syncActiveSection(secId, true);

                    var topRow = document.querySelector('.top-row');
                    var navHeight = topRow ? topRow.offsetHeight + 24 : 86;
                    var elementPosition = targetEl.getBoundingClientRect().top;
                    var offsetPosition = elementPosition + window.pageYOffset - navHeight;

                    window.scrollTo({
                        top: Math.max(0, offsetPosition),
                        behavior: 'smooth'
                    });

                    navClickTimer = setTimeout(function () {
                        isUserNavClick = false;
                    }, 850);
                }
            }
        });
    });

    // Single unified rAF-throttled scroll listener
    var cachedTopRow = null;
    var cachedSpyElements = null;
    var lastScrolledState = false;
    var scrollTicking = false;

    function updateScrollState() {
        scrollTicking = false;
        if (!cachedTopRow) cachedTopRow = document.querySelector('.top-row');
        var scrollY = window.pageYOffset || window.scrollY || 0;
        var nextScrolled = scrollY > 15;
        if (cachedTopRow && nextScrolled !== lastScrolledState) {
            lastScrolledState = nextScrolled;
            cachedTopRow.classList.toggle('scrolled', nextScrolled);
        }

        if (isUserNavClick) return;

        var topRowHeight = cachedTopRow ? cachedTopRow.offsetHeight : 80;
        var threshold = topRowHeight + 110;
        var currentId = 'top';

        // Check if user scrolled to bottom of page (forcing AWS)
        var scrollBottom = window.innerHeight + scrollY;
        var docHeight = document.documentElement.scrollHeight || document.body.scrollHeight;
        var isAtBottom = scrollBottom >= (docHeight - 70);

        if (isAtBottom) {
            currentId = 'aws';
        } else if (scrollY < 60) {
            currentId = 'top';
        } else {
            if (!cachedSpyElements) {
                cachedSpyElements = spySectionIds.map(function (id) {
                    return { id: id, el: document.getElementById(id) };
                }).filter(function (item) { return !!item.el; });
            }
            for (var i = 0; i < cachedSpyElements.length; i++) {
                var item = cachedSpyElements[i];
                if (item.el.getBoundingClientRect().top <= threshold) {
                    currentId = item.id;
                }
            }
        }

        if (currentId !== currentNavSection) {
            syncActiveSection(currentId, true);
        } else if (navIndicator && (!navIndicator.style.width || navIndicator.style.width === '0px')) {
            moveNavIndicator();
        }
    }

    window.addEventListener('scroll', function () {
        if (scrollTicking) return;
        scrollTicking = true;
        window.requestAnimationFrame(updateScrollState);
    }, { passive: true });

    // AOS (Animate On Scroll) Initialization & Lightweight Card Reveal Setup
    function initScrollReveal() {
        var isCompactTouch = window.innerWidth <= 900 || ('ontouchstart' in window);
        ['.row2', '.row3', '.relay-sec', '.hwcards', '.awsgrid'].forEach(function (sel) {
            document.querySelectorAll(sel).forEach(function (el) {
                el.removeAttribute('data-aos');
                el.removeAttribute('data-aos-delay');
                el.removeAttribute('data-aos-duration');
            });
        });

        function applyAOS(el, anim, delay) {
            if (!el) return;
            if (!el.getAttribute('data-aos')) {
                el.setAttribute('data-aos', anim || 'fade-up');
            }
            var resolvedDelay = isCompactTouch ? 0 : (delay || 0);
            if (resolvedDelay && !el.getAttribute('data-aos-delay')) {
                el.setAttribute('data-aos-delay', String(resolvedDelay));
            }
        }

        document.querySelectorAll('.hero').forEach(function (el) {
            applyAOS(el, 'fade-down', 0);
        });

        document.querySelectorAll('.row2 .weather').forEach(function (el) {
            applyAOS(el, 'fade-up', 40);
        });
        document.querySelectorAll('.row2 .sensor').forEach(function (el, idx) {
            applyAOS(el, 'fade-up', 60 + idx * 50);
        });

        document.querySelectorAll('.row3 > .card').forEach(function (el, idx) {
            applyAOS(el, 'fade-up', idx * 60);
        });

        document.querySelectorAll('.relay-head').forEach(function (el) {
            applyAOS(el, 'fade-up', 0);
        });
        document.querySelectorAll('.relay-card').forEach(function (el, idx) {
            applyAOS(el, 'zoom-in-up', (idx % 4) * 50);
        });

        document.querySelectorAll('.card.chart, .card.tcard').forEach(function (el, idx) {
            applyAOS(el, 'fade-up', idx * 50);
        });

        document.querySelectorAll('#hardware, .awsbar').forEach(function (el) {
            applyAOS(el, 'fade-up', 0);
        });

        document.querySelectorAll('.hwcards .hwc').forEach(function (el, idx) {
            applyAOS(el, 'fade-up', idx * 50);
        });

        document.querySelectorAll('.awsgrid .awsc').forEach(function (el, idx) {
            applyAOS(el, 'fade-up', (idx % 2) * 50);
        });

        document.querySelectorAll('footer').forEach(function (el) {
            applyAOS(el, 'fade-up', 0);
        });

        if (window.AOS) {
            window.AOS.init({
                duration: 360,
                easing: 'ease-out-cubic',
                once: true,
                mirror: false,
                offset: 24,
                throttleDelay: 99,
                debounceDelay: 50,
                anchorPlacement: 'top-bottom'
            });
            window.addEventListener('load', function () {
                if (window.AOS) window.AOS.refresh();
            });
        }
    }

    // Setting Modal Logic (Setting.svg)
    function initSettingModal() {
        var gearBtn = document.querySelector('.gear');
        var backdrop = document.getElementById('settingModalBackdrop');
        var modal = document.getElementById('settingModal');
        var closeBtn = document.getElementById('settingBtnClose');
        var resetBtn = document.getElementById('setBtnReset');
        var saveBtn = document.getElementById('setBtnSave');

        if (!gearBtn || !backdrop) return;

        var defaultSettings = DEFAULT_DASHBOARD_SETTINGS;

        var aiProviderPlaceholders = {
            gemini: 'Masukkan Gemini API Key (AIza...)...',
            groq: 'Masukkan Groq API Key (gsk_...)...',
            qwen: 'Masukkan Qwen / DashScope API Key (sk-...)...',
            openai: 'Masukkan OpenAI API Key (sk-...)...',
            deepseek: 'Masukkan DeepSeek API Key (sk-...)...',
            openrouter: 'Masukkan OpenRouter API Key (sk-or-...)...'
        };

        function updateAiKeyPlaceholder(provider) {
            var keyInput = document.getElementById('set_ai_api_key');
            if (!keyInput) return;
            keyInput.placeholder = aiProviderPlaceholders[provider] || 'Masukkan API Key...';
        }

        function detectProviderFromApiKey(key) {
            var k = String(key || '').trim();
            if (k.indexOf('AIza') === 0) return 'gemini';
            if (k.indexOf('gsk_') === 0) return 'groq';
            if (k.indexOf('sk-or-') === 0) return 'openrouter';
            return '';
        }

        var aiProviderSelect = document.getElementById('set_ai_provider');
        var aiKeyInputEl = document.getElementById('set_ai_api_key');
        if (aiProviderSelect) {
            aiProviderSelect.addEventListener('change', function () {
                updateAiKeyPlaceholder(aiProviderSelect.value);
            });
        }
        if (aiKeyInputEl && aiProviderSelect) {
            aiKeyInputEl.addEventListener('input', function () {
                var detected = detectProviderFromApiKey(aiKeyInputEl.value);
                if (detected && !(detected === 'groq' && aiProviderSelect.value === 'qwen')) {
                    aiProviderSelect.value = detected;
                    updateAiKeyPlaceholder(detected);
                }
            });
        }

        function loadSettings() {
            try {
                var saved = getMergedDashboardSettings();
                document.getElementById('set_ph_min').value = saved.phMin || defaultSettings.phMin;
                document.getElementById('set_ph_max').value = saved.phMax || defaultSettings.phMax;
                if (document.getElementById('set_ec_min')) document.getElementById('set_ec_min').value = saved.ecMin || defaultSettings.ecMin;
                if (document.getElementById('set_ec_max')) document.getElementById('set_ec_max').value = saved.ecMax || defaultSettings.ecMax;
                document.getElementById('set_temp_min').value = saved.tempMin || defaultSettings.tempMin;
                document.getElementById('set_temp_max').value = saved.tempMax || defaultSettings.tempMax;
                document.getElementById('set_hum_min').value = saved.humMin || defaultSettings.humMin;
                document.getElementById('set_hum_max').value = saved.humMax || defaultSettings.humMax;
                if (document.getElementById('set_api_base_url')) document.getElementById('set_api_base_url').value = saved.apiBaseUrl || defaultSettings.apiBaseUrl;
                if (document.getElementById('set_mqtt_broker')) document.getElementById('set_mqtt_broker').value = saved.mqttBroker || defaultSettings.mqttBroker;
                if (document.getElementById('set_mqtt_topic_sub')) document.getElementById('set_mqtt_topic_sub').value = saved.mqttTopicSub || defaultSettings.mqttTopicSub;
                if (document.getElementById('set_mqtt_topic_pub')) document.getElementById('set_mqtt_topic_pub').value = saved.mqttTopicPub || defaultSettings.mqttTopicPub;
                if (document.getElementById('set_mqtt_topic_status')) document.getElementById('set_mqtt_topic_status').value = saved.mqttTopicStatus || defaultSettings.mqttTopicStatus;
                if (document.getElementById('set_interval_minutes')) document.getElementById('set_interval_minutes').value = saved.intervalMinutes || defaultSettings.intervalMinutes;
                if (document.getElementById('set_ec_target')) document.getElementById('set_ec_target').value = saved.ecTarget || defaultSettings.ecTarget;
                if (document.getElementById('set_ph_up_dose')) document.getElementById('set_ph_up_dose').value = (saved.phUpDose !== undefined && saved.phUpDose !== '') ? saved.phUpDose : defaultSettings.phUpDose;
                if (document.getElementById('set_ph_down_dose')) document.getElementById('set_ph_down_dose').value = (saved.phDownDose !== undefined && saved.phDownDose !== '') ? saved.phDownDose : defaultSettings.phDownDose;
                if (document.getElementById('set_telemetry_interval')) document.getElementById('set_telemetry_interval').value = saved.interval || defaultSettings.interval;
                var provider = saved.aiProvider || defaultSettings.aiProvider;
                if (aiProviderSelect) aiProviderSelect.value = provider;
                document.getElementById('set_ai_api_key').value = saved.apiKey || defaultSettings.apiKey;
                updateAiKeyPlaceholder(provider);
            } catch (e) {
                console.error('Failed to load settings:', e);
            }
        }

        function openModal() {
            // Tutup modal lain agar tidak saling menumpuk
            var aiPopup = document.getElementById('aiChatPopup');
            var aiBtn = document.getElementById('aiAssistantBtn');
            if (aiPopup && aiPopup.classList.contains('open')) {
                aiPopup.classList.remove('open');
                aiPopup.classList.remove('closing');
                if (aiBtn) aiBtn.classList.remove('hidden');
            }
            var notifBackdrop = document.getElementById('notifModalBackdrop');
            var notifBtn = document.getElementById('notifBtn');
            if (notifBackdrop && notifBackdrop.classList.contains('open')) {
                notifBackdrop.classList.remove('open');
                notifBackdrop.classList.remove('closing');
                if (notifBtn) notifBtn.classList.remove('hidden');
            }
            loadSettings();
            var rect = gearBtn.getBoundingClientRect();
            var top = Math.max(12, rect.top);
            var right = Math.max(12, window.innerWidth - rect.right);
            if (window.innerWidth - right < 590) {
                right = Math.min(right, window.innerWidth - 600);
                if (right < 16) right = 16;
            }
            modal.style.top = top + 'px';
            modal.style.right = right + 'px';
            gearBtn.classList.add('hidden');
            backdrop.classList.remove('closing');
            backdrop.classList.add('open');
        }

        function closeModal() {
            if (!backdrop.classList.contains('open')) return;
            backdrop.classList.add('closing');
            setTimeout(function () {
                backdrop.classList.remove('open');
                backdrop.classList.remove('closing');
                gearBtn.classList.remove('hidden');
            }, 220);
        }

        gearBtn.style.cursor = 'pointer';
        gearBtn.title = 'Pengaturan Dashboard';
        gearBtn.addEventListener('click', function (e) {
            e.stopPropagation();
            openModal();
        });

        window.addEventListener('tefa:control-settings-sync', function () {
            loadSettings();
        });

        if (closeBtn) {
            closeBtn.addEventListener('click', function (e) {
                e.stopPropagation();
                closeModal();
            });
        }

        backdrop.addEventListener('click', function (e) {
            if (e.target === backdrop) {
                closeModal();
            }
        });

        if (resetBtn) {
            resetBtn.addEventListener('click', function () {
                document.getElementById('set_ph_min').value = defaultSettings.phMin;
                document.getElementById('set_ph_max').value = defaultSettings.phMax;
                if (document.getElementById('set_ec_min')) document.getElementById('set_ec_min').value = defaultSettings.ecMin;
                if (document.getElementById('set_ec_max')) document.getElementById('set_ec_max').value = defaultSettings.ecMax;
                document.getElementById('set_temp_min').value = defaultSettings.tempMin;
                document.getElementById('set_temp_max').value = defaultSettings.tempMax;
                document.getElementById('set_hum_min').value = defaultSettings.humMin;
                document.getElementById('set_hum_max').value = defaultSettings.humMax;
                if (document.getElementById('set_api_base_url')) document.getElementById('set_api_base_url').value = defaultSettings.apiBaseUrl;
                if (document.getElementById('set_mqtt_broker')) document.getElementById('set_mqtt_broker').value = defaultSettings.mqttBroker;
                if (document.getElementById('set_mqtt_topic_sub')) document.getElementById('set_mqtt_topic_sub').value = defaultSettings.mqttTopicSub;
                if (document.getElementById('set_mqtt_topic_pub')) document.getElementById('set_mqtt_topic_pub').value = defaultSettings.mqttTopicPub;
                if (document.getElementById('set_mqtt_topic_status')) document.getElementById('set_mqtt_topic_status').value = defaultSettings.mqttTopicStatus;
                if (document.getElementById('set_interval_minutes')) document.getElementById('set_interval_minutes').value = defaultSettings.intervalMinutes;
                if (document.getElementById('set_ec_target')) document.getElementById('set_ec_target').value = defaultSettings.ecTarget;
                if (document.getElementById('set_ph_up_dose')) document.getElementById('set_ph_up_dose').value = defaultSettings.phUpDose;
                if (document.getElementById('set_ph_down_dose')) document.getElementById('set_ph_down_dose').value = defaultSettings.phDownDose;
                if (document.getElementById('set_telemetry_interval')) document.getElementById('set_telemetry_interval').value = defaultSettings.interval;
                if (aiProviderSelect) aiProviderSelect.value = defaultSettings.aiProvider;
                document.getElementById('set_ai_api_key').value = defaultSettings.apiKey;
                updateAiKeyPlaceholder(defaultSettings.aiProvider);
                localStorage.removeItem('tefa_dashboard_settings');
                if (typeof window.updateMqttConnectionConfig === 'function') {
                    window.updateMqttConnectionConfig({
                        brokerUrl: defaultSettings.mqttBroker,
                        topic: defaultSettings.mqttTopicSub,
                        publishTopic: defaultSettings.mqttTopicPub,
                        statusTopic: defaultSettings.mqttTopicStatus
                    });
                }
                if (typeof window.updatePostgresApiConfig === 'function') {
                    window.updatePostgresApiConfig(defaultSettings.apiBaseUrl);
                }
            });
        }

        if (saveBtn) {
            saveBtn.addEventListener('click', function () {
                var apiBaseEl = document.getElementById('set_api_base_url');
                var mqttBrokerEl = document.getElementById('set_mqtt_broker');
                var mqttSubEl = document.getElementById('set_mqtt_topic_sub');
                var mqttPubEl = document.getElementById('set_mqtt_topic_pub');
                var mqttStatusEl = document.getElementById('set_mqtt_topic_status');
                var intervalMinEl = document.getElementById('set_interval_minutes');
                var ecTargetEl = document.getElementById('set_ec_target');
                var phUpEl = document.getElementById('set_ph_up_dose');
                var phDownEl = document.getElementById('set_ph_down_dose');

                var newSettings = {
                    phMin: document.getElementById('set_ph_min').value.trim(),
                    phMax: document.getElementById('set_ph_max').value.trim(),
                    ecMin: document.getElementById('set_ec_min') ? document.getElementById('set_ec_min').value.trim() : defaultSettings.ecMin,
                    ecMax: document.getElementById('set_ec_max') ? document.getElementById('set_ec_max').value.trim() : defaultSettings.ecMax,
                    tempMin: document.getElementById('set_temp_min').value.trim(),
                    tempMax: document.getElementById('set_temp_max').value.trim(),
                    humMin: document.getElementById('set_hum_min').value.trim(),
                    humMax: document.getElementById('set_hum_max').value.trim(),
                    apiBaseUrl: (apiBaseEl && apiBaseEl.value.trim()) || '',
                    mqttBroker: (mqttBrokerEl && mqttBrokerEl.value.trim()) || defaultSettings.mqttBroker,
                    mqttTopicSub: (mqttSubEl && mqttSubEl.value.trim()) || defaultSettings.mqttTopicSub,
                    mqttTopicPub: (mqttPubEl && mqttPubEl.value.trim()) || defaultSettings.mqttTopicPub,
                    mqttTopicStatus: (mqttStatusEl && mqttStatusEl.value.trim()) || defaultSettings.mqttTopicStatus,
                    intervalMinutes: (intervalMinEl && intervalMinEl.value.trim()) || defaultSettings.intervalMinutes,
                    ecTarget: ecTargetEl ? ecTargetEl.value.trim() : defaultSettings.ecTarget,
                    phUpDose: phUpEl ? phUpEl.value.trim() : defaultSettings.phUpDose,
                    phDownDose: phDownEl ? phDownEl.value.trim() : defaultSettings.phDownDose,
                    interval: document.getElementById('set_telemetry_interval') ? document.getElementById('set_telemetry_interval').value : defaultSettings.interval,
                    aiProvider: aiProviderSelect ? aiProviderSelect.value : defaultSettings.aiProvider,
                    apiKey: document.getElementById('set_ai_api_key').value.trim()
                };
                PUMP_KEYS.forEach(function (key) {
                    newSettings[key] = defaultSettings[key];
                });
                relayCards.forEach(function (card) {
                    var pumpKey = card.dataset.pump;
                    if (pumpKey && PUMP_KEYS.indexOf(pumpKey) !== -1) {
                        newSettings[pumpKey] = pendingPumpTargets[pumpKey]
                            ? pendingPumpTargets[pumpKey].target
                            : (card.classList.contains('active') ? 'on' : 'off');
                    }
                });

                localStorage.setItem('tefa_dashboard_settings', JSON.stringify(newSettings));

                if (typeof window.updateMqttConnectionConfig === 'function') {
                    window.updateMqttConnectionConfig({
                        brokerUrl: newSettings.mqttBroker,
                        topic: newSettings.mqttTopicSub,
                        publishTopic: newSettings.mqttTopicPub,
                        statusTopic: newSettings.mqttTopicStatus
                    });
                }

                if (typeof window.updatePostgresApiConfig === 'function') {
                    window.updatePostgresApiConfig(newSettings.apiBaseUrl);
                }
                if (typeof window.syncSettingsToPostgres === 'function') {
                    window.syncSettingsToPostgres(newSettings);
                }

                // Publish setting ke MQTT dalam format JSON tefa/hidroponik/control
                var publishPayload = buildControlPayload(newSettings);
                var publishResult = 'offline';
                if (typeof window.publishMqttSettings === 'function') {
                    publishResult = window.publishMqttSettings(publishPayload);
                }

                var originalText = saveBtn.textContent;
                if (publishResult === 'sent' || publishResult === true) {
                    saveBtn.textContent = 'SAVED & SENT ✓';
                    saveBtn.style.background = '#1B4332';
                } else if (publishResult === 'queued') {
                    saveBtn.textContent = 'SAVED (MENUNGGU MQTT)';
                    saveBtn.style.background = '#E65100';
                } else {
                    saveBtn.textContent = 'SAVED (MQTT OFFLINE)';
                    saveBtn.style.background = '#C62828';
                }
                setTimeout(function () {
                    saveBtn.textContent = originalText;
                    saveBtn.style.background = '#0D2818';
                    closeModal();
                }, 800);
            });
        }

        document.addEventListener('keydown', function (e) {
            if (e.key === 'Escape' && backdrop.classList.contains('open')) {
                closeModal();
            }
        });
    }

    // AI Assistant Popup Logic (Circle Expand Animation, Chat, STT, TTS & Halftone Voice Orb)
    function initAIAssistant() {
        var aiBtn = document.getElementById('aiAssistantBtn');
        var aiPopup = document.getElementById('aiChatPopup');
        var aiClose = document.getElementById('aiBtnClose');
        var aiClear = document.getElementById('aiBtnClear');
        var aiSend = document.getElementById('aiBtnSend');
        var aiInput = document.getElementById('aiInput');
        var aiMessages = document.getElementById('aiChatMessages');
        var aiBtnTtsToggle = document.getElementById('aiBtnTtsToggle');
        var aiBtnVoiceOrb = document.getElementById('aiBtnVoiceOrb');
        var aiBtnMic = document.getElementById('aiBtnMic');
        var voicePanel = document.getElementById('aiVoiceOrbPanel');
        var orbStatusBadge = document.getElementById('aiOrbStatusBadge');
        var orbMicBtn = document.getElementById('aiOrbMicBtn');
        var orbBackBtn = document.getElementById('aiOrbBackBtn');
        var orbCloseBtn = document.getElementById('aiOrbCloseBtn');
        var orbResizeHandle = document.getElementById('aiOrbResizeHandle');
        var orbSizeDownBtn = document.getElementById('aiOrbSizeDownBtn');
        var orbSizeUpBtn = document.getElementById('aiOrbSizeUpBtn');
        var orbTrigger = document.getElementById('aiOrbTrigger');
        var orbTopbar = voicePanel ? voicePanel.querySelector('.ai-voice-orb-topbar') : null;
        var orbCanvas = document.getElementById('aiVoiceOrbCanvas');
        var orbTranscript = document.getElementById('aiOrbTranscript');

        if (!aiBtn || !aiPopup) return;

        var DEFAULT_ORB_HINT = 'Generate expressive prompts by speaking naturally. Ketuk orb untuk mulai bertanya dengan suara.';
        var MIN_ORB_SIZE = 120;
        var MAX_ORB_SIZE = 560;
        var currentOrbSize = window.innerWidth <= 680 ? 180 : 380;
        var suppressOrbClick = false;
        var ttsEnabled = true;
        var isListening = false;
        var isSpeaking = false;
        var orbMode = 'idle'; // 'idle' | 'listening' | 'speaking'
        var orbRafId = null;
        var orbPhase = 0;
        var smoothedEnergy = 0;
        var speechPulse = 0;
        var recognition = null;
        var latestTranscript = '';
        var audioCtx = null;
        var analyser = null;
        var freqData = null;
        var micStream = null;
        var activeSpeakBtn = null;
        var preferredVoice = null;

        function resolveIndonesianVoice() {
            if (!('speechSynthesis' in window)) return null;
            var voices = window.speechSynthesis.getVoices() || [];
            for (var i = 0; i < voices.length; i++) {
                if (voices[i].lang && voices[i].lang.toLowerCase().indexOf('id') === 0) {
                    return voices[i];
                }
            }
            for (var j = 0; j < voices.length; j++) {
                if (voices[j].default) return voices[j];
            }
            return voices[0] || null;
        }

        if ('speechSynthesis' in window) {
            preferredVoice = resolveIndonesianVoice();
            if (typeof window.speechSynthesis.onvoiceschanged !== 'undefined') {
                window.speechSynthesis.onvoiceschanged = function () {
                    preferredVoice = resolveIndonesianVoice();
                };
            }
        }

        function setOrbStatus(text, stateClass) {
            if (orbStatusBadge) orbStatusBadge.textContent = text;
            if (!voicePanel) return;
            voicePanel.classList.remove('is-listening', 'is-speaking');
            if (stateClass) voicePanel.classList.add(stateClass);
        }

        function setOrbTranscript(text, isActiveSpeech) {
            if (!orbTranscript) return;
            orbTranscript.textContent = text;
            if (isActiveSpeech) {
                orbTranscript.classList.add('active-speech');
            } else {
                orbTranscript.classList.remove('active-speech');
            }
        }

        function updateMicButtonsUI(active) {
            if (aiBtnMic) aiBtnMic.classList.toggle('listening', active);
            if (orbMicBtn) orbMicBtn.classList.toggle('active', active);
        }

        function updateTtsToggleUI() {
            if (!aiBtnTtsToggle) return;
            aiBtnTtsToggle.classList.toggle('active', ttsEnabled);
            aiBtnTtsToggle.title = ttsEnabled
                ? 'Suara AI (Text-to-Speech) Aktif'
                : 'Suara AI (Text-to-Speech) Nonaktif';
            var volOn = aiBtnTtsToggle.querySelector('.icon-vol-on');
            var volOff = aiBtnTtsToggle.querySelector('.icon-vol-off');
            if (volOn) volOn.style.display = ttsEnabled ? '' : 'none';
            if (volOff) volOff.style.display = ttsEnabled ? 'none' : '';
        }

        function stopMicAnalyser() {
            if (micStream) {
                var tracks = micStream.getTracks();
                for (var i = 0; i < tracks.length; i++) {
                    tracks[i].stop();
                }
                micStream = null;
            }
            if (audioCtx && typeof audioCtx.close === 'function') {
                try {
                    audioCtx.close();
                } catch (err) {
                    // ignore AudioContext close errors
                }
            }
            audioCtx = null;
            analyser = null;
            freqData = null;
        }

        function startMicAnalyser() {
            if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return;
            var AudioCtx = window.AudioContext || window.webkitAudioContext;
            if (!AudioCtx) return;

            navigator.mediaDevices.getUserMedia({ audio: true }).then(function (stream) {
                if (!isListening) {
                    stream.getTracks().forEach(function (t) { t.stop(); });
                    return;
                }
                micStream = stream;
                audioCtx = new AudioCtx();
                var source = audioCtx.createMediaStreamSource(stream);
                analyser = audioCtx.createAnalyser();
                analyser.fftSize = 64;
                analyser.smoothingTimeConstant = 0.78;
                source.connect(analyser);
                freqData = new Uint8Array(analyser.frequencyBinCount);
            }).catch(function () {
                // Fallback gracefully to procedural + speechPulse reactivity
            });
        }

        function resetSpeakButtons() {
            if (!aiMessages) return;
            var btns = aiMessages.querySelectorAll('.ai-msg-speak-btn.speaking');
            for (var i = 0; i < btns.length; i++) {
                btns[i].classList.remove('speaking');
                var label = btns[i].querySelector('span');
                if (label) label.textContent = 'Dengarkan';
            }
            activeSpeakBtn = null;
        }

        function stopSpeaking() {
            if ('speechSynthesis' in window) {
                window.speechSynthesis.cancel();
            }
            if (window.AndroidBridge && typeof window.AndroidBridge.stopSpeaking === 'function') {
                try { window.AndroidBridge.stopSpeaking(); } catch (e) { }
            }
            isSpeaking = false;
            resetSpeakButtons();
            if (!isListening) {
                orbMode = 'idle';
                setOrbStatus('Ketuk Orb untuk Bicara', '');
            }
        }

        function speakText(text, btnEl) {
            if (!text) return;
            var hasWebSpeech = ('speechSynthesis' in window);
            var hasAndroidTts = !!(window.AndroidBridge && typeof window.AndroidBridge.speakText === 'function');
            if (!hasWebSpeech && !hasAndroidTts) return;

            var clickedSameActive = btnEl && activeSpeakBtn === btnEl && isSpeaking;
            stopSpeaking();
            if (clickedSameActive) return;

            var cleanText = String(text).replace(/\s+/g, ' ').trim();
            if (!cleanText) return;

            if (!hasWebSpeech && hasAndroidTts) {
                isSpeaking = true;
                if (btnEl) {
                    activeSpeakBtn = btnEl;
                    btnEl.classList.add('speaking');
                    var spanElA = btnEl.querySelector('span');
                    if (spanElA) spanElA.textContent = 'Berhenti';
                }
                if (!isListening) {
                    orbMode = 'speaking';
                    setOrbStatus('AI Sedang Berbicara...', 'is-speaking');
                }
                try {
                    window.AndroidBridge.speakText(cleanText);
                } catch (e) { }
                setTimeout(function () {
                    isSpeaking = false;
                    resetSpeakButtons();
                    if (!isListening) {
                        orbMode = 'idle';
                        setOrbStatus('Ketuk Orb untuk Bicara', '');
                    }
                }, Math.min(12000, Math.max(2500, cleanText.length * 65)));
                return;
            }

            var utterance = new SpeechSynthesisUtterance(cleanText);
            if (!preferredVoice) preferredVoice = resolveIndonesianVoice();
            if (preferredVoice) utterance.voice = preferredVoice;
            utterance.lang = 'id-ID';
            utterance.rate = 1.02;
            utterance.pitch = 1.0;

            if (btnEl) {
                activeSpeakBtn = btnEl;
                btnEl.classList.add('speaking');
                var spanEl = btnEl.querySelector('span');
                if (spanEl) spanEl.textContent = 'Berhenti';
            }

            utterance.onstart = function () {
                isSpeaking = true;
                if (!isListening) {
                    orbMode = 'speaking';
                    setOrbStatus('AI Sedang Berbicara...', 'is-speaking');
                }
            };

            utterance.onend = function () {
                isSpeaking = false;
                resetSpeakButtons();
                if (!isListening) {
                    orbMode = 'idle';
                    setOrbStatus('Ketuk Orb untuk Bicara', '');
                }
            };

            utterance.onerror = function () {
                isSpeaking = false;
                resetSpeakButtons();
                if (!isListening) {
                    orbMode = 'idle';
                    setOrbStatus('Ketuk Orb untuk Bicara', '');
                }
            };

            window.speechSynthesis.speak(utterance);
        }

        var cachedOrbGrid = null;
        var cachedOrbGrad = null;
        var cachedOrbKey = '';

        function getOrbCache(ctx, w, h, R, step) {
            var key = w + 'x' + h + ':' + step;
            if (cachedOrbGrid && cachedOrbGrad && cachedOrbKey === key) {
                return { grid: cachedOrbGrid, grad: cachedOrbGrad };
            }
            var cx = w * 0.5;
            var cy = h * 0.5;
            var sphereRadius = R * 1.06;
            var grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, sphereRadius);
            grad.addColorStop(0, 'rgba(6, 10, 8, 0.94)');
            grad.addColorStop(0.58, 'rgba(6, 10, 8, 0.88)');
            grad.addColorStop(0.86, 'rgba(6, 10, 8, 0.56)');
            grad.addColorStop(1, 'rgba(6, 10, 8, 0)');

            var pts = [];
            for (var dy = -R; dy <= R; dy += step) {
                for (var dx = -R; dx <= R; dx += step) {
                    var r = Math.sqrt(dx * dx + dy * dy);
                    if (r > R) continue;
                    var u = r / R;
                    var theta = Math.atan2(dy, dx);
                    pts.push({
                        px: cx + dx,
                        py: cy + dy,
                        u: u,
                        isCore: u < 0.12,
                        edgeFade: u > 0.9 ? Math.max(0.15, (1 - u) / 0.1) : 1,
                        cos3: Math.cos(theta * 3),
                        sin3: Math.sin(theta * 3),
                        cos5: Math.cos(theta * 5),
                        sin5: Math.sin(theta * 5)
                    });
                }
            }
            cachedOrbKey = key;
            cachedOrbGrid = pts;
            cachedOrbGrad = grad;
            return { grid: pts, grad: grad };
        }

        // Render Halftone Concentric Ring Voice Orb on Pure Black Canvas
        function renderVoiceOrbFrame() {
            if (!orbCanvas || !voicePanel || !voicePanel.classList.contains('open')) {
                orbRafId = null;
                return;
            }

            var ctx = orbCanvas.getContext('2d');
            if (!ctx) return;

            var w = orbCanvas.width;
            var h = orbCanvas.height;
            var cx = w * 0.5;
            var cy = h * 0.5;
            var R = Math.min(w, h) * 0.44;
            var step = (window.innerWidth <= 768 || ('ontouchstart' in window)) ? 8 : 6;
            var orbCache = getOrbCache(ctx, w, h, R, step);

            ctx.clearRect(0, 0, w, h);

            var targetEnergy = 0.04;
            if (orbMode === 'listening') {
                var micLevel = 0;
                if (analyser && freqData) {
                    analyser.getByteFrequencyData(freqData);
                    var sum = 0;
                    for (var f = 0; f < freqData.length; f++) {
                        sum += freqData[f];
                    }
                    micLevel = Math.min(1, (sum / (freqData.length * 145)));
                }
                var basePulse = 0.16 + 0.07 * Math.sin(orbPhase * 1.9);
                targetEnergy = Math.min(1, Math.max(basePulse, micLevel * 0.95) + speechPulse * 0.45);
            } else if (orbMode === 'speaking') {
                var cadence = Math.abs(Math.sin(orbPhase * 2.4)) * 0.48
                    + Math.abs(Math.cos(orbPhase * 3.9)) * 0.28
                    + Math.sin(orbPhase * 1.1) * 0.08;
                targetEnergy = Math.min(1, 0.22 + Math.max(0, cadence) * 0.65);
            }

            speechPulse *= 0.88;
            smoothedEnergy += (targetEnergy - smoothedEnergy) * 0.18;
            orbPhase += orbMode === 'idle' ? 0.032 : (0.075 + smoothedEnergy * 0.08);

            // Soft circular dark sphere strictly within orb radius so outside remains transparent
            var sphereRadius = R * 1.06;
            ctx.beginPath();
            ctx.arc(cx, cy, sphereRadius, 0, Math.PI * 2);
            ctx.fillStyle = orbCache.grad;
            ctx.fill();

            // Translucent center grey core disk (under dot grid so grid dots remain visible across it)
            var coreRadius = (0.125 + smoothedEnergy * 0.024) * R;
            ctx.beginPath();
            ctx.arc(cx, cy, coreRadius, 0, Math.PI * 2);
            ctx.fillStyle = '#9B9E9C';
            ctx.globalAlpha = 0.52 + smoothedEnergy * 0.16;
            ctx.fill();

            // Orthogonal cartesian halftone dot matrix clipped inside circle radius R
            var ringCenter = 0.38 + smoothedEnergy * 0.042;
            var ringSpread = 0.082 + smoothedEnergy * 0.034;
            var cosP = Math.cos(orbPhase);
            var sinP = Math.sin(orbPhase);
            var p5 = orbPhase * 1.35;
            var cosP5 = Math.cos(p5);
            var sinP5 = Math.sin(p5);
            var amp3 = 0.012 + smoothedEnergy * 0.032;
            var amp5 = 0.008 + smoothedEnergy * 0.022;
            var coreHalf = 0.72 + smoothedEnergy * 0.35;
            var coreAlpha = 0.42 + smoothedEnergy * 0.18;
            var dotScale = 3.15 + smoothedEnergy * 1.1;

            ctx.fillStyle = '#FFFFFF';
            var grid = orbCache.grid;
            for (var i = 0; i < grid.length; i++) {
                var pt = grid[i];
                var u = pt.u;
                var halfSize;
                var alpha;

                if (pt.isCore) {
                    halfSize = coreHalf;
                    alpha = coreAlpha;
                } else {
                    var s3 = pt.sin3 * cosP + pt.cos3 * sinP;
                    var c5 = pt.cos5 * cosP5 + pt.sin5 * sinP5;
                    var localCenter = ringCenter + s3 * amp3 + c5 * amp5;
                    var diff = (u - localCenter) / ringSpread;
                    var ringVal = Math.exp(-diff * diff);

                    var outerFalloff;
                    if (u > localCenter) {
                        var tOut = Math.min(1, (u - localCenter) / Math.max(0.01, 1 - localCenter));
                        outerFalloff = Math.pow(1 - tOut, 1.85) * 0.56;
                    } else {
                        var tIn = u / Math.max(0.01, localCenter);
                        outerFalloff = 0.20 + 0.16 * tIn;
                    }

                    var intensity = Math.min(1, ringVal * 1.18 + outerFalloff * 0.85);
                    halfSize = 0.42 + Math.pow(intensity, 1.65) * dotScale;
                    alpha = Math.min(1, (0.28 + Math.pow(intensity, 1.1) * 0.72) * pt.edgeFade);
                }

                ctx.globalAlpha = alpha;
                ctx.fillRect(pt.px - halfSize, pt.py - halfSize, halfSize * 2, halfSize * 2);
            }
            ctx.globalAlpha = 1;

            orbRafId = window.requestAnimationFrame(renderVoiceOrbFrame);
        }

        function startOrbAnimation() {
            if (orbRafId !== null) return;
            orbRafId = window.requestAnimationFrame(renderVoiceOrbFrame);
        }

        function stopOrbAnimation() {
            if (orbRafId !== null) {
                window.cancelAnimationFrame(orbRafId);
                orbRafId = null;
            }
        }

        function clampOrbPanelToViewport() {
            if (!voicePanel || !voicePanel.classList.contains('has-custom-pos')) return;
            var rect = voicePanel.getBoundingClientRect();
            var maxLeft = Math.max(8, window.innerWidth - rect.width - 8);
            var maxTop = Math.max(8, window.innerHeight - rect.height - 8);
            var clampedLeft = Math.min(maxLeft, Math.max(8, rect.left));
            var clampedTop = Math.min(maxTop, Math.max(8, rect.top));
            voicePanel.style.left = clampedLeft + 'px';
            voicePanel.style.top = clampedTop + 'px';
        }

        function setOrbSize(nextSize) {
            var isMobile = window.innerWidth <= 680;
            var maxFit = isMobile
                ? Math.min(240, window.innerWidth - 56, window.innerHeight - 130)
                : Math.min(MAX_ORB_SIZE, window.innerWidth - 40, window.innerHeight - 110);
            var upper = Math.max(MIN_ORB_SIZE, maxFit);
            currentOrbSize = Math.round(Math.min(upper, Math.max(MIN_ORB_SIZE, nextSize)));
            if (orbCanvas) {
                orbCanvas.style.width = currentOrbSize + 'px';
                orbCanvas.style.height = currentOrbSize + 'px';
            }
            clampOrbPanelToViewport();
        }

        function attachPanelDrag(handleEl, isOrbSurface) {
            if (!handleEl || !voicePanel) return;
            handleEl.addEventListener('pointerdown', function (e) {
                if (e.button && e.button !== 0) return;
                if (orbResizeHandle && (e.target === orbResizeHandle || orbResizeHandle.contains(e.target))) return;
                if (!isOrbSurface && e.target.closest('button')) return;

                var startX = e.clientX;
                var startY = e.clientY;
                var panelRect = voicePanel.getBoundingClientRect();
                var startLeft = panelRect.left;
                var startTop = panelRect.top;
                var moved = false;

                function onPointerMove(ev) {
                    var dx = ev.clientX - startX;
                    var dy = ev.clientY - startY;
                    if (!moved && Math.hypot(dx, dy) < 6) return;
                    if (!moved) {
                        moved = true;
                        if (isOrbSurface) suppressOrbClick = true;
                        voicePanel.classList.add('has-custom-pos', 'is-dragging');
                        voicePanel.style.left = startLeft + 'px';
                        voicePanel.style.top = startTop + 'px';
                    }
                    var curRect = voicePanel.getBoundingClientRect();
                    var maxLeft = Math.max(8, window.innerWidth - curRect.width - 8);
                    var maxTop = Math.max(8, window.innerHeight - curRect.height - 8);
                    voicePanel.style.left = Math.min(maxLeft, Math.max(8, startLeft + dx)) + 'px';
                    voicePanel.style.top = Math.min(maxTop, Math.max(8, startTop + dy)) + 'px';
                }

                function onPointerUp() {
                    window.removeEventListener('pointermove', onPointerMove);
                    window.removeEventListener('pointerup', onPointerUp);
                    window.removeEventListener('pointercancel', onPointerUp);
                    voicePanel.classList.remove('is-dragging');
                    if (moved && isOrbSurface) {
                        setTimeout(function () {
                            suppressOrbClick = false;
                        }, 60);
                    }
                }

                window.addEventListener('pointermove', onPointerMove);
                window.addEventListener('pointerup', onPointerUp);
                window.addEventListener('pointercancel', onPointerUp);
            });
        }

        function openVoiceOrb() {
            if (!voicePanel) return;
            if (!voicePanel.classList.contains('has-custom-pos')) {
                voicePanel.style.left = '';
                voicePanel.style.top = '';
            }
            aiPopup.classList.remove('open', 'closing');
            aiBtn.classList.add('hidden');
            voicePanel.classList.add('open');
            voicePanel.setAttribute('aria-hidden', 'false');
            if (window.innerWidth <= 680 && currentOrbSize > 200) {
                currentOrbSize = 180;
            }
            setOrbSize(currentOrbSize);
            if (aiBtnVoiceOrb) aiBtnVoiceOrb.classList.add('voice-active');
            startOrbAnimation();
        }

        function closeVoiceOrb(reopenChat) {
            if (!voicePanel) return;
            if (isListening) stopListening();
            if (!reopenChat) stopSpeaking();
            voicePanel.classList.remove('open', 'is-listening', 'is-speaking');
            voicePanel.setAttribute('aria-hidden', 'true');
            if (aiBtnVoiceOrb) aiBtnVoiceOrb.classList.remove('voice-active');
            stopOrbAnimation();
            if (reopenChat) {
                openPopup();
            } else {
                aiBtn.classList.remove('hidden');
            }
        }

        function readDashboardTelemetry() {
            var sensors = [];
            var sensorCards = document.querySelectorAll('.sensors .sensor');
            for (var i = 0; i < sensorCards.length; i++) {
                var lblEl = sensorCards[i].querySelector('.lbl');
                var bigEl = sensorCards[i].querySelector('.big');
                var stEl = sensorCards[i].querySelector('.st');
                if (lblEl && bigEl) {
                    sensors.push(
                        lblEl.textContent.trim().toUpperCase() + ': ' +
                        bigEl.textContent.trim() +
                        (stEl ? ' (' + stEl.textContent.trim() + ')' : '')
                    );
                }
            }
            var weatherTempEl = document.querySelector('.weather .temp');
            var weatherDescEl = document.querySelector('.weather .desc');
            var waterTempEl = document.querySelector('.donut b');
            return {
                sensorsSummary: sensors.length ? sensors.join(', ') : 'pH, Nutrisi, Cahaya N/A',
                weatherTemp: weatherTempEl ? weatherTempEl.textContent.trim() : 'N/A',
                weatherDesc: weatherDescEl ? weatherDescEl.textContent.trim() : 'Terputus',
                waterTemp: waterTempEl ? waterTempEl.textContent.trim() : 'N/A'
            };
        }

        function generateAiReply(text) {
            var lower = text.toLowerCase();
            var t = readDashboardTelemetry();

            if (lower.includes('ph') || lower.includes('nutrisi') || lower.includes('ec') || lower.includes('cahaya') || lower.includes('lux')) {
                return 'Pembacaan sensor saat ini: ' + t.sensorsSummary + '. Suhu air tercatat ' + t.waterTemp + '.';
            }
            if (lower.includes('suhu') || lower.includes('cuaca') || lower.includes('kelembaban') || lower.includes('kelembapan') || lower.includes('aws')) {
                return 'Kondisi lingkungan greenhouse: suhu udara ' + t.weatherTemp + ' dengan status ' + t.weatherDesc + ', dan suhu air ' + t.waterTemp + '.';
            }
            if (lower.includes('status') || lower.includes('sensor') || lower.includes('cek') || lower.includes('diagnosa')) {
                return 'Ringkasan telemetri: ' + t.sensorsSummary + '. Suhu air ' + t.waterTemp + ', suhu udara ' + t.weatherTemp + ' (' + t.weatherDesc + '). Pastikan mikrokontroler aktif bila nilai masih N/A.';
            }
            if (lower.includes('relay') || lower.includes('pompa') || lower.includes('lampu') || lower.includes('kipas')) {
                return 'Panel Relay siap dikendalikan melalui menu Relay atau dashboard admin. Status default berada di Standby agar aman sebelum data live masuk.';
            }
            if (lower.includes('hai') || lower.includes('halo') || lower.includes('selamat')) {
                return 'Halo! Saya Asisten AI Greenhouse Anda. Silakan tanya lewat suara atau ketik mengenai pH, nutrisi, suhu air, cuaca, maupun kontrol relay.';
            }
            return 'Saya menerima pertanyaan Anda: "' + text + '". Data saat ini: ' + t.sensorsSummary + ' dengan suhu air ' + t.waterTemp + '.';
        }

        function createSpeakButtonSVG() {
            return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
                '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon>' +
                '<path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path>' +
                '</svg><span>Dengarkan</span>';
        }

        function appendBotMessage(replyText, shouldAutoSpeak) {
            if (!aiMessages) return;
            var botMsg = document.createElement('div');
            botMsg.className = 'ai-msg-bot';

            var head = document.createElement('div');
            head.className = 'ai-msg-bot-head';

            var badge = document.createElement('div');
            badge.className = 'ai-badge-label';
            badge.textContent = 'AI';

            var speakBtn = document.createElement('button');
            speakBtn.type = 'button';
            speakBtn.className = 'ai-msg-speak-btn';
            speakBtn.title = 'Bacakan jawaban AI (Text-to-Speech)';
            speakBtn.innerHTML = createSpeakButtonSVG();
            speakBtn.addEventListener('click', function () {
                speakText(replyText, speakBtn);
            });

            head.appendChild(badge);
            head.appendChild(speakBtn);

            var msgText = document.createElement('div');
            msgText.className = 'ai-msg-text';
            msgText.textContent = replyText;

            botMsg.appendChild(head);
            botMsg.appendChild(msgText);
            aiMessages.appendChild(botMsg);
            aiMessages.scrollTop = aiMessages.scrollHeight;

            if (shouldAutoSpeak) {
                speakText(replyText, speakBtn);
            }
        }

        var AI_PROVIDERS = {
            gemini: {
                label: 'Gemini',
                type: 'gemini',
                models: ['gemini-2.0-flash', 'gemini-2.5-flash', 'gemini-1.5-flash', 'gemini-1.5-pro']
            },
            groq: {
                label: 'Groq',
                type: 'openai',
                url: 'https://api.groq.com/openai/v1/chat/completions',
                modelsUrl: 'https://api.groq.com/openai/v1/models',
                models: [
                    'llama-3.1-8b-instant',
                    'meta-llama/llama-4-scout-17b-16e-instruct',
                    'qwen/qwen3-32b',
                    'qwen-qwq-32b',
                    'gemma2-9b-it',
                    'llama3-8b-8192',
                    'llama-3.3-70b-versatile'
                ]
            },
            qwen: {
                label: 'Qwen',
                type: 'openai',
                url: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions',
                modelsUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/models',
                models: ['qwen-plus', 'qwen-turbo', 'qwen-max', 'qwen2.5-72b-instruct']
            },
            openai: {
                label: 'OpenAI',
                type: 'openai',
                url: 'https://api.openai.com/v1/chat/completions',
                modelsUrl: 'https://api.openai.com/v1/models',
                models: ['gpt-4o-mini', 'gpt-4.1-mini', 'gpt-3.5-turbo']
            },
            deepseek: {
                label: 'DeepSeek',
                type: 'openai',
                url: 'https://api.deepseek.com/chat/completions',
                modelsUrl: 'https://api.deepseek.com/models',
                models: ['deepseek-chat', 'deepseek-reasoner']
            },
            openrouter: {
                label: 'OpenRouter',
                type: 'openai',
                url: 'https://openrouter.ai/api/v1/chat/completions',
                modelsUrl: 'https://openrouter.ai/api/v1/models',
                models: ['openai/gpt-4o-mini', 'google/gemini-2.0-flash-001', 'meta-llama/llama-3.1-8b-instruct:free']
            }
        };

        var workingModelCache = {};

        function cleanAiReplyText(raw) {
            var text = String(raw || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
            if (/^<think>/i.test(text)) {
                var splitIdx = text.lastIndexOf('\n\n');
                text = splitIdx !== -1 ? text.slice(splitIdx + 2).trim() : '';
            }
            return text;
        }

        function getSavedAiConfig() {
            try {
                var saved = JSON.parse(localStorage.getItem('tefa_dashboard_settings') || '{}');
                var provider = saved.aiProvider && AI_PROVIDERS[saved.aiProvider] ? saved.aiProvider : 'gemini';
                var apiKey = typeof saved.apiKey === 'string' ? saved.apiKey.replace(/^["']|["']$/g, '').trim() : '';
                var preferQwenOnGroq = false;
                if (apiKey.indexOf('AIza') === 0) {
                    provider = 'gemini';
                } else if (apiKey.indexOf('gsk_') === 0) {
                    if (provider === 'qwen') preferQwenOnGroq = true;
                    provider = 'groq';
                } else if (apiKey.indexOf('sk-or-') === 0) {
                    provider = 'openrouter';
                }
                return {
                    provider: provider,
                    apiKey: apiKey,
                    preferQwenOnGroq: preferQwenOnGroq
                };
            } catch (e) {
                return { provider: 'gemini', apiKey: '', preferQwenOnGroq: false };
            }
        }

        function isAuthOrQuotaError(status, msg) {
            return status === 401 || status === 403 || status === 429 ||
                /invalid.*api.?key|incorrect.*api.?key|unauthorized|authentication|quota|billing|rate.?limit/i.test(msg || '');
        }

        function isModelUnavailableError(status, msg) {
            if (isAuthOrQuotaError(status, msg)) return false;
            return status === 404 ||
                /does not exist|not have access|model_not_found|decommissioned|not found|invalid_model|not supported|deprecated/i.test(msg || '');
        }

        function discoverChatModels(providerKey, spec, apiKey, preferQwen) {
            if (spec.type === 'gemini') {
                var listUrl = 'https://generativelanguage.googleapis.com/v1beta/models?key=' + encodeURIComponent(apiKey);
                return fetch(listUrl).then(function (res) {
                    if (!res.ok) return [];
                    return res.json();
                }).then(function (data) {
                    var items = (data && data.models) || [];
                    var found = [];
                    for (var i = 0; i < items.length; i++) {
                        var m = items[i];
                        var methods = m.supportedGenerationMethods || [];
                        if (methods.indexOf('generateContent') === -1) continue;
                        var id = String(m.name || '').replace(/^models\//, '');
                        if (!id || /embedding|aqa|imagen|tts|robotics/i.test(id)) continue;
                        found.push(id);
                    }
                    found.sort(function (a, b) {
                        var score = function (s) {
                            if (/2\.0-flash|2\.5-flash/.test(s)) return 0;
                            if (/flash/.test(s)) return 1;
                            return 2;
                        };
                        return score(a) - score(b);
                    });
                    return found;
                }).catch(function () { return []; });
            }

            if (!spec.modelsUrl) return Promise.resolve([]);
            return fetch(spec.modelsUrl, {
                method: 'GET',
                headers: { 'Authorization': 'Bearer ' + apiKey }
            }).then(function (res) {
                if (!res.ok) return [];
                return res.json();
            }).then(function (data) {
                var items = (data && data.data) || [];
                var found = [];
                for (var i = 0; i < items.length; i++) {
                    var id = items[i] && items[i].id;
                    if (!id) continue;
                    if (/whisper|tts|guard|embed|rerank|playai|orpheus|dall-e|sora|realtime|transcribe|audio|moderation|imagen|veo/i.test(id)) continue;
                    found.push(id);
                }
                if (preferQwen) {
                    found.sort(function (a, b) {
                        var aq = /qwen/i.test(a) ? 0 : 1;
                        var bq = /qwen/i.test(b) ? 0 : 1;
                        return aq - bq;
                    });
                } else if (providerKey === 'groq') {
                    var pref = spec.models || [];
                    found.sort(function (a, b) {
                        var ai = pref.indexOf(a);
                        var bi = pref.indexOf(b);
                        return (ai === -1 ? 999 : ai) - (bi === -1 ? 999 : bi);
                    });
                }
                return found;
            }).catch(function () { return []; });
        }

        function callSingleModel(spec, apiKey, modelId, systemPrompt, userText) {
            if (spec.type === 'gemini') {
                var geminiUrl = 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(modelId) + ':generateContent?key=' + encodeURIComponent(apiKey);
                return fetch(geminiUrl, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        systemInstruction: { parts: [{ text: systemPrompt }] },
                        contents: [{ role: 'user', parts: [{ text: userText }] }]
                    })
                }).then(function (res) {
                    return res.json().catch(function () { return {}; }).then(function (data) {
                        var errMsg = (data && data.error && data.error.message) || ('HTTP ' + res.status);
                        if (!res.ok) {
                            var err = new Error(errMsg);
                            err.status = res.status;
                            throw err;
                        }
                        var reply = data && data.candidates && data.candidates[0] && data.candidates[0].content &&
                            data.candidates[0].content.parts && data.candidates[0].content.parts[0] && data.candidates[0].content.parts[0].text;
                        var cleaned = cleanAiReplyText(reply);
                        if (!cleaned) throw new Error('Respon Gemini kosong');
                        return cleaned;
                    });
                });
            }

            return fetch(spec.url, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': 'Bearer ' + apiKey
                },
                body: JSON.stringify({
                    model: modelId,
                    messages: [
                        { role: 'system', content: systemPrompt },
                        { role: 'user', content: userText }
                    ],
                    temperature: 0.6,
                    max_tokens: 650
                })
            }).then(function (res) {
                return res.json().catch(function () { return {}; }).then(function (data) {
                    var errMsg = (data && data.error && data.error.message) || ('HTTP ' + res.status);
                    if (!res.ok) {
                        var err = new Error(errMsg);
                        err.status = res.status;
                        throw err;
                    }
                    var reply = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
                    var cleaned = cleanAiReplyText(reply);
                    if (!cleaned) throw new Error('Respon ' + spec.label + ' kosong');
                    return cleaned;
                });
            });
        }

        function requestAiProviderReply(userText) {
            var cfg = getSavedAiConfig();
            var spec = AI_PROVIDERS[cfg.provider] || AI_PROVIDERS.gemini;
            var t = readDashboardTelemetry();
            var systemPrompt =
                'Kamu adalah Asisten AI Greenhouse Hidroponik TeFa. Jawab ringkas, akurat, dan ramah dalam Bahasa Indonesia (maksimal 3 kalimat agar nyaman dibacakan suara). ' +
                'Data sensor saat ini: ' + t.sensorsSummary + '. Suhu air: ' + t.waterTemp + '. Suhu udara: ' + t.weatherTemp + ' (' + t.weatherDesc + ').';

            var cacheKey = cfg.provider + ':' + (cfg.preferQwenOnGroq ? 'q:' : '') + cfg.apiKey.slice(0, 14);
            var initialQueue = [];
            if (workingModelCache[cacheKey]) initialQueue.push(workingModelCache[cacheKey]);
            var defaults = spec.models.slice();
            if (cfg.preferQwenOnGroq) {
                defaults.sort(function (a, b) {
                    return (/qwen/i.test(a) ? 0 : 1) - (/qwen/i.test(b) ? 0 : 1);
                });
            }
            for (var i = 0; i < defaults.length; i++) {
                if (initialQueue.indexOf(defaults[i]) === -1) initialQueue.push(defaults[i]);
            }

            var tried = {};
            var discovered = false;

            function tryNext(queue) {
                if (!queue.length) {
                    return Promise.reject(new Error('Tidak ada model aktif yang tersedia untuk API key ini'));
                }
                var modelId = queue.shift();
                if (tried[modelId]) return tryNext(queue);
                tried[modelId] = true;

                return callSingleModel(spec, cfg.apiKey, modelId, systemPrompt, userText).then(function (reply) {
                    workingModelCache[cacheKey] = modelId;
                    return reply;
                }).catch(function (err) {
                    var msg = err && err.message ? err.message : '';
                    var status = err && err.status ? err.status : 0;
                    if (!isModelUnavailableError(status, msg)) {
                        throw err;
                    }
                    if (discovered) {
                        return queue.length ? tryNext(queue) : Promise.reject(err);
                    }
                    discovered = true;
                    return discoverChatModels(cfg.provider, spec, cfg.apiKey, cfg.preferQwenOnGroq).then(function (liveModels) {
                        if (!liveModels.length && !queue.length) throw err;
                        var merged = [];
                        for (var m = 0; m < liveModels.length; m++) {
                            if (!tried[liveModels[m]] && merged.indexOf(liveModels[m]) === -1) merged.push(liveModels[m]);
                        }
                        for (var q = 0; q < queue.length; q++) {
                            if (!tried[queue[q]] && merged.indexOf(queue[q]) === -1) merged.push(queue[q]);
                        }
                        if (!merged.length) throw err;
                        return tryNext(merged);
                    });
                });
            }

            return tryNext(initialQueue);
        }

        function sendMessage(customText, options) {
            if (!aiInput || !aiMessages) return;
            var opts = options || {};
            var text = (typeof customText === 'string' ? customText : aiInput.value).trim();
            if (!text) return;

            var userMsg = document.createElement('div');
            userMsg.className = 'ai-msg-user';
            userMsg.textContent = text;
            aiMessages.appendChild(userMsg);

            if (typeof customText !== 'string') {
                aiInput.value = '';
            }
            aiMessages.scrollTop = aiMessages.scrollHeight;

            var shouldSpeak = Boolean(opts.fromVoice || ttsEnabled);
            var cfg = getSavedAiConfig();
            if (!cfg.apiKey) {
                setTimeout(function () {
                    var replyText = generateAiReply(text);
                    if (voicePanel && voicePanel.classList.contains('open')) {
                        setOrbTranscript(replyText, true);
                    }
                    appendBotMessage(replyText, shouldSpeak);
                }, 350);
                return;
            }

            var spec = AI_PROVIDERS[cfg.provider] || AI_PROVIDERS.gemini;
            if (voicePanel && voicePanel.classList.contains('open')) {
                setOrbStatus('Menghubungkan ke ' + spec.label + '...', '');
            }

            var pendingBubble = document.createElement('div');
            pendingBubble.className = 'ai-msg-bot';
            pendingBubble.innerHTML = '<div class="ai-msg-bot-head"><div class="ai-badge-label">AI · ' + spec.label + '</div></div><div class="ai-msg-text">Sedang memproses...</div>';
            aiMessages.appendChild(pendingBubble);
            aiMessages.scrollTop = aiMessages.scrollHeight;

            requestAiProviderReply(text).then(function (replyText) {
                if (pendingBubble.parentNode) pendingBubble.parentNode.removeChild(pendingBubble);
                if (voicePanel && voicePanel.classList.contains('open')) {
                    setOrbTranscript(replyText, true);
                    if (!shouldSpeak) setOrbStatus('Ketuk Orb untuk Bicara', '');
                }
                appendBotMessage(replyText, shouldSpeak);
            }).catch(function (err) {
                if (pendingBubble.parentNode) pendingBubble.parentNode.removeChild(pendingBubble);
                var fallback = 'Gagal terhubung ke ' + spec.label + ' (' + (err && err.message ? err.message : 'Error') + '). ' + generateAiReply(text);
                if (voicePanel && voicePanel.classList.contains('open')) {
                    setOrbTranscript(fallback, true);
                    if (!shouldSpeak) setOrbStatus('Ketuk Orb untuk Bicara', '');
                }
                appendBotMessage(fallback, shouldSpeak);
            });
        }

        function stopListening() {
            isListening = false;
            updateMicButtonsUI(false);
            stopMicAnalyser();
            if (recognition) {
                try {
                    recognition.stop();
                } catch (err) {
                    // ignore already-stopped recognition errors
                }
            }
            if (!isSpeaking) {
                orbMode = 'idle';
                setOrbStatus('Ketuk Orb untuk Bicara', '');
            }
        }

        function startListening() {
            var SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
            if (!SpeechRec) {
                openVoiceOrb();
                setOrbStatus('Mikrofon Tidak Didukung', '');
                setOrbTranscript('Browser ini belum mendukung Speech-to-Text (gunakan Chrome atau Edge terbaru via HTTPS/localhost).', false);
                return;
            }

            if (isListening) {
                stopListening();
                return;
            }

            stopSpeaking();
            openVoiceOrb();

            recognition = new SpeechRec();
            recognition.lang = 'id-ID';
            recognition.interimResults = true;
            recognition.continuous = false;
            latestTranscript = '';

            recognition.onstart = function () {
                isListening = true;
                orbMode = 'listening';
                updateMicButtonsUI(true);
                setOrbStatus('Mendengarkan...', 'is-listening');
                setOrbTranscript('Silakan bicara sekarang...', false);
                startMicAnalyser();
            };

            recognition.onresult = function (event) {
                var interim = '';
                var finalStr = '';
                for (var i = event.resultIndex; i < event.results.length; i++) {
                    var transcriptPart = event.results[i][0].transcript;
                    if (event.results[i].isFinal) {
                        finalStr += transcriptPart;
                    } else {
                        interim += transcriptPart;
                    }
                }

                var combined = (finalStr || interim).trim();
                if (combined) {
                    latestTranscript = combined;
                    speechPulse = 1.0;
                    setOrbTranscript(combined, true);
                }

                if (finalStr && finalStr.trim()) {
                    var question = finalStr.trim();
                    latestTranscript = '';
                    isListening = false;
                    updateMicButtonsUI(false);
                    stopMicAnalyser();
                    setOrbStatus('Memproses jawaban...', '');
                    sendMessage(question, { fromVoice: true });
                }
            };

            recognition.onerror = function (event) {
                isListening = false;
                updateMicButtonsUI(false);
                stopMicAnalyser();
                if (!isSpeaking) orbMode = 'idle';
                if (event && event.error === 'not-allowed') {
                    setOrbStatus('Izin Mikrofon Ditolak', '');
                    setOrbTranscript('Izinkan akses mikrofon di browser agar dapat bertanya lewat suara.', false);
                } else if (event && event.error === 'no-speech') {
                    setOrbStatus('Ketuk Orb untuk Bicara', '');
                    setOrbTranscript('Tidak ada suara terdeteksi. Ketuk orb dan coba bicara lagi.', false);
                } else {
                    setOrbStatus('Ketuk Orb untuk Bicara', '');
                }
            };

            recognition.onend = function () {
                var pending = latestTranscript.trim();
                isListening = false;
                updateMicButtonsUI(false);
                stopMicAnalyser();
                if (pending) {
                    latestTranscript = '';
                    setOrbStatus('Memproses jawaban...', '');
                    sendMessage(pending, { fromVoice: true });
                } else if (!isSpeaking) {
                    orbMode = 'idle';
                    setOrbStatus('Ketuk Orb untuk Bicara', '');
                }
            };

            try {
                recognition.start();
            } catch (err) {
                isListening = false;
                updateMicButtonsUI(false);
                stopMicAnalyser();
                setOrbStatus('Ketuk Orb untuk Bicara', '');
            }
        }

        function openPopup() {
            // Tutup modal lain agar tidak saling menumpuk
            var setBackdrop = document.getElementById('settingModalBackdrop');
            var gearBtn = document.querySelector('.gear');
            if (setBackdrop && setBackdrop.classList.contains('open')) {
                setBackdrop.classList.remove('open');
                setBackdrop.classList.remove('closing');
                if (gearBtn) gearBtn.classList.remove('hidden');
            }
            var notifBackdrop = document.getElementById('notifModalBackdrop');
            var notifBtn = document.getElementById('notifBtn');
            if (notifBackdrop && notifBackdrop.classList.contains('open')) {
                notifBackdrop.classList.remove('open');
                notifBackdrop.classList.remove('closing');
                if (notifBtn) notifBtn.classList.remove('hidden');
            }
            var rect = aiBtn.getBoundingClientRect();
            var top = Math.max(12, rect.top);
            var right = Math.max(12, window.innerWidth - rect.right);
            if (window.innerWidth - right < 600) {
                right = Math.min(right, window.innerWidth - 610);
                if (right < 16) right = 16;
            }
            aiPopup.style.top = top + 'px';
            aiPopup.style.right = right + 'px';
            aiBtn.classList.add('hidden');
            aiPopup.classList.remove('closing');
            aiPopup.classList.add('open');
            setTimeout(function () {
                if (aiInput) aiInput.focus();
            }, 240);
        }

        function closePopup() {
            if (!aiPopup.classList.contains('open') || aiPopup.classList.contains('closing')) return;
            stopListening();
            stopSpeaking();
            aiPopup.classList.add('closing');
            setTimeout(function () {
                aiPopup.classList.remove('open');
                aiPopup.classList.remove('closing');
                if (!voicePanel || !voicePanel.classList.contains('open')) {
                    aiBtn.classList.remove('hidden');
                }
            }, 220);
        }

        updateTtsToggleUI();

        aiBtn.addEventListener('click', function (e) {
            e.stopPropagation();
            if (voicePanel && voicePanel.classList.contains('open')) {
                closeVoiceOrb(false);
            } else if (aiPopup.classList.contains('open') && !aiPopup.classList.contains('closing')) {
                closePopup();
            } else {
                openPopup();
            }
        });

        if (aiClose) {
            aiClose.addEventListener('click', function (e) {
                e.stopPropagation();
                closePopup();
            });
        }

        aiPopup.addEventListener('click', function (e) {
            e.stopPropagation();
        });

        if (voicePanel) {
            voicePanel.addEventListener('click', function (e) {
                e.stopPropagation();
            });
        }

        attachPanelDrag(orbTrigger, true);
        attachPanelDrag(orbTopbar, false);

        if (orbResizeHandle && voicePanel) {
            orbResizeHandle.addEventListener('click', function (e) {
                e.stopPropagation();
            });
            orbResizeHandle.addEventListener('pointerdown', function (e) {
                e.preventDefault();
                e.stopPropagation();
                var startX = e.clientX;
                var startY = e.clientY;
                var startSize = orbCanvas ? orbCanvas.getBoundingClientRect().width : currentOrbSize;
                voicePanel.classList.add('is-resizing');

                function onResizeMove(ev) {
                    var delta = ((ev.clientX - startX) + (ev.clientY - startY)) * 0.85;
                    setOrbSize(startSize + delta);
                }

                function onResizeUp() {
                    window.removeEventListener('pointermove', onResizeMove);
                    window.removeEventListener('pointerup', onResizeUp);
                    window.removeEventListener('pointercancel', onResizeUp);
                    voicePanel.classList.remove('is-resizing');
                }

                window.addEventListener('pointermove', onResizeMove);
                window.addEventListener('pointerup', onResizeUp);
                window.addEventListener('pointercancel', onResizeUp);
            });
        }

        if (orbSizeDownBtn) {
            orbSizeDownBtn.addEventListener('click', function () {
                setOrbSize(currentOrbSize - 30);
            });
        }

        if (orbSizeUpBtn) {
            orbSizeUpBtn.addEventListener('click', function () {
                setOrbSize(currentOrbSize + 30);
            });
        }

        window.addEventListener('resize', function () {
            if (voicePanel && voicePanel.classList.contains('open')) {
                setOrbSize(currentOrbSize);
            }
        });

        document.addEventListener('click', function (e) {
            if (aiPopup.classList.contains('open') && !aiPopup.contains(e.target) && !aiBtn.contains(e.target) && (!voicePanel || !voicePanel.contains(e.target))) {
                closePopup();
            }
        });

        document.addEventListener('keydown', function (e) {
            if (e.key === 'Escape') {
                if (voicePanel && voicePanel.classList.contains('open')) {
                    closeVoiceOrb(false);
                } else if (aiPopup.classList.contains('open')) {
                    closePopup();
                }
            }
        });

        if (aiClear && aiMessages) {
            aiClear.addEventListener('click', function () {
                stopSpeaking();
                stopListening();
                aiMessages.innerHTML = '';
                setOrbTranscript(DEFAULT_ORB_HINT, false);
            });
        }

        if (aiBtnTtsToggle) {
            aiBtnTtsToggle.addEventListener('click', function () {
                ttsEnabled = !ttsEnabled;
                if (!ttsEnabled) stopSpeaking();
                updateTtsToggleUI();
            });
        }

        if (aiBtnVoiceOrb) {
            aiBtnVoiceOrb.addEventListener('click', function () {
                if (voicePanel && voicePanel.classList.contains('open')) {
                    closeVoiceOrb(false);
                } else {
                    openVoiceOrb();
                }
            });
        }

        if (orbBackBtn) {
            orbBackBtn.addEventListener('click', function () {
                closeVoiceOrb(true);
            });
        }

        if (orbCloseBtn) {
            orbCloseBtn.addEventListener('click', function () {
                closeVoiceOrb(false);
            });
        }

        if (orbMicBtn) {
            orbMicBtn.addEventListener('click', startListening);
        }

        if (orbTrigger) {
            orbTrigger.addEventListener('click', function (e) {
                if (orbResizeHandle && (e.target === orbResizeHandle || orbResizeHandle.contains(e.target))) return;
                if (suppressOrbClick) {
                    suppressOrbClick = false;
                    return;
                }
                startListening();
            });
            orbTrigger.addEventListener('wheel', function (e) {
                e.preventDefault();
                setOrbSize(currentOrbSize + (e.deltaY < 0 ? 22 : -22));
            }, { passive: false });
            orbTrigger.addEventListener('keydown', function (e) {
                if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    startListening();
                }
            });
        }

        if (aiBtnMic) {
            aiBtnMic.addEventListener('click', startListening);
        }

        if (aiSend) {
            aiSend.addEventListener('click', function () {
                sendMessage();
            });
        }

        if (aiInput) {
            aiInput.addEventListener('keydown', function (e) {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    sendMessage();
                }
            });
        }
    }


    // ============================================================
    // LAZY LOADING & PERFORMANCE OPTIMIZATION
    // ============================================================
    function initLazyLoading() {
        var lazyImages = document.querySelectorAll('img[loading="lazy"]');
        lazyImages.forEach(function (img) {
            if (img.complete) {
                img.classList.add('loaded');
            } else {
                img.addEventListener('load', function () {
                    img.classList.add('loaded');
                });
                img.addEventListener('error', function () {
                    img.classList.add('error');
                });
            }
        });
    }

    // ============================================================
    // SHARED PAGINATION BUTTON BUILDER (Responsive pages + ellipsis)
    // ============================================================
    function getPaginationMaxVisible() {
        return window.innerWidth <= 380 ? 1 : (window.innerWidth <= 600 ? 3 : 5);
    }

    function renderTablePaginationButtons(btnsContainer, currentPage, totalPages, onPageSelect) {
        if (!btnsContainer) return;
        btnsContainer._paginationState = {
            currentPage: currentPage,
            totalPages: totalPages,
            onPageSelect: onPageSelect
        };
        btnsContainer.innerHTML = '';

        function createPageBtn(page, extraClass) {
            var btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'table-pagination-btn' + (page === currentPage ? ' active' : '') + (extraClass || '');
            btn.textContent = page;
            btn.addEventListener('click', function () {
                onPageSelect(page);
            });
            return btn;
        }

        function createEllipsis() {
            var ell = document.createElement('span');
            ell.className = 'table-pagination-ellipsis';
            ell.textContent = '...';
            return ell;
        }

        var prevBtn = document.createElement('button');
        prevBtn.type = 'button';
        prevBtn.className = 'table-pagination-btn';
        prevBtn.innerHTML = '&lsaquo;';
        prevBtn.title = 'Halaman Sebelumnya';
        prevBtn.disabled = currentPage <= 1;
        prevBtn.addEventListener('click', function () {
            if (currentPage > 1) onPageSelect(currentPage - 1);
        });
        btnsContainer.appendChild(prevBtn);

        var maxVisible = getPaginationMaxVisible();
        var half = Math.floor(maxVisible / 2);
        var startPage = Math.max(1, currentPage - half);
        var endPage = Math.min(totalPages, startPage + maxVisible - 1);
        if (endPage - startPage < maxVisible - 1) {
            startPage = Math.max(1, endPage - maxVisible + 1);
        }

        if (startPage > 1) {
            btnsContainer.appendChild(createPageBtn(1));
            if (startPage > 2) btnsContainer.appendChild(createEllipsis());
        }

        for (var p = startPage; p <= endPage; p++) {
            var isFar = Math.abs(p - currentPage) > 1 && p !== 1 && p !== totalPages;
            btnsContainer.appendChild(createPageBtn(p, isFar ? ' page-btn-far' : ''));
        }

        if (endPage < totalPages) {
            if (endPage < totalPages - 1) btnsContainer.appendChild(createEllipsis());
            btnsContainer.appendChild(createPageBtn(totalPages));
        }

        var nextBtn = document.createElement('button');
        nextBtn.type = 'button';
        nextBtn.className = 'table-pagination-btn';
        nextBtn.innerHTML = '&rsaquo;';
        nextBtn.title = 'Halaman Berikutnya';
        nextBtn.disabled = currentPage >= totalPages || totalPages === 0;
        nextBtn.addEventListener('click', function () {
            if (currentPage < totalPages) onPageSelect(currentPage + 1);
        });
        btnsContainer.appendChild(nextBtn);

        if (!window._tefaPaginationResizeBound) {
            window._tefaPaginationResizeBound = true;
            window._tefaPaginationMaxVisible = maxVisible;
            window.addEventListener('resize', function () {
                var nextMax = getPaginationMaxVisible();
                if (nextMax === window._tefaPaginationMaxVisible) return;
                window._tefaPaginationMaxVisible = nextMax;
                ['sensorPaginationBtns', 'awsPaginationBtns'].forEach(function (id) {
                    var el = document.getElementById(id);
                    if (el && el._paginationState && el.childNodes.length > 0) {
                        var st = el._paginationState;
                        renderTablePaginationButtons(el, st.currentPage, st.totalPages, st.onPageSelect);
                    }
                });
            });
        }
    }

    // ============================================================
    // SENSOR DATA TABLE PAGINATION & DATA ENGINE
    // ============================================================
    var sensorHistoryData = [];

    function initSensorTablePagination() {
        var tableBody = document.querySelector('#hist tbody');
        var startEl = document.getElementById('sensorPageStart');
        var endEl = document.getElementById('sensorPageEnd');
        var totalEl = document.getElementById('sensorTotalRows');
        var perPageSelect = document.getElementById('sensorRowsPerPage');
        var btnsContainer = document.getElementById('sensorPaginationBtns');
        var csvBtn = document.getElementById('csv');

        var currentPage = 1;
        var rowsPerPage = parseInt(perPageSelect ? perPageSelect.value : 5, 10) || 5;

        function render() {
            if (!tableBody) return;
            var total = sensorHistoryData.length;
            if (totalEl) totalEl.textContent = total;

            if (total === 0) {
                tableBody.innerHTML = '<tr><td colspan="7" class="empty-table-cell"><div style="display:flex;align-items:center;justify-content:center;gap:8px;color:var(--red)"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="4.93" y1="4.93" x2="19.07" y2="19.07"/></svg>Tidak ada data sensor terhubung (Status: Terputus / N/A)</div></td></tr>';
                if (startEl) startEl.textContent = '0';
                if (endEl) endEl.textContent = '0';
                if (btnsContainer) btnsContainer.innerHTML = '';
                return;
            }

            var totalPages = Math.ceil(total / rowsPerPage);
            if (currentPage > totalPages) currentPage = totalPages;
            if (currentPage < 1) currentPage = 1;

            var startIndex = (currentPage - 1) * rowsPerPage;
            var endIndex = Math.min(startIndex + rowsPerPage, total);

            if (startEl) startEl.textContent = total > 0 ? (startIndex + 1) : 0;
            if (endEl) endEl.textContent = endIndex;

            // Render sliced rows (XSS-safe)
            var slice = sensorHistoryData.slice(startIndex, endIndex);
            var html = '';
            slice.forEach(function (r) {
                var isWarn = String(r.status || '').toLowerCase() === 'warning';
                html += '<tr>' +
                    '<td>' + escapeHtmlCell(r.time) + '</td>' +
                    '<td>' + escapeHtmlCell(r.ph) + '</td>' +
                    '<td>' + escapeHtmlCell(r.ppm) + '</td>' +
                    '<td>' + escapeHtmlCell(r.temp) + '</td>' +
                    '<td>' + escapeHtmlCell(r.light) + '</td>' +
                    '<td>' + escapeHtmlCell(r.hum) + '</td>' +
                    '<td class="st' + (isWarn ? ' warn' : '') + '">' + escapeHtmlCell(r.status) + '</td>' +
                    '</tr>';
            });
            tableBody.innerHTML = html;

            // Render pagination buttons
            renderButtons(totalPages);
        }

        function renderButtons(totalPages) {
            renderTablePaginationButtons(btnsContainer, currentPage, totalPages, function (page) {
                currentPage = page;
                render();
            });
        }

        if (perPageSelect) {
            perPageSelect.addEventListener('change', function () {
                rowsPerPage = parseInt(this.value, 10) || 5;
                currentPage = 1;
                render();
            });
        }

        // CSV Export: Exports ALL records across all pages
        if (csvBtn) {
            // Clone and replace to remove any old listeners
            var newCsvBtn = csvBtn.cloneNode(true);
            csvBtn.parentNode.replaceChild(newCsvBtn, csvBtn);
            newCsvBtn.addEventListener('click', function () {
                if (sensorHistoryData.length === 0) {
                    alert('Tidak ada data sensor untuk diekspor!');
                    return;
                }
                var headers = ['Time', 'pH', 'EC', 'water temp (C)', 'LIGHT (lx)', 'humidity', 'Status'];
                var csvContent = [headers.join(',')];
                sensorHistoryData.forEach(function (row) {
                    var line = [
                        csvEscape(row.time),
                        csvEscape(row.ph),
                        csvEscape(row.ppm),
                        csvEscape(row.temp),
                        csvEscape(row.light),
                        csvEscape(row.hum),
                        csvEscape(row.status)
                    ].join(',');
                    csvContent.push(line);
                });
                var filename = 'data_sensor_tefa_' + new Date().toISOString().slice(0, 10) + '.csv';
                var csvString = csvContent.join('\r\n');
                if (window.AndroidBridge && typeof window.AndroidBridge.downloadCsv === 'function') {
                    window.AndroidBridge.downloadCsv(filename, csvString);
                    return;
                }
                var blob = new Blob([csvString], { type: 'text/csv;charset=utf-8;' });
                var url = URL.createObjectURL(blob);
                var a = document.createElement('a');
                a.href = url;
                a.download = filename;
                document.body.appendChild(a);
                a.click();
                document.body.removeChild(a);
                URL.revokeObjectURL(url);
            });
        }

        window.addSensorHistoryRow = function (row) {
            sensorHistoryData.unshift(row);
            if (sensorHistoryData.length > 200) sensorHistoryData.pop();
            render();
        };

        window.setSensorHistoryData = function (rows) {
            sensorHistoryData = Array.isArray(rows) ? rows.slice(0, 200) : [];
            currentPage = 1;
            render();
        };

        render();
    }

    // ============================================================
    // HISTORY AWS TABLE PAGINATION & TABS DATA ENGINE
    // ============================================================
    var awsHistoryData = {
        daily: [],
        weekly: [],
        monthly: []
    };

    function initAwsTablePagination() {
        var awsContainer = document.querySelector('.card.awsc.span2.aws');
        if (!awsContainer) return;
        var tableBody = awsContainer.querySelector('table tbody');
        var startEl = document.getElementById('awsPageStart');
        var endEl = document.getElementById('awsPageEnd');
        var totalEl = document.getElementById('awsTotalRows');
        var perPageSelect = document.getElementById('awsRowsPerPage');
        var btnsContainer = document.getElementById('awsPaginationBtns');
        var tabsContainer = document.getElementById('awsTabs');

        var currentTab = 'daily';
        var currentPage = 1;
        var rowsPerPage = parseInt(perPageSelect ? perPageSelect.value : 4, 10) || 4;

        function render() {
            if (!tableBody) return;
            var dataList = awsHistoryData[currentTab] || [];
            var total = dataList.length;
            if (totalEl) totalEl.textContent = total;

            if (total === 0) {
                tableBody.innerHTML = '<tr><td colspan="4" class="empty-table-cell"><div style="display:flex;align-items:center;justify-content:center;gap:8px;color:var(--red)"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="4.93" y1="4.93" x2="19.07" y2="19.07"/></svg>Tidak ada data riwayat AWS</div></td></tr>';
                if (startEl) startEl.textContent = '0';
                if (endEl) endEl.textContent = '0';
                if (btnsContainer) btnsContainer.innerHTML = '';
                return;
            }

            var totalPages = Math.ceil(total / rowsPerPage);
            if (currentPage > totalPages) currentPage = totalPages;
            if (currentPage < 1) currentPage = 1;

            var startIndex = (currentPage - 1) * rowsPerPage;
            var endIndex = Math.min(startIndex + rowsPerPage, total);

            if (startEl) startEl.textContent = startIndex + 1;
            if (endEl) endEl.textContent = endIndex;

            // Render sliced rows (XSS-safe)
            var slice = dataList.slice(startIndex, endIndex);
            var html = '';
            slice.forEach(function (r) {
                html += '<tr>' +
                    '<td>' + escapeHtmlCell(r.time) + '</td>' +
                    '<td>' + escapeHtmlCell(r.temp) + '</td>' +
                    '<td>' + escapeHtmlCell(r.hum) + '</td>' +
                    '<td>' + escapeHtmlCell(r.solar) + '</td>' +
                    '</tr>';
            });
            tableBody.innerHTML = html;

            renderButtons(totalPages);
        }

        function renderButtons(totalPages) {
            renderTablePaginationButtons(btnsContainer, currentPage, totalPages, function (page) {
                currentPage = page;
                render();
            });
        }

        if (tabsContainer) {
            var tabBtns = tabsContainer.querySelectorAll('button');
            tabBtns.forEach(function (btn) {
                btn.addEventListener('click', function () {
                    tabBtns.forEach(function (b) { b.classList.remove('on'); });
                    this.classList.add('on');
                    var tabName = this.textContent.trim().toLowerCase();
                    if (tabName.indexOf('daily') !== -1) currentTab = 'daily';
                    else if (tabName.indexOf('weekly') !== -1) currentTab = 'weekly';
                    else if (tabName.indexOf('monthly') !== -1) currentTab = 'monthly';
                    currentPage = 1;
                    render();
                });
            });
        }

        if (perPageSelect) {
            perPageSelect.addEventListener('change', function () {
                rowsPerPage = parseInt(this.value, 10) || 4;
                currentPage = 1;
                render();
            });
        }

        window.addAwsHistoryRow = function (row, tab) {
            var targetTab = tab || 'daily';
            if (!awsHistoryData[targetTab]) awsHistoryData[targetTab] = [];
            awsHistoryData[targetTab].unshift(row);
            if (awsHistoryData[targetTab].length > 200) awsHistoryData[targetTab].pop();
            if (currentTab === targetTab) render();
        };

        window.setAwsHistoryData = function (tab, rows) {
            var targetTab = tab || 'daily';
            awsHistoryData[targetTab] = Array.isArray(rows) ? rows : [];
            if (currentTab === targetTab) render();
        };

        render();
    }


    // Notification Modal Logic (Clean Minimalist Feed)
    function initNotificationModal() {
        var notifBtn = document.getElementById('notifBtn');
        var backdrop = document.getElementById('notifModalBackdrop');
        var closeBtn = document.getElementById('notifBtnClose');
        var clearAllBtn = document.getElementById('notifBtnClearAll');
        var viewAllBtn = document.getElementById('notifBtnViewAll');
        var toolbar = document.getElementById('notifToolbar');
        var tabBtns = document.querySelectorAll('#notifTabs .notif-tab');
        var listContainer = document.getElementById('notifList');

        if (!notifBtn || !backdrop) return;

        var isRunningInApk = !!(window.AndroidBridge);
        var webAudioCtx = null;

        function playNotificationChime() {
            try {
                var AudioContextClass = window.AudioContext || window.webkitAudioContext;
                if (!AudioContextClass) return;
                if (!webAudioCtx) webAudioCtx = new AudioContextClass();
                if (webAudioCtx.state === 'suspended') {
                    webAudioCtx.resume();
                }
                var now = webAudioCtx.currentTime;
                var osc1 = webAudioCtx.createOscillator();
                var gain1 = webAudioCtx.createGain();
                osc1.type = 'sine';
                osc1.frequency.setValueAtTime(587.33, now);
                gain1.gain.setValueAtTime(0.10, now);
                gain1.gain.exponentialRampToValueAtTime(0.001, now + 0.16);
                osc1.connect(gain1);
                gain1.connect(webAudioCtx.destination);
                osc1.start(now);
                osc1.stop(now + 0.16);

                var osc2 = webAudioCtx.createOscillator();
                var gain2 = webAudioCtx.createGain();
                osc2.type = 'sine';
                osc2.frequency.setValueAtTime(880, now + 0.12);
                gain2.gain.setValueAtTime(0.11, now + 0.12);
                gain2.gain.exponentialRampToValueAtTime(0.001, now + 0.36);
                osc2.connect(gain2);
                gain2.connect(webAudioCtx.destination);
                osc2.start(now + 0.12);
                osc2.stop(now + 0.36);
            } catch (err) { }
        }

        function getSensorIconSvg(item) {
            var ctx = ((item.tag || '') + ' ' + (item.title || '') + ' ' + (item.desc || '')).toLowerCase();
            if (ctx.indexOf('ph') !== -1) {
                return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5C12 3.5 6.5 9.6 6.5 14a5.5 5.5 0 0 0 11 0c0-4.4-5.5-10.5-5.5-10.5Z"></path></svg>';
            }
            if (ctx.indexOf('ec') !== -1 || ctx.indexOf('nutrisi') !== -1) {
                return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12h3.5l2.2-6 3.6 12 2.2-6H21"></path></svg>';
            }
            if (ctx.indexOf('suhu') !== -1 || ctx.indexOf('temp') !== -1) {
                return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 14.5V5a2 2 0 1 0-4 0v9.5a3.5 3.5 0 1 0 4 0Z"></path></svg>';
            }
            if (ctx.indexOf('kelembap') !== -1 || ctx.indexOf('rh') !== -1) {
                return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 16a4 4 0 0 1-.8-7.9A5.5 5.5 0 0 1 17 9.5a3.5 3.5 0 0 1 .5 6.95H7Z"></path></svg>';
            }
            if (item.type === 'warning') {
                return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 8a6 6 0 1 0-12 0c0 6-2.5 8-2.5 8h17S18 14 18 8Z"></path><path d="M10.3 20a2 2 0 0 0 3.4 0"></path></svg>';
            }
            return '<svg viewBox="0 0 24 24" aria-hidden="true"><polyline points="20 6 9 17 4 12"></polyline></svg>';
        }

        function formatRelativeTime(ts, fallbackTime) {
            if (typeof ts !== 'number' || isNaN(ts) || ts <= 0) return fallbackTime || 'Baru saja';
            var diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
            if (diffSec < 45) return 'Baru saja';
            var diffMin = Math.floor(diffSec / 60);
            if (diffMin < 60) return diffMin + ' mnt lalu';
            var diffHr = Math.floor(diffMin / 60);
            if (diffHr < 24) return diffHr + ' jam lalu';
            var diffDay = Math.floor(diffHr / 24);
            if (diffDay < 30) return diffDay + ' hari lalu';
            return fallbackTime || (diffDay + ' hari lalu');
        }

        function formatNotificationMessageHtml(item) {
            var isWarn = item.type === 'warning';
            var cleanTag = String(item.tag || (isWarn ? 'Parameter Sensor' : 'Semua Sensor'))
                .replace(/^PERINGATAN\s*/i, '')
                .trim();
            if (!cleanTag) cleanTag = isWarn ? 'Parameter Sensor' : 'Semua Sensor';

            if (isWarn) {
                var detailSnippet = item.desc ? String(item.desc).split(' · ')[0] : (item.value || 'Batas aman terlewati');
                return '<strong class="notif-strong">Sensor ' + escapeHtmlCell(cleanTag) + '</strong> melewati ambang aman: <strong class="notif-strong">' + escapeHtmlCell(detailSnippet) + '</strong>';
            }
            var normalTarget = item.value ? String(item.value).split(' · ').slice(0, 2).join(', ') : 'Kondisi Optimal';
            return '<strong class="notif-strong">' + escapeHtmlCell(cleanTag) + '</strong> stabil pada <strong class="notif-strong">' + escapeHtmlCell(normalTarget) + '</strong>';
        }

        function showWebNotificationToast(item) {
            if (!item || isRunningInApk) return;
            var container = document.getElementById('webNotifToastContainer');
            if (!container) {
                container = document.createElement('div');
                container.id = 'webNotifToastContainer';
                container.className = 'web-notif-toast-container';
                document.body.appendChild(container);
            }

            var isWarn = item.type === 'warning';
            var toast = document.createElement('div');
            toast.className = 'web-notif-toast' + (isWarn ? ' is-warning' : ' is-normal');
            toast.setAttribute('role', 'alert');

            toast.innerHTML =
                '<div class="notif-avatar-wrap">' +
                    '<div class="notif-avatar">' + getSensorIconSvg(item) + '</div>' +
                    '<span class="notif-status-dot" aria-hidden="true"></span>' +
                '</div>' +
                '<div class="notif-content">' +
                    '<p class="notif-message">' + formatNotificationMessageHtml(item) + '</p>' +
                    '<div class="notif-meta-row">' +
                        '<span>' + escapeHtmlCell(isWarn ? 'Peringatan' : 'Telemetri') + '</span>' +
                        '<span class="notif-meta-dot" aria-hidden="true">·</span>' +
                        '<span>' + escapeHtmlCell(formatRelativeTime(item.ts, item.time)) + '</span>' +
                    '</div>' +
                '</div>' +
                '<button type="button" class="web-notif-toast-close" aria-label="Tutup Notifikasi">' +
                    '<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="3" y1="3" x2="11" y2="11"/><line x1="11" y1="3" x2="3" y2="11"/></svg>' +
                '</button>';

            function dismissToast() {
                if (toast.classList.contains('is-hiding')) return;
                toast.classList.add('is-hiding');
                setTimeout(function () {
                    if (toast.parentNode) toast.parentNode.removeChild(toast);
                }, 220);
            }

            var tClose = toast.querySelector('.web-notif-toast-close');
            if (tClose) {
                tClose.addEventListener('click', function (e) {
                    e.stopPropagation();
                    dismissToast();
                });
            }

            toast.addEventListener('click', function () {
                dismissToast();
                openModal();
            });

            container.appendChild(toast);
            setTimeout(dismissToast, 5500);
        }

        var NOTIF_DELETED_IDS_KEY = 'tefa_notif_deleted_ids';
        var NOTIF_CLEARED_AT_KEY = 'tefa_notif_cleared_at';
        var NOTIF_READ_AT_KEY = 'tefa_notif_read_at';
        var NOTIF_DEDUP_WINDOW_MS = 10 * 60 * 1000; // Gabungkan peringatan identik dalam 10 menit
        var MAX_NOTIFICATIONS = 30;

        var currentFilter = 'all';
        var isExpandedAll = false;
        var COMPACT_LIMIT = 4;
        var notifications = [];
        var unreadCount = 0;

        function getNotifReadAt() {
            try {
                var raw = localStorage.getItem(NOTIF_READ_AT_KEY);
                var parsed = raw ? parseInt(raw, 10) : 0;
                return isNaN(parsed) ? 0 : parsed;
            } catch (e) {
                return 0;
            }
        }

        function setNotifReadAt(ts) {
            try {
                localStorage.setItem(NOTIF_READ_AT_KEY, String(ts || Date.now()));
            } catch (e) { }
        }

        function getLatestNotifTs(list) {
            var maxTs = 0;
            if (Array.isArray(list)) {
                for (var i = 0; i < list.length; i++) {
                    var t = list[i] && typeof list[i].ts === 'number' ? list[i].ts : 0;
                    if (t > maxTs) maxTs = t;
                }
            }
            return maxTs;
        }

        function computeUnreadCount(list) {
            var readAt = getNotifReadAt();
            var cutoff = readAt > 0 ? readAt : (Date.now() - 60 * 60 * 1000);
            var count = 0;
            for (var i = 0; i < list.length; i++) {
                var n = list[i];
                if (n && n.type === 'warning' && typeof n.ts === 'number' && n.ts > cutoff) {
                    count++;
                }
            }
            return count;
        }

        function getNotifClearedAt() {
            try {
                var raw = localStorage.getItem(NOTIF_CLEARED_AT_KEY);
                var parsed = raw ? parseInt(raw, 10) : 0;
                return isNaN(parsed) ? 0 : parsed;
            } catch (e) {
                return 0;
            }
        }

        function setNotifClearedAt(ts) {
            try {
                localStorage.setItem(NOTIF_CLEARED_AT_KEY, String(ts || Date.now()));
            } catch (e) { }
        }

        function getDeletedNotifList() {
            try {
                var raw = localStorage.getItem(NOTIF_DELETED_IDS_KEY);
                var arr = raw ? JSON.parse(raw) : [];
                return Array.isArray(arr) ? arr : [];
            } catch (e) {
                return [];
            }
        }

        function getDeletedNotifSet() {
            var list = getDeletedNotifList();
            var set = Object.create(null);
            for (var i = 0; i < list.length; i++) {
                set[list[i]] = true;
            }
            return set;
        }

        function markNotifIdDeleted(notifId) {
            if (!notifId) return;
            try {
                var list = getDeletedNotifList();
                if (list.indexOf(notifId) === -1) {
                    list.push(notifId);
                    if (list.length > 250) list = list.slice(-250);
                    localStorage.setItem(NOTIF_DELETED_IDS_KEY, JSON.stringify(list));
                }
            } catch (e) { }
        }

        function ensureNotifItemIdentity(item, idx) {
            if (!item || typeof item !== 'object') return item;
            if (typeof item.ts !== 'number' || isNaN(item.ts) || item.ts <= 0) {
                item.ts = Date.now();
            }
            if (!item.id) {
                item.id = item.ts + '|' + (item.type || 'normal') + '|' + (item.value || item.time || idx || '');
            }
            return item;
        }

        function updateControlsState() {
            if (clearAllBtn) {
                clearAllBtn.disabled = notifications.length === 0;
            }
            if (toolbar) {
                toolbar.hidden = !isExpandedAll;
            }
            if (viewAllBtn) {
                if (isExpandedAll) {
                    viewAllBtn.textContent = 'Tampilkan Ringkas';
                } else {
                    viewAllBtn.textContent = notifications.length > COMPACT_LIMIT
                        ? ('Lihat Semua Notifikasi (' + notifications.length + ')')
                        : 'Lihat Semua Notifikasi';
                }
            }
        }

        var badgeEl = notifBtn.querySelector('.notif-badge');
        if (!badgeEl) {
            badgeEl = document.createElement('span');
            badgeEl.className = 'notif-badge';
            badgeEl.hidden = true;
            notifBtn.appendChild(badgeEl);
        }

        function updateBadge() {
            if (!badgeEl) return;
            if (unreadCount > 0) {
                badgeEl.textContent = unreadCount > 99 ? '99+' : String(unreadCount);
                badgeEl.hidden = false;
            } else {
                badgeEl.hidden = true;
            }
        }

        function openModal() {
            var markTs = Math.max(Date.now(), getLatestNotifTs(notifications));
            setNotifReadAt(markTs);
            unreadCount = 0;
            updateBadge();
            var setBackdrop = document.getElementById('settingModalBackdrop');
            var gearBtn = document.querySelector('.gear');
            if (setBackdrop && setBackdrop.classList.contains('open')) {
                setBackdrop.classList.remove('open');
                setBackdrop.classList.remove('closing');
                if (gearBtn) gearBtn.classList.remove('hidden');
            }
            var aiPopup = document.getElementById('aiChatPopup');
            var aiBtn = document.getElementById('aiAssistantBtn');
            if (aiPopup && aiPopup.classList.contains('open')) {
                aiPopup.classList.remove('open');
                aiPopup.classList.remove('closing');
                if (aiBtn) aiBtn.classList.remove('hidden');
            }
            renderList();
            var rect = notifBtn.getBoundingClientRect();
            var top = Math.max(12, rect.top);
            var right = Math.max(12, window.innerWidth - rect.right);
            if (window.innerWidth - right < 440) {
                right = Math.max(16, window.innerWidth - 448);
            }
            var modalEl = document.getElementById('notifModal');
            if (modalEl) {
                modalEl.style.top = top + 'px';
                modalEl.style.right = right + 'px';
            }
            notifBtn.classList.add('hidden');
            backdrop.classList.remove('closing');
            backdrop.classList.add('open');
            if (closeBtn) closeBtn.focus();
        }

        function closeModal() {
            if (!backdrop.classList.contains('open')) return;
            backdrop.classList.add('closing');
            setTimeout(function () {
                backdrop.classList.remove('open');
                backdrop.classList.remove('closing');
                notifBtn.classList.remove('hidden');
                notifBtn.focus();
            }, 200);
        }

        notifBtn.addEventListener('click', function (e) {
            e.stopPropagation();
            openModal();
        });

        notifBtn.addEventListener('keydown', function (e) {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                openModal();
            }
        });

        if (closeBtn) {
            closeBtn.addEventListener('click', function (e) {
                e.stopPropagation();
                closeModal();
            });
        }

        if (viewAllBtn) {
            viewAllBtn.addEventListener('click', function (e) {
                e.stopPropagation();
                isExpandedAll = !isExpandedAll;
                if (!isExpandedAll) {
                    currentFilter = 'all';
                    tabBtns.forEach(function (b) {
                        var isAll = b.getAttribute('data-filter') === 'all';
                        b.classList.toggle('active', isAll);
                        b.setAttribute('aria-selected', isAll ? 'true' : 'false');
                    });
                }
                renderList();
            });
        }

        if (clearAllBtn) {
            clearAllBtn.addEventListener('click', function (e) {
                e.stopPropagation();
                if (notifications.length === 0) return;
                var clearTs = Math.max(Date.now(), getLatestNotifTs(notifications));
                setNotifClearedAt(clearTs);
                setNotifReadAt(clearTs);
                try {
                    localStorage.removeItem(NOTIF_DELETED_IDS_KEY);
                } catch (err) { }
                notifications = [];
                unreadCount = 0;
                updateBadge();
                renderList();
                if (window.AndroidBridge && typeof window.AndroidBridge.clearSystemNotifications === 'function') {
                    try {
                        window.AndroidBridge.clearSystemNotifications();
                    } catch (err) { }
                }
            });
        }

        backdrop.addEventListener('click', function (e) {
            if (e.target === backdrop) {
                closeModal();
            }
        });

        document.addEventListener('keydown', function (e) {
            if (e.key === 'Escape' && backdrop.classList.contains('open')) {
                closeModal();
            }
        });

        tabBtns.forEach(function (btn) {
            btn.addEventListener('click', function () {
                tabBtns.forEach(function (b) {
                    b.classList.remove('active');
                    b.setAttribute('aria-selected', 'false');
                });
                btn.classList.add('active');
                btn.setAttribute('aria-selected', 'true');
                currentFilter = btn.getAttribute('data-filter') || 'all';
                renderList();
            });
        });

        if (listContainer) {
            listContainer.addEventListener('click', function (e) {
                var delBtn = e.target && e.target.closest ? e.target.closest('.notif-card-delete') : null;
                if (!delBtn) return;
                e.stopPropagation();
                var encodedId = delBtn.getAttribute('data-notif-id') || '';
                var targetId = '';
                try {
                    targetId = decodeURIComponent(encodedId);
                } catch (err) {
                    targetId = encodedId;
                }
                if (!targetId) return;

                markNotifIdDeleted(targetId);
                notifications = notifications.filter(function (n) { return n && n.id !== targetId; });
                if (backdrop.classList.contains('open')) {
                    unreadCount = 0;
                } else {
                    unreadCount = computeUnreadCount(notifications);
                }
                updateBadge();
                renderList();
                if (notifications.length === 0 && window.AndroidBridge && typeof window.AndroidBridge.clearSystemNotifications === 'function') {
                    try {
                        window.AndroidBridge.clearSystemNotifications();
                    } catch (err) { }
                }
            });
        }

        function renderList() {
            updateControlsState();
            if (!listContainer) return;

            var filtered = notifications.filter(function (item) {
                if (currentFilter === 'all') return true;
                return item.type === currentFilter;
            });

            var visibleItems = isExpandedAll ? filtered : filtered.slice(0, COMPACT_LIMIT);

            if (visibleItems.length === 0) {
                var emptyTitle = currentFilter === 'warning'
                    ? 'Tidak Ada Peringatan'
                    : (currentFilter === 'normal' ? 'Belum Ada Status Normal' : 'Belum Ada Notifikasi');
                var emptyDesc = notifications.length === 0
                    ? 'Notifikasi akan muncul otomatis ketika perangkat ESP32 mengirim telemetri sensor.'
                    : 'Tidak ada notifikasi yang cocok dengan filter yang dipilih.';
                listContainer.innerHTML =
                    '<div class="notif-empty">' +
                        '<div class="notif-empty-icon">' +
                            '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
                                '<path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"></path>' +
                                '<path d="M13.73 21a2 2 0 0 1-3.46 0"></path>' +
                            '</svg>' +
                        '</div>' +
                        '<div class="notif-empty-title">' + emptyTitle + '</div>' +
                        '<div class="notif-empty-desc">' + emptyDesc + '</div>' +
                    '</div>';
                return;
            }

            var html = '';
            visibleItems.forEach(function (item, idx) {
                ensureNotifItemIdentity(item, idx);
                var isWarn = item.type === 'warning';
                var cardCls = (isWarn ? ' is-warning' : ' is-normal') + (idx === 0 && isWarn ? ' is-highlighted' : '');
                var category = isWarn ? 'Peringatan' : 'Telemetri';
                var relTime = formatRelativeTime(item.ts, item.time);
                var fullTimeTitle = item.time ? ('Waktu: ' + item.time) : '';

                html +=
                    '<div class="notif-card' + cardCls + '" title="' + escapeHtmlCell(fullTimeTitle) + '">' +
                        '<div class="notif-avatar-wrap">' +
                            '<div class="notif-avatar">' + getSensorIconSvg(item) + '</div>' +
                            '<span class="notif-status-dot" aria-label="' + (isWarn ? 'Status Peringatan' : 'Status Normal') + '"></span>' +
                        '</div>' +
                        '<div class="notif-content">' +
                            '<p class="notif-message">' + formatNotificationMessageHtml(item) + '</p>' +
                            '<div class="notif-meta-row">' +
                                '<span>' + category + '</span>' +
                                '<span class="notif-meta-dot" aria-hidden="true">·</span>' +
                                '<span>' + escapeHtmlCell(relTime) + '</span>' +
                            '</div>' +
                        '</div>' +
                        '<button type="button" class="notif-card-delete" data-notif-id="' + encodeURIComponent(item.id) + '" title="Hapus Notifikasi" aria-label="Hapus Notifikasi">' +
                            '<svg viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><line x1="3.5" y1="3.5" x2="10.5" y2="10.5" /><line x1="10.5" y1="3.5" x2="3.5" y2="10.5" /></svg>' +
                        '</button>' +
                    '</div>';
            });
            listContainer.innerHTML = html;
        }

        window.addSensorNotification = function (item) {
            if (!item || typeof item !== 'object') return;
            ensureNotifItemIdentity(item, 0);
            var deletedSet = getDeletedNotifSet();
            if (deletedSet[item.id]) return;

            // Gabungkan jika notifikasi teratas identik (tipe & tag sama) dalam jendela deduplikasi
            var top = notifications[0];
            var isDuplicateRecent = top &&
                top.type === item.type &&
                (top.tag || '') === (item.tag || '') &&
                Math.abs((item.ts || Date.now()) - (top.ts || 0)) < NOTIF_DEDUP_WINDOW_MS;

            if (isDuplicateRecent) {
                notifications[0] = item;
                updateControlsState();
                if (backdrop.classList.contains('open')) {
                    setNotifReadAt(Math.max(Date.now(), item.ts));
                    renderList();
                }
                return;
            }

            notifications.unshift(item);
            if (notifications.length > MAX_NOTIFICATIONS) notifications.pop();
            updateControlsState();
            if (!backdrop.classList.contains('open') && item.type === 'warning') {
                unreadCount = Math.min(MAX_NOTIFICATIONS, unreadCount + 1);
                updateBadge();
            }
            if (backdrop.classList.contains('open')) {
                setNotifReadAt(Math.max(Date.now(), item.ts));
                renderList();
            } else if (!isRunningInApk && item.type === 'warning') {
                playNotificationChime();
                showWebNotificationToast(item);
            }
            if (window.AndroidBridge && typeof window.AndroidBridge.postNotification === 'function') {
                try {
                    window.AndroidBridge.postNotification(
                        String(item.title || 'Notifikasi Sensor TeFa'),
                        String(item.desc || ''),
                        String(item.value || ''),
                        item.type === 'warning',
                        String(item.time || '')
                    );
                } catch (e) { }
            }
        };

        window.setSensorNotifications = function (items) {
            var clearedAt = getNotifClearedAt();
            var deletedSet = getDeletedNotifSet();
            var nextList = [];
            if (Array.isArray(items)) {
                for (var i = 0; i < items.length; i++) {
                    var item = items[i];
                    if (!item || typeof item !== 'object') continue;
                    var itemTs = (typeof item.ts === 'number' && !isNaN(item.ts)) ? item.ts : 0;
                    if (clearedAt > 0 && itemTs <= clearedAt) continue;
                    ensureNotifItemIdentity(item, i);
                    if (deletedSet[item.id]) continue;

                    // Deduplikasi riwayat berturut-turut dengan status & tag sama dalam 10 menit
                    var prev = nextList.length > 0 ? nextList[nextList.length - 1] : null;
                    if (prev &&
                        prev.type === item.type &&
                        (prev.tag || '') === (item.tag || '') &&
                        Math.abs((prev.ts || 0) - itemTs) < NOTIF_DEDUP_WINDOW_MS) {
                        continue;
                    }

                    nextList.push(item);
                    if (nextList.length >= MAX_NOTIFICATIONS) break;
                }
            }
            notifications = nextList;
            updateControlsState();
            if (!backdrop.classList.contains('open')) {
                unreadCount = computeUnreadCount(notifications);
                updateBadge();
            } else {
                setNotifReadAt(Math.max(Date.now(), getLatestNotifTs(notifications)));
                unreadCount = 0;
                updateBadge();
                renderList();
            }
        };

        updateControlsState();
        updateBadge();
        renderList();
    }

    function initAllWidgets() {
        initLazyLoading();
        initSensorTablePagination();
        initAwsTablePagination();
        initAIAssistant();
        initSettingModal();
        initNotificationModal();
        initScrollReveal();
    }
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initAllWidgets);
    } else {
        initAllWidgets();
    }
})();

// Mobile Dropdown Navigation Logic (Melebar ke Bawah)
(function () {
    var navHamburger = document.getElementById('navHamburger');
    var mobileNavDropdown = document.getElementById('mobileNavDropdown');
    var mobileNavBackdrop = document.getElementById('mobileNavBackdrop');
    var mobileNavLinks = document.querySelectorAll('.mobile-nav-link');
    var navLinks = document.querySelectorAll('.nav-links a');

    function openDropdown() {
        if (!mobileNavDropdown) return;
        mobileNavDropdown.classList.remove('closing');
        mobileNavDropdown.classList.add('open');
        if (mobileNavBackdrop) mobileNavBackdrop.classList.add('open');
        if (navHamburger) {
            navHamburger.classList.add('active');
            navHamburger.setAttribute('aria-expanded', 'true');
        }
        mobileNavDropdown.setAttribute('aria-hidden', 'false');
    }

    function closeDropdown() {
        if (!mobileNavDropdown || !mobileNavDropdown.classList.contains('open')) return;
        mobileNavDropdown.classList.add('closing');
        if (navHamburger) {
            navHamburger.classList.remove('active');
            navHamburger.setAttribute('aria-expanded', 'false');
        }
        if (mobileNavBackdrop) mobileNavBackdrop.classList.remove('open');
        setTimeout(function () {
            mobileNavDropdown.classList.remove('open');
            mobileNavDropdown.classList.remove('closing');
            mobileNavDropdown.setAttribute('aria-hidden', 'true');
        }, 200);
    }

    if (navHamburger) {
        navHamburger.addEventListener('click', function (e) {
            e.stopPropagation();
            if (mobileNavDropdown && mobileNavDropdown.classList.contains('open')) {
                closeDropdown();
            } else {
                openDropdown();
            }
        });
    }

    if (mobileNavBackdrop) {
        mobileNavBackdrop.addEventListener('click', function () {
            closeDropdown();
        });
    }

    document.addEventListener('keydown', function (e) {
        if (e.key === 'Escape' && mobileNavDropdown && mobileNavDropdown.classList.contains('open')) {
            closeDropdown();
        }
    });

    // Smooth scroll on link click
    mobileNavLinks.forEach(function (link) {
        link.addEventListener('click', function (e) {
            var targetId = this.getAttribute('href');
            if (targetId && targetId.startsWith('#')) {
                e.preventDefault();
                var secId = targetId.substring(1);
                var targetEl = document.getElementById(secId);

                closeDropdown();

                if (targetEl) {
                    if (window.setNavClicking) {
                        window.setNavClicking(true);
                    }
                    if (window.syncActiveSection) {
                        window.syncActiveSection(secId, true);
                    }

                    var navBar = document.querySelector('.top-row .nav');
                    var navHeight = (navBar ? navBar.offsetHeight : 54) + 20;
                    var elementPosition = targetEl.getBoundingClientRect().top;
                    var offsetPosition = elementPosition + window.pageYOffset - navHeight;

                    setTimeout(function () {
                        window.scrollTo({
                            top: Math.max(0, offsetPosition),
                            behavior: 'smooth'
                        });
                    }, 100);

                    setTimeout(function () {
                        if (window.setNavClicking) {
                            window.setNavClicking(false);
                        }
                    }, 900);
                }
            }
        });
    });
})();

/* ================= PARALLAX CURSOR EFFECT ================= */
(function () {
    function initParallaxCursorEffect() {
        if (!window.matchMedia || !window.matchMedia('(pointer: fine)').matches) return;
        if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
        if (document.body.dataset.parallaxInit === '1') return;
        document.body.dataset.parallaxInit = '1';

        function attachCardParallax(el, options) {
            const maxTilt = options.maxTilt || 0;
            const hoverLift = options.hoverLift || 0;
            const baseTransition = options.baseTransition || 'box-shadow .25s ease, transform .38s cubic-bezier(0.22, 1, 0.36, 1)';
            el.classList.add('parallax-card');

            el.addEventListener('mousemove', function (e) {
                const rect = el.getBoundingClientRect();
                if (!rect.width || !rect.height) return;
                const x = e.clientX - rect.left;
                const y = e.clientY - rect.top;
                el.style.setProperty('--mx', `${x.toFixed(1)}px`);
                el.style.setProperty('--my', `${y.toFixed(1)}px`);
                el.classList.add('is-tilting');

                if (maxTilt > 0) {
                    const rx = ((y - rect.height / 2) / (rect.height / 2)) * -maxTilt;
                    const ry = ((x - rect.width / 2) / (rect.width / 2)) * maxTilt;
                    el.style.transition = 'box-shadow .25s ease, transform .08s ease-out';
                    el.style.transform = `perspective(1000px) rotateX(${rx.toFixed(2)}deg) rotateY(${ry.toFixed(2)}deg) translateY(${hoverLift}px)`;
                }
            }, { passive: true });

            el.addEventListener('mouseleave', function () {
                el.classList.remove('is-tilting');
                if (maxTilt > 0) {
                    el.style.transition = baseTransition;
                    el.style.transform = '';
                    setTimeout(function () {
                        if (!el.classList.contains('is-tilting')) {
                            el.style.transition = '';
                        }
                    }, 380);
                }
            });
        }

        document.querySelectorAll('.hero, .weather, .row3 > .card, .awsbar').forEach(function (el) {
            attachCardParallax(el, { maxTilt: 2.2, hoverLift: -2 });
        });

        document.querySelectorAll('.sensor, .hwc, .awsc').forEach(function (el) {
            attachCardParallax(el, { maxTilt: 3.8, hoverLift: -2 });
        });

        document.querySelectorAll('.relay-card').forEach(function (el) {
            attachCardParallax(el, { maxTilt: 3.8, hoverLift: -2 });
        });

        document.querySelectorAll('.card.chart, .card.tcard').forEach(function (el) {
            attachCardParallax(el, { maxTilt: 0 });
        });

        document.querySelectorAll('.notif-btn, .ai-assistant-btn, .gear').forEach(function (btn) {
            const icon = btn.querySelector('svg');
            btn.addEventListener('mousemove', function (e) {
                const rect = btn.getBoundingClientRect();
                const dx = e.clientX - (rect.left + rect.width / 2);
                const dy = e.clientY - (rect.top + rect.height / 2);
                btn.style.transition = 'transform .1s ease-out, box-shadow .22s ease, background .22s ease';
                btn.style.transform = `translate3d(${(dx * 0.22).toFixed(2)}px, ${(dy * 0.22).toFixed(2)}px, 0)`;
                if (icon) {
                    icon.style.transition = 'transform .1s ease-out';
                    icon.style.transform = `translate3d(${(dx * 0.12).toFixed(2)}px, ${(dy * 0.12).toFixed(2)}px, 0)`;
                }
            }, { passive: true });

            btn.addEventListener('mouseleave', function () {
                btn.style.transition = 'transform .35s cubic-bezier(0.22, 1, 0.36, 1), box-shadow .22s ease, background .22s ease';
                btn.style.transform = '';
                if (icon) {
                    icon.style.transition = 'transform .35s cubic-bezier(0.22, 1, 0.36, 1)';
                    icon.style.transform = '';
                }
            });
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initParallaxCursorEffect);
    } else {
        initParallaxCursorEffect();
    }
})();
