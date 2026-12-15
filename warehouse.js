// ── Warehouse module ──
// Handles #warehouse view (delegates to stock.js) and the Imports / Forecast views

const Warehouse = (() => {

    async function api(path, opts = {}) {
        const resp = await fetch(path, opts);
        if (!resp.ok) {
            const err = await resp.json().catch(() => ({ error: resp.statusText }));
            throw new Error(err.error || resp.statusText);
        }
        return resp.json();
    }

    function escHtml(str) {
        return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }

    function fmt(n) {
        return Number(n).toLocaleString('en-NZ', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    }

    function fmtDate(iso) {
        if (!iso) return '—';
        return new Date(iso).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', year: 'numeric' });
    }

    function showToast(msg) {
        const t = document.getElementById('toast');
        if (!t) return;
        t.textContent = msg;
        t.classList.add('show');
        setTimeout(() => t.classList.remove('show'), 3000);
    }

    // Business Hub went live on 2026-04-01. Forecast actuals for months
    // before this come from the historical sales sheet (see Sales History
    // view); from this month on, Hub orders are authoritative.
    const HUB_LIVE_YM = '2026-04';

    // Order line → kg. Prefers an explicit kgPerUnit field (stamped from the
    // catalog), falls back to parsing "1kg"/"10kg" out of the text, otherwise
    // 0 so non-product lines (freight, fees) don't inflate kg/box totals.
    function lineKg(l) {
        let kgPer;
        if (l?.kgPerUnit != null && !isNaN(Number(l.kgPerUnit))) {
            kgPer = Number(l.kgPerUnit);
        } else {
            const text = `${l?.description || ''} ${l?.name || ''} ${l?.sku || ''}`;
            const m = text.match(/\b(10|1)\s*kg\b/i);
            kgPer = m ? Number(m[1]) : 0;
        }
        return (Number(l?.quantity) || 0) * kgPer;
    }

    // NZ-local YYYY-MM of a UTC timestamp — orders store createdAt in UTC, but
    // month buckets must match the NZ day the Sales History view uses (else an
    // order created NZ-evening lands in the previous UTC month).
    function nzYm(iso) {
        try { return new Date(iso).toLocaleDateString('en-CA', { timeZone: 'Pacific/Auckland' }).slice(0, 7); }
        catch { return String(iso || '').slice(0, 7); }
    }

    // ── Main render ──
    // The stocktake editor and the reconcile / running-stock / consumables
    // panels were replaced by the stock engine (stock.js + /api/stock/*).
    // Warehouse delegates to it; Imports & Forecast stay in this module.
    async function render(container) {
        await Stock.renderWarehouse(container);
    }

    // ══════════════════════════════════════════
    //  STOCK FORECAST — Prime Ties
    // ══════════════════════════════════════════

    const MONTH_NAMES = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];

    function fmtKg(n) {
        const v = Math.round(n);
        if (Math.abs(v) >= 10000) return (v / 1000).toFixed(0) + 'k';
        if (Math.abs(v) >= 1000)  return (v / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
        return String(v);
    }

    function fmtFull(n) {
        return Math.round(n).toLocaleString('en-NZ');
    }

    function ymLabel(ym) {
        if (!ym) return '';
        const [y, m] = ym.split('-');
        return `${MONTH_NAMES[parseInt(m) - 1]} ${y}`;
    }

    // Source-of-truth for when a shipment lands: the date on the last
    // milestone (typically "Arrived in Tauranga") trumps the shipment-level
    // s.ym field. defaultMilestonesV3 seeds dates from startDate so this
    // value is always populated for v3 ships; legacy ships without
    // milestone dates fall back to s.ym.
    function shipArrivalDate(s) {
        const milestones = s?.milestones || [];
        for (let i = milestones.length - 1; i >= 0; i--) {
            const date = milestones[i]?.date;
            if (date) return date.slice(0, 10);
        }
        return s?.ym ? s.ym + '-01' : '';
    }
    function shipArrivalYm(s) {
        const d = shipArrivalDate(s);
        return d ? d.slice(0, 7) : '';
    }

    function shipIncomingKg(s) {
        // V3 shipments split raw weights into white/colour with a waste %.
        // Fall back to legacy `s.kg` when those aren't populated — otherwise
        // a half-filled v3 shipment silently contributes 0 to incoming
        // and the forecast looks like nothing's arriving.
        if (s.schema === 3) {
            const net   = (Number(s.whiteRawKg) || 0) + (Number(s.colourRawKg) || 0);
            const waste = Math.max(0, Math.min(100, Number(s.wastePct ?? 10)));
            const yieldKg = net * (100 - waste) / 100;
            if (yieldKg > 0) return yieldKg;
        }
        return Number(s.kg) || 0;
    }

    // Seasonal demand baseline (kg/month, Jan→Dec). Used when the user's
    // stored config has no monthlyAvg array — without this every month
    // subtracts 0 and the projected stock line flatlines at startingKg.
    const FORECAST_MONTHLY_AVG_DEFAULT = [2000, 750, 1000, 2000, 3000, 5500, 7000, 5000, 1000, 200, 50, 400];

    // Derive a shipment's status from its milestone completions so the
    // badge stays in sync with reality. The previous behaviour relied on
    // a manual dropdown that was easy to forget. Mapping is positional so
    // it works for both the v3 7-stage flow and legacy 5-stage shipments:
    //   none done            → planning
    //   only the anchor done → planning
    //   first real step done → ordered
    //   anywhere in the middle → in-transit
    //   second-to-last done  → customs
    //   final stage done     → delivered
    function deriveShipStatus(s) {
        const milestones = s?.milestones || [];
        if (!milestones.length) return s?.status || 'planning';
        const lastDone = milestones.reduce((acc, m, i) => m.done ? i : acc, -1);
        if (lastDone < 0) return 'planning';
        const total = milestones.length;
        if (lastDone === 0) return 'planning';
        if (lastDone === 1) return 'ordered';
        if (lastDone >= total - 1) return 'delivered';
        if (lastDone === total - 2) return 'customs';
        return 'in-transit';
    }

    function computeForecast(config, months = 18, actuals = {}) {
        const rawAvg     = Array.isArray(config.monthlyAvg) ? config.monthlyAvg : null;
        const hasAvg     = rawAvg && rawAvg.length === 12 && rawAvg.some(v => Number(v) > 0);
        const monthlyAvg = hasAvg ? rawAvg : FORECAST_MONTHLY_AVG_DEFAULT;
        const shipments  = config.shipments  || [];
        const starting   = config.startingKg ?? 0;

        // Stocktake anchor: the forecast starts at the stocktake's month and
        // its first row's demand is pro-rated for the remaining days. Any
        // shipment arriving BEFORE the stocktake date is assumed to be
        // already on the shelf (so it doesn't get added again). Falls back
        // to "start of current month" so legacy configs without a date
        // behave the same as before this change.
        const today = new Date();
        let stocktake;
        if (config.stocktakeDate && /^\d{4}-\d{2}-\d{2}$/.test(config.stocktakeDate)) {
            stocktake = config.stocktakeDate;
        } else {
            stocktake = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-01`;
        }
        const [stkYrStr, stkMoStr, stkDayStr] = stocktake.split('-');
        const stkYr  = parseInt(stkYrStr, 10);
        const stkMo  = parseInt(stkMoStr, 10) - 1; // 0..11
        const stkDay = parseInt(stkDayStr, 10);
        const daysInStkMonth = new Date(stkYr, stkMo + 1, 0).getDate();
        const proration = Math.max(0, Math.min(1,
            (daysInStkMonth - stkDay + 1) / daysInStkMonth));

        let yr = stkYr, mo = stkMo;
        const rows = [];
        let runAvg = starting, runGood = starting, runGreat = starting;

        for (let i = 0; i < months; i++) {
            const ym = `${yr}-${String(mo + 1).padStart(2, '0')}`;
            const isStkMonth = (i === 0);

            // Use the milestone-driven arrival date, not s.ym. A shipment
            // currently sitting in customs with "Arrived in Tauranga" dated
            // this month should add to this month's incoming column —
            // unless its arrival is BEFORE the stocktake (in which case
            // it's already on the shelf and counted in starting).
            const incomingShips = shipments.filter(s => {
                const d = shipArrivalDate(s);
                if (!d || d.slice(0, 7) !== ym) return false;
                if (s.inCount) return false; // already on the shelf in the committed count
                if (isStkMonth && d < stocktake) return false;
                return true;
            });
            const incoming = incomingShips.reduce((sum, s) => sum + shipIncomingKg(s), 0);

            // Mid-month rule: keep the projection conservative. When actuals
            // exist for a month, use max(actuals, forecast) for the math —
            // so an in-progress month with 200 kg sold doesn't masquerade as
            // a low-volume month and inflate the closing stock estimate.
            const actualSales = actuals[ym] ?? null;
            // A month set by hand is used as-is in every scenario (same rule
            // as monthForecastKg in the stock engine).
            const ov          = (config.monthOverrides || {})[ym];
            const override    = ov != null && ov !== '' && Number.isFinite(Number(ov)) ? Number(ov) : null;
            const part        = isStkMonth ? proration : 1;
            const fcstAvg     = (override != null ? override : (Number(monthlyAvg[mo]) || 0)) * part;
            const fcstGood    = override != null ? fcstAvg : fcstAvg * 1.1;
            const fcstGreat   = override != null ? fcstAvg : fcstAvg * 1.2;
            const avgSales   = actualSales !== null ? Math.max(actualSales, fcstAvg)   : fcstAvg;
            const goodSales  = actualSales !== null ? Math.max(actualSales, fcstGood)  : fcstGood;
            const greatSales = actualSales !== null ? Math.max(actualSales, fcstGreat) : fcstGreat;

            const openAvg = runAvg, openGood = runGood, openGreat = runGreat;
            runAvg   = openAvg   - avgSales   + incoming;
            runGood  = openGood  - goodSales  + incoming;
            runGreat = openGreat - greatSales + incoming;

            rows.push({
                ym, yr, mo,
                label: `${MONTH_NAMES[mo]} '${String(yr).slice(-2)}` + (isStkMonth && stkDay > 1 ? ` (from ${stkDay})` : ''),
                incoming, incomingShips, actualSales, avgSales, goodSales, greatSales,
                fcstAvg, fcstGood, fcstGreat, override,
                openAvg, openGood, openGreat,
                closeAvg: runAvg, closeGood: runGood, closeGreat: runGreat,
                isStkMonth, proration: isStkMonth ? proration : 1,
            });

            mo++;
            if (mo === 12) { mo = 0; yr++; }
        }
        return rows;
    }

    function buildForecastChart(rows, scenario, shipments) {
        const id = 'forecast-chart';
        const SERIES = [
            { key: 'closeAvg',   color: '#3b82f6', dash: [],     label: 'Average', s: 'avg',   negFill: true  },
            { key: 'closeGood',  color: '#10b981', dash: [],     label: 'Good',    s: 'good',  negFill: false },
            { key: 'closeGreat', color: '#8b5cf6', dash: [],     label: 'Great',   s: 'great', negFill: false },
        ];

        const allValues = rows.flatMap(r => [r.closeAvg, r.closeGood, r.closeGreat]);
        const minV = Math.min(...allValues, 0);

        const annotations = {};
        if (minV < 0) {
            annotations.zeroLine = {
                type: 'line', yMin: 0, yMax: 0,
                borderColor: 'rgba(239,68,68,0.8)', borderWidth: 2,
            };
        }

        // Shipment windows: a translucent band from start month → arrival
        // month, with markers at each end. Start label sits at the top of
        // the chart, arrival label (with kg) at the bottom. Overlapping
        // windows are darkened so concurrent shipments are visible at a
        // glance. Falls back to arrival-only when the start date is
        // unknown (legacy shipments without s.startDate).
        const ymToIndex = {};
        rows.forEach((r, i) => { ymToIndex[r.ym] = i; });

        const shipSpans = []; // for overlap calc
        (shipments || []).forEach((s, idx) => {
            const arriveCol = ymToIndex[shipArrivalYm(s)];
            if (arriveCol == null) return;
            const startYm = s.startDate ? s.startDate.slice(0, 7) : null;
            const startCol = startYm != null ? ymToIndex[startYm] : null;
            const kg = shipIncomingKg(s);
            const tag = s.seq ? `#${s.seq}` : '';

            if (startCol != null && startCol !== arriveCol) {
                shipSpans.push({ startCol, arriveCol });
                annotations['shipBox' + idx] = {
                    type: 'box',
                    xMin: startCol - 0.5,
                    xMax: arriveCol + 0.5,
                    backgroundColor: 'rgba(59,130,246,0.06)',
                    borderWidth: 0,
                    drawTime: 'beforeDatasetsDraw',
                };
                annotations['shipStart' + idx] = {
                    type: 'line',
                    xMin: startCol, xMax: startCol,
                    borderColor: 'rgba(59,130,246,0.55)',
                    borderWidth: 1.25,
                    label: {
                        display: true,
                        content: tag ? `${tag} start` : 'start',
                        position: 'start',
                        font: { size: 8.5, weight: '600' },
                        color: '#1d4ed8',
                        backgroundColor: 'transparent',
                        padding: { x: 2, y: 1 },
                    },
                };
            }

            annotations['shipEnd' + idx] = {
                type: 'line',
                xMin: arriveCol, xMax: arriveCol,
                borderColor: 'rgba(59,130,246,0.85)',
                borderWidth: 2,
                label: {
                    display: true,
                    content: `${tag ? tag + ' · ' : ''}+${fmtFull(kg)}`,
                    position: 'end',
                    font: { size: 8.5, weight: '600' },
                    color: '#1d4ed8',
                    backgroundColor: 'transparent',
                    padding: { x: 2, y: 1 },
                },
            };
        });

        // Overlap pass: for any contiguous run of months covered by ≥2
        // shipments, paint an additional translucent box on top so the
        // overlap reads visually deeper than a single in-transit window.
        if (shipSpans.length > 1) {
            const depth = new Array(rows.length).fill(0);
            shipSpans.forEach(({ startCol, arriveCol }) => {
                for (let i = startCol; i <= arriveCol; i++) depth[i] += 1;
            });
            let runStart = null;
            for (let i = 0; i <= depth.length; i++) {
                const isOverlap = i < depth.length && depth[i] >= 2;
                if (isOverlap && runStart == null) runStart = i;
                if (!isOverlap && runStart != null) {
                    annotations['shipOverlap' + runStart] = {
                        type: 'box',
                        xMin: runStart - 0.5,
                        xMax: (i - 1) + 0.5,
                        backgroundColor: 'rgba(59,130,246,0.10)',
                        borderWidth: 0,
                        drawTime: 'beforeDatasetsDraw',
                    };
                    runStart = null;
                }
            }
        }

        // Year-boundary reference lines: faint vertical guides at January
        // (calendar year) and April (NZ financial year). Drawn behind data
        // so they don't compete with shipment markers.
        rows.forEach((r, i) => {
            if (r.mo === 0) {
                annotations['yrCal' + i] = {
                    type: 'line',
                    xMin: i - 0.5, xMax: i - 0.5,
                    borderColor: 'rgba(148,163,184,0.45)',
                    borderWidth: 1,
                    borderDash: [3, 3],
                    drawTime: 'beforeDatasetsDraw',
                };
            } else if (r.mo === 3) {
                annotations['yrFin' + i] = {
                    type: 'line',
                    xMin: i - 0.5, xMax: i - 0.5,
                    borderColor: 'rgba(148,163,184,0.3)',
                    borderWidth: 1,
                    borderDash: [2, 4],
                    drawTime: 'beforeDatasetsDraw',
                };
            }
        });

        // Emphasise the active scenario — the other two render as thin,
        // faded reference lines so the toggle has a visible effect on the
        // chart, not just the table below.
        const datasets = SERIES.map(({ key, color, dash, label, s, negFill }) => {
            const isActive = s === scenario;
            return {
                label,
                data: rows.map(r => r[key]),
                borderColor: isActive ? color : color + '4D', // 30% alpha for muted lines
                backgroundColor: 'transparent',
                borderWidth: isActive ? 3 : 1.25,
                borderDash: isActive ? dash : [4, 4],
                pointRadius: isActive ? 3.5 : 1.5,
                pointHoverRadius: 6,
                pointBackgroundColor: isActive ? color : color + '66',
                pointBorderColor: 'white',
                pointBorderWidth: 1.5,
                fill: isActive && negFill ? { target: { value: 0 }, above: 'transparent', below: 'rgba(239,68,68,0.15)' } : false,
                tension: 0.2,
                order: isActive ? 0 : 2,
            };
        });

        window._chartQ[id] = {
            type: 'line',
            data: { labels: rows.map(r => r.label), datasets },
            options: {
                animation: false,
                responsive: true,
                maintainAspectRatio: false,
                interaction: { mode: 'index', intersect: false },
                plugins: {
                    legend: { display: true, position: 'bottom', labels: { font: { size: 10 }, boxWidth: 16, padding: 10 } },
                    tooltip: { callbacks: { label: ctx => ` ${ctx.dataset.label}: ${fmtFull(ctx.parsed.y)} kg` } },
                    annotation: { annotations },
                },
                scales: {
                    x: {
                        grid: { color: '#f1f5f9' },
                        ticks: {
                            font: { size: 8.5 }, color: '#64748b',
                            maxRotation: 0, autoSkip: false,
                            // show every other month label; intermediate ticks stay
                            // for the gridlines but render blank
                            // Every month labelled; the year appears on the first tick and
                            // whenever it changes (January), otherwise just the month.
                            callback: function(_v, i) {
                                const r = rows[i];
                                if (!r) return '';
                                const showYear = i === 0 || r.mo === 0;
                                return showYear ? `${MONTH_NAMES[r.mo]} '${String(r.yr).slice(-2)}` : MONTH_NAMES[r.mo];
                            },
                        },
                    },
                    y: {
                        grid: { color: '#f1f5f9' },
                        ticks: {
                            font: { size: 8.5 }, color: '#94a3b8',
                            callback: v => Math.abs(v) >= 10000 ? (v / 1000).toFixed(0) + 'k'
                                : Math.abs(v) >= 1000 ? (v / 1000).toFixed(1).replace(/\.0$/, '') + 'k' : v,
                        },
                    },
                },
            },
        };
        return `<div style="position:relative;height:205px;width:100%"><canvas data-chart-id="${id}"></canvas></div>`;
    }


    // ── Imports prefetch cache — populated on dashboard load, consumed once on first render ──
    let _importsPrefetchP = null;

    function prefetchImports() {
        if (_importsPrefetchP) return;
        _importsPrefetchP = (async () => {
            let config = {}, actuals = {};
            try {
                const configData = await fetch('/api/import/forecast').then(r => r.ok ? r.json() : {}).catch(() => ({}));
                config = configData || {};
                // Actuals come with the forecast (Bundled kg from Sales History); only
                // fall back to summing orders when an old server omits them.
                const ordersData = config.actuals ? [] : await fetch('/api/orders').then(r => r.ok ? r.json() : []).catch(() => []);
                if (config.actuals) { actuals = { ...config.actuals }; }
                for (const o of (config.actuals ? [] : (ordersData || []))) {
                    const ym = nzYm(o.createdAt);
                    if (!ym) continue;
                    // Pre-Hub-live months are sourced from the sales sheet
                    // (Sales History view); imported HST-* orders for those
                    // months would just duplicate the sheet's authoritative
                    // figure here. The forecast starts from "now" anyway, so
                    // dropping pre-cutoff actuals doesn't change projections.
                    if (ym < HUB_LIVE_YM) continue;
                    const kg = (o.lines || []).reduce((s, l) => s + lineKg(l), 0);
                    if (kg > 0) actuals[ym] = (actuals[ym] || 0) + kg;
                }
            } catch (e) { /* prefetch optional */ }
            return { config, actuals };
        })();
    }

    // ── Render the Imports view ──
    let importsAC = null; // AbortController for cost-line event delegation

    async function renderImports() {
        if (importsAC) importsAC.abort();
        importsAC = new AbortController();
        const acSignal = importsAC.signal;

        const body = document.getElementById('wh-body');
        body.innerHTML = '<div class="orders-loading">Loading…</div>';

        let config = {}, actuals = {};
        if (_importsPrefetchP) {
            try { ({ config, actuals } = await _importsPrefetchP); } catch (e) {}
            _importsPrefetchP = null; // consume once — next visit fetches fresh
            // The prefetch may predate the latest count / orders — always refresh the forecast config.
            try { const fresh = await api('/api/import/forecast'); if (fresh) { config = fresh; if (fresh.actuals) actuals = { ...fresh.actuals }; } } catch (e) { /* keep prefetched */ }
        } else {
            try { config = (await api('/api/import/forecast')) || {}; } catch (e) { /* ok */ }
            if (config.actuals) actuals = { ...config.actuals };
            try {
                const orders = config.actuals ? [] : await api('/api/orders');
                for (const o of (orders || [])) {
                    const ym = nzYm(o.createdAt);
                    if (!ym) continue;
                    const kg = (o.lines || []).reduce((s, l) => s + lineKg(l), 0);
                    if (kg > 0) actuals[ym] = (actuals[ym] || 0) + kg;
                }
            } catch (e) { /* orders unavailable */ }
        }

        let forex = {};
        const fxToday = new Date().toLocaleDateString('en-CA', { timeZone: 'Pacific/Auckland' });
        try {
            const cached = localStorage.getItem('imp-fx-' + fxToday);
            if (cached) {
                forex = JSON.parse(cached);
            } else {
                const res = await fetch('https://open.er-api.com/v6/latest/NZD');
                if (res.ok) {
                    const data = await res.json();
                    forex = data.rates || {};
                    localStorage.setItem('imp-fx-' + fxToday, JSON.stringify(forex));
                }
            }
        } catch (e) { /* forex optional */ }

        let fxHistory = {};
        try {
            const histMonthKey = 'imp-fx-hist-' + new Date().toISOString().slice(0, 7);
            const cachedHist = localStorage.getItem(histMonthKey);
            if (cachedHist) {
                fxHistory = JSON.parse(cachedHist);
            } else {
                const now2 = new Date();
                const start2 = new Date(now2);
                start2.setMonth(start2.getMonth() - 13);
                const histRes = await fetch(
                    'https://api.frankfurter.dev/v1/' +
                    start2.toISOString().slice(0, 10) + '..' + now2.toISOString().slice(0, 10) +
                    '?base=NZD&symbols=USD,EUR,CNY,AUD'
                );
                if (histRes.ok) {
                    fxHistory = await histRes.json();
                    localStorage.setItem(histMonthKey, JSON.stringify(fxHistory));
                }
            }
        } catch (e) { /* sparklines optional */ }

        // BDT historical data from jsDelivr currency API (monthly, ~13 points)
        let bdtHistory = {};
        try {
            const bdtMonthKey = 'imp-fx-bdt-' + new Date().toISOString().slice(0, 7);
            const cachedBdt = localStorage.getItem(bdtMonthKey);
            if (cachedBdt) {
                bdtHistory = JSON.parse(cachedBdt);
            } else {
                const dates = [];
                for (let i = 12; i >= 0; i--) {
                    const d = new Date(); d.setDate(1); d.setMonth(d.getMonth() - i);
                    dates.push(d.toISOString().slice(0, 10));
                }
                const results = await Promise.all(dates.map(d =>
                    fetch('https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@' + d + '/v1/currencies/nzd.json')
                        .then(r => r.ok ? r.json() : null)
                        .then(j => j?.nzd?.bdt ? { month: d.slice(0, 7), rate: j.nzd.bdt } : null)
                        .catch(() => null)
                ));
                results.forEach(r => { if (r) bdtHistory[r.month] = r.rate; });
                if (Object.keys(bdtHistory).length > 0)
                    localStorage.setItem(bdtMonthKey, JSON.stringify(bdtHistory));
            }
        } catch (e) { /* BDT sparkline optional */ }

        let scenario  = 'great';
        // Forecast view range (YYYY-MM, inclusive). Default: this month → +24 months.
        const nzYmNow = new Date().toLocaleDateString('en-CA', { timeZone: 'Pacific/Auckland' }).slice(0, 7);
        const addYm = (ym, n) => { const [y, m] = ym.split('-').map(Number); const t = y * 12 + (m - 1) + n; return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}`; };
        let viewFrom = nzYmNow, viewTo = addYm(nzYmNow, 24);
        let activeTab = 'forecast';
        let showAllShips = false;
        let currentDetailShipId = null;

        // Build line-item cost breakdown HTML for a shipment card
        function buildCostHtml(s) {
            const lines = s.costLines || [];
            const CCYS = ['NZD', 'USD', 'EUR', 'AUD', 'CNY', 'BDT'];
            const DEFAULT_CATS = ['Raw Product', 'Bangladesh Costs', 'Freight', 'Miscellaneous'];

            function lineNzd(l) {
                const amt = Number(l.amount) || 0;
                if (!amt) return 0;
                if (!l.ccy || l.ccy === 'NZD') return amt;
                const rate = forex[l.ccy];
                return rate ? amt / rate : amt;
            }

            const presentCats = [...new Set(lines.map(l => l.cat || 'Miscellaneous'))];
            const cats = presentCats.length ? presentCats : DEFAULT_CATS;

            const totalNzd      = lines.reduce((t, l) => t + lineNzd(l), 0);
            const paidNzd       = lines.filter(l => l.paid).reduce((t, l) => t + lineNzd(l), 0);
            const outstandingNzd = totalNzd - paidNzd;
            const ppkg = totalNzd > 0 && s.kg > 0 ? (totalNzd / s.kg).toFixed(2) : null;

            const fxBar = ['USD','EUR','CNY','AUD','BDT'].filter(c => forex[c])
                .map(c => `<span>${c}&nbsp;<strong>${forex[c].toFixed(4)}</strong></span>`).join('');

            const catsHtml = cats.map(cat => {
                const catLines = lines.filter(l => (l.cat || 'Miscellaneous') === cat);
                const catNzd   = catLines.reduce((t, l) => t + lineNzd(l), 0);
                const catPaid  = catLines.filter(l => l.paid).reduce((t, l) => t + lineNzd(l), 0);

                const rowsHtml = catLines.map(l => {
                    const nzd = lineNzd(l);
                    const liveFx = l.ccy && l.ccy !== 'NZD' && forex[l.ccy];
                    return `<tr class="imp-cl-row${l.paid ? ' imp-cl-paid-row' : ''}" data-ship-id="${escHtml(s.id)}" data-line-id="${escHtml(l.id)}">
                        <td><input class="imp-cl-field imp-cl-inp" data-f="desc" value="${escHtml(l.desc || '')}" placeholder="Description…"></td>
                        <td class="imp-cl-td-amt">
                            <input class="imp-cl-field imp-cl-num" data-f="amount" type="number" value="${l.amount != null ? l.amount : ''}" placeholder="0" step="0.01" min="0">
                            <select class="imp-cl-field imp-cl-ccy" data-f="ccy">
                                ${CCYS.map(c => `<option${c === (l.ccy || 'NZD') ? ' selected' : ''}>${c}</option>`).join('')}
                            </select>
                        </td>
                        <td class="imp-cl-td-nzd">
                            ${nzd > 0 ? `<span>$${Math.round(nzd).toLocaleString('en-NZ')}</span>` : '<span class="imp-cl-nil">—</span>'}
                            ${liveFx ? `<span class="imp-cl-fxtag">${forex[l.ccy].toFixed(4)}</span>` : ''}
                        </td>
                        <td><input class="imp-cl-field imp-cl-inp imp-cl-paidvia" data-f="paidVia" value="${escHtml(l.paidVia || '')}" placeholder="Paid via…"></td>
                        <td class="imp-cl-td-chk">
                            <input type="checkbox" class="imp-cl-paid" data-ship-id="${escHtml(s.id)}" data-line-id="${escHtml(l.id)}" ${l.paid ? 'checked' : ''} title="Paid">
                        </td>
                        <td><button class="imp-cl-del" data-ship-id="${escHtml(s.id)}" data-line-id="${escHtml(l.id)}" title="Remove">×</button></td>
                    </tr>`;
                }).join('');

                return `<div class="imp-cl-cat">
                    <div class="imp-cl-cat-hd">
                        <span class="imp-cl-cat-name">${escHtml(cat)}</span>
                        ${catNzd > 0 ? `<span class="imp-cl-cat-sum${catNzd > catPaid + 0.5 ? ' imp-cl-cat-os' : ''}">$${Math.round(catNzd).toLocaleString('en-NZ')}</span>` : ''}
                        <button class="imp-cl-add-line btn-link" data-ship-id="${escHtml(s.id)}" data-cat="${escHtml(cat)}">+ line</button>
                    </div>
                    ${catLines.length ? `<table class="imp-cl-table">
                        <thead><tr>
                            <th>Description</th>
                            <th class="imp-cl-th-amt">Amount</th>
                            <th class="imp-cl-th-nzd">≈&thinsp;NZD</th>
                            <th class="imp-cl-th-paidvia">Paid Via</th>
                            <th class="imp-cl-th-chk" title="Paid">✓</th>
                            <th style="width:18px"></th>
                        </tr></thead>
                        <tbody>${rowsHtml}</tbody>
                    </table>` : ''}
                </div>`;
            }).join('');

            const totalsHtml = totalNzd > 0 ? `
            <div class="imp-cost-v2-totals">
                <div class="imp-cv2-row imp-cv2-total">
                    <span>Total</span>
                    <strong>$${Math.round(totalNzd).toLocaleString('en-NZ')}</strong>
                    ${ppkg ? `<span class="imp-cost-ppkg">→&thinsp;$${ppkg}/kg</span>` : ''}
                </div>
                <div class="imp-cv2-row imp-cv2-paid-row">
                    <span>Paid</span>
                    <span>$${Math.round(paidNzd).toLocaleString('en-NZ')}</span>
                </div>
                ${outstandingNzd > 0.5
                    ? `<div class="imp-cv2-row imp-cv2-os-row"><span>Outstanding</span><strong>$${Math.round(outstandingNzd).toLocaleString('en-NZ')}</strong></div>`
                    : `<div class="imp-cv2-row imp-cv2-done-row"><span>Fully paid ✓</span></div>`}
            </div>` : '';

            const emptyHtml = !lines.length ? `
            <div class="imp-cost-v2-empty">
                <span>No cost lines yet</span>
                <div class="imp-cost-v2-defaults">
                    ${DEFAULT_CATS.map(c => `<button class="imp-cl-add-line btn-secondary btn-sm" data-ship-id="${escHtml(s.id)}" data-cat="${escHtml(c)}">+ ${escHtml(c)}</button>`).join('')}
                </div>
            </div>` : '';

            return `<div class="imp-cost-v2">
                <div class="imp-cost-v2-hdr">
                    <span class="imp-cost-v2-title">Cost Breakdown</span>
                    ${fxBar ? `<span class="imp-cost-v2-fxbar">${fxBar}</span>` : ''}
                    <button class="imp-cl-add-cat btn-link" data-ship-id="${escHtml(s.id)}">+ category</button>
                </div>
                ${catsHtml}
                ${totalsHtml}
                ${emptyHtml}
            </div>`;
        }

        // ────────────────────────────────────────────────────────────────
        // RIGID SCHEMA (Shipment #42 onwards)
        //
        // Every new shipment carries a fixed set of cost lines under three
        // sections (Raw Product / Processing / Freight). A fourth section,
        // "Other Costs", takes free-form lines via the existing costLines
        // array. The right-hand "% of Total" chart is driven off the four
        // section totals.
        //
        // Detection: shipments with s.seq are rendered by renderShipDetailNew.
        // Legacy shipments (no seq) keep falling through to the original
        // free-form renderer below.
        // ────────────────────────────────────────────────────────────────

        const SHIP_SECTIONS = [
            { key: 'raw',        label: 'Raw',        colour: '#16a34a' },
            { key: 'processing', label: 'Processing', colour: '#7c3aed' },
            { key: 'freight',    label: 'Freight',    colour: '#2563eb' },
            { key: 'other',      label: 'Other',      colour: '#64748b' },
        ];

        // Rigid 7-line schema. Sections + labels match the operator's mental
        // model — see Business-Hub.md. `kind` controls how the line is
        // computed: 'rawProduct' = rate × own kg field; 'perKg' = rate × ship kg;
        // 'flat' = amount. Raw lines have editable per-line labels (line.labelOverride).
        const FIXED_LINE_SCHEMA = [
            { key: 'rawA',           section: 'raw',        label: 'Raw Product Costs (1)', kind: 'rawProduct', kgField: 'rawWhiteKg',  defaultRate: 0,    defaultCcy: 'EUR', editableLabel: true },
            { key: 'rawB',           section: 'raw',        label: 'Raw Product Costs (2)', kind: 'rawProduct', kgField: 'rawColourKg', defaultRate: 0,    defaultCcy: 'EUR', editableLabel: true },
            { key: 'processing',     section: 'processing', label: 'Processing Costs',      kind: 'flat',       defaultAmount: 0,     defaultCcy: 'USD' },
            { key: 'management',     section: 'processing', label: 'Management Costs',      kind: 'flat',       defaultAmount: 0,     defaultCcy: 'USD' },
            { key: 'freightItalyBd', section: 'freight',    label: 'Italy → Bangladesh',    kind: 'flat',       defaultAmount: 9000,  defaultCcy: 'USD' },
            { key: 'freightBdTga',   section: 'freight',    label: 'Bangladesh → Tauranga', kind: 'flat',       defaultAmount: 8000,  defaultCcy: 'USD' },
            { key: 'freightTgaKati', section: 'freight',    label: 'Tauranga → Katikati',   kind: 'flat',       defaultAmount: 5000,  defaultCcy: 'NZD' },
        ];

        // Aliases for shipments created against the previous schema. Read-only:
        // we never write to old keys, but we read from them so any test data
        // entered under #42's first iteration doesn't disappear.
        const FIXED_LINE_ALIASES = {
            rawA: 'rawWhite',
            rawB: 'rawColour',
        };
        function fixedLineFor(s, key) {
            const fl = s.fixedLines || {};
            if (fl[key]) return fl[key];
            const alias = FIXED_LINE_ALIASES[key];
            return alias ? fl[alias] : undefined;
        }

        // Build the default fixedLines map for a fresh shipment.
        function defaultFixedLines() {
            const out = {};
            for (const def of FIXED_LINE_SCHEMA) {
                const line = { ccy: def.defaultCcy, paid: false, paidVia: '' };
                if (def.kind === 'flat') line.amount = def.defaultAmount;
                else                     line.rate   = def.defaultRate;
                out[def.key] = line;
            }
            return out;
        }

        // Default kg split: 60% white / 40% colour (rounded to whole kg).
        function defaultRawSplit(kg) {
            const w = Math.round((kg || 0) * 0.6);
            return { rawWhiteKg: w, rawColourKg: Math.max(0, (kg || 0) - w) };
        }

        // Convert a single fixed line into NZD using current forex rates.
        // kind dictates which factor to multiply the value by.
        function fixedLineNzd(def, line, s, forex) {
            if (!line) return 0;
            let amount = 0;
            if (def.kind === 'flat')          amount = Number(line.amount) || 0;
            else if (def.kind === 'perKg')    amount = (Number(line.rate) || 0) * (Number(s.kg) || 0);
            else if (def.kind === 'rawProduct') amount = (Number(line.rate) || 0) * (Number(s[def.kgField]) || 0);
            if (!amount) return 0;
            const ccy = line.ccy || def.defaultCcy;
            if (ccy === 'NZD') return amount;
            const rate = forex[ccy];
            return rate ? amount / rate : amount;
        }

        // Convert a freeform Other-Costs line to NZD.
        function otherLineNzd(l, forex) {
            const amt = Number(l.amount) || 0;
            if (!amt) return 0;
            if (!l.ccy || l.ccy === 'NZD') return amt;
            const rate = forex[l.ccy];
            return rate ? amt / rate : amt;
        }

        // Compute per-section NZD totals and the global total/paid figures.
        function computeShipTotalsNew(s, forex) {
            const sectionTotals = { raw: 0, processing: 0, freight: 0, other: 0 };
            const sectionPaid   = { raw: 0, processing: 0, freight: 0, other: 0 };
            for (const def of FIXED_LINE_SCHEMA) {
                const line = fixedLineFor(s, def.key);
                const nzd  = fixedLineNzd(def, line, s, forex);
                sectionTotals[def.section] += nzd;
                if (line?.paid) sectionPaid[def.section] += nzd;
            }
            for (const l of (s.costLines || [])) {
                const nzd = otherLineNzd(l, forex);
                sectionTotals.other += nzd;
                if (l.paid) sectionPaid.other += nzd;
            }
            const total = sectionTotals.raw + sectionTotals.processing + sectionTotals.freight + sectionTotals.other;
            const paid  = sectionPaid.raw  + sectionPaid.processing  + sectionPaid.freight  + sectionPaid.other;
            return { sectionTotals, sectionPaid, total, paid };
        }

        // Right-side sticky chart: four horizontal bars showing each section's
        // share of the total. Bars use the section colours from SHIP_SECTIONS.
        function buildPctChartHtml(sectionTotals, total) {
            const bars = SHIP_SECTIONS.map(sec => {
                const v = sectionTotals[sec.key] || 0;
                const pct = total > 0 ? (v / total) * 100 : 0;
                const pctTxt = total > 0 ? pct.toFixed(1) + '%' : '—';
                const valTxt = v > 0 ? '$' + Math.round(v).toLocaleString('en-NZ') : '$0';
                return `<div class="ship-pct-row">
                    <div class="ship-pct-row-hd">
                        <span class="ship-pct-row-name" style="color:${sec.colour}">${sec.label}</span>
                        <span class="ship-pct-row-pct">${pctTxt}</span>
                    </div>
                    <div class="ship-pct-bar"><div class="ship-pct-bar-fill" style="width:${Math.min(100,pct).toFixed(2)}%;background:${sec.colour}"></div></div>
                    <div class="ship-pct-row-val">${valTxt}</div>
                </div>`;
            }).join('');

            return `<aside class="ship-pct-chart">
                <h4 class="ship-pct-title">% of Total</h4>
                ${bars}
                <div class="ship-pct-total">
                    <span>Total</span>
                    <strong>${total > 0 ? '$' + Math.round(total).toLocaleString('en-NZ') : '$0'}</strong>
                </div>
            </aside>`;
        }

        const CCYS_FIXED = ['NZD', 'USD', 'EUR', 'AUD', 'CNY', 'BDT'];

        // ────────────────────────────────────────────────────────────────
        // RIGID SCHEMA V3 (Shipment framework, 2026-05 onward)
        //
        // 16 templated lines across 4 sections, mirroring the operator's
        // landed-cost spreadsheet. New shipments are tagged `schema: 3`.
        // Three input fields drive everything else:
        //   netKg     — total raw weight imported
        //   whitePct  — white share of yield (colour = 100 - white)
        //   wastePct  — expected loss; yield = 100 - waste
        // Derived: yieldKg = netKg × yield%, whiteKg = yieldKg × white%, …
        //
        // Per-kg lines multiply against yield kg (not raw kg) — the operator's
        // costing convention. Allocation lines (rent/salaries) carry their
        // own `allocFactor` and `annualAmount` fields. LC Refund allows
        // negative amounts to offset the matching handling charge.
        // ────────────────────────────────────────────────────────────────

        const SHIP_SECTIONS_V3 = [
            { key: 'raw',        label: 'Raw Product',     colour: '#16a34a' },
            { key: 'bangladesh', label: 'Bangladesh',      colour: '#7c3aed' },
            { key: 'freight',    label: 'Freight',         colour: '#2563eb' },
            { key: 'misc',       label: 'Miscellaneous',   colour: '#64748b' },
        ];

        // kgField on perKg lines selects which derived weight to multiply by.
        const FIXED_LINE_SCHEMA_V3 = [
            // Raw Product
            { key: 'rawWhite',       section: 'raw',        label: 'White Toeclips',           kind: 'perKg', kgField: 'whiteRawKg',  defaultRate: 1.50,    defaultCcy: 'EUR' },
            { key: 'rawColour',      section: 'raw',        label: 'Coloured Toeclips',        kind: 'perKg', kgField: 'colourRawKg', defaultRate: 0.75,    defaultCcy: 'EUR' },
            { key: 'inspection',     section: 'raw',        label: 'Preshipment Inspection',   kind: 'flat',  defaultAmount: 0,    defaultCcy: 'EUR' },
            // Bangladesh
            { key: 'handlingA',      section: 'bangladesh', label: 'Handling & Sorting (1)',   kind: 'perKg', kgField: 'netKg',    defaultRate: 1.18,    defaultCcy: 'USD' },
            { key: 'handlingB',      section: 'bangladesh', label: 'LC Deposit',               kind: 'perKg', kgField: 'netKg',    defaultRate: 0,       defaultCcy: 'USD' },
            { key: 'lcRefund',       section: 'bangladesh', label: 'LC Refund',                kind: 'perKg', kgField: 'netKg',    defaultRate: 0,       defaultCcy: 'NZD', allowNegative: true },
            { key: 'bundling',       section: 'bangladesh', label: 'Bundling',                 kind: 'perKg', kgField: 'yieldKg',  defaultRate: 79,      defaultCcy: 'BDT' },
            { key: 'rent',           section: 'bangladesh', label: 'Rent (Annual)',            kind: 'allocation', defaultAlloc: 0.67, defaultAnnual: 243075,  defaultCcy: 'BDT' },
            { key: 'salaries',       section: 'bangladesh', label: 'Salaries (Annual)',        kind: 'allocation', defaultAlloc: 0.67, defaultAnnual: 1060430, defaultCcy: 'BDT' },
            { key: 'bankFees',       section: 'bangladesh', label: 'Bank Fees',                kind: 'flat',  defaultAmount: 557,  defaultCcy: 'NZD' },
            // Freight
            { key: 'freightItalyBd', section: 'freight',    label: 'Italy → Bangladesh',       kind: 'flat',  defaultAmount: 15000, defaultCcy: 'NZD' },
            { key: 'freightBdNz',    section: 'freight',    label: 'Bangladesh → New Zealand', kind: 'flat',  defaultAmount: 34000, defaultCcy: 'NZD' },
            { key: 'freightTgaKati', section: 'freight',    label: 'Tauranga → Katikati',      kind: 'flat',  defaultAmount: 2556,  defaultCcy: 'NZD' },
            // Miscellaneous
            { key: 'rubbish',        section: 'misc',       label: 'Rubbish Collection',       kind: 'flat',  defaultAmount: 600,  defaultCcy: 'NZD' },
            { key: 'otherExpenses',  section: 'misc',       label: 'Other Expenses',           kind: 'flat',  defaultAmount: 400,  defaultCcy: 'NZD' },
            { key: 'interest',       section: 'misc',       label: 'Interest Cost',            kind: 'flat',  defaultAmount: 0,    defaultCcy: 'NZD' },
        ];

        // Factory default for one fixed line (rate / amount / allocation + ccy).
        function factoryLineDefault(def) {
            const line = { ccy: def.defaultCcy };
            if (def.kind === 'flat')            line.amount = def.defaultAmount;
            else if (def.kind === 'perKg')      line.rate   = def.defaultRate;
            else if (def.kind === 'allocation') { line.allocFactor = def.defaultAlloc; line.annualAmount = def.defaultAnnual; }
            return line;
        }
        // Effective default for a line: the user's saved override (config.lineDefaults[key]) over the factory value.
        function lineDefaultFor(def, cfg) {
            const o = (cfg && cfg.lineDefaults && cfg.lineDefaults[def.key]) || {};
            const base = factoryLineDefault(def);
            const out = { ...base };
            if (o.ccy) out.ccy = o.ccy;
            if (def.kind === 'flat' && o.amount != null) out.amount = Number(o.amount) || 0;
            if (def.kind === 'perKg' && o.rate != null) out.rate = Number(o.rate) || 0;
            if (def.kind === 'allocation') {
                if (o.allocFactor != null) out.allocFactor = Number(o.allocFactor) || 0;
                if (o.annualAmount != null) out.annualAmount = Number(o.annualAmount) || 0;
            }
            return out;
        }
        // Fixed lines for a NEW shipment — the effective defaults, unpaid.
        function defaultFixedLinesV3(cfg) {
            const out = {};
            for (const def of FIXED_LINE_SCHEMA_V3) out[def.key] = { ...lineDefaultFor(def, cfg), paid: false, paidVia: '' };
            return out;
        }

        // Line-defaults panel (Cost Breakdown → Defaults). Values are what a
        // NEW shipment starts with; "Apply to this shipment" rewrites this
        // shipment's fixed lines to the defaults (paid flags kept).
        function buildLineDefaultsPanel(cfg, s) {
            const rows = FIXED_LINE_SCHEMA_V3.map(def => {
                const d = lineDefaultFor(def, cfg);
                const sec = (SHIP_SECTIONS_V3.find(x => x.key === def.section) || {}).label || def.section;
                let field;
                if (def.kind === 'flat') field = `<input type="number" class="ship-ld-val" data-key="${def.key}" data-field="amount" value="${d.amount ?? ''}" step="0.01" min="0"><span class="ship-tl-cfg-unit">flat</span>`;
                else if (def.kind === 'perKg') field = `<input type="number" class="ship-ld-val" data-key="${def.key}" data-field="rate" value="${d.rate ?? ''}" step="0.0001" min="0"><span class="ship-tl-cfg-unit">per kg (${escHtml(def.kgField)})</span>`;
                else field = `<input type="number" class="ship-ld-val" data-key="${def.key}" data-field="annualAmount" value="${d.annualAmount ?? ''}" step="1" min="0"><span class="ship-tl-cfg-unit">annual ×</span><input type="number" class="ship-ld-val" data-key="${def.key}" data-field="allocFactor" value="${d.allocFactor ?? ''}" step="0.01" min="0" max="1" style="width:64px"><span class="ship-tl-cfg-unit">share</span>`;
                const ccy = `<select class="ship-ld-ccy" data-key="${def.key}">${CCYS_FIXED.map(c => `<option ${c === d.ccy ? 'selected' : ''}>${c}</option>`).join('')}</select>`;
                return `<div class="ship-tl-cfg-row ship-ld-row">
                    <span class="ship-tl-cfg-label"><span class="ship-ld-sec">${escHtml(sec)}</span>${escHtml(def.label)}</span>
                    <span class="ship-tl-cfg-rule">${ccy}${field}</span>
                </div>`;
            }).join('');
            return `<div class="ship-tl-cfg" id="ship-ld-cfg" hidden>
                <div class="ship-tl-cfg-hd">
                    <strong>Default cost lines for new shipments</strong>
                    <span class="ship-tl-cfg-hint">Saved as you type. Existing shipments keep their own values unless you apply these.</span>
                </div>
                <div class="ship-tl-cfg-list">${rows}</div>
                <div class="ship-tl-cfg-actions">
                    <button class="btn-link" id="ship-ld-apply" type="button" data-ship-id="${escHtml(s.id)}">Apply to this shipment</button>
                    <button class="btn-link" id="ship-ld-reset" type="button">Reset to factory</button>
                    <span class="ship-tl-cfg-saved" id="ship-ld-saved" hidden>Saved</span>
                </div>
            </div>`;
        }

        // ── V3 timeline ─────────────────────────────────────────────────
        // Standard stage gaps (days from the previous step). Stored as
        // relative deltas so editing one date can cascade forward by the
        // same gap. Operator can still adjust dates per-shipment as
        // actuals come in. These act as fallbacks; user-saved overrides
        // live on config.stageDefaults.
        const SHIP_STAGE_DEFAULTS_V3 = [
            { label: 'Start LC',              gap: 0  },  // anchor
            { label: 'LC ready',              gap: 14 },
            { label: 'Shipped (Left Italy)',  gap: 14 },
            { label: 'LC presented',          gap: 21 },
            { label: 'Landed in Bangladesh',  gap: 70 },
            { label: 'Left Bangladesh',       gap: 42 },
            { label: 'Arrived in Tauranga',   gap: 50 },
        ];

        function getStageDefaults(config) {
            const saved = config && Array.isArray(config.stageDefaults) ? config.stageDefaults : null;
            if (!saved || saved.length !== SHIP_STAGE_DEFAULTS_V3.length) return SHIP_STAGE_DEFAULTS_V3;
            return SHIP_STAGE_DEFAULTS_V3.map((d, i) => ({
                label: d.label,
                gap: Number(saved[i]?.gap) >= 0 ? Number(saved[i].gap) : d.gap,
            }));
        }

        // Calendar-day arithmetic in UTC so the result doesn't depend on the
        // browser's zone (local midnight in NZ is the previous UTC day,
        // which used to land every projected stage a day early).
        function addDaysIso(iso, days) {
            if (!iso) return '';
            const d = new Date(iso + 'T00:00:00Z');
            if (isNaN(d)) return '';
            d.setUTCDate(d.getUTCDate() + days);
            return d.toISOString().slice(0, 10);
        }

        // Later stages that aren't ticked follow the stage before them by
        // their default gap; ticked stages keep the date they happened.
        function cascadeStageDates(ms, fromIdx, stageDefaults) {
            let prev = ms[fromIdx] && ms[fromIdx].date;
            if (!prev) return ms;
            return ms.map((m, i) => {
                if (i <= fromIdx) return m;
                if (m.done && m.date) { prev = m.date; return m; }
                prev = addDaysIso(prev, Number(stageDefaults[i]?.gap) || 0);
                return { ...m, date: prev };
            });
        }

        function defaultMilestonesV3(startDate, defaults = SHIP_STAGE_DEFAULTS_V3) {
            let cum = 0;
            return defaults.map((m, i) => {
                cum += i === 0 ? 0 : (Number(m.gap) || 0);
                return {
                    label: m.label,
                    date:  startDate ? addDaysIso(startDate, cum) : '',
                    done:  i === 0 ? !!startDate : false,
                };
            });
        }

        // Arrival month is the YYYY-MM of the final milestone (Arrived
        // in Tauranga) so the forecast can still group shipments by ETA.
        function ymFromStartDate(startDate, defaults = SHIP_STAGE_DEFAULTS_V3) {
            const totalDays = defaults.slice(1).reduce((s, m) => s + (Number(m.gap) || 0), 0);
            const arrival = addDaysIso(startDate, totalDays);
            return arrival ? arrival.slice(0, 7) : '';
        }

        // Derived weights from the three primary inputs (whiteRawKg,
        // colourRawKg, wastePct — the values that appear on the supplier's
        // bill of lading). netKg / whitePct are computed from these so the
        // existing per-kg cost lines (which multiply against derived.whiteKg
        // / colourKg / yieldKg) keep working without schema churn.
        function computeShipDerivedV3(s) {
            const whiteRawKg  = Number(s.whiteRawKg) || 0;
            const colourRawKg = Number(s.colourRawKg) || 0;
            const wastePct    = clampPct(s.wastePct, 10);
            const netKg       = whiteRawKg + colourRawKg;
            const whitePct    = netKg > 0 ? (whiteRawKg / netKg) * 100 : 0;
            const colourPct   = netKg > 0 ? (colourRawKg / netKg) * 100 : 0;
            const yieldPct    = 100 - wastePct;
            const yieldKg     = netKg * yieldPct / 100;
            const whiteKg     = whiteRawKg * yieldPct / 100;
            const colourKg    = colourRawKg * yieldPct / 100;
            return { whiteRawKg, colourRawKg, netKg, whitePct, colourPct, wastePct, yieldPct, yieldKg, whiteKg, colourKg };
        }
        function clampPct(v, fallback) {
            if (v === undefined || v === null || v === '') return fallback;
            const n = Number(v);
            if (!Number.isFinite(n)) return fallback;
            return Math.max(0, Math.min(100, n));
        }

        function fixedLineNzdV3(def, line, derived, forex) {
            if (!line) return 0;
            let amount = 0;
            if (def.kind === 'flat')            amount = Number(line.amount) || 0;
            else if (def.kind === 'perKg') {
                // Fallback: entries saved before flat→perKg migration stored `amount`;
                // treat it as the per-kg rate so old records aren't silently zeroed.
                const rate = line.rate != null ? Number(line.rate) : Number(line.amount) || 0;
                amount = rate * (Number(derived[def.kgField]) || 0);
            }
            else if (def.kind === 'allocation') amount = (Number(line.allocFactor) || 0) * (Number(line.annualAmount) || 0);
            if (!amount) return 0;
            const ccy = line.ccy || def.defaultCcy;
            if (ccy === 'NZD') return amount;
            const rate = forex[ccy];
            return rate ? amount / rate : amount;
        }

        // A line's Actual NZD is what has been paid on it (Raw Product's
        // "Actual paid (NZD)" covers that whole section); a line ticked paid
        // with no actual counts at its estimate (rate × kg at today's exchange
        // rate); what's left on an unticked line is its estimate less what's
        // been paid. total = paid + outstanding: the actual once paid, the
        // estimate until then — the landed cost, the same rule as
        // import/_cost.js (lineCost). estimate: every line at its estimate.
        const actualOf = v => (v === '' || v == null || !Number.isFinite(Number(v)) || Number(v) === 0) ? null : Number(v);
        function moneyOf(est, act, ticked) {
            const paid = act != null ? act : ticked ? est : 0;
            let left = ticked ? 0 : est - (act || 0);
            left = est >= 0 ? Math.max(0, left) : Math.min(0, left);
            return { paid, left };
        }
        function computeShipTotalsV3(s, forex) {
            const derived = computeShipDerivedV3(s);
            const sectionTotals = { raw: 0, bangladesh: 0, freight: 0, misc: 0 };
            const sectionPaid   = { raw: 0, bangladesh: 0, freight: 0, misc: 0 };
            const sectionLeft   = { raw: 0, bangladesh: 0, freight: 0, misc: 0 };
            const rawActual = actualOf((s.sectionActuals || {}).raw);
            let rawAllTicked = true;
            const add = (sec, est, act, ticked) => {
                sectionTotals[sec] += est;
                if (sec === 'raw' && rawActual != null) { if (est && !ticked) rawAllTicked = false; return; }
                const m = moneyOf(est, act, ticked);
                sectionPaid[sec] += m.paid;
                sectionLeft[sec] += m.left;
            };
            for (const def of FIXED_LINE_SCHEMA_V3) {
                const line = (s.fixedLines || {})[def.key];
                add(def.section, fixedLineNzdV3(def, line, derived, forex), actualOf(line?.actual), !!line?.paid);
            }
            for (const l of (s.extraLines || [])) {
                const sec = l.section;
                if (!(sec in sectionTotals)) continue;
                const kg  = l.kind === 'perKg' ? (Number(derived[l.kgField || 'netKg']) || 0) : 0;
                const raw = l.kind === 'flat' ? (Number(l.amount) || 0) : (Number(l.rate) || 0) * kg;
                const ccy = l.ccy || 'NZD';
                const nzd = !raw ? 0 : ccy === 'NZD' ? raw : (forex[ccy] ? raw / forex[ccy] : raw);
                if (!nzd && actualOf(l.actual) == null) continue;
                add(sec, nzd, actualOf(l.actual), !!l.paid);
            }
            if (rawActual != null) {
                const m = moneyOf(sectionTotals.raw, rawActual, rawAllTicked);
                sectionPaid.raw = m.paid;
                sectionLeft.raw = m.left;
            }
            const sum = o => o.raw + o.bangladesh + o.freight + o.misc;
            const paid = sum(sectionPaid), outstanding = sum(sectionLeft), total = paid + outstanding;
            const sectionCost = Object.fromEntries(Object.keys(sectionTotals).map(k => [k, sectionPaid[k] + sectionLeft[k]]));
            const ppkgYield = derived.yieldKg > 0 ? total / derived.yieldKg : 0;
            return { sectionTotals: sectionCost, sectionEstimates: sectionTotals, sectionPaid, total, estimate: sum(sectionTotals), paid, outstanding, expected: total, derived, ppkgYield };
        }

        // Render one rigid line as a table row. Per-kg lines show their rate
        // and the auto-computed total (kg × rate); flat lines just show the
        // amount. Both still expose ccy + paid + paidVia.
        function buildFixedRowHtml(s, def, forex) {
            const line = fixedLineFor(s, def.key) || {};
            const nzd  = fixedLineNzd(def, line, s, forex);
            const ccy  = line.ccy || def.defaultCcy;
            const labelText = line.labelOverride || def.label;

            let amountCellInner = '';
            if (def.kind === 'flat') {
                const amt = line.amount != null ? line.amount : '';
                amountCellInner = `<input class="ship-fix-num" data-f="amount" type="number" value="${amt}" placeholder="0" step="0.01" min="0">`;
            } else {
                // perKg or rawProduct — show rate, with the multiplier in the kg cell
                const rate = line.rate != null ? line.rate : '';
                amountCellInner = `<input class="ship-fix-num" data-f="rate" type="number" value="${rate}" placeholder="0" step="0.01" min="0"><span class="ship-fix-unit">/kg</span>`;
            }

            const ccySelect = `<select class="ship-fix-ccy" data-f="ccy">
                ${CCYS_FIXED.map(c => `<option${c === ccy ? ' selected' : ''}>${c}</option>`).join('')}
            </select>`;

            // For per-kg lines, show the multiplier (own kg or shipment kg) and the local-ccy total;
            // for flat lines, this column is blank.
            let multCell = '';
            if (def.kind === 'rawProduct') {
                const ownKg = Number(s[def.kgField]) || 0;
                const localTotal = (Number(line.rate) || 0) * ownKg;
                multCell = `<span class="ship-fix-mult">× ${ownKg.toLocaleString('en-NZ')} kg</span>` +
                           (localTotal > 0 ? `<span class="ship-fix-localtotal">= ${localTotal.toLocaleString('en-NZ',{maximumFractionDigits:2})} ${ccy}</span>` : '');
            } else if (def.kind === 'perKg') {
                const shipKg = Number(s.kg) || 0;
                const localTotal = (Number(line.rate) || 0) * shipKg;
                multCell = `<span class="ship-fix-mult">× ${shipKg.toLocaleString('en-NZ')} kg</span>` +
                           (localTotal > 0 ? `<span class="ship-fix-localtotal">= ${localTotal.toLocaleString('en-NZ',{maximumFractionDigits:2})} ${ccy}</span>` : '');
            }

            const liveFx = ccy && ccy !== 'NZD' && forex[ccy];

            const labelCell = def.editableLabel
                ? `<input class="ship-fix-label-inp" data-f="labelOverride" value="${escHtml(labelText)}" placeholder="${escHtml(def.label)}">`
                : escHtml(labelText);

            return `<tr class="ship-fix-row${line.paid ? ' ship-fix-row--paid' : ''}" data-ship-id="${escHtml(s.id)}" data-line-key="${escHtml(def.key)}">
                <td class="ship-fix-td-label">${labelCell}</td>
                <td class="ship-fix-td-amt">${amountCellInner}${ccySelect}</td>
                <td class="ship-fix-td-mult">${multCell}</td>
                <td class="ship-fix-td-nzd">
                    ${nzd > 0 ? `<span>$${Math.round(nzd).toLocaleString('en-NZ')}</span>` : '<span class="ship-fix-nil">—</span>'}
                    ${liveFx ? `<span class="ship-fix-fxtag">${forex[ccy].toFixed(4)}</span>` : ''}
                </td>
                <td class="ship-fix-td-paidvia"><input class="ship-fix-paidvia" data-f="paidVia" value="${escHtml(line.paidVia || '')}" placeholder="Paid via…"></td>
                <td class="ship-fix-td-chk"><input type="checkbox" class="ship-fix-paid" ${line.paid ? 'checked' : ''} title="Paid"></td>
            </tr>`;
        }

        function buildFixedSectionHtml(s, sectionKey, forex) {
            const sec   = SHIP_SECTIONS.find(x => x.key === sectionKey);
            const defs  = FIXED_LINE_SCHEMA.filter(d => d.section === sectionKey);
            const totals = computeShipTotalsNew(s, forex);
            const subtotal = totals.sectionTotals[sectionKey] || 0;

            return `<div class="ship-fix-section" data-section="${escHtml(sectionKey)}">
                <div class="ship-fix-section-hd">
                    <span class="ship-fix-section-dot" style="background:${sec.colour}"></span>
                    <span class="ship-fix-section-name">${sec.label}</span>
                    <span class="ship-fix-section-sum">${subtotal > 0 ? '$' + Math.round(subtotal).toLocaleString('en-NZ') : '—'}</span>
                </div>
                <table class="ship-fix-table">
                    <thead><tr>
                        <th>Line</th>
                        <th class="ship-fix-th-amt">Amount</th>
                        <th class="ship-fix-th-mult"></th>
                        <th class="ship-fix-th-nzd">≈&thinsp;NZD</th>
                        <th class="ship-fix-th-paidvia">Paid Via</th>
                        <th class="ship-fix-th-chk" title="Paid">✓</th>
                    </tr></thead>
                    <tbody>${defs.map(d => buildFixedRowHtml(s, d, forex)).join('')}</tbody>
                </table>
            </div>`;
        }

        // Other Costs — the only freeform section. Reuses costLines on the
        // shipment so the existing add/delete/save handlers Just Work.
        function buildOtherSectionHtml(s, forex) {
            const sec   = SHIP_SECTIONS.find(x => x.key === 'other');
            const lines = s.costLines || [];
            const subtotal = lines.reduce((t, l) => t + otherLineNzd(l, forex), 0);

            const rowsHtml = lines.map(l => {
                const nzd = otherLineNzd(l, forex);
                const liveFx = l.ccy && l.ccy !== 'NZD' && forex[l.ccy];
                return `<tr class="imp-cl-row${l.paid ? ' imp-cl-paid-row' : ''}" data-ship-id="${escHtml(s.id)}" data-line-id="${escHtml(l.id)}">
                    <td><input class="imp-cl-field imp-cl-inp" data-f="desc" value="${escHtml(l.desc || '')}" placeholder="Description…"></td>
                    <td class="imp-cl-td-amt">
                        <input class="imp-cl-field imp-cl-num" data-f="amount" type="number" value="${l.amount != null ? l.amount : ''}" placeholder="0" step="0.01" min="0">
                        <select class="imp-cl-field imp-cl-ccy" data-f="ccy">
                            ${CCYS_FIXED.map(c => `<option${c === (l.ccy || 'NZD') ? ' selected' : ''}>${c}</option>`).join('')}
                        </select>
                    </td>
                    <td class="imp-cl-td-nzd">
                        ${nzd > 0 ? `<span>$${Math.round(nzd).toLocaleString('en-NZ')}</span>` : '<span class="imp-cl-nil">—</span>'}
                        ${liveFx ? `<span class="imp-cl-fxtag">${forex[l.ccy].toFixed(4)}</span>` : ''}
                    </td>
                    <td><input class="imp-cl-field imp-cl-inp imp-cl-paidvia" data-f="paidVia" value="${escHtml(l.paidVia || '')}" placeholder="Paid via…"></td>
                    <td class="imp-cl-td-chk">
                        <input type="checkbox" class="imp-cl-paid" data-ship-id="${escHtml(s.id)}" data-line-id="${escHtml(l.id)}" ${l.paid ? 'checked' : ''} title="Paid">
                    </td>
                    <td><button class="imp-cl-del" data-ship-id="${escHtml(s.id)}" data-line-id="${escHtml(l.id)}" title="Remove">×</button></td>
                </tr>`;
            }).join('');

            return `<div class="ship-fix-section" data-section="other">
                <div class="ship-fix-section-hd">
                    <span class="ship-fix-section-dot" style="background:${sec.colour}"></span>
                    <span class="ship-fix-section-name">${sec.label}</span>
                    <span class="ship-fix-section-sum">${subtotal > 0 ? '$' + Math.round(subtotal).toLocaleString('en-NZ') : '—'}</span>
                    <button class="imp-cl-add-line btn-link" data-ship-id="${escHtml(s.id)}" data-cat="Other">+ line</button>
                </div>
                ${lines.length ? `<table class="imp-cl-table">
                    <thead><tr>
                        <th>Description</th>
                        <th class="imp-cl-th-amt">Amount</th>
                        <th class="imp-cl-th-nzd">≈&thinsp;NZD</th>
                        <th class="imp-cl-th-paidvia">Paid Via</th>
                        <th class="imp-cl-th-chk" title="Paid">✓</th>
                        <th style="width:18px"></th>
                    </tr></thead>
                    <tbody>${rowsHtml}</tbody>
                </table>` : '<p class="ship-fix-other-empty">No other costs yet — interest, rubbish, bank fees, etc.</p>'}
            </div>`;
        }

        // ── V3 row + section builders ────────────────────────────────────
        // Cost-line row in the V3 detail breakdown. Columns are split so
        // each cell holds a single concept (units, rate, ccy, subtotal, NZD)
        // — keeps numbers right-aligned and prevents the old
        // amount+ccy+mult cluster from drifting out of column.
        function buildFixedRowHtmlV3(s, def, derived, forex, showActuals) {
            const line = (s.fixedLines || {})[def.key] || {};
            const nzd  = fixedLineNzdV3(def, line, derived, forex);
            const ccy  = line.ccy || def.defaultCcy;
            const labelText = line.labelOverride || def.label;

            const minAttr = def.allowNegative ? '' : ' min="0"';

            let unitsCellInner = '<span class="ship-fix-nil">—</span>';
            let costCellInner = '';
            let localTotal = 0;

            if (def.kind === 'flat') {
                const amt = line.amount != null ? line.amount : '';
                costCellInner = `<input class="ship-fix-num" data-f="amount" type="number" value="${amt}" placeholder="0" step="0.01"${minAttr}>`;
                localTotal = Number(line.amount) || 0;
            } else if (def.kind === 'perKg') {
                const kg = Number(derived[def.kgField]) || 0;
                unitsCellInner = `<span class="ship-fix-units">${kg.toLocaleString('en-NZ', { maximumFractionDigits: 0 })}</span><span class="ship-fix-units-unit">kg</span>`;
                const rate = line.rate != null ? line.rate : '';
                costCellInner = `<input class="ship-fix-num" data-f="rate" type="number" value="${rate}" placeholder="0" step="0.0001" min="0"><span class="ship-fix-unit">/kg</span>`;
                localTotal = (Number(line.rate) || 0) * kg;
            } else if (def.kind === 'allocation') {
                const af = line.allocFactor != null ? line.allocFactor : '';
                unitsCellInner = `<input class="ship-fix-num ship-fix-num--alloc" data-f="allocFactor" type="number" value="${af}" placeholder="0.67" step="0.01" min="0" title="Allocation factor"><span class="ship-fix-units-unit">×</span>`;
                const aa = line.annualAmount != null ? line.annualAmount : '';
                costCellInner = `<input class="ship-fix-num" data-f="annualAmount" type="number" value="${aa}" placeholder="annual" step="0.01" min="0" title="Annual amount"><span class="ship-fix-unit">/yr</span>`;
                localTotal = (Number(line.allocFactor) || 0) * (Number(line.annualAmount) || 0);
            }

            const ccyPill = `<select class="ship-fix-ccy" data-f="ccy">
                ${CCYS_FIXED.map(c => `<option${c === ccy ? ' selected' : ''}>${c}</option>`).join('')}
            </select>`;

            const subDisplay = localTotal
                ? `<span>${localTotal.toLocaleString('en-NZ', { maximumFractionDigits: 2 })}</span>`
                : '<span class="ship-fix-nil">—</span>';

            const nzdDisplay = (() => {
                if (nzd === 0) return '<span class="ship-fix-nil">—</span>';
                const sign = nzd < 0 ? '-' : '';
                return `<span${nzd < 0 ? ' class="ship-fix-neg"' : ''}>${sign}$${Math.round(Math.abs(nzd)).toLocaleString('en-NZ')}</span>`;
            })();

            let actualCells = '';
            if (showActuals) {
                const actual = line.actual != null ? line.actual : '';
                const variance = line.actual != null && nzd != null ? line.actual - nzd : null;
                const varDisplay = variance == null ? '<span class="ship-fix-nil">—</span>'
                    : `<span class="ship-var${variance > 0.5 ? ' ship-var--over' : variance < -0.5 ? ' ship-var--under' : ''}">${variance >= 0 ? '+' : ''}$${Math.round(variance).toLocaleString('en-NZ')}</span>`;
                actualCells = `
                <td class="ship-fix-td-actual"><input class="ship-fix-num" data-f="actual" type="number" value="${actual}" placeholder="—" step="1" min="0"></td>
                <td class="ship-fix-td-var">${varDisplay}</td>`;
            }

            return `<tr class="ship-fix-row${line.paid ? ' ship-fix-row--paid' : ''}" data-ship-id="${escHtml(s.id)}" data-line-key="${escHtml(def.key)}">
                <td class="ship-fix-td-label"><input class="ship-fix-label-inp" data-f="labelOverride" value="${escHtml(labelText)}" placeholder="${escHtml(def.label)}"></td>
                <td class="ship-fix-td-units">${unitsCellInner}</td>
                <td class="ship-fix-td-cost">${costCellInner}</td>
                <td class="ship-fix-td-ccy">${ccyPill}</td>
                <td class="ship-fix-td-sub">${subDisplay}</td>
                <td class="ship-fix-td-nzd">${nzdDisplay}</td>
                ${actualCells}
                <td class="ship-fix-td-chk"><input type="checkbox" class="ship-fix-paid" ${line.paid ? 'checked' : ''} title="Paid"></td>
            </tr>`;
        }

        function buildFixedSectionHtmlV3(s, sectionKey, totals, forex) {
            const sec         = SHIP_SECTIONS_V3.find(x => x.key === sectionKey);
            const defs        = FIXED_LINE_SCHEMA_V3.filter(d => d.section === sectionKey);
            const extras      = (s.extraLines || []).filter(l => l.section === sectionKey);
            const subtotal    = totals.sectionTotals[sectionKey] || 0;
            const derived     = totals.derived;
            const showActuals = sectionKey === 'bangladesh' || sectionKey === 'freight';
            const subDisp     = subtotal === 0 ? '—' :
                (subtotal < 0 ? '-' : '') + '$' + Math.round(Math.abs(subtotal)).toLocaleString('en-NZ');

            const extraRowsHtml = extras.map(l => {
                const kg = l.kind === 'perKg' ? (Number(derived[l.kgField || 'netKg']) || 0) : 0;
                const localTotal = l.kind === 'flat' ? (Number(l.amount) || 0) : (Number(l.rate) || 0) * kg;
                const ccy = l.ccy || 'NZD';
                const nzd = (() => {
                    if (!localTotal) return 0;
                    if (ccy === 'NZD') return localTotal;
                    return forex[ccy] ? localTotal / forex[ccy] : localTotal;
                })();

                let unitsCellInner = '<span class="ship-fix-nil">—</span>';
                let costCellInner  = '';
                if (l.kind === 'flat') {
                    costCellInner = `<input class="ship-fix-num" data-f="amount" type="number" value="${l.amount != null ? l.amount : ''}" placeholder="0" step="0.01" min="0">`;
                } else {
                    unitsCellInner = `<span class="ship-fix-units">${kg.toLocaleString('en-NZ', { maximumFractionDigits: 0 })}</span><span class="ship-fix-units-unit">kg</span>`;
                    costCellInner  = `<input class="ship-fix-num" data-f="rate" type="number" value="${l.rate != null ? l.rate : ''}" placeholder="0" step="0.0001" min="0"><span class="ship-fix-unit">/kg</span>`;
                }

                const subDisplay = localTotal
                    ? `<span>${localTotal.toLocaleString('en-NZ', { maximumFractionDigits: 2 })}</span>`
                    : '<span class="ship-fix-nil">—</span>';
                const nzdDisplay = nzd === 0 ? '<span class="ship-fix-nil">—</span>'
                    : `<span>$${Math.round(nzd).toLocaleString('en-NZ')}</span>`;
                const ccySelect = `<select class="ship-fix-ccy" data-f="ccy">
                    ${CCYS_FIXED.map(c => `<option${c === ccy ? ' selected' : ''}>${c}</option>`).join('')}
                </select>`;

                let extraActualCells = '';
                if (showActuals) {
                    const actual = l.actual != null ? l.actual : '';
                    const variance = l.actual != null && nzd != null ? l.actual - nzd : null;
                    const varDisplay = variance == null ? '<span class="ship-fix-nil">—</span>'
                        : `<span class="ship-var${variance > 0.5 ? ' ship-var--over' : variance < -0.5 ? ' ship-var--under' : ''}">${variance >= 0 ? '+' : ''}$${Math.round(variance).toLocaleString('en-NZ')}</span>`;
                    extraActualCells = `
                    <td class="ship-fix-td-actual"><input class="ship-fix-num" data-f="actual" type="number" value="${actual}" placeholder="—" step="1" min="0"></td>
                    <td class="ship-fix-td-var">${varDisplay}</td>`;
                }

                return `<tr class="ship-fix-row ship-extra-row${l.paid ? ' ship-fix-row--paid' : ''}" data-ship-id="${escHtml(s.id)}" data-extra-id="${escHtml(l.id)}">
                    <td class="ship-fix-td-label">
                        <input class="ship-fix-label-inp" data-f="label" value="${escHtml(l.label || '')}" placeholder="Description…">
                        <button class="ship-extra-del btn-link" data-ship-id="${escHtml(s.id)}" data-extra-id="${escHtml(l.id)}" title="Remove">×</button>
                    </td>
                    <td class="ship-fix-td-units">${unitsCellInner}</td>
                    <td class="ship-fix-td-cost">${costCellInner}</td>
                    <td class="ship-fix-td-ccy">${ccySelect}</td>
                    <td class="ship-fix-td-sub">${subDisplay}</td>
                    <td class="ship-fix-td-nzd">${nzdDisplay}</td>
                    ${extraActualCells}
                    <td class="ship-fix-td-chk"><input type="checkbox" class="ship-fix-paid" ${l.paid ? 'checked' : ''} title="Paid"></td>
                </tr>`;
            }).join('');

            const actualHeaders = showActuals
                ? '<th class="ship-fix-th-actual">Actual NZD</th><th class="ship-fix-th-var">Var</th>'
                : '';

            // Raw Product: section-level actual paid field below the table
            let sectionFooter = '';
            if (sectionKey === 'raw') {
                const rawActual  = (s.sectionActuals || {}).raw;
                const rawEst     = (totals.sectionEstimates || totals.sectionTotals).raw || 0;   // variance against the estimate
                const variance   = rawActual != null ? rawActual - rawEst : null;
                const varDisplay = variance == null ? '' :
                    `<span class="ship-var${variance > 0.5 ? ' ship-var--over' : variance < -0.5 ? ' ship-var--under' : ''}">${variance >= 0 ? '+' : ''}$${Math.round(variance).toLocaleString('en-NZ')}</span>`;
                sectionFooter = `<div class="ship-sec-actual-row">
                    <span class="ship-sec-actual-lbl">Actual paid (NZD)</span>
                    <input class="ship-section-actual-inp imp-url-input" data-ship-id="${escHtml(s.id)}" data-section="raw" type="number" value="${rawActual ?? ''}" placeholder="—" step="1" min="0">
                    ${varDisplay}
                </div>`;
            }

            return `<div class="ship-fix-section" data-section="${escHtml(sectionKey)}">
                <div class="ship-fix-section-hd">
                    <span class="ship-fix-section-dot" style="background:${sec.colour}"></span>
                    <span class="ship-fix-section-name">${sec.label}</span>
                    <span class="ship-fix-section-sum">${subDisp}</span>
                </div>
                <table class="ship-fix-table ship-fix-table--v3">
                    <thead><tr>
                        <th class="ship-fix-th-line">Line Item</th>
                        <th class="ship-fix-th-units">Units</th>
                        <th class="ship-fix-th-cost">Cost / Unit</th>
                        <th class="ship-fix-th-ccy">Ccy</th>
                        <th class="ship-fix-th-sub">Sub-total</th>
                        <th class="ship-fix-th-nzd">≈&thinsp;NZD</th>
                        ${actualHeaders}
                        <th class="ship-fix-th-chk" title="Paid">✓</th>
                    </tr></thead>
                    <tbody>
                        ${defs.map(d => buildFixedRowHtmlV3(s, d, derived, forex, showActuals)).join('')}
                        ${extraRowsHtml}
                    </tbody>
                </table>
                ${sectionFooter}
            </div>`;
        }

        function buildPctChartHtmlV3(sectionTotals, total) {
            const id = 'ship-pct-' + Math.random().toString(36).slice(2, 9);
            const labels = SHIP_SECTIONS_V3.map(s => s.label);
            const data   = SHIP_SECTIONS_V3.map(s => Math.max(0, sectionTotals[s.key] || 0));
            const colors = SHIP_SECTIONS_V3.map(s => s.colour);

            window._chartQ = window._chartQ || {};
            window._chartQ[id] = {
                type: 'doughnut',
                data: { labels, datasets: [{ data, backgroundColor: colors, borderWidth: 0, hoverOffset: 6 }] },
                options: {
                    responsive: true,
                    maintainAspectRatio: false,
                    cutout: '62%',
                    animation: { animateRotate: true, animateScale: false, duration: 350 },
                    plugins: {
                        legend: { display: false },
                        tooltip: {
                            callbacks: {
                                label: ctx => {
                                    const v = ctx.parsed;
                                    const pct = total > 0 ? ((v / total) * 100).toFixed(1) + '%' : '—';
                                    return ` ${ctx.label}: $${Math.round(v).toLocaleString('en-NZ')} (${pct})`;
                                },
                            },
                        },
                    },
                },
            };

            const legend = SHIP_SECTIONS_V3.map(sec => {
                const v = sectionTotals[sec.key] || 0;
                const pct = total > 0 ? ((v / total) * 100).toFixed(1) + '%' : '—';
                return `<div class="ship-pct-legend-row">
                    <span class="ship-pct-legend-dot" style="background:${sec.colour}"></span>
                    <span class="ship-pct-legend-name">${sec.label}</span>
                    <span class="ship-pct-legend-pct">${pct}</span>
                </div>`;
            }).join('');

            return `<aside class="ship-pct-chart">
                <h4 class="ship-pct-title">% of Total</h4>
                <div class="ship-pct-canvas-wrap">
                    <canvas data-chart-id="${id}"></canvas>
                    <div class="ship-pct-canvas-center">
                        <div class="ship-pct-canvas-total">${total > 0 ? '$' + Math.round(total).toLocaleString('en-NZ') : '$0'}</div>
                        <div class="ship-pct-canvas-label">total</div>
                    </div>
                </div>
                <div class="ship-pct-legend">${legend}</div>
            </aside>`;
        }

        // ── Shipment Analytics ─────────────────────────────────────────
        // Aggregates the shipment fleet from three angles. Cost/Kg and
        // %-of-Total skip historical shipments (no cost data); the
        // timeline grid includes them since their dates are populated.
        function diffDays(aIso, bIso) {
            if (!aIso || !bIso) return null;
            const a = new Date(aIso + 'T00:00:00');
            const b = new Date(bIso + 'T00:00:00');
            if (isNaN(a) || isNaN(b)) return null;
            return Math.round((b - a) / 86400000);
        }

        function buildShipAnalyticsSection(allShips, forex, stageDefaults) {
            const v3       = allShips.filter(s => s.schema === 3);
            const v3Cost   = v3.filter(s => !s.historical);
            // Latest shipments first (highest seq number)
            const v3Sorted = [...v3].sort((a, b) => (Number(b.seq) || 0) - (Number(a.seq) || 0));
            const sortedCost = [...v3Cost].sort((a, b) => (Number(b.seq) || 0) - (Number(a.seq) || 0));

            // ── Cost/Kg + Waste table ────────────────────────────────────
            let totYield = 0, totCost = 0, totWaste = 0, wasteN = 0;
            const costRows = sortedCost.map((s, i) => {
                const t = computeShipTotalsV3(s, forex);
                const yieldKg = t.derived.yieldKg;
                const cost    = t.total;
                const ppkg    = yieldKg > 0 ? cost / yieldKg : 0;
                const waste   = t.derived.wastePct || 0;
                totYield += yieldKg;
                totCost  += cost;
                if (waste > 0) { totWaste += waste; wasteN++; }
                return `<tr${i >= 3 ? ' class="sa-row-extra"' : ''}>
                    <td class="sa-td-ship">#${s.seq}</td>
                    <td class="sa-td-num">${fmtFull(yieldKg)}</td>
                    <td class="sa-td-num">$${fmtFull(cost)}</td>
                    <td class="sa-td-num sa-td-emph">$${ppkg.toFixed(2)}</td>
                    <td class="sa-td-num">${waste.toFixed(1)}%</td>
                </tr>`;
            }).join('');
            const avgPpkg  = totYield > 0 ? totCost / totYield : 0;
            const avgWaste = wasteN > 0 ? totWaste / wasteN : 0;
            const costFoot = sortedCost.length ? `<tr class="sa-tr-foot">
                <td class="sa-td-ship">Fleet</td>
                <td class="sa-td-num">${fmtFull(totYield)}</td>
                <td class="sa-td-num">$${fmtFull(totCost)}</td>
                <td class="sa-td-num sa-td-emph">$${avgPpkg.toFixed(2)}</td>
                <td class="sa-td-num">${avgWaste.toFixed(1)}%</td>
            </tr>` : '';
            const costTable = sortedCost.length ? `<table class="sa-table">
                <thead><tr>
                    <th>Shipment</th>
                    <th class="sa-th-num">Yield kg</th>
                    <th class="sa-th-num">Cost NZD</th>
                    <th class="sa-th-num">$ / kg</th>
                    <th class="sa-th-num">Waste %</th>
                </tr></thead>
                <tbody>${costRows}</tbody>
                <tfoot>${costFoot}</tfoot>
            </table>` : '<p class="wh-empty" style="margin:0">No V3 shipments with cost data yet.</p>';

            // ── Shipping Timelines: gap days between consecutive stages ─
            // Skip the first stage (Start LC = anchor); show 6 deltas.
            const stageLabels = (stageDefaults || SHIP_STAGE_DEFAULTS_V3).map(d => d.label);
            const gapHeaders = stageLabels.slice(1).map(lbl =>
                `<th class="sa-th-num" title="${escHtml(lbl)}">${escHtml(lbl.split(' ')[0])}</th>`
            ).join('');

            const dated = v3Sorted.filter(s => (s.milestones || []).filter(m => m.date).length >= 2);
            const gapsByCol = stageLabels.slice(1).map(() => []);
            const tlRows = dated.map((s, i) => {
                const ms = s.milestones || [];
                let totalDays = 0, anyTotal = false;
                const cells = stageLabels.slice(1).map((_, j) => {
                    const prev = ms[j]?.date, curr = ms[j + 1]?.date;
                    const d = diffDays(prev, curr);
                    if (d != null) { gapsByCol[j].push(d); totalDays += d; anyTotal = true; }
                    return d == null ? '<td class="sa-td-num sa-td-na">—</td>' : `<td class="sa-td-num">${d}d</td>`;
                }).join('');
                const totalCell = anyTotal ? `<td class="sa-td-num sa-td-emph">${totalDays}d</td>` : '<td class="sa-td-num sa-td-na">—</td>';
                const tag = s.historical ? '<span class="sa-tag-hist">historical</span>' : '';
                return `<tr${i >= 3 ? ' class="sa-row-extra"' : ''}><td class="sa-td-ship">#${s.seq}${tag}</td>${cells}${totalCell}</tr>`;
            }).join('');
            const avgRow = (() => {
                if (!dated.length) return '';
                let totalAvg = 0, hasTotalAvg = false;
                const cells = gapsByCol.map(arr => {
                    if (!arr.length) return '<td class="sa-td-num sa-td-na">—</td>';
                    const m = arr.reduce((s, v) => s + v, 0) / arr.length;
                    totalAvg += m; hasTotalAvg = true;
                    return `<td class="sa-td-num">${m.toFixed(0)}d</td>`;
                }).join('');
                const total = hasTotalAvg ? `<td class="sa-td-num sa-td-emph">${totalAvg.toFixed(0)}d</td>` : '<td class="sa-td-num sa-td-na">—</td>';
                return `<tr class="sa-tr-foot"><td class="sa-td-ship">Average</td>${cells}${total}</tr>`;
            })();
            const defaultsRow = (() => {
                const sd = stageDefaults || SHIP_STAGE_DEFAULTS_V3;
                let total = 0;
                const cells = sd.slice(1).map(g => { total += g.gap; return `<td class="sa-td-num sa-td-default">${g.gap}d</td>`; }).join('');
                return `<tr class="sa-tr-foot sa-tr-default"><td class="sa-td-ship">Default</td>${cells}<td class="sa-td-num sa-td-emph sa-td-default">${total}d</td></tr>`;
            })();
            const tlTable = dated.length ? `<table class="sa-table">
                <thead><tr>
                    <th>Shipment</th>
                    ${gapHeaders}
                    <th class="sa-th-num">Total</th>
                </tr></thead>
                <tbody>${tlRows}</tbody>
                <tfoot>${avgRow}${defaultsRow}</tfoot>
            </table>` : '<p class="wh-empty" style="margin:0">Need at least 2 dated stages on a shipment to show timeline gaps.</p>';

            // ── % of Total stacked bars ────────────────────────────────
            const pctRows = sortedCost.map((s, i) => {
                const extraCls = i >= 3 ? ' sa-row-extra' : '';
                const t = computeShipTotalsV3(s, forex);
                const total = t.total;
                if (total <= 0) return `<div class="sa-pct-row sa-pct-row--empty${extraCls}">
                    <div class="sa-pct-label">#${s.seq}</div>
                    <div class="sa-pct-bar"><span class="wh-empty" style="font-size:0.75rem">no cost data</span></div>
                </div>`;
                const segs = SHIP_SECTIONS_V3.map(sec => {
                    const v = t.sectionTotals[sec.key] || 0;
                    if (v <= 0) return '';
                    const pct = (v / total) * 100;
                    return `<div class="sa-pct-seg" style="width:${pct.toFixed(2)}%;background:${sec.colour}"
                        title="${escHtml(sec.label)}: $${fmtFull(v)} (${pct.toFixed(1)}%)"></div>`;
                }).join('');
                return `<div class="sa-pct-row${extraCls}">
                    <div class="sa-pct-label">#${s.seq}</div>
                    <div class="sa-pct-bar">${segs}</div>
                    <div class="sa-pct-total">$${fmtFull(total)}</div>
                </div>`;
            }).join('');
            const pctLegend = SHIP_SECTIONS_V3.map(sec =>
                `<span class="sa-pct-leg-item"><span class="sa-pct-leg-dot" style="background:${sec.colour}"></span>${escHtml(sec.label)}</span>`
            ).join('');
            const pctBlock = sortedCost.length ? `
                <div class="sa-pct-rows">${pctRows}</div>
                <div class="sa-pct-legend">${pctLegend}</div>
            ` : '<p class="wh-empty" style="margin:0">No V3 shipments with cost data yet.</p>';

            const moreBtn = (n) => n > 3
                ? `<div class="sa-card-foot"><button class="btn-link sa-show-more-btn" data-extra="${n - 3}">Show more (${n - 3})</button></div>`
                : '';

            // ── Cost lines across shipments: every fixed line (and extras by
            //    section) for the latest shipments, in NZD or per yield kg.
            const cmpShips = sortedCost.slice(0, 6);
            const cmpTot   = cmpShips.map(s => computeShipTotalsV3(s, forex));
            const nzdOf = (s, def, t) => fixedLineNzdV3(def, (s.fixedLines || {})[def.key], t.derived, forex);
            const extraOf = (s, sec, t) => (s.extraLines || []).filter(l => l.section === sec).reduce((sum, l) => {
                const kg = l.kind === 'perKg' ? (Number(t.derived[l.kgField || 'netKg']) || 0) : 0;
                const raw = l.kind === 'flat' ? (Number(l.amount) || 0) : (Number(l.rate) || 0) * kg;
                const ccy = l.ccy || 'NZD';
                return sum + (ccy === 'NZD' ? raw : (forex[ccy] ? raw / forex[ccy] : raw));
            }, 0);
            const cell = (v, kg, mode) => {
                if (!(v > 0)) return '<td class="sa-td-num sa-td-na">—</td>';
                return mode === 'kg'
                    ? `<td class="sa-td-num">${kg > 0 ? '$' + (v / kg).toFixed(2) : '—'}</td>`
                    : `<td class="sa-td-num">$${fmtFull(v)}</td>`;
            };
            const linesTableFor = mode => {
                const head = `<thead><tr><th>Line</th>${cmpShips.map(s => `<th class="sa-th-num">#${s.seq}</th>`).join('')}</tr></thead>`;
                let body = '';
                for (const sec of SHIP_SECTIONS_V3) {
                    const defs = FIXED_LINE_SCHEMA_V3.filter(d => d.section === sec.key);
                    body += `<tr class="sa-tr-sec"><td colspan="${cmpShips.length + 1}">${escHtml(sec.label)}</td></tr>`;
                    for (const def of defs) {
                        const vals = cmpShips.map((s, i) => nzdOf(s, def, cmpTot[i]));
                        if (!vals.some(v => v > 0)) continue;
                        body += `<tr><td class="sa-td-ship sa-td-line">${escHtml(def.label)}</td>${vals.map((v, i) => cell(v, cmpTot[i].derived.yieldKg, mode)).join('')}</tr>`;
                    }
                    const extras = cmpShips.map((s, i) => extraOf(s, sec.key, cmpTot[i]));
                    if (extras.some(v => v > 0)) body += `<tr><td class="sa-td-ship sa-td-line">Other (added lines)</td>${extras.map((v, i) => cell(v, cmpTot[i].derived.yieldKg, mode)).join('')}</tr>`;
                    body += `<tr class="sa-tr-sub"><td class="sa-td-ship">${escHtml(sec.label)} subtotal</td>${cmpTot.map(t => cell(t.sectionTotals[sec.key], t.derived.yieldKg, mode)).join('')}</tr>`;
                }
                const foot = `<tfoot><tr class="sa-tr-foot"><td class="sa-td-ship">Total</td>${cmpTot.map(t => cell(t.total, t.derived.yieldKg, mode)).join('')}</tr>
                    <tr class="sa-tr-foot"><td class="sa-td-ship">Yield kg</td>${cmpTot.map(t => `<td class="sa-td-num">${fmtFull(t.derived.yieldKg)}</td>`).join('')}</tr></tfoot>`;
                return `<table class="sa-table sa-lines-table" data-mode="${mode}"${mode === 'kg' ? ' hidden' : ''}>${head}<tbody>${body}</tbody>${foot}</table>`;
            };
            const linesCard = cmpShips.length ? `
                <div class="sa-card">
                    <div class="sa-card-hd">
                        <h3 class="sa-card-title">Cost Lines by Shipment</h3>
                        <span class="sa-card-sub">latest ${cmpShips.length} · <button class="btn-link sa-lines-mode active" data-mode="nzd" type="button">NZD</button> · <button class="btn-link sa-lines-mode" data-mode="kg" type="button">$ / kg</button></span>
                    </div>
                    <div class="sa-card-body sa-card-body--wide">${linesTableFor('nzd')}${linesTableFor('kg')}</div>
                </div>` : '';

            return `
            <div class="cat-section sa-block">
                <div class="sa-hd">
                    <h2 class="cat-title" style="margin:0">Shipment Analytics</h2>
                    <p class="cat-sub" style="margin:0">Compare the fleet across cost efficiency, timing, and cost mix.</p>
                </div>

                <div class="sa-card">
                    <div class="sa-card-hd">
                        <h3 class="sa-card-title">Cost / Kg & Waste %</h3>
                        <span class="sa-card-sub">${sortedCost.length} shipment${sortedCost.length !== 1 ? 's' : ''} · historical excluded</span>
                    </div>
                    <div class="sa-card-body">${costTable}</div>
                    ${moreBtn(sortedCost.length)}
                </div>

                <div class="sa-card">
                    <div class="sa-card-hd">
                        <h3 class="sa-card-title">Shipping Timelines</h3>
                        <span class="sa-card-sub">days between consecutive stages</span>
                    </div>
                    <div class="sa-card-body sa-card-body--wide">${tlTable}</div>
                    ${moreBtn(dated.length)}
                </div>

                ${linesCard}

                <div class="sa-card">
                    <div class="sa-card-hd">
                        <h3 class="sa-card-title">Cost Composition</h3>
                        <span class="sa-card-sub">% of total NZD by section</span>
                    </div>
                    <div class="sa-card-body">${pctBlock}</div>
                    ${moreBtn(sortedCost.length)}
                </div>
            </div>`;
        }

        // Shipment stage timeline. A stage is done only when someone ticks
        // it; the date on a stage that isn't ticked is a projection from the
        // default gaps. Each stage shows one state:
        //   done      ticked (or a later stage is ticked — stages run in order)
        //   overdue   not ticked and its projected date has passed
        //   next      the first stage still to come
        //   upcoming  everything after that
        // The linked LC backs two stages with real dates (its issue date →
        // LC ready, its shipment date → Shipped). They show on the row and
        // tick the stage only when clicked: the last stage books the stock
        // in, so ticks stay a person's call.
        // Map stage label keywords → emoji icon. Checked in order; first match wins.
        const MILESTONE_ICON_MAP = [
            [/italy|left.*bang/i,           '🚢'],
            [/tauranga|new zealand/i,        '🚛'],
            [/land.*bang|arriv.*bang/i,      '🇧🇩'],
            [/lc.*present|presented/i,       '📋'],
            [/lc.*ready/i,                   '🏦'],
            [/start.*lc|lc.*start/i,         '📄'],
            [/customs/i,                     '📦'],
            [/port/i,                        '⚓'],
        ];
        function milestoneIcon(label) {
            for (const [re, icon] of MILESTONE_ICON_MAP) {
                if (re.test(label)) return icon;
            }
            return '📍';
        }

        const ISO_DAY   = /^\d{4}-\d{2}-\d{2}$/;
        const dayTs     = iso => Date.parse(iso + 'T00:00:00Z');
        const nzTodayIso = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Pacific/Auckland' });
        const stageDay  = iso => ISO_DAY.test(iso || '')
            ? new Date(dayTs(iso)).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', timeZone: 'UTC' })
            : '';
        function inDays(from, to) {
            const n = Math.round((dayTs(to) - dayTs(from)) / 86400000);
            return n === 0 ? 'today' : n === 1 ? 'tomorrow' : 'in ' + n + ' days';
        }

        function stageStates(milestones, today) {
            const lastDone = milestones.reduce((acc, m, i) => m.done ? i : acc, -1);
            let nextSeen = false;
            return milestones.map((m, i) => {
                if (m.done || i < lastDone) return { state: 'done', implied: !m.done };
                if (m.date && m.date < today) return { state: 'overdue' };
                if (!nextSeen) { nextSeen = true; return { state: 'next' }; }
                return { state: 'upcoming' };
            });
        }

        // Stages whose dates have passed without a tick, bar the last one
        // (ticking that books the stock in, so it stays its own click).
        function stageCatchUp(milestones, today) {
            const states = stageStates(milestones, today);
            const idxs = states.map((x, i) => x.state === 'overdue' && i < milestones.length - 1 ? i : -1).filter(i => i >= 0);
            return { count: idxs.length, idx: idxs.length ? idxs[idxs.length - 1] : -1 };
        }

        // Real dates for stages from the linked LC: its issue date for LC
        // ready, its shipment date (the B/L on-board date) for Shipped.
        // (Document dates such as our proforma's aren't stage events.)
        const STAGE_RE = { ready: /lc.*ready/i, shipped: /shipped|left italy/i, presented: /lc.*present|presented/i, leftBd: /left bangladesh/i };
        function stageEvidence(milestones, lc, xd) {
            const out = {};
            const lcName = lc ? 'LC ' + (lc.lcNumber || '') : '';
            milestones.forEach((m, i) => {
                if (STAGE_RE.ready.test(m.label) && lc && ISO_DAY.test(lc.issuedDate || '')) {
                    out[i] = { date: lc.issuedDate, says: 'LC says', text: 'LC issued ' + stageDay(lc.issuedDate), tip: lcName + ' was issued on ' + stageDay(lc.issuedDate) + ' (Letter of Credit tab).' };
                } else if (STAGE_RE.shipped.test(m.label) && lc && ISO_DAY.test(lc.shipmentDate || '')) {
                    out[i] = { date: lc.shipmentDate, says: 'LC says', text: 'Shipped ' + stageDay(lc.shipmentDate) + ' (LC)', tip: 'Shipment date recorded on ' + lcName + ' (Letter of Credit tab).' };
                }
            });
            return out;
        }

        // Deadlines the documents set. The LC (Italy → Bangladesh): its latest
        // date of shipment (44C) on Shipped, and on LC presented the earlier of
        // shipment + 21 days and its expiry (31D). JPS's proforma (Bangladesh →
        // Tauranga): its last date of shipment on Left Bangladesh.
        function stageDeadlines(milestones, lc, xd, today) {
            const out = {};
            const c = (xd && xd.record && xd.record.jps && xd.record.jps.contract) || {};
            const fromLc = (v, field) => ISO_DAY.test(v || '') ? { date: v, from: 'LC ' + (lc.lcNumber || '') + ' (' + field + ')' } : null;
            const latest = fromLc(lc && lc.latestShipDate, '44C');
            const expiry = fromLc(lc && lc.expiryDate, '31D');
            const jpsShip = ISO_DAY.test(c.lastShipmentDate || '') ? { date: c.lastShipmentDate, from: "JPS's proforma invoice (Export documents, step 3)" } : null;
            const days = (a, b) => Math.round((dayTs(b) - dayTs(a)) / 86400000);
            const judge = (m, d) => m.done ? (m.date && m.date > d ? 'late' : 'met')
                : today > d ? 'late' : m.date && m.date > d ? 'risk' : days(today, d) <= 21 ? 'due' : 'plain';
            const iShip = milestones.findIndex(m => STAGE_RE.shipped.test(m.label));
            const iPres = milestones.findIndex(m => STAGE_RE.presented.test(m.label));
            const iLeftBd = milestones.findIndex(m => STAGE_RE.leftBd.test(m.label));
            const shipBy = (i, dl) => {
                const m = milestones[i], st = judge(m, dl.date), d = stageDay(dl.date);
                const text = { met: 'Latest shipment ' + d + ' ✓', late: m.done ? 'After the latest shipment date (' + d + ')' : 'Latest shipment date was ' + d,
                    risk: 'Ship by ' + d + ' — projected after it', due: 'Ship by ' + d, plain: 'Ship by ' + d }[st];
                out[i] = { state: st, text, tip: 'Latest date of shipment, from ' + dl.from + '.' };
            };
            if (iShip >= 0 && latest) shipBy(iShip, latest);
            if (iLeftBd >= 0 && jpsShip) shipBy(iLeftBd, jpsShip);
            if (iPres >= 0) {
                const sm = iShip >= 0 ? milestones[iShip] : null;
                const shipped = sm && sm.done && ISO_DAY.test(sm.date || '') ? sm.date : lc && ISO_DAY.test(lc.shipmentDate || '') ? lc.shipmentDate : '';
                const n = Number(lc && lc.presentationDays) || 21;
                const by = shipped ? addDaysIso(shipped, n) : '';
                const dl = by && (!expiry || by <= expiry.date) ? by : expiry ? expiry.date : '';
                if (dl) {
                    const m = milestones[iPres], st = judge(m, dl), d = stageDay(dl);
                    const text = { met: 'Presented in time (by ' + d + ')', late: m.done ? 'After the deadline (' + d + ')' : 'Deadline was ' + d,
                        risk: 'Present by ' + d + ' — projected after it', due: 'Present by ' + d, plain: 'Present by ' + d }[st];
                    const tip = (by ? n + ' days after shipment (' + stageDay(shipped) + ')' : 'Not shipped yet, so only the expiry')
                        + (expiry ? (by ? ', and before the LC expires ' : ': the LC expires ') + stageDay(expiry.date) + ' (' + expiry.from + ')' : '') + '.';
                    out[iPres] = { state: st, text, tip };
                }
            }
            return out;
        }

        // The LC list, kept for a minute so re-renders don't refetch it.
        let lcListCache = null;
        function cachedLinkedLc(shipId) {
            return lcListCache ? (lcListCache.lcs.find(l => l.linkedShipmentId === shipId) || null) : null;
        }
        async function linkedLcFor(shipId, fresh = false) {
            if (fresh || !lcListCache || Date.now() - lcListCache.at > 60000) {
                const data = await fetch('/api/lc').then(r => r.ok ? r.json() : null).catch(() => null);
                lcListCache = { at: Date.now(), lcs: (data && data.lcs) || [] };
            }
            return cachedLinkedLc(shipId);
        }

        // The shipment's Export documents view, kept briefly for redraws.
        const docsViewCache = new Map();
        const cachedDocsView = shipId => (docsViewCache.get(shipId) || {}).view || null;
        async function docsViewFor(shipId, fresh = false) {
            const c = docsViewCache.get(shipId);
            if (!fresh && c && Date.now() - c.at < 30000) return c.view;
            const view = await fetch('/api/import/export-docs/' + encodeURIComponent(shipId)).then(r => r.ok ? r.json() : null).catch(() => null);
            docsViewCache.set(shipId, { at: Date.now(), view });
            return view;
        }
        // Shipments whose Overview changed from another tab (redrawn when it's opened).
        const staleOverview = new Set();

        // Overview bits that come from the documents.
        function shipRefsHtml(lc, xd) {
            const ei = xd && xd.record && xd.record.exportInvoice;
            const parts = [];
            if (ei && ei.numberConfirmed && ei.number) parts.push(`<button type="button" class="ship-ref" data-open-tab="docs" data-tip="Export documents · ${escHtml(xd.statusLabel || '')}">Proforma ${escHtml(ei.number)}</button>`);
            if (lc && lc.lcNumber) parts.push(`<button type="button" class="ship-ref" data-open-tab="lc" data-tip="Letter of Credit${lc.issuedDate ? ' · issued ' + escHtml(stageDay(lc.issuedDate)) : ''}">LC ${escHtml(lc.lcNumber)}</button>`);
            return parts.length ? ' &middot; ' + parts.join(' &middot; ') : '';
        }
        function docsSyncHtml(s, xd) {
            const plan = xd && xd.costPlanApplies && xd.costPlan;
            if (!plan || !(plan.changes || []).length) return '';
            const n = plan.changes.length;
            return `<div class="ship-docs-sync">
                <div class="ship-docs-sync-hd"><strong>The export documents change ${n} line${n === 1 ? '' : 's'}</strong>
                    <button type="button" class="btn-primary btn-sm ship-docs-apply" data-ship-id="${escHtml(s.id)}">Update from documents</button>
                    <button type="button" class="btn-link ship-ref" data-open-tab="docs">Review</button></div>
                <ul>${plan.changes.map(c => `<li data-tip="From ${escHtml(c.source)}">${escHtml(c.label)}: <span class="ship-docs-from">${escHtml(c.from)}</span> → <strong>${escHtml(c.to)}</strong></li>`).join('')}</ul>
            </div>`;
        }
        function weightsSrcHtml(s, xd) {
            const t = xd && xd.record && xd.record.confirmed && xd.confirmedTotals;
            if (!t || !t.count) return '';
            const k = v => Math.round(v || 0).toLocaleString('en-NZ');
            const same = Math.round(s.whiteRawKg || 0) === Math.round(t.whiteKg) && Math.round(s.colourRawKg || 0) === Math.round(t.colouredKg);
            return same
                ? `<span class="ship-src" data-tip="White ${k(t.whiteKg)} kg and coloured ${k(t.colouredKg)} kg, as confirmed in Export documents step 1.">From the ${t.count} confirmed bales</span>`
                : `<span class="ship-src ship-src--diff" data-tip="Export documents step 1 confirmed white ${k(t.whiteKg)} kg and coloured ${k(t.colouredKg)} kg. Update from documents (Cost Breakdown) sets them.">! Not the ${t.count} confirmed bales</span>`;
        }
        const shipMilestones = s => (s.milestones || []).map(m => m.label === 'Order placed' ? { ...m, label: 'Start LC' } : m);
        // Draw the documents' parts of the Overview: cached first, then fresh.
        function fillOverviewDocs(s, lc, xd) {
            const ms = shipMilestones(s);
            const set = (sel, html) => { const el = body.querySelector(sel); if (el && el.dataset.k !== html) { el.innerHTML = html; el.dataset.k = html; } };
            set('#ship-tl-wrap', buildStageTimelineV3(s, ms, stageEvidence(ms, lc, xd), stageDeadlines(ms, lc, xd, nzTodayIso())));
            set('#ship-refs', shipRefsHtml(lc, xd));
            set('#ship-docs-sync', docsSyncHtml(s, xd));
            set('#ship-weights-src', weightsSrcHtml(s, xd));
        }
        function refreshOverviewDocs(s, fresh = false) {
            Promise.all([linkedLcFor(s.id, fresh), docsViewFor(s.id, fresh)]).then(([lc, xd]) => {
                if (currentDetailShipId === s.id) fillOverviewDocs(s, lc, xd);
            });
        }

        function buildStageTimelineV3(s, milestones, evidence = {}, deadlines = {}) {
            if (!milestones.length) {
                return '<p class="wh-empty" style="margin:0">No stages yet — click + Add to create one.</p>';
            }

            const today  = nzTodayIso();
            const states = stageStates(milestones, today);
            const W = 800, padX = 24;
            const tsValues = milestones.map(m => ISO_DAY.test(m.date || '') ? dayTs(m.date) : null).filter(t => t != null);
            const useDates = tsValues.length >= 2;
            const minTs = useDates ? Math.min(...tsValues) : 0;
            const maxTs = useDates ? Math.max(...tsValues) : 0;
            const range  = maxTs - minTs || 1;
            const xForTs = ts => padX + (W - 2*padX) * Math.min(1, Math.max(0, (ts - minTs) / range));
            const xFor = (m, i) => useDates && ISO_DAY.test(m.date || '')
                ? xForTs(dayTs(m.date))
                : padX + ((W - 2*padX) * i / Math.max(1, milestones.length - 1));
            const pct = x => (x / W * 100).toFixed(2);

            const lastDoneIdx = states.reduce((acc, x, i) => x.state === 'done' ? i : acc, -1);
            const lastDoneX   = lastDoneIdx >= 0 ? xFor(milestones[lastDoneIdx], lastDoneIdx) : padX;
            const anyOverdue  = states.some(x => x.state === 'overdue');
            const todayTs     = dayTs(today);
            const todayX      = useDates ? xForTs(todayTs) : null;
            const todayInside = useDates && todayTs >= minTs && todayTs <= maxTs;

            // Green to the last ticked stage; amber dashes on to today when
            // stages in between are past their date but not ticked.
            const svg = `<svg viewBox="0 0 ${W} 4" preserveAspectRatio="none" class="ship-tl-svg">
                <line x1="${padX}" y1="2" x2="${W-padX}" y2="2" stroke="#e2e8f0" stroke-width="2"/>
                ${anyOverdue && todayX != null && todayX > lastDoneX ? `<line x1="${lastDoneX.toFixed(1)}" y1="2" x2="${todayX.toFixed(1)}" y2="2" stroke="#f59e0b" stroke-width="2" stroke-dasharray="6 5"/>` : ''}
                ${lastDoneIdx >= 0 ? `<line x1="${padX}" y1="2" x2="${lastDoneX.toFixed(1)}" y2="2" stroke="#16a34a" stroke-width="2.5"/>` : ''}
            </svg>`;

            const STATE_WORD = { done: 'Done', overdue: 'Date passed, not ticked', next: 'Next', upcoming: 'Expected' };
            const icons = milestones.map((m, i) =>
                `<span class="ship-tl-icon ship-tl-icon--${states[i].state}"
                       style="left:${pct(xFor(m, i))}%"
                       title="${escHtml(m.label)} · ${STATE_WORD[states[i].state]}${m.date ? ' · ' + escHtml(stageDay(m.date)) : ''}"
                 >${milestoneIcon(m.label)}</span>`
            ).join('');
            const todayMark = todayInside
                ? `<span class="ship-tl-today" style="left:${pct(todayX)}%"><span class="ship-tl-today-lbl">Today</span></span>`
                : '';

            const sid = escHtml(s.id);
            const rows = milestones.map((m, i) => {
                const st   = states[i].state;
                const ev   = evidence[i];
                const last = i === milestones.length - 1;
                let line;
                if (st === 'done') {
                    line = states[i].implied
                        ? `<span class="ship-tl-state ship-tl-state--done" data-tip="Not ticked itself, but a later stage is.">✓ Done</span>`
                        : `<span class="ship-tl-state ship-tl-state--done">✓ Done</span>`;
                    if (ev && ev.date !== m.date) {
                        line += `<button type="button" class="ship-tl-use" data-ship-id="${sid}" data-idx="${i}" data-date="${escHtml(ev.date)}"
                            data-tip="${escHtml(ev.tip)} Click to use that date.">${escHtml(ev.says || 'LC says')} ${escHtml(stageDay(ev.date))}</button>`;
                    }
                } else if (ev) {
                    line = `<button type="button" class="ship-tl-use ship-tl-use--tick" data-ship-id="${sid}" data-idx="${i}" data-date="${escHtml(ev.date)}"
                        data-tip="${escHtml(ev.tip)} Click to tick this stage on that date.">${escHtml(ev.text)} · Tick</button>`;
                } else if (st === 'overdue') {
                    line = `<span class="ship-tl-state ship-tl-state--overdue" data-tip="${last
                        ? 'Its projected date has passed. Ticking it books the stock in, so tick it once the container is here.'
                        : 'Its projected date has passed. Tick it if it happened (and correct the date), or move the date if it is running late.'}">Date passed · not ticked</span>`;
                } else if (st === 'next') {
                    line = `<span class="ship-tl-state ship-tl-state--next">Next${m.date ? ' · ' + inDays(today, m.date) : ''}</span>`;
                } else {
                    line = `<span class="ship-tl-state">Expected</span>`;
                }
                const dl = deadlines[i];
                if (dl) line += `<span class="ship-tl-due ship-tl-due--${dl.state}" data-tip="${escHtml(dl.tip)}">${escHtml(dl.text)}</span>`;
                const toggleTip = st === 'done'
                    ? (states[i].implied ? 'Click to tick it' : 'Ticked. Click to untick (stages after it untick too)')
                    : 'Click to tick as done (stages before it tick too)' + (last ? '. This books the stock in' : '');
                return `
                <div class="ship-tl-row ship-tl-row--${st}">
                    <button type="button" class="ship-tl-toggle${st === 'done' ? ' ship-tl-toggle--done' : ''}"
                            data-ship-id="${sid}" data-idx="${i}" title="${toggleTip}">
                        <span class="ship-tl-icon-badge">${milestoneIcon(m.label)}</span>
                        <span class="ship-tl-label">${escHtml(m.label)}</span>
                    </button>
                    <input type="date" class="ship-tl-date${st === 'done' ? '' : ' ship-tl-date--projected'}"
                        data-ship-id="${sid}" data-idx="${i}"
                        value="${escHtml(m.date || '')}"
                        title="${st === 'done' ? 'The date it happened' : 'Projected from the default gaps'}. Changing it moves the projected dates after it">
                    <div class="ship-tl-state-line">${line}</div>
                </div>`;
            }).join('');

            return `<div class="ship-tl-section">
                <div class="ship-tl-track">
                    ${svg}
                    <div class="ship-tl-icons-row">${todayMark}${icons}</div>
                </div>
                <div class="ship-tl-rows">${rows}</div>
            </div>`;
        }

        function buildStageDefaultsPanel(config) {
            const defaults = getStageDefaults(config);
            const rows = defaults.map((m, i) => {
                const prev = i > 0 ? defaults[i - 1].label : '';
                if (i === 0) {
                    return `<div class="ship-tl-cfg-row">
                        <span class="ship-tl-cfg-num">${String(i + 1).padStart(2, '0')}</span>
                        <span class="ship-tl-cfg-label">${escHtml(m.label)}</span>
                        <span class="ship-tl-cfg-anchor">anchor</span>
                    </div>`;
                }
                return `<div class="ship-tl-cfg-row">
                    <span class="ship-tl-cfg-num">${String(i + 1).padStart(2, '0')}</span>
                    <span class="ship-tl-cfg-label">${escHtml(m.label)}</span>
                    <span class="ship-tl-cfg-rule">
                        <input type="number" class="ship-tl-cfg-gap" data-idx="${i}"
                              value="${m.gap}" min="0" step="1"
                              title="Days after previous step">
                        <span class="ship-tl-cfg-unit">days after ${escHtml(prev)}</span>
                    </span>
                </div>`;
            }).join('');
            return `<div class="ship-tl-cfg" id="ship-tl-cfg" hidden>
                <div class="ship-tl-cfg-hd">
                    <strong>Default gaps between stages</strong>
                    <span class="ship-tl-cfg-hint">Applied to new shipments and when an existing date is edited.</span>
                </div>
                <div class="ship-tl-cfg-list">${rows}</div>
                <div class="ship-tl-cfg-actions">
                    <button class="btn-link" id="ship-tl-cfg-reset" type="button">Reset to defaults</button>
                    <span class="ship-tl-cfg-saved" id="ship-tl-cfg-saved" hidden>Saved</span>
                </div>
            </div>`;
        }

        function renderShipDetailV3(s, opts = {}) {
            currentDetailShipId = s.id;
            const totals  = computeShipTotalsV3(s, forex);
            const d       = totals.derived;
            const total   = totals.expected;   // actuals where paid, estimates elsewhere
            const paid    = totals.paid;
            const osNzd   = totals.outstanding;
            const paidPct = total > 0 ? Math.round(paid / total * 100) : 0;
            const ppkg    = totals.ppkgYield > 0 ? totals.ppkgYield.toFixed(2) : null;

            // Display labels: legacy shipments stored 'Order placed' as the
            // anchor; surface as 'Start LC' to match current taxonomy.
            const milestones = shipMilestones(s);
            const lc0 = cachedLinkedLc(s.id), xd0 = cachedDocsView(s.id);

            const fmtKg = v => (v || 0).toLocaleString('en-NZ', { maximumFractionDigits: 0 });
            const catchUp = stageCatchUp(milestones, nzTodayIso());

            // Net = white + colour. Waste applies evenly to both. Visual bar
            // segments are scaled against netKg so they always total 100%.
            const whiteWasteKg  = Math.max(0, d.whiteRawKg  - d.whiteKg);
            const colourWasteKg = Math.max(0, d.colourRawKg - d.colourKg);
            const segPct = v => d.netKg > 0 ? (v / d.netKg) * 100 : 0;

            body.innerHTML = `
            <div class="ship-detail-view ship-detail-view--new ship-detail-view--v3">
                <div class="ship-detail-topbar">
                    <button class="ship-detail-back">← Shipments</button>
                </div>
                <div class="ship-detail-tabs no-print">
                    <button class="ship-detail-tab ship-detail-tab--active" data-tab="overview">Overview</button>
                    <button class="ship-detail-tab" data-tab="docs">Export documents</button>
                    <button class="ship-detail-tab" data-tab="lc">Letter of Credit</button>
                </div>

                <div id="ship-tab-overview" class="ship-tab-panel">
                <div class="ship-detail-layout">
                    <div class="ship-detail-main">
                        <div class="ship-detail-hdr">
                            <h1 class="ship-detail-title">Shipment #${s.seq}${s.campaign ? ' — ' + escHtml(s.campaign) : ''}</h1>
                            <p class="ship-detail-meta">${ymLabel(s.ym)} &middot; ${fmtKg(d.netKg)} kg net &middot; ${d.yieldPct.toFixed(1)}% yield<span id="ship-refs">${shipRefsHtml(lc0, xd0)}</span></p>
                        </div>

                        ${(() => {
                            // Total, paid-so-far and outstanding — each in NZD and per yield kg.
                            const kg      = d.yieldKg > 0 ? d.yieldKg : 0;
                            const perKg   = v => kg > 0 ? '$' + (v / kg).toFixed(2) + ' / kg' : '—';
                            const osPct   = total > 0 ? Math.max(0, Math.min(100, (osNzd / total) * 100)) : 0;
                            const paidH   = total > 0 ? paidPct * 1.2 : null;
                            const osH     = total > 0 ? 120 - osPct * 1.2 : null;
                            const tint    = h => h == null
                                ? 'background:#f8fafc;border-color:#e2e8f0;color:#1e293b'
                                : `background:hsl(${h},80%,96%);border-color:hsl(${h},60%,82%);color:hsl(${h},65%,32%)`;
                            return `<div class="ship-sum-row">
                                <div class="ship-sum-card">
                                    <div class="ship-sum-val">${fmtKg(d.yieldKg)}</div>
                                    <div class="ship-sum-lbl">Yield kg</div>
                                    <div class="ship-sum-sub">${fmtKg(d.netKg)} net · ${d.yieldPct.toFixed(1)}% yield</div>
                                </div>
                                <div class="ship-sum-card">
                                    <div class="ship-sum-val">$${Math.round(total).toLocaleString('en-NZ')}</div>
                                    <div class="ship-sum-lbl">Total</div>
                                    <div class="ship-sum-sub"><strong>${perKg(total)}</strong></div>
                                </div>
                                <div class="ship-sum-card" style="${tint(paidH)}">
                                    <div class="ship-sum-val">$${Math.round(paid).toLocaleString('en-NZ')}</div>
                                    <div class="ship-sum-lbl">Paid so far (${paidPct}%)</div>
                                    <div class="ship-sum-sub"><strong>${perKg(paid)}</strong></div>
                                </div>
                                <div class="ship-sum-card" style="${tint(osH)}">
                                    <div class="ship-sum-val">${osNzd > 0.5 ? '$' + Math.round(osNzd).toLocaleString('en-NZ') : '✓ Clear'}</div>
                                    <div class="ship-sum-lbl">Outstanding</div>
                                    <div class="ship-sum-sub">${osNzd > 0.5 ? perKg(osNzd) : '&nbsp;'}</div>
                                </div>
                            </div>`;
                        })()}

                        <div class="ship-det-section">
                            <div class="ship-det-hd">
                                <h3 class="ship-det-title">Shipment Stage <span class="ship-tl-info" tabindex="0" data-tip="A stage counts as done only once it is ticked. Dates on stages that aren't ticked are projections from the default gaps. Amber means the date has passed but nobody has ticked it yet.">ⓘ</span></h3>
                                <div class="ship-det-hd-actions">
                                    ${catchUp.count ? `<button class="btn-link ship-tl-catchup" type="button" data-ship-id="${escHtml(s.id)}" data-idx="${catchUp.idx}"
                                        data-tip="Ticks the stages whose dates have passed, keeping those dates. Correct any that were different afterwards. ${escHtml(milestones[milestones.length - 1].label)} stays a separate tick because it books the stock in.">Tick ${catchUp.count} past stage${catchUp.count === 1 ? '' : 's'}</button>` : ''}
                                    <label class="ship-start-date-lbl">
                                        <span>Started</span>
                                        <input type="date" class="imp-detail-input imp-url-input"
                                            data-ship-id="${escHtml(s.id)}" data-field="startDate"
                                            value="${escHtml(s.startDate||'')}"
                                            title="Sets the anchor date — all unconfirmed stage dates cascade forward automatically">
                                    </label>
                                    ${s.ym ? `<span class="ship-start-eta">→ ETA ${ymLabel(s.ym)}</span>` : ''}
                                    <button class="btn-link ship-tl-cfg-toggle" type="button" title="Edit default gaps between stages">Defaults</button>
                                </div>
                            </div>
                            <div id="ship-tl-wrap">${buildStageTimelineV3(s, milestones, stageEvidence(milestones, lc0, xd0), stageDeadlines(milestones, lc0, xd0, nzTodayIso()))}</div>
                            ${buildStageDefaultsPanel(config)}
                        </div>

                        <div class="ship-det-section">
                            <div class="ship-det-hd">
                                <h3 class="ship-det-title">Cost Breakdown</h3>
                                <button class="btn-link ship-add-cost-toggle" data-ship-id="${escHtml(s.id)}">+ Add cost</button>
                                <button class="btn-link ship-ld-toggle" type="button" title="Edit the default values new shipments start with">Defaults</button>
                            </div>
                            ${buildLineDefaultsPanel(config, s)}
                            <div id="ship-docs-sync">${docsSyncHtml(s, xd0)}</div>
                            <div class="ship-add-cost-form" data-ship-id="${escHtml(s.id)}" hidden>
                                <div class="ship-add-cost-fields">
                                    <select class="ship-add-cost-section">
                                        ${SHIP_SECTIONS_V3.map(sec => `<option value="${sec.key}">${sec.label}</option>`).join('')}
                                    </select>
                                    <input class="ship-add-cost-label imp-url-input" type="text" placeholder="Label…">
                                    <select class="ship-add-cost-kind">
                                        <option value="flat">Flat</option>
                                        <option value="perKg">Per kg (net)</option>
                                        <option value="perKgYield">Per kg (yield)</option>
                                    </select>
                                    <select class="ship-add-cost-ccy">
                                        ${CCYS_FIXED.map(c => `<option>${c}</option>`).join('')}
                                    </select>
                                    <button class="btn-secondary btn-sm ship-add-cost-confirm" data-ship-id="${escHtml(s.id)}">Add</button>
                                    <button class="btn-link ship-add-cost-cancel">Cancel</button>
                                </div>
                            </div>
                            ${buildFixedSectionHtmlV3(s, 'raw',        totals, forex)}
                            ${buildFixedSectionHtmlV3(s, 'bangladesh', totals, forex)}
                            ${buildFixedSectionHtmlV3(s, 'freight',    totals, forex)}
                            ${buildFixedSectionHtmlV3(s, 'misc',       totals, forex)}
                        </div>

                        <div class="ship-det-section">
                            <div class="ship-det-hd"><h3 class="ship-det-title">Notes</h3></div>
                            <textarea class="ship-notes-ta" rows="5"
                                data-ship-id="${escHtml(s.id)}" data-field="notes"
                                placeholder="Internal notes, contacts, terms, tracking references…">${escHtml(s.notes||'')}</textarea>
                        </div>

                        <div class="ship-det-section">
                            <div class="ship-det-hd"><h3 class="ship-det-title">Net Weight Breakdown</h3><span id="ship-weights-src">${weightsSrcHtml(s, xd0)}</span></div>
                            ${(() => {
                                const wasteKg = whiteWasteKg + colourWasteKg;
                                return `<div class="ship-yield-bar" title="Net ${fmtKg(d.netKg)} kg → Yield ${fmtKg(d.yieldKg)} kg (${d.yieldPct.toFixed(1)}%)">
                                ${d.whiteKg  > 0 ? `<div class="ship-yield-seg ship-yield-seg--white"  style="width:${segPct(d.whiteKg).toFixed(2)}%"  title="White yield: ${fmtKg(d.whiteKg)} kg"></div>` : ''}
                                ${d.colourKg > 0 ? `<div class="ship-yield-seg ship-yield-seg--colour" style="width:${segPct(d.colourKg).toFixed(2)}%" title="Colour yield: ${fmtKg(d.colourKg)} kg"></div>` : ''}
                                ${wasteKg    > 0 ? `<div class="ship-yield-seg ship-yield-seg--waste"  style="width:${segPct(wasteKg).toFixed(2)}%"  title="Waste: ${fmtKg(wasteKg)} kg (${d.wastePct.toFixed(1)}%)"></div>` : ''}
                            </div>`;
                            })()}
                            <div class="ship-yield-legend">
                                <span class="ship-yield-leg-item"><span class="ship-yield-leg-dot ship-yield-leg-dot--white"></span>White ${fmtKg(d.whiteRawKg)} kg</span>
                                <span class="ship-yield-leg-item"><span class="ship-yield-leg-dot ship-yield-leg-dot--colour"></span>Colour ${fmtKg(d.colourRawKg)} kg</span>
                                <span class="ship-yield-leg-item"><span class="ship-yield-leg-dot ship-yield-leg-dot--waste"></span>Waste ${d.wastePct.toFixed(1)}% (−${fmtKg(d.netKg - d.yieldKg)} kg)</span>
                                <span class="ship-yield-leg-formula">White + Colour = ${fmtKg(d.netKg)} kg × ${d.yieldPct.toFixed(0)}% = ${fmtKg(d.yieldKg)} kg yield</span>
                            </div>
                            <div class="ship-yield-grid">
                                <div class="ship-yield-field">
                                    <label class="imp-field-label">White amount (kg)</label>
                                    <input type="number" class="ship-yield-input"
                                        data-ship-id="${escHtml(s.id)}" data-field="whiteRawKg"
                                        value="${s.whiteRawKg ?? ''}" placeholder="7000" step="any" min="0">
                                </div>
                                <div class="ship-yield-field">
                                    <label class="imp-field-label">Coloured amount (kg)</label>
                                    <input type="number" class="ship-yield-input"
                                        data-ship-id="${escHtml(s.id)}" data-field="colourRawKg"
                                        value="${s.colourRawKg ?? ''}" placeholder="13000" step="any" min="0">
                                </div>
                                <div class="ship-yield-field">
                                    <label class="imp-field-label">Waste %</label>
                                    <input type="number" class="ship-yield-input"
                                        data-ship-id="${escHtml(s.id)}" data-field="wastePct"
                                        value="${s.wastePct ?? ''}" placeholder="10" step="0.1" min="0" max="100">
                                </div>
                            </div>
                        </div>

                        <div class="ship-det-danger">
                            <button class="imp-ship-del" data-id="${escHtml(s.id)}">Remove shipment</button>
                        </div>
                    </div>

                    ${buildPctChartHtmlV3(totals.sectionTotals, total)}
                </div>
                </div>

                <div id="ship-tab-docs" class="ship-tab-panel" hidden></div>

                <div id="ship-tab-lc" class="ship-tab-panel" hidden>
                    <div class="ship-lc-loading">Loading LC data…</div>
                </div>
            </div>`;

            if (typeof initCharts === 'function') initCharts(body);
            wireShipTabs(s, opts);

            // The documents' dates, deadlines and cost changes: drawn from the
            // cache above, then again once the LC list and the Export
            // documents view arrive.
            refreshOverviewDocs(s);
        }

        // Tabs on a shipment's detail: Overview · Export documents · Letter
        // of Credit. Export documents is the shipment's first stage (supplier
        // PDFs → bales → Enviroware packing list + proforma); see shipdocs.js.
        function wireShipTabs(s, opts = {}) {
            const open = tab => {
                if (tab === 'overview' && s.schema === 3) {
                    // Changed from Export documents or the LC tab: redraw it.
                    if (staleOverview.delete(s.id)) {
                        const cur = (config.shipments || []).find(x => x.id === s.id);
                        if (cur) return renderShipDetail(cur);
                    }
                    refreshOverviewDocs(s, true);
                }
                body.querySelectorAll('.ship-detail-tab').forEach(b => b.classList.toggle('ship-detail-tab--active', b.dataset.tab === tab));
                body.querySelectorAll('.ship-tab-panel').forEach(p => { p.hidden = p.id !== 'ship-tab-' + tab; });
                const panel = body.querySelector('#ship-tab-' + tab);
                if (!panel) return;
                if (tab === 'lc' && panel.querySelector('.ship-lc-loading')) loadShipLcPanel(panel, s);
                if (tab === 'docs' && !panel.dataset.loaded && typeof ShipDocs !== 'undefined') {
                    panel.dataset.loaded = '1';
                    // Only V3 shipments carry white / coloured raw kg that the
                    // confirmed bales can replace; V2 weights are left alone.
                    ShipDocs.renderPanel(panel, s, {
                        applyShipPatch: s.schema === 3 ? p => applyShipPatch(s.id, p, { redraw: false }) : null,
                        openTab: t => open(t),
                    });
                }
            };
            body.querySelectorAll('.ship-detail-tab').forEach(btn => btn.addEventListener('click', () => open(btn.dataset.tab)));
            if (opts.tab) open(opts.tab);
        }

        // Export documents → the shipment: confirmed bales set the Net Weight
        // Breakdown (white / coloured raw kg); the supplier proforma, our
        // export rate, the JPS invoice and Xero payments set cost-line rates,
        // actual NZD and paid flags. Saved through the same whole-list POST as
        // every other shipment edit so this view's copy never goes stale.
        // opts.redraw false (from the Export documents tab): save without
        // redrawing; the Overview redraws when it is next opened.
        async function applyShipPatch(shipId, patch, opts = {}) {
            const ship = (config.shipments || []).find(x => x.id === shipId);
            if (!ship) throw new Error('Shipment not found');
            if (patch.whiteRawKg  != null) ship.whiteRawKg  = Number(patch.whiteRawKg)  || 0;
            if (patch.colourRawKg != null) ship.colourRawKg = Number(patch.colourRawKg) || 0;
            if (patch.fixedLines) {
                ship.fixedLines = { ...(ship.fixedLines || {}) };
                for (const [key, fields] of Object.entries(patch.fixedLines)) ship.fixedLines[key] = { ...(ship.fixedLines[key] || {}), ...fields };
            }
            if (patch.sectionActuals) ship.sectionActuals = { ...(ship.sectionActuals || {}), ...patch.sectionActuals };
            await api('/api/import/forecast', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ shipments: config.shipments, stageDefaults: config.stageDefaults, lineDefaults: config.lineDefaults || null }),
            });
            docsViewCache.delete(shipId);
            if (opts.redraw === false) { staleOverview.add(shipId); return; }
            if (currentDetailShipId === shipId) renderShipDetail(ship, { tab: opts.tab || 'docs' });
        }

        // Letter of Credit tab: the shipment's LC as steps 6–10, carrying on
        // from Export documents (1–5). Drawn by lc.js.
        function loadShipLcPanel(panel, s) {
            if (typeof LC === 'undefined') { panel.innerHTML = '<p class="ship-lc-err">Could not load the LC view.</p>'; return; }
            LC.renderShipmentTab(panel, s, {
                openTab: tab => body.querySelector(`.ship-detail-tab[data-tab="${tab}"]`)?.click(),
                stageAction: (kind, date) => tickStageFor(s.id, kind, date, 'lc'),
            });
        }

        // The LC tab ticks the Overview's Shipped or LC presented stage on a date.
        async function tickStageFor(shipId, kind, date, tab) {
            const ship = (config.shipments || []).find(x => x.id === shipId);
            const idx = ((ship && ship.milestones) || []).findIndex(m => STAGE_RE[kind] && STAGE_RE[kind].test(m.label || ''));
            if (idx < 0) { showToast('This shipment has no such stage on its Overview'); return; }
            await setStageDone(shipId, idx, true, ISO_DAY.test(date || '') ? { [idx]: date } : {}, { tab });
        }

        function renderShipDetailNew(s, opts = {}) {
            currentDetailShipId = s.id;
            const totals  = computeShipTotalsNew(s, forex);
            const total   = totals.total;
            const paid    = totals.paid;
            const osNzd   = total - paid;
            const paidPct = total > 0 ? Math.round(paid / total * 100) : 0;
            const ppkg    = total > 0 && s.kg > 0 ? (total / s.kg).toFixed(2) : null;

            const STATUS_META = {
                planning:    { l: 'Planning',    c: '#94a3b8' },
                ordered:     { l: 'Ordered',     c: '#3b82f6' },
                'in-transit':{ l: 'In Transit',  c: '#f59e0b' },
                customs:     { l: 'Customs',     c: '#8b5cf6' },
                delivered:   { l: 'Delivered',   c: '#10b981' },
            };
            const curStatus  = deriveShipStatus(s);
            const statusMeta = STATUS_META[curStatus] || { l: curStatus, c: '#94a3b8' };

            const milestones = s.milestones || [];
            const totalKg    = Number(s.kg) || 0;
            const whiteKg    = Number(s.rawWhiteKg) || 0;
            const colourKg   = Number(s.rawColourKg) || 0;
            const splitDelta = totalKg - (whiteKg + colourKg);

            body.innerHTML = `
            <div class="ship-detail-view ship-detail-view--new">
                <div class="ship-detail-topbar">
                    <button class="ship-detail-back">← Shipments</button>
                    <a class="ship-lc-btn" href="#lc/new" onclick="LC?.setPendingShip('Shipment #${s.seq}')">Register Letter of Credit</a>
                    <div class="ship-status-wrap" title="Derived from completed stages — tick milestones to advance.">
                        <span class="ship-status-dot" style="background:${statusMeta.c}"></span>
                        <span class="ship-status-badge">${statusMeta.l}</span>
                    </div>
                </div>
                <div class="ship-detail-tabs no-print">
                    <button class="ship-detail-tab ship-detail-tab--active" data-tab="overview">Overview</button>
                    <button class="ship-detail-tab" data-tab="docs">Export documents</button>
                </div>

                <div id="ship-tab-overview" class="ship-tab-panel">
                <div class="ship-detail-layout">
                    <div class="ship-detail-main">
                        <div class="ship-detail-hdr">
                            <h1 class="ship-detail-title">Shipment #${s.seq}${s.campaign ? ' — ' + escHtml(s.campaign) : ''}</h1>
                            <p class="ship-detail-meta">${ymLabel(s.ym)} &middot; ${fmtFull(s.kg)} kg${s.pricePerKg ? ` &middot; $${s.pricePerKg}/kg listed` : ''}</p>
                        </div>

                        <div class="ship-sum-row">
                            <div class="ship-sum-card">
                                <div class="ship-sum-val">$${Math.round(total).toLocaleString('en-NZ')}</div>
                                <div class="ship-sum-lbl">Total Cost (NZD)</div>
                            </div>
                            <div class="ship-sum-card">
                                <div class="ship-sum-val">${ppkg ? '$'+ppkg : '—'}</div>
                                <div class="ship-sum-lbl">Cost / kg</div>
                            </div>
                            <div class="ship-sum-card ship-sum-card--paid">
                                <div class="ship-sum-val">$${Math.round(paid).toLocaleString('en-NZ')}</div>
                                <div class="ship-sum-lbl">Paid (${paidPct}%)</div>
                            </div>
                            <div class="ship-sum-card ${osNzd > 0.5 ? 'ship-sum-card--os' : 'ship-sum-card--clear'}">
                                <div class="ship-sum-val">${osNzd > 0.5 ? '$'+Math.round(osNzd).toLocaleString('en-NZ') : '✓ Clear'}</div>
                                <div class="ship-sum-lbl">${osNzd > 0.5 ? 'Outstanding' : 'Fully Paid'}</div>
                            </div>
                        </div>

                        <div class="ship-det-section">
                            <div class="ship-det-hd">
                                <h3 class="ship-det-title">Milestones</h3>
                                <button class="btn-link ship-add-milestone" data-ship-id="${escHtml(s.id)}">+ Add</button>
                            </div>
                            <div class="imp-milestones">
                                ${milestones.length
                                    ? milestones.map((m, i) => `
                                    <label class="imp-milestone${m.done?' imp-milestone--done':''}">
                                        <input type="checkbox" class="imp-milestone-check"
                                            data-ship-id="${escHtml(s.id)}" data-idx="${i}" ${m.done?'checked':''}>
                                        <span class="imp-milestone-label">${escHtml(m.label)}</span>
                                        ${m.date?`<span class="imp-milestone-date">${escHtml(m.date)}</span>`:''}
                                    </label>`).join('')
                                    : '<p class="wh-empty" style="margin:0.25rem 0">No milestones — click + Add to create one.</p>'
                                }
                            </div>
                        </div>

                        <div class="ship-det-section">
                            <div class="ship-det-hd"><h3 class="ship-det-title">Raw Product Split</h3></div>
                            <div class="ship-raw-split">
                                <div class="ship-raw-split-field">
                                    <label class="imp-field-label">Line 1 (kg)</label>
                                    <input type="number" class="imp-detail-input ship-raw-kg"
                                        data-ship-id="${escHtml(s.id)}" data-field="rawWhiteKg"
                                        value="${whiteKg}" placeholder="0" step="any" min="0">
                                </div>
                                <div class="ship-raw-split-field">
                                    <label class="imp-field-label">Line 2 (kg)</label>
                                    <input type="number" class="imp-detail-input ship-raw-kg"
                                        data-ship-id="${escHtml(s.id)}" data-field="rawColourKg"
                                        value="${colourKg}" placeholder="0" step="any" min="0">
                                </div>
                                <div class="ship-raw-split-status">
                                    ${Math.abs(splitDelta) < 1
                                        ? `<span class="ship-raw-split-ok">✓ matches ${totalKg.toLocaleString('en-NZ')} kg total</span>`
                                        : `<span class="ship-raw-split-bad">${splitDelta > 0 ? '+' : ''}${Math.round(splitDelta).toLocaleString('en-NZ')} kg vs total ${totalKg.toLocaleString('en-NZ')} kg</span>`}
                                </div>
                            </div>
                        </div>

                        <div class="ship-det-section">
                            <div class="ship-det-hd"><h3 class="ship-det-title">Cost Breakdown</h3></div>
                            ${buildFixedSectionHtml(s, 'raw',        forex)}
                            ${buildFixedSectionHtml(s, 'processing', forex)}
                            ${buildFixedSectionHtml(s, 'freight',    forex)}
                            ${buildOtherSectionHtml(s, forex)}
                        </div>

                        <div class="ship-det-section">
                            <div class="ship-det-hd"><h3 class="ship-det-title">Shipment Details</h3></div>
                            <div class="imp-pricing-grid">
                                <div class="imp-pricing-field">
                                    <label class="imp-field-label">Arrival month</label>
                                    <input type="month" class="imp-detail-input imp-url-input"
                                        data-ship-id="${escHtml(s.id)}" data-field="ym"
                                        value="${escHtml(s.ym||'')}">
                                </div>
                                <div class="imp-pricing-field">
                                    <label class="imp-field-label">Volume (kg)</label>
                                    <input type="number" class="imp-detail-input imp-url-input"
                                        data-ship-id="${escHtml(s.id)}" data-field="kg"
                                        value="${s.kg||''}" placeholder="12000" step="any" min="0">
                                </div>
                                <div class="imp-pricing-field">
                                    <label class="imp-field-label">Listed price / kg</label>
                                    <input type="number" class="imp-detail-input imp-url-input"
                                        data-ship-id="${escHtml(s.id)}" data-field="pricePerKg"
                                        value="${s.pricePerKg||''}" placeholder="4.50" step="0.01" min="0">
                                </div>
                            </div>
                        </div>

                        <div class="ship-det-section">
                            <div class="ship-det-hd"><h3 class="ship-det-title">Notes</h3></div>
                            <textarea class="ship-notes-ta" rows="5"
                                data-ship-id="${escHtml(s.id)}" data-field="notes"
                                placeholder="Internal notes, contacts, terms, tracking references…">${escHtml(s.notes||'')}</textarea>
                        </div>

                        <div class="ship-det-danger">
                            <button class="imp-ship-del" data-id="${escHtml(s.id)}">Remove shipment</button>
                        </div>
                    </div>

                    ${buildPctChartHtml(totals.sectionTotals, total)}
                </div>
                </div>
                <div id="ship-tab-docs" class="ship-tab-panel" hidden></div>
            </div>`;
            wireShipTabs(s, opts);
        }

        function renderShipDetail(s, opts = {}) {
            // V3 framework — schema-tagged shipments use the new renderer.
            if (s.schema === 3) return renderShipDetailV3(s, opts);
            // V2 rigid (Shipment #42 .. start of v3) — kept for legacy data.
            if (s.seq) return renderShipDetailNew(s, opts);
            currentDetailShipId = s.id;
            const lines = s.costLines || [];
            function lineNzdD(l) {
                const amt = Number(l.amount) || 0;
                if (!amt) return 0;
                if (!l.ccy || l.ccy === 'NZD') return amt;
                const rate = forex[l.ccy];
                return rate ? amt / rate : amt;
            }
            const totalNzd = lines.reduce((t, l) => t + lineNzdD(l), 0);
            const paidNzd  = lines.filter(l => l.paid).reduce((t, l) => t + lineNzdD(l), 0);
            const osNzd    = totalNzd - paidNzd;
            const paidPct  = totalNzd > 0 ? Math.round(paidNzd / totalNzd * 100) : 0;
            const ppkg     = totalNzd > 0 && s.kg > 0 ? (totalNzd / s.kg).toFixed(2) : null;

            const STATUS_META = {
                planning:    { l: 'Planning',    c: '#94a3b8' },
                ordered:     { l: 'Ordered',     c: '#3b82f6' },
                'in-transit':{ l: 'In Transit',  c: '#f59e0b' },
                customs:     { l: 'Customs',     c: '#8b5cf6' },
                delivered:   { l: 'Delivered',   c: '#10b981' },
            };
            const curStatus  = deriveShipStatus(s);
            const statusMeta = STATUS_META[curStatus] || { l: curStatus, c: '#94a3b8' };

            const QUICK_COSTS = [
                { cat: 'Raw Product',      desc: 'Product cost',       ccy: 'EUR' },
                { cat: 'Bangladesh Costs', desc: 'Processing fee',     ccy: 'BDT' },
                { cat: 'Bangladesh Costs', desc: 'Agent commission',   ccy: 'USD' },
                { cat: 'Freight',          desc: 'Sea freight',        ccy: 'USD' },
                { cat: 'Freight',          desc: 'Port charges (THC)', ccy: 'USD' },
                { cat: 'Freight',          desc: 'Marine insurance',   ccy: 'USD' },
                { cat: 'Miscellaneous',    desc: 'Customs duty',       ccy: 'NZD' },
                { cat: 'Miscellaneous',    desc: 'Biosecurity levy',   ccy: 'NZD' },
            ];

            const milestones = s.milestones || [];

            body.innerHTML = `
            <div class="ship-detail-view">
                <div class="ship-detail-topbar">
                    <button class="ship-detail-back">← Shipments</button>
                    <a class="ship-lc-btn" href="#lc/new" onclick="LC?.setPendingShip('Shipment #${s.seq}')">Register Letter of Credit</a>
                    <div class="ship-status-wrap" title="Derived from completed stages — tick milestones to advance.">
                        <span class="ship-status-dot" style="background:${statusMeta.c}"></span>
                        <span class="ship-status-badge">${statusMeta.l}</span>
                    </div>
                </div>

                <div class="ship-detail-hdr">
                    <h1 class="ship-detail-title">${escHtml(s.campaign || ymLabel(s.ym))}</h1>
                    <p class="ship-detail-meta">${ymLabel(s.ym)} &middot; ${fmtFull(s.kg)} kg${s.pricePerKg ? ` &middot; $${s.pricePerKg}/kg listed` : ''}</p>
                </div>

                <div class="ship-sum-row">
                    <div class="ship-sum-card">
                        <div class="ship-sum-val">$${Math.round(totalNzd).toLocaleString('en-NZ')}</div>
                        <div class="ship-sum-lbl">Total Cost (NZD)</div>
                    </div>
                    <div class="ship-sum-card">
                        <div class="ship-sum-val">${ppkg ? '$'+ppkg : '—'}</div>
                        <div class="ship-sum-lbl">Cost / kg</div>
                    </div>
                    <div class="ship-sum-card ship-sum-card--paid">
                        <div class="ship-sum-val">$${Math.round(paidNzd).toLocaleString('en-NZ')}</div>
                        <div class="ship-sum-lbl">Paid (${paidPct}%)</div>
                    </div>
                    <div class="ship-sum-card ${osNzd > 0.5 ? 'ship-sum-card--os' : 'ship-sum-card--clear'}">
                        <div class="ship-sum-val">${osNzd > 0.5 ? '$'+Math.round(osNzd).toLocaleString('en-NZ') : '✓ Clear'}</div>
                        <div class="ship-sum-lbl">${osNzd > 0.5 ? 'Outstanding' : 'Fully Paid'}</div>
                    </div>
                </div>

                <div class="ship-det-section">
                    <div class="ship-det-hd">
                        <h3 class="ship-det-title">Milestones</h3>
                        <button class="btn-link ship-add-milestone" data-ship-id="${escHtml(s.id)}">+ Add</button>
                    </div>
                    <div class="imp-milestones">
                        ${milestones.length
                            ? milestones.map((m, i) => `
                            <label class="imp-milestone${m.done?' imp-milestone--done':''}">
                                <input type="checkbox" class="imp-milestone-check"
                                    data-ship-id="${escHtml(s.id)}" data-idx="${i}" ${m.done?'checked':''}>
                                <span class="imp-milestone-label">${escHtml(m.label)}</span>
                                ${m.date?`<span class="imp-milestone-date">${escHtml(m.date)}</span>`:''}
                            </label>`).join('')
                            : '<p class="wh-empty" style="margin:0.25rem 0">No milestones — click + Add to create one.</p>'
                        }
                    </div>
                </div>

                <div class="ship-det-section">
                    <div class="ship-det-hd">
                        <h3 class="ship-det-title">Cost Breakdown</h3>
                    </div>
                    ${buildCostHtml(s)}
                    <div class="ship-quick-costs">
                        <span class="ship-qc-label">Quick add:</span>
                        ${QUICK_COSTS.map(q=>`<button class="ship-quick-cost btn-secondary btn-sm"
                            data-ship-id="${escHtml(s.id)}" data-cat="${escHtml(q.cat)}"
                            data-desc="${escHtml(q.desc)}" data-ccy="${escHtml(q.ccy)}">${escHtml(q.desc)}</button>`).join('')}
                    </div>
                </div>

                <div class="ship-det-section">
                    <div class="ship-det-hd"><h3 class="ship-det-title">Shipment Details</h3></div>
                    <div class="imp-pricing-grid">
                        <div class="imp-pricing-field">
                            <label class="imp-field-label">Arrival month</label>
                            <input type="month" class="imp-detail-input imp-url-input"
                                data-ship-id="${escHtml(s.id)}" data-field="ym"
                                value="${escHtml(s.ym||'')}">
                        </div>
                        <div class="imp-pricing-field">
                            <label class="imp-field-label">Volume (kg)</label>
                            <input type="number" class="imp-detail-input imp-url-input"
                                data-ship-id="${escHtml(s.id)}" data-field="kg"
                                value="${s.kg||''}" placeholder="12000" step="any" min="0">
                        </div>
                        <div class="imp-pricing-field">
                            <label class="imp-field-label">Listed price / kg</label>
                            <input type="number" class="imp-detail-input imp-url-input"
                                data-ship-id="${escHtml(s.id)}" data-field="pricePerKg"
                                value="${s.pricePerKg||''}" placeholder="4.50" step="0.01" min="0">
                        </div>
                    </div>
                </div>

                <div class="ship-det-section">
                    <div class="ship-det-hd"><h3 class="ship-det-title">Notes</h3></div>
                    <textarea class="ship-notes-ta" rows="5"
                        data-ship-id="${escHtml(s.id)}" data-field="notes"
                        placeholder="Internal notes, contacts, terms, tracking references…">${escHtml(s.notes||'')}</textarea>
                </div>

                <div class="ship-det-danger">
                    <button class="imp-ship-del" data-id="${escHtml(s.id)}">Remove shipment</button>
                </div>
            </div>`;
        }

        function rebuild() {
            currentDetailShipId = null;

            const allRows  = computeForecast(config, 60, actuals);
            const rows     = allRows.filter(r => r.ym >= viewFrom && r.ym <= viewTo);
            const closeKey = { avg: 'closeAvg', good: 'closeGood', great: 'closeGreat' }[scenario];
            const openKey  = { avg: 'openAvg',  good: 'openGood',  great: 'openGreat'  }[scenario];
            const salesKey = { avg: 'avgSales', good: 'goodSales', great: 'greatSales' }[scenario];
            const fcstKey  = { avg: 'fcstAvg',  good: 'fcstGood',  great: 'fcstGreat'  }[scenario];
            const scMult   = { avg: 1, good: 1.1, great: 1.2 }[scenario] || 1;
            // A month's full forecast for the active scenario (the first row's
            // shown figure is pro-rated; editing always sets the whole month).
            const fullMonthKg = r => r.override != null ? r.override : (Number((config.monthlyAvg || [])[r.mo]) || 0) * scMult;

            const FX_LABELS = { USD: 'US Dollar', EUR: 'Euro', CNY: 'Chinese Yuan', AUD: 'Aus Dollar', BDT: 'Bangladeshi Taka' };
            const FX_DISPLAY = ['USD', 'EUR', 'CNY', 'AUD', 'BDT'];
            const fxSparkline = code => {
                try {
                    if (code === 'BDT') {
                        const months = Object.keys(bdtHistory).sort();
                        const values = months.map(m => bdtHistory[m]);
                        if (values.length < 2 || typeof drawSparkline !== 'function') return '';
                        return drawSparkline(values, months);
                    }
                    if (!fxHistory?.rates) return '';
                    const byMonth = {};
                    Object.keys(fxHistory.rates).sort().forEach(d => {
                        const month = d.slice(0, 7);
                        const rate = fxHistory.rates[d]?.[code];
                        if (rate !== undefined) byMonth[month] = rate;
                    });
                    const values = Object.values(byMonth);
                    const months = Object.keys(byMonth);
                    if (values.length < 2 || typeof drawSparkline !== 'function') return '';
                    return drawSparkline(values, months);
                } catch (e) { return ''; }
            };
            const fxPanelHtml = Object.keys(forex).length ? `
            <div class="cat-section imp-fx-panel">
                <div class="imp-fx-header">
                    <h2 class="cat-title" style="margin:0">FX Rates</h2>
                    <span class="imp-fx-base-tag">1 NZD =</span>
                </div>
                <div class="imp-fx-grid">
                    ${FX_DISPLAY.filter(c => forex[c]).map(c =>
                        '<div class="imp-fx-tile">' +
                        '<div class="imp-fx-tile-header">' +
                        '<div class="imp-fx-tile-code">' + c + '</div>' +
                        '<div class="imp-fx-tile-rate">' + forex[c].toFixed(4) + '</div>' +
                        '</div>' +
                        '<div class="imp-fx-tile-name">' + FX_LABELS[c] + '</div>' +
                        fxSparkline(c) +
                        '</div>'
                    ).join('')}
                </div>
                <p class="imp-fx-date">as of ${fxToday}</p>
            </div>` : '';

            const scenarioBtns = ['avg', 'good', 'great'].map(s =>
                `<button class="imp-scenario-btn ${scenario === s ? 'active' : ''}" data-s="${s}">${{ avg: 'Average', good: 'Good +10%', great: 'Great +20%' }[s]}</button>`
            ).join('');

            let _prevFcstYr = null;
            const tableRows = rows.map(r => {
                const closing   = r[closeKey];
                const sales     = r[salesKey];
                const hasActual = r.actualSales !== null;
                const status  = closing < 0 ? 'critical' : closing < sales * 2 ? 'low' : 'ok';
                const dot = {
                    ok:       '<span class="fcst-dot fcst-dot--ok" title="Sufficient stock"></span>',
                    low:      '<span class="fcst-dot fcst-dot--low" title="Less than 2 months supply"></span>',
                    critical: '<span class="fcst-dot fcst-dot--critical" title="Out of stock"></span>',
                }[status];
                let yearRow = '';
                if (r.yr !== _prevFcstYr) {
                    if (_prevFcstYr !== null) yearRow = `<tr class="imp-year-divider"><td colspan="8">${r.yr}</td></tr>`;
                    _prevFcstYr = r.yr;
                }
                const incomingShip = r.incomingShips && r.incomingShips.length ? r.incomingShips[0] : null;
                const incomingContent = r.incoming
                    ? (incomingShip
                        ? `<button class="imp-incoming-link" data-ship-id="${escHtml(incomingShip.id)}" title="${escHtml(incomingShip.campaign || ymLabel(incomingShip.ym))}">${'+' + fmtFull(r.incoming)}</button>`
                        : '+' + fmtFull(r.incoming))
                    : '—';
                return yearRow + `
                <tr class="imp-row ${r.incoming ? 'imp-has-import' : ''} ${!hasActual && status !== 'ok' ? 'imp-row--' + status : ''}">
                    <td class="imp-td-month">${escHtml(r.label)}</td>
                    <td class="imp-td-num ${hasActual ? 'imp-actual-val' : ''}">${hasActual ? `<button class="imp-actual-link" data-month="${escHtml(r.ym)}" title="Orders in ${escHtml(r.label)} — Bundled kg sold after the count">${fmtFull(r.actualSales)}</button>` : '—'}</td>
                    <td class="imp-td-num imp-fcst-cell${r.override != null ? ' imp-fcst-cell--set' : ''}"><button class="imp-fcst-edit" type="button" data-ym="${escHtml(r.ym)}" data-full="${Math.round(fullMonthKg(r))}" aria-label="Set the forecast for ${escHtml(r.label)}">${fmtFull(r[fcstKey])}</button>${r.override != null ? `<button class="imp-fcst-clear" type="button" data-ym="${escHtml(r.ym)}" aria-label="Back to the seasonal average for ${escHtml(r.label)}">×</button>` : ''}</td>
                    <td class="imp-td-num" title="${hasActual ? (sales > r.actualSales ? `Conservative: ${fmtFull(r.actualSales)} kg sold so far, forecast ${fmtFull(sales)} kg is higher, so the forecast is used` : `Actual ${fmtFull(r.actualSales)} kg exceeds the forecast, so the actual is used`) : 'Forecast'}">${fmtFull(sales)}</td>
                    <td class="imp-td-num">${fmtFull(r[openKey])}</td>
                    <td class="imp-td-num imp-incoming ${r.incoming ? 'imp-incoming-val' : ''}">${incomingContent}</td>
                    <td class="imp-td-num ${closing < 0 ? 'fcst-negative' : ''}">${hasActual && sales > r.actualSales
                        ? `<span class="imp-tip" tabindex="0">${fmtFull(closing)}<span class="imp-tip-mark">*</span><span class="imp-tip-box" role="tooltip"><strong>Forecast used, not actual</strong>Only ${fmtFull(r.actualSales)} kg has sold so far, but the ${fmtFull(sales)} kg forecast is higher, so the closing figure assumes the forecast to stay conservative. Stock right now is ${fmtFull(r[openKey] - r.actualSales + r.incoming)} kg.</span></span>`
                        : fmtFull(closing)}</td>
                    <td style="text-align:center;padding:0 0.5rem">${dot}</td>
                </tr>`;
            }).join('');

            // Annual Est. Sales — sum the next 12 forecast rows under the
            // active scenario so it tracks the toggle. Surfaced as a chip
            // beside the table title.
            const annualEstSales = rows.slice(0, 12).reduce((t, r) => t + (r[salesKey] || 0), 0);
            const annualLabel = ({ avg: 'Average', good: 'Good +10%', great: 'Great +20%' })[scenario] || 'Average';

            // Sort by startDate (when the LC opens) so the cards run in
            // production order. Fall back to ym for legacy ships without a
            // startDate field.
            const shipSortKey = s => s.startDate || (s.ym ? s.ym + '-01' : '9999-99-99');
            const allShips      = (config.shipments || []).slice()
                .sort((a, b) => shipSortKey(a).localeCompare(shipSortKey(b)));

            // Every shipment surfaces with a "#N" — fall back to a virtual
            // index for legacy shipments that pre-date the seq field. We
            // mutate the in-memory copy only; nothing writes back to KV.
            allShips.forEach((s, i) => { if (!s.seq) s._displaySeq = i + 1; });
            const displaySeqOf = s => s.seq || s._displaySeq || 0;

            const todayYm       = new Date().toISOString().slice(0, 7);
            // Past/upcoming is also milestone-driven so a shipment arriving
            // this month stays in "upcoming" until its final stage is dated
            // in a prior month.
            const upcomingShips = allShips.filter(s => (shipArrivalYm(s) || s.ym) >= todayYm);
            const pastShips     = allShips.filter(s => (shipArrivalYm(s) || s.ym) <  todayYm);

            const SHIP_STATUS_COLORS = { planning:'#94a3b8', ordered:'#3b82f6', 'in-transit':'#f59e0b', customs:'#8b5cf6', delivered:'#10b981' };
            const SHIP_STATUS_LABELS = { planning:'Planning', ordered:'Ordered', 'in-transit':'In Transit', customs:'Customs', delivered:'Delivered' };

            // Compact card for the overview's "Upcoming Shipments" strip.
            // Shows core info: #, ETA, yield kg, $paid/$total, current stage.
            // Card is clickable (delegates to .imp-event-card--nav handler).
            // Map a stage label to its step number for the minimalist
            // current-stage badge on upcoming cards. Falls back to '·' for
            // ad-hoc / legacy labels not in the standard sequence.
            const STAGE_STEP_NUMS = (() => {
                const map = {};
                getStageDefaults(config).forEach((d, i) => { map[d.label] = String(i + 1).padStart(2, '0'); });
                map['Order placed'] = map['Start LC'];
                return map;
            })();
            const STATUS_C = { planning:'#94a3b8', ordered:'#3b82f6', 'in-transit':'#f59e0b', customs:'#8b5cf6', delivered:'#10b981' };
            const STATUS_L = { planning:'Planning', ordered:'Ordered', 'in-transit':'In transit', customs:'Customs', delivered:'Delivered' };
            const STAGE_GREENS = ['#d1fae5', '#a7f3d0', '#6ee7b7', '#34d399', '#10b981', '#059669', '#047857'];

            function fmtKshort(n) {
                const v = Math.round(n);
                if (Math.abs(v) >= 10000) return '$' + Math.round(v / 1000) + 'k';
                if (Math.abs(v) >= 1000)  return '$' + (v / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
                return '$' + v.toLocaleString('en-NZ');
            }

            const upcomingCard = (s) => {
                let totalNzd = 0, paidNzd = 0;
                if (s.schema === 3) {
                    const t = computeShipTotalsV3(s, forex);
                    totalNzd = t.expected; paidNzd = t.paid;
                } else if (s.seq) {
                    const t = computeShipTotalsNew(s, forex);
                    totalNzd = t.total; paidNzd = t.paid;
                }

                const outstandingNzd = Math.max(0, totalNzd - paidNzd);
                const pctPaid        = totalNzd > 0 ? Math.round(paidNzd / totalNzd * 100) : 0;

                const milestones = s.milestones || [];
                const segs = STAGE_GREENS.map((bg, i) => {
                    const m = milestones[i];
                    const done = !!(m && m.done);
                    const label = (m && m.label) || `Stage ${i + 1}`;
                    const dateTxt = m && m.date ? ' · ' + m.date : '';
                    return `<span class="db-ms-seg${done ? ' db-ms-seg--done' : ''}"
                        style="background:${bg}"
                        title="${escHtml(label + dateTxt)}"></span>`;
                }).join('');

                // "Arrives May, 26" — driven by the last-milestone date when
                // available, otherwise the shipment-level ym.
                // Start + arrival on the card, as real dates where known. Start
                // comes from the shipment's start date (or first dated milestone);
                // arrival from the last dated milestone (else the shipment month).
                const started = (s.milestones || []).some(m => m.done);
                const firstDated = (s.milestones || []).find(m => m && m.date);
                const startIso = s.startDate || (firstDated ? firstDated.date : null);
                const arriveIso = shipArrivalDate(s) || null;
                const dmy = iso => { if (!iso) return null; const [yr, mo, d] = iso.slice(0, 10).split('-'); return d ? `${parseInt(d, 10)} ${MONTH_NAMES[parseInt(mo, 10) - 1]} '${yr.slice(-2)}` : `${MONTH_NAMES[parseInt(mo, 10) - 1]} '${yr.slice(-2)}`; };
                const arriveLabel = `<span class="imp-upcoming-arrival-label">${started ? 'started' : 'starts'}</span> ${escHtml(dmy(startIso) || '—')} <span class="imp-upcoming-arrival-label">arrives</span> ${escHtml(dmy(arriveIso) || '—')}`;

                const payBar = totalNzd > 0 ? `
                    <div class="imp-pay-progress" title="${pctPaid}% paid">
                        <div class="imp-pay-bar">
                            <div class="imp-pay-bar-paid" style="width:${pctPaid}%"></div>
                        </div>
                        <div class="imp-pay-labels">
                            <span class="imp-pay-paid" title="Paid">${fmtKshort(paidNzd)} paid</span>
                            <span class="imp-pay-os" title="Outstanding">${fmtKshort(outstandingNzd)} o/s</span>
                        </div>
                    </div>`
                    : '<div class="imp-pay-empty">No costs entered</div>';

                const seqForTitle = displaySeqOf(s);
                return `
                <div class="imp-upcoming-card imp-event-card--nav" data-ship-id="${escHtml(s.id)}">
                    <div class="imp-upcoming-row1">
                        <span class="imp-upcoming-num">#${seqForTitle}</span>
                    </div>
                    <div class="imp-upcoming-arrival">${arriveLabel}</div>
                    ${payBar}
                    <div class="db-ship-ms" role="img" aria-label="Milestone progress">${segs}</div>
                </div>`;
            };

            const shipCard = (s, past) => {
                const milestones = s.milestones || [];
                const doneCount  = milestones.filter(m => m.done).length;

                // V3 → computeShipTotalsV3; V2 (seq, no schema) → computeShipTotalsNew;
                // legacy free-form → sum costLines.
                let totalNzd, paidNzd;
                if (s.schema === 3) {
                    const t = computeShipTotalsV3(s, forex);
                    totalNzd = t.expected;
                    paidNzd  = t.paid;
                } else if (s.seq) {
                    const t = computeShipTotalsNew(s, forex);
                    totalNzd = t.total;
                    paidNzd  = t.paid;
                } else {
                    const lineNzdC = l => {
                        const amt = Number(l.amount) || 0;
                        if (!amt) return 0;
                        if (!l.ccy || l.ccy === 'NZD') return amt;
                        const rate = forex[l.ccy];
                        return rate ? amt / rate : amt;
                    };
                    const lines = s.costLines || [];
                    totalNzd = lines.reduce((t, l) => t + lineNzdC(l), 0);
                    paidNzd  = lines.filter(l => l.paid).reduce((t, l) => t + lineNzdC(l), 0);
                }
                const osNzd  = totalNzd - paidNzd;
                const status = deriveShipStatus(s);
                const sc     = SHIP_STATUS_COLORS[status] || '#94a3b8';

                // Every card leads with "Shipment #N". Legacy shipments use
                // their virtual displaySeq computed above. The campaign and
                // month always drop to the subtitle line.
                const seqForTitle = displaySeqOf(s);
                const title    = `Shipment #${seqForTitle}`;
                const subtitle = [s.campaign, ymLabel(s.ym)].filter(Boolean).join(' · ');

                return `
                <div class="imp-event-card imp-event-card--nav ${past ? 'imp-event-card--past' : ''}" data-ship-id="${escHtml(s.id)}">
                    <div class="imp-event-card-summary">
                        <div>
                            <div class="imp-event-title">${escHtml(title)}</div>
                            ${subtitle ? `<div class="imp-event-month">${escHtml(subtitle)}</div>` : ''}
                            <div class="imp-event-qty">${fmtFull(s.kg)} kg</div>
                            ${s.note ? `<div class="imp-event-note">${escHtml(s.note)}</div>` : ''}
                            ${totalNzd > 0 ? `<div class="imp-ship-cost-pill">
                                $${Math.round(totalNzd).toLocaleString('en-NZ')} NZD &middot;
                                ${osNzd > 0.5
                                    ? `<span class="imp-ship-os">$${Math.round(osNzd).toLocaleString('en-NZ')} outstanding</span>`
                                    : '<span class="imp-ship-paid-ok">paid ✓</span>'}
                            </div>` : ''}
                        </div>
                        <div class="imp-card-badges">
                            ${milestones.length ? `<span class="imp-milestone-progress">${doneCount}/${milestones.length}</span>` : ''}
                            <span class="imp-ship-status-badge" style="color:${sc};background:${sc}18;border-color:${sc}30">${SHIP_STATUS_LABELS[status]||status}</span>
                        </div>
                    </div>
                    <svg class="imp-card-chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#cbd5e1" stroke-width="2" stroke-linecap="round"><polyline points="9 18 15 12 9 6"/></svg>
                </div>`;
            };

            const totalShips = upcomingShips.length + pastShips.length;
            const visibleShips = showAllShips
                ? [...upcomingShips, ...pastShips.slice().reverse()]
                : upcomingShips.slice(0, 3);

            // ── Timeline: Prime Tie's closing stock by month (active scenario)
            // over the shipments, one row each, for the months in view. A bar
            // runs Start LC → leaving Italy → leaving Bangladesh → arrival;
            // legs whose closing stage is ticked turn grey.
            const shipTimelineHtml = (() => {
                const months = rows.map(r => r.ym);
                const N = months.length;
                if (!N) return '';
                const MON = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
                const dimOf = ym => { const [y, m] = ym.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).getUTCDate(); };
                const pos = d => {
                    const i = months.indexOf(d.slice(0, 7));
                    if (i < 0) return d.slice(0, 7) < months[0] ? 0 : 100;
                    return ((i + (Number(d.slice(8, 10)) - 1) / dimOf(d.slice(0, 7))) / N) * 100;
                };
                const pct = v => v.toFixed(3) + '%';
                const todayIso = new Date().toLocaleDateString('en-CA', { timeZone: 'Pacific/Auckland' });
                const kShort = v => v >= 1000 ? Math.round(v / 1000) + 'k' : '<1k';
                const dmLabel = d => `${Number(d.slice(8, 10))} ${MON[Number(d.slice(5, 7)) - 1]}`;

                const head = months.map((ym, i) => {
                    const m = Number(ym.slice(5, 7));
                    return `<span class="imp-tl-mo" style="left:${pct(i / N * 100)};width:${pct(100 / N)}">${MON[m - 1]}</span>`
                        + (m === 1 || (i === 0 && m <= 10) ? `<span class="imp-tl-yr" style="left:${pct(i / N * 100)}">${ym.slice(0, 4)}</span>` : '');
                }).join('');
                const grid = months.map((_, i) => `<span class="imp-tl-gl" style="left:${pct(i / N * 100)}"></span>`).join('');
                const now = todayIso.slice(0, 7) >= months[0] && todayIso.slice(0, 7) <= months[N - 1]
                    ? `<span class="imp-tl-now" style="left:${pct(pos(todayIso))}"></span>` : '';

                const stock = rows.map((r, i) => {
                    const closing = r[closeKey], sales = r[salesKey];
                    const st = closing <= 0 ? 'out' : closing < sales * 2 ? 'low' : 'ok';
                    const tip = `${r.label}: closing ${fmtFull(closing)} kg${r.incoming ? ` · +${fmtFull(r.incoming)} kg arriving` : ''}`;
                    return `<span class="imp-tl-stock imp-tl-stock--${st}" style="left:${pct(i / N * 100)};width:${pct(100 / N)}" data-tip="${escHtml(tip)}">${closing <= 0 ? 'Out' : kShort(closing)}</span>`;
                }).join('');

                const legOf = (ms, re) => ms.findIndex(m => re.test(m.label || ''));
                const shipRows = allShips.map(sh => {
                    const ms = (sh.milestones || []).filter(m => m && m.date);
                    const arrival = shipArrivalDate(sh);
                    if (!arrival) return null;
                    const startDate = ms.length ? ms[0].date.slice(0, 10) : arrival;
                    if (arrival.slice(0, 7) < months[0] || startDate.slice(0, 7) > months[N - 1]) return null;
                    const all = sh.milestones || [];
                    const iItaly = legOf(all, /left italy|shipped/i), iBd = legOf(all, /left bangladesh/i), iArr = all.length - 1;
                    const at = i => i >= 0 && all[i] && all[i].date ? all[i].date.slice(0, 10) : null;
                    const stops = [startDate, at(iItaly), at(iBd), arrival];
                    const doneAt = [iItaly, iBd, iArr].map(i => i >= 0 && all[i] && all[i].done);
                    const legs = [0, 1, 2].map(k => {
                        const a = stops[k], b = stops[k + 1];
                        if (!a || !b || b < a) return '';
                        const l = pos(a), w = pos(b) - l;
                        if (w <= 0) return '';
                        return `<span class="imp-tl-leg imp-tl-leg--${doneAt[k] ? 'done' : k}" style="left:${pct(l)};width:${pct(w)}"></span>`;
                    }).join('');
                    const kg = shipIncomingKg(sh);
                    const arrived = all.length && all[iArr] && all[iArr].done;
                    const status = STATUS_L[deriveShipStatus(sh)] || '';
                    const ax = pos(arrival);
                    const label = `${arrived ? 'Arrived' : 'Arrives'} ${dmLabel(arrival)}${kg ? ' · ' + fmtFull(kg) + ' kg' : ''}`;
                    const flip = ax > 62;
                    return `<button class="imp-tl-name imp-tl-ship" type="button" data-ship-id="${escHtml(sh.id)}"><strong>Shipment #${escHtml(sh.seq || sh._displaySeq)}</strong><span>${kg ? fmtFull(kg) + ' kg · ' : ''}${escHtml(status)}</span></button>
                        <div class="imp-tl-trk">${grid}${legs}
                            <span class="imp-tl-arr${arrived ? ' imp-tl-arr--done' : ''}" style="left:${pct(ax)}"></span>
                            <span class="imp-tl-arr-lbl${flip ? ' imp-tl-arr-lbl--l' : ''}" style="${flip ? 'right:' + pct(100 - ax) : 'left:' + pct(ax)}">${escHtml(label)}</span>${now}</div>`;
                }).filter(Boolean);

                const scLabel = ({ avg: 'Average', good: 'Good +10%', great: 'Great +20%' })[scenario] || 'Average';
                return `
                <div class="cat-section imp-tl-card">
                    <div class="imp-table-head"><h2 class="cat-title" style="margin:0">Timeline</h2></div>
                    <div class="imp-tl-scroll"><div class="imp-tl">
                        <div class="imp-tl-name imp-tl-name--hd"></div><div class="imp-tl-head">${head}</div>
                        <div class="imp-tl-name"><strong>Prime Tie</strong><span>Closing stock · ${escHtml(scLabel)}</span></div>
                        <div class="imp-tl-trk imp-tl-trk--stock">${stock}${now}</div>
                        ${shipRows.join('') || `<div class="imp-tl-name"></div><div class="imp-tl-trk imp-tl-empty">No shipments in these months</div>`}
                    </div></div>
                    <div class="imp-tl-legend">
                        <span><i class="imp-tl-key imp-tl-leg--0"></i>LC and production, to leaving Italy</span>
                        <span><i class="imp-tl-key imp-tl-leg--1"></i>Italy → Bangladesh, processing</span>
                        <span><i class="imp-tl-key imp-tl-leg--2"></i>Bangladesh → Tauranga</span>
                        <span><i class="imp-tl-key imp-tl-leg--done"></i>Done</span>
                        <span><i class="imp-tl-key imp-tl-stock--low"></i>Under 2 months' stock</span>
                        <span><i class="imp-tl-key imp-tl-stock--out"></i>Out of stock</span>
                    </div>
                </div>`;
            })();

            const upcomingSectionHtml = `
                <div class="cat-section imp-upcoming-card-section">
                    <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:0.75rem;gap:0.75rem">
                        <h2 class="cat-title" style="margin:0">${showAllShips ? 'All Shipments' : 'Upcoming Shipments'}</h2>
                        <div style="display:flex;gap:0.4rem;align-items:center">
                            ${totalShips > 3 ? `<button class="btn-link" id="imp-toggle-all-ships">${showAllShips ? 'Show upcoming only' : `View all (${totalShips})`}</button>` : ''}
                            <button class="btn-primary btn-sm imp-add-ship-plus" id="imp-add-ship-btn" title="Add a shipment" aria-label="Add a shipment">+</button>
                        </div>
                    </div>
                    <div id="imp-add-ship-form" style="display:none;margin-bottom:1rem;padding:0.75rem;background:#f8fafc;border-radius:6px;border:1px solid #e2e8f0">
                        <div class="imp-add-form-grid">
                            <div>
                                <label class="imp-field-label">Shipment #</label>
                                <input type="number" id="ship-seq" class="imp-url-input" min="1" step="1">
                            </div>
                            <div>
                                <label class="imp-field-label">Start date</label>
                                <input type="date" id="ship-startdate" class="imp-url-input">
                            </div>
                            <div>
                                <label class="imp-field-label">White amount (kg)</label>
                                <input type="number" id="ship-whitekg" class="imp-url-input" placeholder="e.g. 7000" min="0" step="any">
                            </div>
                            <div>
                                <label class="imp-field-label">Coloured amount (kg)</label>
                                <input type="number" id="ship-colourkg" class="imp-url-input" placeholder="e.g. 13000" min="0" step="any">
                            </div>
                            <div>
                                <label class="imp-field-label">Waste %</label>
                                <input type="number" id="ship-wastepct" class="imp-url-input" placeholder="10" min="0" max="100" step="0.1" value="10">
                            </div>
                        </div>
                        <p id="ship-yield-preview" class="imp-add-yield-preview"></p>
                        <div style="display:flex;gap:0.4rem;margin-top:0.5rem;flex-wrap:wrap;align-items:center">
                            <button class="btn-primary btn-sm" id="ship-save-btn">Add Shipment</button>
                            <button class="btn-secondary btn-sm" id="ship-fromdocs-btn" title="Leave the weights blank: they fill in when you confirm the bales from Pistoni's packing list">Start from supplier documents →</button>
                            <button class="btn-secondary btn-sm" id="ship-cancel-btn">Cancel</button>
                        </div>
                        <p class="imp-add-yield-preview" style="margin-top:0.4rem">Have Pistoni's packing list and proforma? Start from the documents — only the shipment number and start date are needed now.</p>
                    </div>
                    <div class="imp-upcoming-grid">
                        ${visibleShips.length
                            ? visibleShips.map(s => upcomingCard(s)).join('')
                            : '<p class="wh-empty" style="margin:0">No upcoming shipments — click + Add to create one.</p>'}
                    </div>
                </div>`;

            body.innerHTML = `
            <div>
                <div class="imp-overview-grid">
                <div class="imp-overview-main">
                <div class="imp-tabs">
                    <button class="imp-tab-btn${activeTab==='forecast'?' imp-tab-btn--active':''}" data-tab="forecast">Forecast</button>
                    <button class="imp-tab-btn${activeTab==='analytics'?' imp-tab-btn--active':''}" data-tab="analytics">Analytics</button>
                </div>
                <div class="imp-tab-pane${activeTab==='forecast'?'':' imp-tab-pane--hidden'}" data-tab-pane="forecast">
                <div class="cat-section imp-chart-card">
                    <div class="cat-section-head">
                        <div>
                            <h2 class="cat-title">Stock Trajectory &middot; Prime Ties <span class="fcst-version">v${config.version || 1}</span>
                                <span class="chart-info" title="Projects kg-on-hand 18 months forward from your stocktake. Each month: opening − Est. Sales (max of actual vs forecast) + incoming shipments. Three scenarios (Average / Good +10% / Great +20%) — toggle them at right; the active line is bold, the others fade for reference. Triangle markers along the X-axis are shipment arrivals. Where the line goes below zero, a red fill flags an out-of-stock month.">&#9432;</span>
                            </h2>
                            ${config.stocktake && config.stocktake.source === 'count' ? `
                            <p class="cat-sub">Count: <strong>${fmtFull(config.startingKg ?? 0)} kg</strong> as of <strong>${config.stocktakeDate}</strong>
                                <span style="color:#94a3b8">· ${escHtml(config.stocktake.label)}</span>
                                &nbsp;&middot;&nbsp; Stock now: <strong>${config.stocktake.onHandNow == null ? '—' : fmtFull(config.stocktake.onHandNow) + ' kg'}</strong>
                                <span class="chart-info" title="Count ${fmtFull(config.startingKg ?? 0)} kg − ${fmtFull(config.stocktake.soldSince || 0)} kg sold (orders) + ${fmtFull(config.stocktake.receivedSince || 0)} kg shipments landed ${(config.stocktake.adjustedSince || 0) >= 0 ? '+' : '−'} ${fmtFull(Math.abs(config.stocktake.adjustedSince || 0))} kg adjustments, as at ${config.stocktake.asOf}">&#9432;</span>
                                <a class="btn-link" href="#warehouse">Manage counts</a></p>` : `
                            <p class="cat-sub">Stocktake: <strong>${fmtFull(config.startingKg ?? 0)} kg</strong>
                                ${config.stocktakeDate ? `as of <strong>${config.stocktakeDate}</strong>` : '<span style="color:#94a3b8">(no date set — assuming start of this month)</span>'}
                                <button class="btn-link" id="imp-edit-stock-btn">Edit</button>
                                <span style="color:#94a3b8">· manual — commit a count under <a href="#warehouse">Stock → Counts</a> and this follows it automatically</span></p>`}
                        </div>
                        <div class="cat-actions" style="display:flex;gap:0.6rem;align-items:center;flex-wrap:wrap">
                            <span class="imp-range-wrap" title="Months shown on the chart and table"><input type="month" id="imp-view-from" class="imp-range-inp" value="${viewFrom}"> <span class="cat-sub">→</span> <input type="month" id="imp-view-to" class="imp-range-inp" value="${viewTo}"><button class="btn-link" id="imp-view-reset" title="This month → +24 months">24m</button></span>
                            <div class="imp-scenario-wrap">${scenarioBtns}</div>
                        </div>
                    </div>
                    <div id="imp-stock-edit" style="display:none;margin-bottom:1rem">
                        <div class="imp-connect-row">
                            <label style="font-size:0.8125rem;color:#64748b;white-space:nowrap">Stock on hand (kg):</label>
                            <input type="number" id="imp-stock-kg" class="imp-url-input" style="max-width:140px"
                                value="${config.startingKg ?? ''}" placeholder="e.g. 5000" min="0" step="any">
                            <label style="font-size:0.8125rem;color:#64748b;white-space:nowrap">as of</label>
                            <input type="date" id="imp-stock-date" class="imp-url-input" style="max-width:170px"
                                value="${escHtml(config.stocktakeDate || new Date().toLocaleDateString('en-CA', { timeZone: 'Pacific/Auckland' }))}">
                            <button class="btn-primary btn-sm" id="imp-stock-save-btn">Save</button>
                            <button class="btn-secondary btn-sm" id="imp-stock-cancel-btn">Cancel</button>
                        </div>
                        <p class="cat-sub" style="margin:0.5rem 0 0;font-size:0.78rem">
                            Stocktake = physical count on a given day. Forecasted sales after the stocktake are pro-rated for the partial first month; shipments arriving before the stocktake date are assumed already on the shelf.
                        </p>
                    </div>
                    <div id="imp-chart-wrap">${buildForecastChart(rows, scenario, allShips)}</div>
                </div>
                ${shipTimelineHtml}

                <div class="cat-section imp-table-card" style="padding-bottom:0">
                    <div class="imp-table-head">
                        <h2 class="cat-title" style="margin:0">Monthly Forecast</h2>
                        <button class="btn-secondary btn-sm imp-fcst-export" id="imp-fcst-export" type="button">Export CSV</button>
                        <div class="imp-annual-chip" title="Sum of Est. Sales over the next 12 months at the active scenario">
                            <span class="imp-annual-chip-lbl">12-mo Est. Sales · ${annualLabel}</span>
                            <span class="imp-annual-chip-val">${fmtFull(annualEstSales)} kg</span>
                        </div>
                    </div>
                    <div class="imp-table-wrap">
                        <table class="imp-table">
                            <thead>
                                <tr>
                                    <th class="imp-th-month" title="Forecast month. The first row is the stocktake month and is pro-rated for the days remaining after the stocktake date.">Month</th>
                                    <th class="imp-th-num" title="Actual kg sold this month, derived from dispatched orders in /api/orders (only counts months on or after the Hub-live cutoff).">Actual</th>
                                    <th class="imp-th-num" title="The month's forecast for the active scenario: the seasonal average (Monthly Sales Averages) × the scenario, or a figure you've set for that month — blue, the same in every scenario. Click a figure to set it; × goes back to the average.">Forecast</th>
                                    <th class="imp-th-num" title="Est. Sales = max(Actual, monthly forecast). Conservative: an in-progress month with only a few hundred kg sold still uses the full forecast for the closing-stock projection, so the rest of the month's expected sales aren't lost.">Est. Sales</th>
                                    <th class="imp-th-num" title="Opening stock = previous month's Closing. The first row's Opening is the stocktake kg.">Opening</th>
                                    <th class="imp-th-num imp-th-incoming" title="Sum of shipments arriving in this month (using each shipment's final-milestone date). Shipments dated before the stocktake are assumed already on the shelf and excluded from the stocktake month.">Incoming</th>
                                    <th class="imp-th-num" title="Closing = Opening − Est. Sales + Incoming.&#10;&#10;Status dot:&#10;● green = healthy (more than 2 months of supply at the current Est. Sales rate)&#10;● orange = low (less than 2 months of supply)&#10;● red = critical (stock goes negative)">Closing</th>
                                    <th style="width:32px" title="Health indicator — see the Closing column tooltip for the colour rules."></th>
                                </tr>
                            </thead>
                            <tbody>${tableRows}</tbody>
                        </table>
                    </div>
                </div>

                <details class="cat-section" style="margin-top:1.25rem">
                    <summary style="cursor:pointer;list-style:none;display:flex;align-items:center;justify-content:space-between;padding-bottom:0.5rem">
                        <h2 class="cat-title" style="margin:0">Monthly Sales Averages</h2>
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#94a3b8" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>
                    </summary>
                    <p class="cat-sub" style="margin-bottom:1rem">Edit the Average column &mdash; Good and Great derive automatically (+10% / +20%).</p>
                    <div class="fcst-matrix-wrap">
                        <table class="fcst-matrix">
                            <thead>
                                <tr>
                                    <th class="fcst-matrix-mo">Month</th>
                                    <th class="fcst-matrix-num fcst-matrix-num--edit">Average (kg)</th>
                                    <th class="fcst-matrix-num">Good <span class="fcst-matrix-mult">+10%</span></th>
                                    <th class="fcst-matrix-num fcst-matrix-num--accent">Great <span class="fcst-matrix-mult">+20%</span></th>
                                </tr>
                            </thead>
                            <tbody>
                                ${MONTH_NAMES.map((m, i) => {
                                    const avgKg = Number((config.monthlyAvg || [])[i]) || 0;
                                    return `
                                    <tr>
                                        <td class="fcst-matrix-mo">${m}</td>
                                        <td class="fcst-matrix-num fcst-matrix-num--edit">
                                            <input type="number" class="fcst-avg-input" data-mo="${i}"
                                                value="${avgKg || ''}" placeholder="0" min="0" step="any">
                                        </td>
                                        <td class="fcst-matrix-num" data-derived="good" data-mo="${i}">${fmtFull(avgKg * 1.1)}</td>
                                        <td class="fcst-matrix-num fcst-matrix-num--accent" data-derived="great" data-mo="${i}">${fmtFull(avgKg * 1.2)}</td>
                                    </tr>`;
                                }).join('')}
                            </tbody>
                            <tfoot>
                                <tr class="fcst-matrix-totals">
                                    <td class="fcst-matrix-mo">Annual</td>
                                    <td class="fcst-matrix-num fcst-matrix-num--edit" id="fcst-avg-total-avg">${fmtFull((config.monthlyAvg || []).reduce((t, v) => t + (Number(v) || 0), 0))}</td>
                                    <td class="fcst-matrix-num" id="fcst-avg-total-good">${fmtFull((config.monthlyAvg || []).reduce((t, v) => t + (Number(v) || 0), 0) * 1.1)}</td>
                                    <td class="fcst-matrix-num fcst-matrix-num--accent" id="fcst-avg-total-great">${fmtFull((config.monthlyAvg || []).reduce((t, v) => t + (Number(v) || 0), 0) * 1.2)}</td>
                                </tr>
                            </tfoot>
                        </table>
                    </div>
                    <div style="margin-top:1rem;display:flex;gap:0.5rem;flex-wrap:wrap">
                        <button class="btn-primary btn-sm" id="imp-avg-save-btn">Save Averages</button>
                        <button class="btn-secondary btn-sm" id="imp-avg-recompute-btn"
                            title="Average each calendar month's kg from /api/sales/monthly (the same weaved series the Sales History uses)">
                            Recompute from history
                        </button>
                    </div>
                </details>

                </div>
                <div class="imp-tab-pane${activeTab==='analytics'?'':' imp-tab-pane--hidden'}" data-tab-pane="analytics">
                ${buildShipAnalyticsSection(allShips, forex, getStageDefaults(config))}
                </div>
                </div>
                <div class="imp-overview-side">${upcomingSectionHtml}${fxPanelHtml}</div>
                </div>
            </div>`;

            if (typeof initCharts === 'function') initCharts(body);

            body.querySelectorAll('.imp-scenario-btn').forEach(btn => {
                btn.addEventListener('click', () => { scenario = btn.dataset.s; rebuild(); });
            });
            const okYm = v => /^\d{4}-\d{2}$/.test(v || '');
            document.getElementById('imp-view-from')?.addEventListener('change', e => { if (okYm(e.target.value) && e.target.value <= viewTo) { viewFrom = e.target.value; rebuild(); } else e.target.value = viewFrom; });
            document.getElementById('imp-view-to')?.addEventListener('change', e => { if (okYm(e.target.value) && e.target.value >= viewFrom) { viewTo = e.target.value; rebuild(); } else e.target.value = viewTo; });
            document.getElementById('imp-view-reset')?.addEventListener('click', () => { viewFrom = nzYmNow; viewTo = addYm(nzYmNow, 24); rebuild(); });

            document.getElementById('imp-edit-stock-btn')?.addEventListener('click', () => {
                document.getElementById('imp-stock-edit').style.display = '';
                document.getElementById('imp-stock-kg').focus();
            });
            document.getElementById('imp-stock-cancel-btn')?.addEventListener('click', () => {
                document.getElementById('imp-stock-edit').style.display = 'none';
            });
            body.querySelectorAll('.imp-actual-link').forEach(b => b.addEventListener('click', () => { if (typeof Stock !== 'undefined') Stock.openMonthSales(b.dataset.month); }));
            document.getElementById('imp-stock-save-btn')?.addEventListener('click', async () => {
                const kg   = parseFloat(document.getElementById('imp-stock-kg').value) || 0;
                const date = document.getElementById('imp-stock-date').value;
                if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
                    showToast('Pick a stocktake date');
                    return;
                }
                const btn = document.getElementById('imp-stock-save-btn');
                btn.disabled = true; btn.textContent = 'Saving…';
                try {
                    await api('/api/import/forecast', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ startingKg: kg, stocktakeDate: date }),
                    });
                    config.startingKg    = kg;
                    config.stocktakeDate = date;
                    showToast('Stocktake saved');
                    rebuild();
                } catch (err) {
                    showToast('Save failed: ' + err.message);
                    btn.disabled = false; btn.textContent = 'Save';
                }
            });

            // ── Tabs (Forecast / Analytics) ──
            body.querySelectorAll('.imp-tab-btn').forEach(btn => {
                btn.addEventListener('click', () => {
                    activeTab = btn.dataset.tab;
                    body.querySelectorAll('.imp-tab-btn').forEach(b =>
                        b.classList.toggle('imp-tab-btn--active', b.dataset.tab === activeTab));
                    body.querySelectorAll('.imp-tab-pane').forEach(p =>
                        p.classList.toggle('imp-tab-pane--hidden', p.dataset.tabPane !== activeTab));
                });
            });

            // ── View all / upcoming-only toggle ──
            document.getElementById('imp-toggle-all-ships')?.addEventListener('click', () => {
                showAllShips = !showAllShips;
                rebuild();
            });

            // ── Show more / Show less for analytics tables ──
            body.querySelectorAll('.sa-lines-mode').forEach(btn => {
                btn.addEventListener('click', () => {
                    const mode = btn.dataset.mode;
                    body.querySelectorAll('.sa-lines-mode').forEach(b => b.classList.toggle('active', b === btn));
                    body.querySelectorAll('.sa-lines-table').forEach(t => { t.hidden = t.dataset.mode !== mode; });
                });
            });
            body.querySelectorAll('.sa-show-more-btn').forEach(btn => {
                btn.addEventListener('click', () => {
                    const card = btn.closest('.sa-card');
                    const expanded = card.classList.toggle('sa-card--expanded');
                    btn.textContent = expanded ? 'Show less' : `Show more (${btn.dataset.extra})`;
                });
            });

            // Pull the weaved monthly series, group by calendar month across
            // all available history, and average. Populates the input fields
            // — user still has to click Save to commit. The series weaves
            // sheet (pre-2026-04) with Hub orders (from cutoff on), so this
            // averages real sales, not the manual baseline.
            document.getElementById('imp-avg-recompute-btn')?.addEventListener('click', async () => {
                const btn = document.getElementById('imp-avg-recompute-btn');
                btn.disabled = true; btn.textContent = 'Loading…';
                try {
                    const resp = await fetch('/api/sales/monthly');
                    if (!resp.ok) throw new Error('Failed to fetch sales/monthly');
                    const { monthly } = await resp.json();
                    const bucket = Array.from({ length: 12 }, () => ({ sum: 0, count: 0 }));
                    for (const [ym, kg] of Object.entries(monthly || {})) {
                        const mo = parseInt(ym.slice(5), 10) - 1;
                        if (mo < 0 || mo > 11) continue;
                        const v = Number(kg) || 0;
                        if (v <= 0) continue;
                        bucket[mo].sum += v;
                        bucket[mo].count++;
                    }
                    const averages = bucket.map(b => b.count ? Math.round(b.sum / b.count) : 0);
                    averages.forEach((avg, i) => {
                        const inp = body.querySelector('.fcst-avg-input[data-mo="' + i + '"]');
                        if (inp) inp.value = avg;
                    });
                    updateAvgSummary();
                    showToast('Averaged from history — click Save Averages to commit');
                } catch (err) {
                    showToast('Recompute failed: ' + err.message);
                } finally {
                    btn.disabled = false; btn.textContent = 'Recompute from history';
                }
            });

            // Live-update derived Good/Great cells + annual totals as the
            // user types in any Average cell.
            function updateAvgSummary() {
                let total = 0;
                MONTH_NAMES.forEach((_, i) => {
                    const inp = body.querySelector('.fcst-avg-input[data-mo="' + i + '"]');
                    const v   = parseFloat(inp?.value) || 0;
                    total += v;
                    const goodCell  = body.querySelector('td[data-derived="good"][data-mo="' + i + '"]');
                    const greatCell = body.querySelector('td[data-derived="great"][data-mo="' + i + '"]');
                    if (goodCell)  goodCell.textContent  = fmtFull(v * 1.1);
                    if (greatCell) greatCell.textContent = fmtFull(v * 1.2);
                });
                const elAvg   = document.getElementById('fcst-avg-total-avg');
                const elGood  = document.getElementById('fcst-avg-total-good');
                const elGreat = document.getElementById('fcst-avg-total-great');
                if (elAvg)   elAvg.textContent   = fmtFull(total);
                if (elGood)  elGood.textContent  = fmtFull(total * 1.1);
                if (elGreat) elGreat.textContent = fmtFull(total * 1.2);
            }
            body.querySelectorAll('.fcst-avg-input').forEach(inp => {
                inp.addEventListener('input', updateAvgSummary);
            });

            document.getElementById('imp-avg-save-btn')?.addEventListener('click', async () => {
                const monthlyAvg = MONTH_NAMES.map((_, i) => {
                    const inp = body.querySelector('.fcst-avg-input[data-mo="' + i + '"]');
                    return parseFloat(inp?.value) || 0;
                });
                const btn = document.getElementById('imp-avg-save-btn');
                btn.disabled = true; btn.textContent = 'Saving…';
                try {
                    await api('/api/import/forecast', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ monthlyAvg }),
                    });
                    config.monthlyAvg = monthlyAvg;
                    showToast('Averages saved');
                    rebuild();
                } catch (err) {
                    showToast('Save failed: ' + err.message);
                    btn.disabled = false; btn.textContent = 'Save';
                }
            });

            // Month figures: click a Forecast cell to set that month; × clears it.
            async function saveMonthFigure(ym, value) {
                try {
                    await api('/api/import/forecast', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ monthOverrides: { [ym]: value } }) });
                    const next = { ...(config.monthOverrides || {}) };
                    if (value === null) delete next[ym]; else next[ym] = value;
                    config.monthOverrides = next;
                    showToast(value === null ? 'Back to the seasonal average' : 'Forecast set');
                } catch (err) {
                    showToast('Save failed: ' + err.message);
                }
                rebuild();
            }
            body.querySelectorAll('.imp-fcst-edit').forEach(btn => btn.addEventListener('click', () => {
                const ym = btn.dataset.ym;
                const cell = btn.parentElement;
                cell.innerHTML = `<input type="number" class="imp-fcst-input" min="0" step="any" value="${escHtml(btn.dataset.full)}" aria-label="Forecast kg for ${escHtml(ym)}">`;
                const inp = cell.querySelector('input');
                inp.focus(); inp.select();
                let done = false;
                const finish = save => {
                    if (done) return; done = true;
                    const raw = inp.value.trim();
                    if (!save) { rebuild(); return; }
                    if (raw === '') { saveMonthFigure(ym, null); return; }
                    const kg = Number(raw);
                    if (!Number.isFinite(kg) || kg < 0) { showToast('Enter 0 or more kg'); rebuild(); return; }
                    if (String(Math.round(kg)) === btn.dataset.full && !cell.classList.contains('imp-fcst-cell--set')) { rebuild(); return; }
                    saveMonthFigure(ym, kg);
                };
                inp.addEventListener('keydown', e => { if (e.key === 'Enter') finish(true); if (e.key === 'Escape') finish(false); });
                inp.addEventListener('blur', () => finish(true));
            }));
            body.querySelectorAll('.imp-fcst-clear').forEach(btn => btn.addEventListener('click', () => saveMonthFigure(btn.dataset.ym, null)));

            // Export the Monthly Forecast as shown (months on screen, active scenario).
            document.getElementById('imp-fcst-export')?.addEventListener('click', () => {
                const q = v => { const t = String(v ?? ''); return /[",\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t; };
                const n = v => v == null ? '' : Math.round(v);
                const scLabel = ({ avg: 'Average', good: 'Good', great: 'Great' })[scenario] || scenario;
                const lines = [['Month', 'Actual kg', `Forecast kg (${scLabel})`, 'Forecast set by hand', 'Est. sales kg', 'Opening kg', 'Incoming kg', 'Closing kg'].map(q).join(',')];
                for (const r of rows) {
                    lines.push([r.ym, n(r.actualSales), n(r[fcstKey]), r.override != null ? 'yes' : '', n(r[salesKey]), n(r[openKey]), n(r.incoming), n(r[closeKey])].map(q).join(','));
                }
                const blob = new Blob([lines.join('\n') + '\n'], { type: 'text/csv;charset=utf-8' });
                const a = document.createElement('a');
                a.href = URL.createObjectURL(blob);
                a.download = `stock-forecast-${scenario}-${viewFrom}-to-${viewTo}.csv`;
                document.body.appendChild(a); a.click(); a.remove();
                setTimeout(() => URL.revokeObjectURL(a.href), 1000);
            });

            document.getElementById('imp-add-ship-btn')?.addEventListener('click', () => {
                const form = document.getElementById('imp-add-ship-form');
                const opening = form.style.display === 'none';
                form.style.display = opening ? '' : 'none';
                if (opening) {
                    // Default seq = next available, date = today.
                    const seqInp = document.getElementById('ship-seq');
                    if (seqInp && !seqInp.value) {
                        const existing = (config.shipments || []).map(s => Number(s.seq) || 0);
                        seqInp.value = Math.max(41, ...existing) + 1;
                    }
                    const dateInp = document.getElementById('ship-startdate');
                    if (dateInp && !dateInp.value) {
                        dateInp.value = new Date().toLocaleDateString('en-CA', { timeZone: 'Pacific/Auckland' });
                    }
                }
            });
            document.getElementById('ship-cancel-btn')?.addEventListener('click', () => {
                document.getElementById('imp-add-ship-form').style.display = 'none';
            });
            // Live preview: yield breakdown + estimated cost-per-yield-kg
            // (uses default V3 cost lines + current forex so the operator
            // sees a ballpark before committing the shipment).
            const refreshYieldPreview = () => {
                const preview = document.getElementById('ship-yield-preview');
                if (!preview) return;
                const whiteRawKg  = parseFloat(document.getElementById('ship-whitekg').value)  || 0;
                const colourRawKg = parseFloat(document.getElementById('ship-colourkg').value) || 0;
                const wastePct    = clampPct(document.getElementById('ship-wastepct').value, 10);
                if (!whiteRawKg && !colourRawKg) { preview.textContent = ''; return; }
                const totals = computeShipTotalsV3(
                    { whiteRawKg, colourRawKg, wastePct, fixedLines: defaultFixedLinesV3() },
                    forex
                );
                const d = totals.derived;
                const ppkg = totals.ppkgYield > 0 ? '$' + totals.ppkgYield.toFixed(2) : '—';
                preview.textContent =
                    `Net ${Math.round(d.netKg).toLocaleString('en-NZ')} kg ` +
                    `→ yield ${Math.round(d.yieldKg).toLocaleString('en-NZ')} kg ` +
                    `(white ${Math.round(d.whiteKg).toLocaleString('en-NZ')} / colour ${Math.round(d.colourKg).toLocaleString('en-NZ')}) ` +
                    `· est. ${ppkg} / yield kg`;
            };
            ['ship-whitekg', 'ship-colourkg', 'ship-wastepct'].forEach(id => {
                document.getElementById(id)?.addEventListener('input', refreshYieldPreview);
            });

            // fromDocs: the first stage of a shipment is its export documents —
            // create it without weights and open the Export documents tab; the
            // confirmed bales then fill white / coloured kg.
            const addShipment = async fromDocs => {
                const seq         = parseInt(document.getElementById('ship-seq').value, 10);
                const startDate   = document.getElementById('ship-startdate').value;
                const whiteRawKg  = parseFloat(document.getElementById('ship-whitekg').value)  || 0;
                const colourRawKg = parseFloat(document.getElementById('ship-colourkg').value) || 0;
                const wastePct    = clampPct(document.getElementById('ship-wastepct').value, 10);
                if (!Number.isFinite(seq) || seq < 1) { showToast('Please enter a shipment number'); return; }
                if (!startDate) { showToast('Please pick a start date'); return; }
                if (!fromDocs && !whiteRawKg && !colourRawKg) { showToast('Enter white and/or coloured weight'); return; }
                if ((config.shipments || []).some(s => Number(s.seq) === seq)) {
                    showToast(`Shipment #${seq} already exists — open it and use its Export documents tab`); return;
                }
                const btn = document.getElementById(fromDocs ? 'ship-fromdocs-btn' : 'ship-save-btn');
                const btnLabel = btn.textContent;
                btn.disabled = true; btn.textContent = 'Adding…';
                try {
                    const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
                    const stageDefaults = getStageDefaults(config);
                    const newShip = {
                        id, seq, schema: 3,
                        startDate,
                        ym: ymFromStartDate(startDate, stageDefaults),
                        whiteRawKg, colourRawKg, wastePct,
                        fixedLines: defaultFixedLinesV3(config),
                        status:     'planning',
                        milestones: defaultMilestonesV3(startDate, stageDefaults),
                    };
                    const shipments = [...(config.shipments || []), newShip];
                    await api('/api/import/forecast', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ shipments }),
                    });
                    config.shipments = shipments;
                    showToast(`Shipment #${seq} added`);
                    rebuild();
                    if (fromDocs) renderShipDetail(newShip, { tab: 'docs' });
                } catch (err) {
                    showToast('Save failed: ' + err.message);
                    btn.disabled = false; btn.textContent = btnLabel;
                }
            };
            document.getElementById('ship-save-btn')?.addEventListener('click', () => addShipment(false));
            document.getElementById('ship-fromdocs-btn')?.addEventListener('click', () => addShipment(true));

        }

        rebuild();

        // Deep-link: another view (e.g. the dashboard calendar) stashed a
        // shipment id on the module before navigating. Open that shipment's
        // detail card now that the list has rendered. Consume once.
        if (Warehouse._pendingShipId) {
            const target = (config.shipments || []).find(s => s.id === Warehouse._pendingShipId);
            Warehouse._pendingShipId = null;
            const tab = Warehouse._pendingShipTab || undefined;
            Warehouse._pendingShipTab = null;
            if (target) renderShipDetail(target, { tab });
        }

        // ── Cost-line event delegation (delegated to avoid re-wiring on each rebuild) ──

        // Tick or untick a stage. Stages run in order, so ticking one ticks
        // the ones before it and unticking one unticks the ones after it. A
        // ticked stage keeps its date unless that date is still to come (it
        // can't have happened yet), which becomes today; `dates` ({ index:
        // date }, from the LC) override a stage's own. A changed date moves
        // the projected dates after it; the arrival month follows the last
        // stage.
        async function setStageDone(shipId, idx, done, dates = {}, view = {}) {
            const ship = (config.shipments || []).find(x => x.id === shipId);
            const ms = ship && ship.milestones;
            if (!ms || !ms[idx]) return;
            const today = nzTodayIso();
            const last = ms.length - 1;
            if (!done && idx < last && ms[last].done
                && !confirm(`Unticking "${ms[idx].label}" also unticks the stages after it, including "${ms[last].label}", which takes this shipment's stock back out. Continue?`)) return;
            const before = ms[idx].date;
            // Earlier stages ticked along with this one take the LC's dates
            // where it has them (issued → LC ready, shipped → Shipped).
            if (done) {
                const ev = stageEvidence(ms, cachedLinkedLc(shipId), null);
                dates = { ...dates };
                for (let i = 0; i < idx; i++) if (ev[i] && !(i in dates)) dates[i] = ev[i].date;
            }
            let next = ms.map((m, i) => {
                if (done && i <= idx) {
                    if (dates[i] && (!m.done || i === idx)) return { ...m, done: true, date: dates[i] };
                    if (m.done) return m;
                    return { ...m, done: true, date: m.date && m.date <= today ? m.date : today };
                }
                if (!done && i >= idx && m.done) return { ...m, done: false };
                return m;
            });
            if (done && ship.schema === 3 && next[idx].date !== before) next = cascadeStageDates(next, idx, getStageDefaults(config));
            config.shipments = config.shipments.map(s => {
                if (s.id !== shipId) return s;
                const arrival = next[next.length - 1]?.date;
                return { ...s, milestones: next, ...(s.schema === 3 && arrival ? { ym: arrival.slice(0, 7) } : {}) };
            });
            await costSave(view);
        }

        // view: { tab } to reopen after the redraw (default the Overview).
        async function costSave(view = {}) {
            try {
                await api('/api/import/forecast', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ shipments: config.shipments, stageDefaults: config.stageDefaults, lineDefaults: config.lineDefaults || null }),
                });
                if (currentDetailShipId) {
                    const updated = config.shipments.find(sh => sh.id === currentDetailShipId);
                    if (updated) renderShipDetail(updated, view);
                } else {
                    rebuild();
                }
            } catch (err) { showToast('Save failed: ' + err.message); }
        }

        async function quietSave() {
            try {
                await api('/api/import/forecast', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ shipments: config.shipments, stageDefaults: config.stageDefaults, lineDefaults: config.lineDefaults || null }),
                });
            } catch (err) { showToast('Save failed: ' + err.message); }
        }

        body.addEventListener('change', async e => {
            if (acSignal.aborted) return;

            // Section-level actual paid (Raw Product)
            if (e.target.matches('.ship-section-actual-inp')) {
                const { shipId, section } = e.target.dataset;
                const val = parseFloat(e.target.value) || null;
                config.shipments = (config.shipments || []).map(s => {
                    if (s.id !== shipId) return s;
                    return { ...s, sectionActuals: { ...(s.sectionActuals || {}), [section]: val } };
                });
                await costSave();
                return;
            }

            // ── Fixed-schema (rigid) cost line — amount/rate/ccy/paidVia/labelOverride ──
            const fixField = e.target.closest('.ship-fix-num, .ship-fix-ccy, .ship-fix-paidvia, .ship-fix-label-inp');
            if (fixField) {
                const row = fixField.closest('.ship-fix-row');
                if (!row) return;
                const f   = fixField.dataset.f;
                const num = parseFloat(fixField.value);
                // A cleared Actual NZD is "not paid yet", not $0.
                const val = fixField.type !== 'number' ? fixField.value
                    : f === 'actual' ? (Number.isFinite(num) && num !== 0 ? num : null) : (num || 0);
                if (row.dataset.extraId) {
                    const { shipId, extraId } = row.dataset;
                    config.shipments = (config.shipments || []).map(s => {
                        if (s.id !== shipId) return s;
                        return { ...s, extraLines: (s.extraLines || []).map(l =>
                            l.id !== extraId ? l : { ...l, [f]: val }
                        )};
                    });
                } else {
                    const { shipId, lineKey } = row.dataset;
                    config.shipments = (config.shipments || []).map(s => {
                        if (s.id !== shipId) return s;
                        const fixedLines = { ...(s.fixedLines || {}) };
                        fixedLines[lineKey] = { ...(fixedLines[lineKey] || {}), [f]: val };
                        return { ...s, fixedLines };
                    });
                }
                await costSave();
                return;
            }

            // Fixed-schema paid checkbox
            const fixPaid = e.target.closest('.ship-fix-paid');
            if (fixPaid) {
                const row = fixPaid.closest('.ship-fix-row');
                if (!row) return;
                if (row.dataset.extraId) {
                    const { shipId, extraId } = row.dataset;
                    config.shipments = (config.shipments || []).map(s => {
                        if (s.id !== shipId) return s;
                        return { ...s, extraLines: (s.extraLines || []).map(l =>
                            l.id !== extraId ? l : { ...l, paid: fixPaid.checked }
                        )};
                    });
                } else {
                    const { shipId, lineKey } = row.dataset;
                    config.shipments = (config.shipments || []).map(s => {
                        if (s.id !== shipId) return s;
                        const fixedLines = { ...(s.fixedLines || {}) };
                        fixedLines[lineKey] = { ...(fixedLines[lineKey] || {}), paid: fixPaid.checked };
                        return { ...s, fixedLines };
                    });
                }
                await costSave();
                return;
            }

            // V3 yield drivers (netKg / whitePct / wastePct) — re-render
            // because every per-kg line multiplier depends on these.
            if (e.target.matches('.ship-yield-input')) {
                const { shipId, field: f } = e.target.dataset;
                const raw = e.target.value;
                const val = raw === '' ? null : (Number.isFinite(parseFloat(raw)) ? parseFloat(raw) : null);
                config.shipments = (config.shipments || []).map(s => s.id === shipId ? { ...s, [f]: val } : s);
                await costSave();
                return;
            }

            // Raw Product white/colour kg split
            if (e.target.matches('.ship-raw-kg')) {
                const { shipId, field: f } = e.target.dataset;
                const val = parseFloat(e.target.value) || 0;
                config.shipments = (config.shipments || []).map(s => s.id === shipId ? { ...s, [f]: val } : s);
                await costSave();
                return;
            }

            // Cost line field
            const field = e.target.closest('.imp-cl-field');
            if (field) {
                const row = field.closest('.imp-cl-row');
                if (!row) return;
                const { shipId, lineId } = row.dataset;
                const f = field.dataset.f;
                const val = field.type === 'number' ? (parseFloat(field.value) || 0) : field.value;
                config.shipments = (config.shipments || []).map(s =>
                    s.id !== shipId ? s : { ...s, costLines: (s.costLines || []).map(l =>
                        l.id === lineId ? { ...l, [f]: val } : l
                    )}
                );
                await costSave();
                return;
            }

            // Cost line paid checkbox
            const paidCb = e.target.closest('.imp-cl-paid');
            if (paidCb) {
                const { shipId, lineId } = paidCb.dataset;
                config.shipments = (config.shipments || []).map(s =>
                    s.id !== shipId ? s : { ...s, costLines: (s.costLines || []).map(l =>
                        l.id === lineId ? { ...l, paid: paidCb.checked } : l
                    )}
                );
                await costSave();
                return;
            }

            // Milestone date input (per-stage editable date) — when a date
            // is set, later stages that aren't ticked follow by their default
            // gaps. Ticked stages keep their dates.
            if (e.target.matches('.ship-tl-date')) {
                const { shipId } = e.target.dataset;
                const idx = parseInt(e.target.dataset.idx);
                const date = e.target.value || '';
                const stageDefaults = getStageDefaults(config);
                config.shipments = (config.shipments || []).map(sh => {
                    if (sh.id !== shipId) return sh;
                    let ms = [...(sh.milestones || [])];
                    ms[idx] = { ...ms[idx], date };
                    if (date) ms = cascadeStageDates(ms, idx, stageDefaults);
                    const patch = { ...sh, milestones: ms };
                    if (idx === 0 && date) patch.startDate = date;
                    // ym = the actual arrival milestone date (last one). Earlier
                    // logic computed it from startDate + default gaps, which
                    // ignored manual edits to the arrival or any intermediate
                    // stage — leaving the forecast pinned to the wrong month.
                    if (date) {
                        const arrival = ms[ms.length - 1]?.date;
                        patch.ym = arrival
                            ? arrival.slice(0, 7)
                            : ymFromStartDate(ms[0]?.date || sh.startDate || date, stageDefaults);
                    }
                    return patch;
                });
                await costSave();
                return;
            }

            // Line-defaults edit — persist to config.lineDefaults
            if (e.target.matches('.ship-ld-val') || e.target.matches('.ship-ld-ccy')) {
                const key = e.target.dataset.key;
                const cur = { ...((config.lineDefaults || {})[key] || {}) };
                if (e.target.matches('.ship-ld-ccy')) cur.ccy = e.target.value;
                else cur[e.target.dataset.field] = Number(e.target.value) || 0;
                config.lineDefaults = { ...(config.lineDefaults || {}), [key]: cur };
                await quietSave();
                const saved = document.getElementById('ship-ld-saved');
                if (saved) { saved.hidden = false; clearTimeout(saved._t); saved._t = setTimeout(() => { saved.hidden = true; }, 1200); }
                return;
            }

            // Stage-defaults gap edit — persist to config.stageDefaults
            if (e.target.matches('.ship-tl-cfg-gap')) {
                const i = parseInt(e.target.dataset.idx);
                const v = Math.max(0, Math.round(Number(e.target.value) || 0));
                e.target.value = v;
                const current = getStageDefaults(config).map(d => ({ label: d.label, gap: d.gap }));
                current[i] = { ...current[i], gap: v };
                config.stageDefaults = current;
                await quietSave();
                const saved = document.getElementById('ship-tl-cfg-saved');
                if (saved) {
                    saved.hidden = false;
                    clearTimeout(saved._t);
                    saved._t = setTimeout(() => { saved.hidden = true; }, 1200);
                }
                return;
            }

            // Milestone checkbox
            if (e.target.matches('.imp-milestone-check')) {
                const { shipId } = e.target.dataset;
                const idx   = parseInt(e.target.dataset.idx);
                const done  = e.target.checked;
                const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Pacific/Auckland' });
                config.shipments = (config.shipments || []).map(s => {
                    if (s.id !== shipId) return s;
                    const milestones = (s.milestones || []).map((m, i) =>
                        i === idx ? { ...m, done, date: done && !m.date ? today : m.date } : m
                    );
                    return { ...s, milestones };
                });
                await costSave();
                // Re-render so the derived status badge + timeline reflect the
                // newly-completed stage. Skip if we've navigated away.
                const updated = config.shipments.find(s => s.id === shipId);
                if (updated && currentDetailShipId === shipId) renderShipDetail(updated);
                return;
            }

            // Shipment detail field or notes — quiet save (no re-render)
            if (e.target.matches('.imp-detail-input, .ship-notes-ta')) {
                const { shipId, field: f } = e.target.dataset;
                const val = e.target.type === 'number' ? (parseFloat(e.target.value) || null) : e.target.value.trim() || null;
                // V3 startDate drives the milestone offsets and ETA month —
                // re-derive both, but preserve any actuals the operator
                // already ticked off (only fill blank dates from the new
                // schedule).
                if (f === 'startDate' && val) {
                    const stageDefaults = getStageDefaults(config);
                    config.shipments = (config.shipments || []).map(s => {
                        if (s.id !== shipId || s.schema !== 3) {
                            return s.id === shipId ? { ...s, [f]: val } : s;
                        }
                        // The start date is the first stage's date; stages
                        // after it that aren't ticked follow by their gaps.
                        const fresh = defaultMilestonesV3(val, stageDefaults);
                        const ms = s.milestones || [];
                        const padded = ms.length < fresh.length ? [...ms, ...fresh.slice(ms.length)] : [...ms];
                        padded[0] = { ...padded[0], date: val };
                        const milestones = cascadeStageDates(padded, 0, stageDefaults);
                        const arrival = milestones[milestones.length - 1]?.date;
                        return { ...s, startDate: val, ym: arrival ? arrival.slice(0, 7) : ymFromStartDate(val, stageDefaults), milestones };
                    });
                    await quietSave();
                    renderShipDetail(config.shipments.find(s => s.id === shipId));
                    return;
                }
                config.shipments = (config.shipments || []).map(s => s.id === shipId ? { ...s, [f]: val } : s);
                await quietSave();
                return;
            }

            // Status select — quiet save + update dot color
            if (e.target.matches('.ship-status-sel')) {
                const { shipId } = e.target.dataset;
                const status = e.target.value;
                const STATUS_COLORS = { planning:'#94a3b8', ordered:'#3b82f6', 'in-transit':'#f59e0b', customs:'#8b5cf6', delivered:'#10b981' };
                config.shipments = (config.shipments || []).map(s => s.id === shipId ? { ...s, status } : s);
                await quietSave();
                const dot = body.querySelector('.ship-status-dot');
                if (dot) dot.style.background = STATUS_COLORS[status] || '#94a3b8';
                return;
            }
        }, { signal: acSignal });

        body.addEventListener('click', async e => {
            if (acSignal.aborted) return;

            // Incoming cell in forecast table → jump to shipment detail
            const incomingLink = e.target.closest('.imp-incoming-link, .imp-tl-ship');
            if (incomingLink) {
                const s = config.shipments.find(sh => sh.id === incomingLink.dataset.shipId);
                if (s) { renderShipDetail(s); return; }
            }

            // Navigate into shipment detail
            const card = e.target.closest('.imp-event-card--nav');
            if (card && !e.target.closest('button, input, select, label, a')) {
                const s = config.shipments.find(sh => sh.id === card.dataset.shipId);
                if (s) { renderShipDetail(s); return; }
            }

            // Back to shipment list (overview)
            if (e.target.closest('.ship-detail-back')) {
                rebuild();
                return;
            }

            // Delete shipment (from detail view or list)
            const delShip = e.target.closest('.imp-ship-del');
            if (delShip) {
                const id = delShip.dataset.id;
                if (!confirm('Remove this shipment? This cannot be undone.')) return;
                config.shipments = (config.shipments || []).filter(s => s.id !== id);
                try {
                    await api('/api/import/forecast', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ shipments: config.shipments }),
                    });
                    showToast('Shipment removed');
                    rebuild();
                } catch (err) { showToast('Remove failed: ' + err.message); }
                return;
            }

            // Quick-add cost line from shortcut button
            const qc = e.target.closest('.ship-quick-cost');
            if (qc) {
                const { shipId, cat, desc, ccy } = qc.dataset;
                const line = {
                    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
                    cat, desc, amount: null, ccy, paidVia: '', paid: false,
                };
                config.shipments = (config.shipments || []).map(s =>
                    s.id !== shipId ? s : { ...s, costLines: [...(s.costLines || []), line] }
                );
                await costSave();
                return;
            }

            // Stage track step → toggle done (mirror checkbox behaviour, click anywhere on step)
            const stageStep = e.target.closest('.ship-stage-step, .ship-tl-toggle');
            if (stageStep) {
                const { shipId } = stageStep.dataset;
                const idx = parseInt(stageStep.dataset.idx);
                const ship = (config.shipments || []).find(x => x.id === shipId);
                const m = ship && (ship.milestones || [])[idx];
                if (!m) return;
                // A stage shown as done only because a later one is ticked
                // gets ticked itself, not unticked.
                await setStageDone(shipId, idx, !m.done);
                return;
            }

            // Overview ← Export documents: apply the cost plan, or open a tab.
            const docsApply = e.target.closest('.ship-docs-apply');
            if (docsApply) {
                const plan = (cachedDocsView(docsApply.dataset.shipId) || {}).costPlan;
                if (!plan || !(plan.changes || []).length) return;
                docsApply.disabled = true; docsApply.textContent = 'Updating…';
                try { await applyShipPatch(docsApply.dataset.shipId, plan.patch, { tab: 'overview' }); showToast('Updated from the export documents'); }
                catch (err) { showToast('Could not update: ' + err.message); docsApply.disabled = false; docsApply.textContent = 'Update from documents'; }
                return;
            }
            const refBtn = e.target.closest('.ship-ref[data-open-tab]');
            if (refBtn) {
                body.querySelector(`.ship-detail-tab[data-tab="${refBtn.dataset.openTab}"]`)?.click();
                return;
            }

            // A date from the documents → tick the stage on that date.
            const useBtn = e.target.closest('.ship-tl-use');
            if (useBtn) {
                const idx = parseInt(useBtn.dataset.idx);
                await setStageDone(useBtn.dataset.shipId, idx, true, { [idx]: useBtn.dataset.date });
                return;
            }

            // Tick every stage whose date has passed (bar the last), on the
            // LC's dates where it has them.
            const catchUpBtn = e.target.closest('.ship-tl-catchup');
            if (catchUpBtn) {
                const { shipId } = catchUpBtn.dataset;
                const ship = (config.shipments || []).find(x => x.id === shipId);
                const ev = stageEvidence((ship && ship.milestones) || [], cachedLinkedLc(shipId), cachedDocsView(shipId));
                const dates = Object.fromEntries(Object.entries(ev).map(([i, x]) => [i, x.date]));
                await setStageDone(shipId, parseInt(catchUpBtn.dataset.idx), true, dates);
                return;
            }

            // Line defaults panel — open/close, reset, apply to this shipment
            if (e.target.closest('.ship-ld-toggle')) {
                const panel = document.getElementById('ship-ld-cfg');
                if (panel) panel.hidden = !panel.hidden;
                return;
            }
            if (e.target.closest('#ship-ld-reset')) {
                config.lineDefaults = null;
                await quietSave();
                renderShipDetail(config.shipments.find(sh => sh.id === currentDetailShipId));
                return;
            }
            if (e.target.closest('#ship-ld-apply')) {
                const shipId = e.target.closest('#ship-ld-apply').dataset.shipId;
                const sh = config.shipments.find(x => x.id === shipId);
                if (!sh) return;
                if (!confirm('Replace this shipment\'s fixed cost lines with the current defaults? Paid flags are kept.')) return;
                const fresh = defaultFixedLinesV3(config);
                const merged = {};
                for (const key of Object.keys(fresh)) merged[key] = { ...fresh[key], paid: !!(sh.fixedLines?.[key]?.paid), paidVia: sh.fixedLines?.[key]?.paidVia || '' };
                config.shipments = config.shipments.map(x => x.id === shipId ? { ...x, fixedLines: merged } : x);
                await quietSave();
                renderShipDetail(config.shipments.find(x => x.id === shipId));
                return;
            }

            // Stage defaults panel — open/close
            if (e.target.closest('.ship-tl-cfg-toggle')) {
                const panel = document.getElementById('ship-tl-cfg');
                if (panel) panel.hidden = !panel.hidden;
                return;
            }

            // Stage defaults — reset to factory defaults. Use null (not
            // delete) so the cleared value is actually sent and persisted;
            // getStageDefaults treats a non-array as "fall back to factory".
            if (e.target.closest('#ship-tl-cfg-reset')) {
                config.stageDefaults = null;
                await quietSave();
                renderShipDetail(config.shipments.find(sh => sh.id === currentDetailShipId));
                return;
            }

            // Add cost — toggle / confirm / cancel
            if (e.target.closest('.ship-add-cost-toggle')) {
                const form = body.querySelector('.ship-add-cost-form');
                if (form) form.hidden = !form.hidden;
                return;
            }
            if (e.target.closest('.ship-add-cost-cancel')) {
                const form = body.querySelector('.ship-add-cost-form');
                if (form) form.hidden = true;
                return;
            }
            const confirmCost = e.target.closest('.ship-add-cost-confirm');
            if (confirmCost) {
                const form = body.querySelector('.ship-add-cost-form');
                const label = form.querySelector('.ship-add-cost-label').value.trim();
                if (!label) { showToast('Please enter a label'); return; }
                const section = form.querySelector('.ship-add-cost-section').value;
                const kindRaw = form.querySelector('.ship-add-cost-kind').value;
                const kind    = kindRaw === 'flat' ? 'flat' : 'perKg';
                const kgField = kindRaw === 'perKgYield' ? 'yieldKg' : 'netKg';
                const ccy     = form.querySelector('.ship-add-cost-ccy').value;
                const { shipId } = confirmCost.dataset;
                const newLine = {
                    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
                    section, label, kind, kgField, ccy, paid: false, paidVia: '',
                    ...(kind === 'flat' ? { amount: null } : { rate: null }),
                };
                config.shipments = (config.shipments || []).map(s =>
                    s.id !== shipId ? s : { ...s, extraLines: [...(s.extraLines || []), newLine] }
                );
                form.querySelector('.ship-add-cost-label').value = '';
                form.hidden = true;
                await costSave();
                return;
            }

            // Delete extra cost line
            const extraDel = e.target.closest('.ship-extra-del');
            if (extraDel) {
                const { shipId, extraId } = extraDel.dataset;
                config.shipments = (config.shipments || []).map(s =>
                    s.id !== shipId ? s : { ...s, extraLines: (s.extraLines || []).filter(l => l.id !== extraId) }
                );
                await costSave();
                return;
            }

            // Add milestone
            const addMile = e.target.closest('.ship-add-milestone');
            if (addMile) {
                const { shipId } = addMile.dataset;
                const label = prompt('Milestone name (e.g. "Place order", "Customs clearance"):');
                if (!label?.trim()) return;
                config.shipments = (config.shipments || []).map(s => {
                    if (s.id !== shipId) return s;
                    return { ...s, milestones: [...(s.milestones || []), { label: label.trim(), done: false, date: '' }] };
                });
                await costSave();
                return;
            }

            // Cost line delete
            const del = e.target.closest('.imp-cl-del');
            if (del) {
                const { shipId, lineId } = del.dataset;
                config.shipments = (config.shipments || []).map(s =>
                    s.id !== shipId ? s : { ...s, costLines: (s.costLines || []).filter(l => l.id !== lineId) }
                );
                await costSave();
                return;
            }
            const addLine = e.target.closest('.imp-cl-add-line');
            if (addLine) {
                const { shipId } = addLine.dataset;
                const cat = addLine.dataset.cat;
                const line = {
                    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
                    cat, desc: '', amount: null, ccy: 'NZD', paidVia: '', paid: false,
                };
                config.shipments = (config.shipments || []).map(s =>
                    s.id !== shipId ? s : { ...s, costLines: [...(s.costLines || []), line] }
                );
                await costSave();
                return;
            }
            const addCat = e.target.closest('.imp-cl-add-cat');
            if (addCat) {
                const { shipId } = addCat.dataset;
                const name = prompt('Category name:');
                if (!name?.trim()) return;
                const line = {
                    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
                    cat: name.trim(), desc: '', amount: null, ccy: 'NZD', paidVia: '', paid: false,
                };
                config.shipments = (config.shipments || []).map(s =>
                    s.id !== shipId ? s : { ...s, costLines: [...(s.costLines || []), line] }
                );
                await costSave();
            }
        }, { signal: acSignal });
    }

    return { render, renderImports, prefetchImports };
})();
