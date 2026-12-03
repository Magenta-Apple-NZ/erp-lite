// ── Dashboard ────────────────────────────────────────────────────────────
// Six figures across the top, the next six weeks on one timeline (Prime Tie
// stock, shipments, tax and calendar dates, holidays), what needs attention,
// the Xero profit and loss, and kg sold this year against last. Stock,
// shipment and sales figures come from /api/dashboard; Xero from
// /api/xero/pnl and /api/xero/alerts; dates from CalendarView.loadEvents.
// Every block holds its footprint while loading, so nothing jumps.

const DashboardView = (() => {
    const DAYS = 42;          // the timeline's six weeks, today first
    const SOON_DAYS = 2;      // dated items this close are bold
    const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const MONTH = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
    const WEEKDAY = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    const XERO_PNL = 'https://go.xero.com/app/!8QbL4/reports/profit-and-loss';
    const XERO_AR = 'https://go.xero.com/AccountsReceivable/Search.aspx';
    const C = { cy: '#4f46e5', ly: '#94a3b8', red: '#dc2626', green: '#16a34a' };

    const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const pad2 = n => String(n).padStart(2, '0');

    // NZ calendar dates are YYYY-MM-DD strings; arithmetic runs in UTC so
    // the browser's zone never moves a day.
    function nzToday() {
        const p = Object.fromEntries(new Intl.DateTimeFormat('en-NZ', { timeZone: 'Pacific/Auckland', year: 'numeric', month: '2-digit', day: '2-digit' })
            .formatToParts(new Date()).map(x => [x.type, x.value]));
        return `${p.year}-${p.month}-${p.day}`;
    }
    const utc = ymd => { const [y, m, d] = ymd.split('-').map(Number); return Date.UTC(y, m - 1, d); };
    const addDays = (ymd, n) => { const t = new Date(utc(ymd) + n * 86400000); return `${t.getUTCFullYear()}-${pad2(t.getUTCMonth() + 1)}-${pad2(t.getUTCDate())}`; };
    const daysBetween = (a, b) => Math.round((utc(b) - utc(a)) / 86400000);
    const weekday = ymd => new Date(utc(ymd)).getUTCDay();
    const dm = ymd => `${Number(ymd.slice(8, 10))} ${MON[Number(ymd.slice(5, 7)) - 1]}`;
    const dmy = ymd => `${dm(ymd)} ${ymd.slice(0, 4)}`;
    const range = (a, b) => a.slice(0, 4) === b.slice(0, 4) ? `${dm(a)} – ${dmy(b)}` : `${dmy(a)} – ${dmy(b)}`;
    const whenLabel = (ymd, today) => { const n = daysBetween(today, ymd); return n === 0 ? 'today' : n === 1 ? 'tomorrow' : dm(ymd); };

    const num = n => { const v = Math.round(Number(n) || 0); return (v < 0 ? '−' : '') + Math.abs(v).toLocaleString('en-NZ'); };
    const money = n => {
        const v = Math.round(Number(n) || 0), a = Math.abs(v);
        return (v < 0 ? '−$' : '$') + (a >= 100000 ? Math.round(a / 1000) + 'k' : a.toLocaleString('en-NZ'));
    };
    const kShort = v => v >= 1000 ? `${+(v / 1000).toFixed(v % 1000 ? 1 : 0)}k` : String(v);

    // Arrow and unsigned %, coloured by meaning: more kg or profit is good,
    // more cost is bad. n/a when last year has nothing to compare with.
    function delta(cur, prev, { moreIsGood = true, suffix = ' vs last year' } = {}) {
        if (prev == null || !Number(prev)) return { html: `n/a${suffix}`, cls: 'mute' };
        const pct = Math.round(((cur - prev) / Math.abs(prev)) * 100);
        if (pct === 0) return { html: `Level${suffix ? ' with last year' : ''}`, cls: 'mute' };
        return { html: `${pct > 0 ? '▲' : '▼'} ${Math.abs(pct)}%${suffix}`, cls: (pct > 0) === moreIsGood ? 'up' : 'down' };
    }

    // ── Tooltip ──────────────────────────────────────────────────────────
    let tipEl = null;
    function showTip(html, x, y) {
        if (!tipEl) { tipEl = document.createElement('div'); tipEl.className = 'dbx-tip'; document.body.appendChild(tipEl); }
        tipEl.innerHTML = html;
        tipEl.style.display = 'block';
        const r = tipEl.getBoundingClientRect();
        let left = x + 14, top = y + 16;
        if (left + r.width > window.innerWidth - 8) left = x - r.width - 14;
        if (top + r.height > window.innerHeight - 8) top = y - r.height - 12;
        tipEl.style.left = Math.max(8, left) + 'px';
        tipEl.style.top = Math.max(8, top) + 'px';
    }
    const hideTip = () => { if (tipEl) tipEl.style.display = 'none'; };
    const tipRow = (color, label, value, dashed = false) =>
        `<div class="dbx-tip-r"><i class="dbx-sw${dashed ? ' dbx-sw--ly' : ''}" style="border-color:${color}"></i><span>${esc(label)}</span><b>${esc(value)}</b></div>`;

    // ── Sparklines (no axes, no points) ──────────────────────────────────
    function linePath(vals, lo, hi) {
        let d = '', pen = false;
        const n = vals.length;
        vals.forEach((v, i) => {
            if (v == null || !Number.isFinite(v)) { pen = false; return; }
            const x = n > 1 ? 2 + (i * 116) / (n - 1) : 60;
            const y = 30 - ((v - lo) / ((hi - lo) || 1)) * 28;
            d += `${pen ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`;
            pen = true;
        });
        return d;
    }
    function sparkLines(cur, prev, color = C.cy) {
        const all = [...cur, ...(prev || [])].filter(v => v != null && Number.isFinite(v));
        if (!all.length) return '<div class="dbx-spark"></div>';
        const lo = Math.min(0, ...all), hi = Math.max(...all);
        return `<svg class="dbx-spark" viewBox="0 0 120 32" preserveAspectRatio="none" aria-hidden="true">
            ${prev ? `<path class="dbx-spark-ly" d="${linePath(prev, lo, hi)}"/>` : ''}
            <path class="dbx-spark-cy" style="stroke:${color}" d="${linePath(cur, lo, hi)}"/></svg>`;
    }
    function sparkBars(vals) {
        if (!vals.length) return '<div class="dbx-spark"></div>';
        const lo = Math.min(0, ...vals), top = Math.max(0, ...vals);
        const span = (top - lo) || 1, zero = 2 + (top / span) * 28, w = 116 / vals.length;
        return `<svg class="dbx-spark" viewBox="0 0 120 32" preserveAspectRatio="none" aria-hidden="true">${vals.map((v, i) => {
            const h = Math.max(1, (Math.abs(v) / span) * 28);
            return `<rect x="${(2 + i * w + w * 0.15).toFixed(1)}" y="${(v >= 0 ? zero - h : zero).toFixed(1)}" width="${(w * 0.7).toFixed(1)}" height="${h.toFixed(1)}" fill="${v >= 0 ? '#10b981' : '#ef4444'}"/>`;
        }).join('')}</svg>`;
    }
    const sparkSteps = ms => `<div class="dbx-spark dbx-steps">${ms.map((m, i) =>
        `${i ? `<b class="${m.done ? 'on' : ''}"></b>` : ''}<i class="${m.done ? 'on' : ''}"></i>`).join('')}</div>`;
    const sparkShare = (part, whole) =>
        `<div class="dbx-spark dbx-share"><span><i style="width:${whole > 0 ? Math.min(100, (part / whole) * 100).toFixed(1) : 0}%"></i></span></div>`;

    // ── Page skeleton ────────────────────────────────────────────────────
    const TILES = ['pt', 'ship', 'month', 'fy', 'np', 'ar'];
    const TILE_LABEL = { pt: 'Prime Tie on hand', ship: 'Next shipment', month: 'Sold this month', fy: 'Sold FY to date', np: 'Net profit FY to date', ar: 'Owed to us' };
    const skTile = k => `<a class="dbx-tile" id="dbx-t-${k}"><span class="dbx-tl">${TILE_LABEL[k]}</span><span class="dbx-tv"><span class="dbx-sk" style="width:62%"></span></span><span class="dbx-td"><span class="dbx-sk" style="width:80%"></span></span><div class="dbx-spark"></div></a>`;
    const skRows = n => Array.from({ length: n }, () => '<div class="dbx-ar"><span class="dbx-sk" style="width:70%"></span></div>').join('');

    const state = { root: null, today: null, d: null, pnl: null, pnlStatus: null, ar: null, arStatus: null, orders: null, events: null, mode: 'fy', widths: {} };

    function render(root) {
        if (!root) return;
        state.root = root;
        state.today = nzToday();
        TILE_LABEL.month = `Sold in ${MONTH[Number(state.today.slice(5, 7)) - 1]}`;
        try { state.mode = localStorage.getItem('sales-cum-mode') === 'cal' ? 'cal' : 'fy'; } catch (_) { state.mode = 'fy'; }
        const t = state.today;
        root.innerHTML = `
        <div class="dbx">
            <div class="dbx-hd">
                <h1>Dashboard</h1>
                <span class="dbx-date">${WEEKDAY[weekday(t)]} ${Number(t.slice(8, 10))} ${MONTH[Number(t.slice(5, 7)) - 1]}</span>
                <a class="dbx-add" href="#orders/new">+ Add order</a>
            </div>
            <div class="dbx-tiles">${TILES.map(skTile).join('')}</div>
            <section class="dbx-card" id="dbx-weeks">
                <div class="dbx-ch"><h2>Next six weeks</h2><a class="dbx-lk" href="#calendar">Calendar →</a></div>
                <div class="dbx-tl-scroll"><div class="dbx-tl-body"><div class="dbx-sk dbx-sk--block" style="height:320px"></div></div></div>
            </section>
            <div class="dbx-row">
                <section class="dbx-card" id="dbx-attn">
                    <div class="dbx-ch"><h2>Needs attention</h2></div>
                    <div class="dbx-attn">${skRows(4)}</div>
                </section>
                <section class="dbx-card" id="dbx-pnl">
                    <div class="dbx-ch"><h2>Profit and loss, FY to date</h2><a class="dbx-lk" href="${XERO_PNL}" target="_blank" rel="noopener">Xero ↗</a></div>
                    <div class="dbx-pnl-body"><div class="dbx-sk dbx-sk--block" style="height:196px"></div></div>
                </section>
            </div>
            <section class="dbx-card" id="dbx-sales">
                <div class="dbx-ch"><h2 id="dbx-sales-title">${state.mode === 'fy' ? 'Sales, financial year' : 'Sales, calendar year'}</h2>
                    <span class="dbx-seg" role="tablist">
                        <button type="button" data-mode="fy" class="${state.mode === 'fy' ? 'on' : ''}" role="tab" aria-selected="${state.mode === 'fy'}">Financial</button>
                        <button type="button" data-mode="cal" class="${state.mode === 'cal' ? 'on' : ''}" role="tab" aria-selected="${state.mode === 'cal'}">Calendar</button>
                    </span>
                    <a class="dbx-lk" href="#sales">Sales →</a></div>
                <div class="dbx-sales-body"><div class="dbx-sk dbx-sk--block" style="height:262px"></div></div>
            </section>
        </div>`;

        wire(root);

        const json = url => fetch(url).then(async r => ({ status: r.status, body: await r.json().catch(() => ({})) })).catch(() => ({ status: 0, body: {} }));
        const pDash = json('/api/dashboard').then(r => { state.d = r.status === 200 ? r.body : { error: r.body.error || 'Could not load' }; });
        const pPnl = json('/api/xero/pnl').then(r => { state.pnl = r.body; state.pnlStatus = r.status; });
        const pAr = json('/api/xero/alerts').then(r => { state.ar = r.body; state.arStatus = r.status; });
        const pOrders = json('/api/orders').then(r => { state.orders = Array.isArray(r.body) ? r.body : []; });
        const pEvents = (typeof CalendarView !== 'undefined' && CalendarView.loadEvents
            ? CalendarView.loadEvents({ rangeDays: DAYS + 3 }).catch(() => ({ eventsByDate: {} }))
            : Promise.resolve({ eventsByDate: {} })).then(r => { state.events = r.eventsByDate || {}; });

        // One block failing to draw never stops the others.
        const paint = (...fns) => () => fns.forEach(fn => { try { fn(); } catch (e) { console.error('Dashboard:', fn.name, e); } });
        pDash.then(paint(paintStockTiles, paintSalesTiles, paintSales));
        pPnl.then(paint(paintNetProfitTile, paintPnl));
        pAr.then(paint(paintOwedTile, paintPnl));
        Promise.all([pDash, pEvents]).then(paint(paintWeeks));
        Promise.all([pDash, pAr, pOrders]).then(paint(paintAttention));
    }

    // ── Tiles ────────────────────────────────────────────────────────────
    // Each tile opens where its figure comes from.
    function setTile(k, { value, unit = '', vcls = '', d = '', dcls = '', spark = '', tip = '', href = '' }) {
        const el = state.root && state.root.querySelector(`#dbx-t-${k}`);
        if (!el) return;
        if (href) {
            el.setAttribute('href', href);
            if (/^https?:/.test(href)) { el.target = '_blank'; el.rel = 'noopener'; } else { el.removeAttribute('target'); el.removeAttribute('rel'); }
        } else el.removeAttribute('href');
        el.innerHTML = `<span class="dbx-tl">${TILE_LABEL[k]}</span>
            <span class="dbx-tv ${vcls}">${value}${unit ? `<small>${unit}</small>` : ''}</span>
            <span class="dbx-td ${dcls}">${d}</span>${spark || '<div class="dbx-spark"></div>'}`;
        if (tip) el.dataset.dbxTip = tip; else delete el.dataset.dbxTip;
    }

    function paintStockTiles() {
        const d = state.d;
        if (!d || d.error) {
            setTile('pt', { value: '—', d: 'Could not load', dcls: 'mute' });
            setTile('ship', { value: '—', d: 'Could not load', dcls: 'mute' });
            return;
        }
        const pt = d.primeTie;
        if (!pt || pt.onHand == null) setTile('pt', { value: '—', d: 'No count yet', dcls: 'mute' });
        else {
            const out = pt.onHand <= 0;
            const runOut = !out && (pt.projection || []).find(p => p.date > d.today && p.onHand <= 0);
            setTile('pt', {
                value: num(pt.onHand), unit: 'kg', vcls: out ? 'down' : '', href: '#warehouse',
                d: out ? 'Out of stock' : runOut ? `Runs out about ${dm(runOut.date)}` : `In stock past ${dm(addDays(d.today, DAYS - 1))}`,
                dcls: out ? 'down' : runOut ? 'warn' : 'mute',
                spark: sparkLines(pt.history.map(h => h.onHand), null, out ? C.red : C.cy),
            });
        }
        const next = d.next ? (d.shipments || []).find(s => s.id === d.next.id) : null;
        if (!next) setTile('ship', { value: '—', d: 'None booked', dcls: 'mute', href: '#imports' });
        else {
            // The next stage still to happen, and when: "#42 · Arriving Tauranga / 29 Dec".
            const step = next.milestones.find(m => !m.done);
            const late = step && step.date && step.date < d.today;
            setTile('ship', {
                value: num(next.kg), unit: 'kg', href: `#imports/ship/${encodeURIComponent(next.id)}`,
                d: step ? `#${esc(next.number)} · ${esc(stepWords(step.label))}<br><span class="${late ? 'warn' : ''}">${step.date ? (late ? `was due ${dm(step.date)}` : dm(step.date)) : 'no date yet'}</span>`
                    : `#${esc(next.number)} · ${dm(next.eta)}`, dcls: 'mute dbx-td--2',
                spark: next.milestones.length ? sparkSteps(next.milestones) : '',
                tip: `<b>Shipment #${esc(next.number)}</b>${next.milestones.map(m => tipRow(m.done ? C.green : '#cbd5e1', m.label, m.date ? dm(m.date) + (m.done ? ' ✓' : '') : '—')).join('')}`,
            });
        }
    }

    // Kg by month for the 12 months to this one, and the 12 before them.
    function monthSeries(monthly, today, back) {
        const y = Number(today.slice(0, 4)), m = Number(today.slice(5, 7));
        return Array.from({ length: 12 }, (_, i) => {
            const idx = (y - back) * 12 + (m - 1) - 11 + i;
            return monthly[`${Math.floor(idx / 12)}-${pad2((idx % 12) + 1)}`] || 0;
        });
    }

    function paintSalesTiles() {
        const d = state.d;
        if (!d || d.error || !d.sales) {
            setTile('month', { value: '—', d: 'Could not load', dcls: 'mute' });
            setTile('fy', { value: '—', d: 'Could not load', dcls: 'mute' });
            return;
        }
        const { month, fy, monthly } = d.sales;
        const salesTip = p => `<b>Kg sold</b>${tipRow(C.cy, range(p.from, p.to), num(p.kg) + ' kg')}${tipRow(C.ly, range(p.ly.from, p.ly.to), num(p.ly.kg) + ' kg', true)}`;
        const dm1 = delta(month.kg, month.ly.kg), dfy = delta(fy.kg, fy.ly.kg);
        setTile('month', {
            value: num(month.kg), unit: 'kg', d: dm1.html, dcls: dm1.cls, href: '#sales',
            spark: sparkLines(monthSeries(monthly, d.today, 0), monthSeries(monthly, d.today, 1)), tip: salesTip(month),
        });
        const s = salesSeries(monthly, d.today, 'fy');
        setTile('fy', {
            value: num(fy.kg), unit: 'kg', d: dfy.html, dcls: dfy.cls, href: '#sales',
            spark: sparkLines(s.cur, s.prev), tip: salesTip(fy),
        });
    }

    const xeroDown = status => status === 401 ? 'Xero not connected' : 'Xero unavailable';

    function paintNetProfitTile() {
        const p = state.pnl;
        if (state.pnlStatus !== 200 || !p || !p.fy) {
            setTile('np', { value: '—', d: p && p.needsReauth ? 'Reconnect Xero' : xeroDown(state.pnlStatus), dcls: 'mute', href: XERO_PNL });
            return;
        }
        const prior = p.priorFy || {};
        const dd = delta(p.fy.netProfit, prior.netProfit);
        setTile('np', {
            value: money(p.fy.netProfit), vcls: p.fy.netProfit < 0 ? 'down' : '', d: dd.html, dcls: dd.cls, href: XERO_PNL,
            spark: sparkBars((p.monthly && p.monthly.netProfit) || []),
            tip: `<b>Net profit</b>${tipRow(C.cy, `${p.fy.label} · ${range(p.fy.from, p.fy.to)}`, money(p.fy.netProfit))}${prior.from ? tipRow(C.ly, `${prior.label} · ${range(prior.from, prior.to)}`, money(prior.netProfit), true) : ''}`,
        });
    }

    function paintOwedTile() {
        const a = state.ar;
        if (state.arStatus !== 200 || !a || a.unpaidCount == null) {
            setTile('ar', { value: '—', d: xeroDown(state.arStatus), dcls: 'mute', href: XERO_AR });
            return;
        }
        setTile('ar', {
            value: money(a.unpaidTotal), href: XERO_AR,
            d: a.overdueCount ? `${a.overdueCount} overdue · ${money(a.overdueTotal)}` : a.unpaidCount ? 'None overdue' : 'Nothing owed',
            dcls: a.overdueCount ? 'down' : 'mute',
            spark: sparkShare(a.overdueTotal, a.unpaidTotal),
            tip: `<b>Owed to us</b>${tipRow(C.red, `${a.overdueCount} overdue`, money(a.overdueTotal))}${tipRow('#cbd5e1', `${a.unpaidCount - a.overdueCount} not yet due`, money(a.unpaidTotal - a.overdueTotal))}`,
        });
    }

    // ── Next six weeks ───────────────────────────────────────────────────
    let measureCtx = null;
    function textW(text, weight = 600) {
        if (!measureCtx) measureCtx = document.createElement('canvas').getContext('2d');
        measureCtx.font = `${weight} 12.5px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif`;
        return measureCtx.measureText(text).width;
    }

    // Shipment milestones in a few words: "#43 leaves Italy".
    function stageWords(label) {
        const l = String(label || '');
        if (/left italy|shipped/i.test(l)) return 'leaves Italy';
        if (/(landed|arrived) in bangladesh/i.test(l)) return 'lands in Bangladesh';
        if (/left bangladesh/i.test(l)) return 'leaves Bangladesh';
        if (/arrived in (tauranga|new zealand)/i.test(l)) return 'arrives';
        if (/presented/i.test(l)) return 'LC presented';
        return l;
    }

    // A shipment's next stage as it's coming up: "Arriving Tauranga".
    function stepWords(label) {
        const l = String(label || '');
        if (/^start lc$/i.test(l)) return 'Starting LC';
        if (/left italy|shipped/i.test(l)) return 'Leaving Italy';
        if (/(landed|arrived) in bangladesh/i.test(l)) return 'Landing in Bangladesh';
        if (/left bangladesh/i.test(l)) return 'Leaving Bangladesh';
        if (/arrived in tauranga/i.test(l)) return 'Arriving Tauranga';
        if (/arrived in new zealand/i.test(l)) return 'Arriving in New Zealand';
        return l;
    }

    // Lay labels out left to right in as few rows as fit; a label that would
    // run off the right edge sits to the left of its dot.
    function pack(evs, W) {
        const rows = [];
        evs.sort((a, b) => a.i - b.i);
        for (const e of evs) {
            const cx = ((e.i + 0.5) / DAYS) * W;
            const w = textW(e.label, e.bold ? 700 : 550) + (e.when ? textW(' ' + e.when, 500) : 0) + 20;
            let left = cx - 5, right = left + w;
            e.flip = right > W;
            if (e.flip) { right = cx + 5; left = right - w; }
            let r = rows.findIndex(end => end + 12 <= left);
            if (r < 0) { r = rows.length; rows.push(0); }
            rows[r] = right;
            e.row = r;
            e.x = ((e.i + 0.5) / DAYS) * 100;
        }
        return Math.max(1, rows.length);
    }

    function evHtml(e) {
        const tag = e.href ? 'a' : 'span';
        const attrs = e.href ? ` href="${esc(e.href)}"${e.external ? ' target="_blank" rel="noopener"' : ''}` : '';
        const pos = e.flip ? `right:${(100 - e.x).toFixed(3)}%` : `left:${e.x.toFixed(3)}%`;
        return `<${tag} class="dbx-ev${e.flip ? ' dbx-ev--l' : ''}${e.cls ? ' ' + e.cls : ''}"${attrs} style="${pos};top:${10 + e.row * 26}px"><i class="dbx-dot dbx-dot--${e.dot}"></i><span>${e.bold ? `<b>${esc(e.label)}</b>` : esc(e.label)}${e.when ? ` <span class="dbx-when">${esc(e.when)}</span>` : ''}</span></${tag}>`;
    }

    function paintWeeks() {
        const body = state.root && state.root.querySelector('#dbx-weeks .dbx-tl-body');
        if (!body) return;
        const scroller = body.parentElement;
        const total = Math.max(760, scroller.clientWidth);
        state.widths.weeks = scroller.clientWidth;
        const nameW = scroller.clientWidth < 520 ? 84 : 120;   // lane-name column
        const W = total - nameW;
        const d = state.d || {};
        const today = state.today;
        const inWin = date => { const i = daysBetween(today, date); return i >= 0 && i < DAYS ? i : null; };

        // Background shared by every lane: holiday columns, Monday lines.
        const holidays = [], mondays = [];
        const evs = { cal: [], hol: [], ship: [] };
        for (let i = 0; i < DAYS; i++) {
            const date = addDays(today, i);
            if (weekday(date) === 1) mondays.push(i);
            for (const ev of (state.events || {})[date] || []) {
                const soon = i < SOON_DAYS;
                if (ev.type === 'holiday') { holidays.push(i); evs.hol.push({ i, label: ev.label, when: dm(date), dot: 'red' }); }
                else if (ev.type === 'tax') evs.cal.push({ i, label: ev.label, when: whenLabel(date, today), dot: 'amber', bold: soon, href: '#calendar' });
                else if (ev.type === 'gcal') evs.cal.push({ i, label: ev.label, when: whenLabel(date, today), dot: 'blue', bold: soon, href: ev.url || '', external: !!ev.url });
            }
        }
        for (const s of d.shipments || []) {
            s.milestones.forEach((m, k) => {
                const i = m.date && !m.done ? inWin(m.date) : null;
                if (i == null) return;
                const arrival = k === s.milestones.length - 1;
                evs.ship.push({ i, label: `#${s.number} ${stageWords(m.label)}`, when: whenLabel(m.date, today), dot: 'green', bold: arrival, cls: arrival ? 'dbx-ev--key' : '', href: `#imports/ship/${encodeURIComponent(s.id)}` });
            });
        }
        const pct = i => ((i / DAYS) * 100).toFixed(3) + '%';
        const bg = holidays.map(i => `<div class="dbx-hol" style="left:${pct(i)};width:${pct(1)}"></div>`).join('')
            + mondays.map(i => `<div class="dbx-gl" style="left:${pct(i)}"></div>`).join('')
            + '<div class="dbx-now"></div>';

        // Prime Tie: projected on hand, in runs of in stock / out of stock.
        let ptTrack = '<span class="dbx-tl-none">No count yet</span>';
        const pts = d.primeTie && d.primeTie.projection && d.primeTie.projection.length ? d.primeTie.projection.slice(0, DAYS) : null;
        if (pts) {
            const runs = [];
            pts.forEach((p, i) => {
                const out = p.onHand <= 0;
                const last = runs[runs.length - 1];
                if (last && last.out === out) last.end = i; else runs.push({ out, start: i, end: i, kg: p.onHand });
            });
            ptTrack = runs.map(r => {
                const len = r.end - r.start + 1;
                const toEnd = r.end === DAYS - 1;
                const label = r.out
                    ? (toEnd ? 'Out of stock' : `Out of stock · ${len} days`)
                    : `${num(r.kg)} kg`;
                const from = addDays(today, r.start), to = addDays(today, r.end);
                const tip = r.out
                    ? `<b>Out of stock</b>${tipRow(C.red, range(from, to), `${len} day${len === 1 ? '' : 's'}`)}`
                    : `<b>In stock</b>${tipRow(C.green, dmy(from), `${num(r.kg)} kg`)}${tipRow(C.green, dmy(to), `${num(pts[r.end].onHand)} kg`)}`;
                return `<div class="dbx-bar ${r.out ? 'dbx-bar--out' : 'dbx-bar--in'}" style="left:${pct(r.start)};width:${pct(len)}" data-dbx-tip="${esc(tip)}">${esc(label)}</div>`;
            }).join('');
        }

        const lane = (name, inner, rows, href) => `
            <div class="dbx-tl-name">${href ? `<a href="${href}">${name}</a>` : name}</div>
            <div class="dbx-tl-trk" style="height:${rows * 26 + 20}px">${bg}${inner}</div>`;
        const rowsShip = pack(evs.ship, W), rowsCal = pack(evs.cal, W), rowsHol = pack(evs.hol, W);

        const ticks = [`<span style="left:0" class="dbx-wk-today">Today</span>`]
            .concat(mondays.filter(i => (i / DAYS) * W > 56).map(i => `<span style="left:${pct(i)}">${dm(addDays(today, i))}</span>`));

        body.innerHTML = `<div class="dbx-tline" style="min-width:${total}px;grid-template-columns:${nameW}px minmax(0, 1fr)">
            <div class="dbx-tl-name dbx-tl-name--hd"></div><div class="dbx-tl-wk">${ticks.join('')}</div>
            ${lane('Prime Tie', `<div class="dbx-bars">${ptTrack}</div>`, 1, '#warehouse')}
            ${lane('Shipments', evs.ship.map(evHtml).join(''), rowsShip, '#imports')}
            ${lane('Tax and calendar', evs.cal.map(evHtml).join(''), rowsCal, '#calendar')}
            ${lane('Holidays', evs.hol.map(evHtml).join(''), rowsHol)}
        </div>`;
    }

    // ── Needs attention ──────────────────────────────────────────────────
    function paintAttention() {
        const box = state.root && state.root.querySelector('#dbx-attn .dbx-attn');
        if (!box) return;
        const d = state.d || {};
        const today = state.today;
        const rows = [];
        const add = (level, html, href, link, external = false) => rows.push({ level, html, href, link, external });

        for (const a of d.attention || []) {
            const name = esc(a.name);
            if (a.kind === 'out' && a.unit === 'kg') {
                const n = a.next;
                add('red', `<b>${name} is out of stock</b><span class="dbx-sub"> · ${n ? `#${esc(n.number)} lands ${dm(n.eta)} with ${num(n.kg)} kg` : 'no shipment booked'}</span>`,
                    n ? `#imports/ship/${encodeURIComponent(n.id)}` : '#warehouse', n ? 'Shipment →' : 'Stock →');
            } else if (a.kind === 'runs-out') {
                const n = a.next;
                add('amber', `<b>${name} runs out about ${dm(a.date)}</b><span class="dbx-sub">${n ? ` · #${esc(n.number)} lands ${dm(n.eta)}` : ''}</span>`,
                    n ? `#imports/ship/${encodeURIComponent(n.id)}` : '#warehouse', n ? 'Shipment →' : 'Stock →');
            } else if (a.kind === 'out') {
                add('red', `<b>${name}</b><span class="dbx-sub"> · ${a.onHand < 0 ? `${num(a.onHand)} on hand` : 'none on hand'}, order now</span>`, '#warehouse', 'Stock →');
            } else if (a.kind === 'order-now') {
                add('red', `<b>${name}</b><span class="dbx-sub"> · runs out ${a.runOut ? dm(a.runOut) : 'soon'}, order now</span>`, '#warehouse', 'Stock →');
            } else if (a.kind === 'reorder-by') {
                add('amber', `<b>${name}</b><span class="dbx-sub"> · runs out ${dm(a.runOut)}, order by ${dm(a.reorderBy)}</span>`, '#warehouse', 'Stock →');
            }
        }
        const ar = state.arStatus === 200 ? state.ar : null;
        if (ar && ar.overdueCount) add('red', `<b>${ar.overdueCount} invoice${ar.overdueCount === 1 ? '' : 's'} overdue</b><span class="dbx-sub"> · ${money(ar.overdueTotal)}</span>`, XERO_AR, 'Xero ↗', true);
        for (const s of d.shipments || []) {
            const late = s.milestones.find(m => m.date && !m.done && m.date < today);
            if (late) add('amber', `<b>#${esc(s.number)} ${esc(late.label)}</b><span class="dbx-sub"> · was due ${dm(late.date)}, not ticked</span>`, `#imports/ship/${encodeURIComponent(s.id)}`, 'Shipment →');
        }
        const unsent = (state.orders || []).filter(o => !o.xeroInvoiceId && o.status !== 'cancelled' && o.status !== 'void').length;
        if (unsent) add('amber', `<b>${unsent} order${unsent === 1 ? '' : 's'} not sent to Xero</b>`, '#orders', 'Orders →');
        if (d.error) add('amber', `<b>Stock and sales figures didn't load</b><span class="dbx-sub"> · ${esc(d.error)}</span>`, '#dashboard', '');

        rows.sort((a, b) => (a.level === 'red' ? 0 : 1) - (b.level === 'red' ? 0 : 1));
        box.innerHTML = rows.length
            ? rows.map(r => `<div class="dbx-ar"><i class="dbx-dot dbx-dot--${r.level}"></i><span class="dbx-ar-t">${r.html}</span>${r.link ? `<a class="dbx-go" href="${esc(r.href)}"${r.external ? ' target="_blank" rel="noopener"' : ''}>${r.link}</a>` : ''}</div>`).join('')
            : '<div class="dbx-ar"><i class="dbx-dot dbx-dot--green"></i><span class="dbx-ar-t">Nothing needs attention</span></div>';
    }

    // ── Profit and loss ──────────────────────────────────────────────────
    function paintPnl() {
        const body = state.root && state.root.querySelector('#dbx-pnl .dbx-pnl-body');
        if (!body || state.pnlStatus == null) return;
        const p = state.pnl;
        if (state.pnlStatus === 401) { body.innerHTML = '<p class="dbx-empty">Xero isn\'t connected. <a href="/api/xero/auth">Connect Xero →</a></p>'; return; }
        if (p && p.needsReauth) { body.innerHTML = '<p class="dbx-empty">Xero needs the Reports permission. <a href="/api/xero/auth">Reconnect Xero →</a></p>'; return; }
        if (state.pnlStatus !== 200 || !p || !p.fy) { body.innerHTML = `<p class="dbx-empty">Profit and loss unavailable${p && p.error ? ': ' + esc(p.error) : ''}.</p>`; return; }
        const prior = p.priorFy || {};
        const fig = (label, cur, prev, moreIsGood, vcls = '') => {
            const dd = delta(cur, prev, { moreIsGood, suffix: '' });
            const tip = `<b>${esc(label)}</b>${tipRow(C.cy, `${p.fy.label} · ${range(p.fy.from, p.fy.to)}`, money(cur))}${prior.from ? tipRow(C.ly, `${prior.label} · ${range(prior.from, prior.to)}`, money(prev), true) : ''}`;
            return `<div class="dbx-fig" data-dbx-tip="${esc(tip)}"><span class="dbx-fig-l">${label}</span><span class="dbx-fig-v ${vcls}">${money(cur)}</span><span class="dbx-td ${dd.cls}">${dd.html}</span></div>`;
        };
        const a = state.arStatus === 200 && state.ar && state.ar.unpaidCount != null ? state.ar : null;
        const arLine = !a ? (state.arStatus == null ? '<div class="dbx-arl dbx-arl--none"><span class="dbx-sk" style="width:60%"></span></div>' : '')
            : a.overdueCount
                ? `<div class="dbx-arl"><i class="dbx-dot dbx-dot--red"></i><span><b>${a.overdueCount} overdue · ${money(a.overdueTotal)}</b> <span class="dbx-sub">of ${money(a.unpaidTotal)} unpaid</span></span><a class="dbx-go" href="${XERO_AR}" target="_blank" rel="noopener">Xero ↗</a></div>`
                : `<div class="dbx-arl dbx-arl--none"><i class="dbx-dot dbx-dot--green"></i><span>${a.unpaidCount ? `<b>${a.unpaidCount} unpaid · ${money(a.unpaidTotal)}</b> <span class="dbx-sub">none overdue</span>` : '<b>Nothing owed</b>'}</span><a class="dbx-go" href="${XERO_AR}" target="_blank" rel="noopener">Xero ↗</a></div>`;
        body.innerHTML = `<div class="dbx-figs">
            ${fig('Income', p.fy.income, prior.income, true)}
            ${fig('Cost of sales', p.fy.cogs, prior.cogs, false)}
            ${fig('Expenses', p.fy.expenses, prior.expenses, false)}
            ${fig('Net profit', p.fy.netProfit, prior.netProfit, true, p.fy.netProfit < 0 ? 'down' : 'up')}
        </div>${arLine}`;
    }

    // ── Sales, financial / calendar year ─────────────────────────────────
    function salesSeries(monthly, today, mode) {
        const y = Number(today.slice(0, 4)), m = Number(today.slice(5, 7));
        const start = mode === 'fy' ? (m >= 4 ? y : y - 1) : y;
        const first = mode === 'fy' ? 4 : 1;
        const months = Array.from({ length: 12 }, (_, i) => { const idx = first - 1 + i; return { y: start + Math.floor(idx / 12), m: (idx % 12) + 1 }; });
        const curIdx = months.findIndex(x => x.y === y && x.m === m);
        const cum = (back, upto) => { let run = 0; return months.map((x, i) => { if (upto != null && i > upto) return null; run += monthly[`${x.y - back}-${pad2(x.m)}`] || 0; return Math.round(run); }); };
        return {
            months, curIdx, cur: cum(0, curIdx), prev: cum(1, null),
            curLabel: mode === 'fy' ? `FY${String(start + 1).slice(-2)}` : String(start),
            prevLabel: mode === 'fy' ? `FY${String(start).slice(-2)}` : String(start - 1),
        };
    }
    function niceStep(max, ticks = 4) {
        const raw = max / ticks, p = Math.pow(10, Math.floor(Math.log10(raw || 1))), n = raw / p;
        return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * p;
    }

    function paintSales() {
        const body = state.root && state.root.querySelector('#dbx-sales .dbx-sales-body');
        if (!body) return;
        const d = state.d;
        if (!d || d.error || !d.sales) { body.innerHTML = '<p class="dbx-empty" style="height:262px">Sales history didn\'t load.</p>'; return; }
        const s = salesSeries(d.sales.monthly || {}, d.today, state.mode);
        const W = Math.max(300, body.clientWidth);
        state.widths.sales = body.clientWidth;
        const H = 236, L = 40, R = 12, T = 10, B = 24, iw = W - L - R, ih = H - T - B;
        const max = Math.max(1, ...s.prev, ...s.cur.filter(v => v != null));
        const step = niceStep(max), top = Math.ceil(max / step) * step;
        const x = i => L + (i * iw) / 11, y = v => T + ih - (v / top) * ih;
        const path = vals => vals.map((v, i) => v == null ? '' : `${i && vals[i - 1] != null ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join('');
        const grid = [];
        for (let v = 0; v <= top + 1e-9; v += step) grid.push(`<line x1="${L}" x2="${W - R}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}"/><text x="${L - 8}" y="${(y(v) + 4).toFixed(1)}" text-anchor="end">${kShort(v)}</text>`);
        const every = iw / 11 >= 36 ? 1 : 2;
        const xl = s.months.map((mm, i) => i % every ? '' : `<text x="${x(i).toFixed(1)}" y="${H - 6}" text-anchor="middle">${MON[mm.m - 1]}</text>`).join('');
        const end = s.curIdx >= 0 ? `<circle cx="${x(s.curIdx).toFixed(1)}" cy="${y(s.cur[s.curIdx]).toFixed(1)}" r="4" fill="${C.cy}"/>` : '';
        body.innerHTML = `
            <svg class="dbx-chart" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Kilograms sold, ${esc(s.curLabel)} against ${esc(s.prevLabel)}">
                <g class="dbx-grid">${grid.join('')}</g>
                <g class="dbx-xl">${xl}</g>
                <path d="${path(s.prev)}" fill="none" stroke="${C.ly}" stroke-width="2" stroke-dasharray="5 4"/>
                <path d="${path(s.cur)}" fill="none" stroke="${C.cy}" stroke-width="2.5" stroke-linejoin="round"/>
                ${end}
                <line class="dbx-guide" x1="0" x2="0" y1="${T}" y2="${T + ih}" style="display:none"/>
                <circle class="dbx-hp dbx-hp--ly" r="4" fill="#fff" stroke="${C.ly}" stroke-width="2" style="display:none"/>
                <circle class="dbx-hp dbx-hp--cy" r="4" fill="#fff" stroke="${C.cy}" stroke-width="2.5" style="display:none"/>
                <rect class="dbx-hit" x="${L - iw / 22}" y="${T}" width="${iw + iw / 11}" height="${ih}" fill="transparent"/>
            </svg>
            <div class="dbx-lg"><span><i class="dbx-sw" style="border-color:${C.cy}"></i>${esc(s.curLabel)}</span><span><i class="dbx-sw dbx-sw--ly" style="border-color:${C.ly}"></i>${esc(s.prevLabel)}</span></div>`;

        const svg = body.querySelector('svg');
        const guide = svg.querySelector('.dbx-guide'), hpC = svg.querySelector('.dbx-hp--cy'), hpL = svg.querySelector('.dbx-hp--ly');
        const hit = svg.querySelector('.dbx-hit');
        hit.addEventListener('mousemove', e => {
            const r = svg.getBoundingClientRect();
            const i = Math.max(0, Math.min(11, Math.round((e.clientX - r.left - L) / (iw / 11))));
            const gx = x(i).toFixed(1);
            guide.setAttribute('x1', gx); guide.setAttribute('x2', gx); guide.style.display = '';
            hpL.setAttribute('cx', gx); hpL.setAttribute('cy', y(s.prev[i]).toFixed(1)); hpL.style.display = '';
            if (s.cur[i] != null) { hpC.setAttribute('cx', gx); hpC.setAttribute('cy', y(s.cur[i]).toFixed(1)); hpC.style.display = ''; } else hpC.style.display = 'none';
            const mm = s.months[i];
            const head = i === s.curIdx ? `${MONTH[mm.m - 1]} · to ${dm(d.today)}` : MONTH[mm.m - 1];
            showTip(`<b>${esc(head)}</b>${s.cur[i] != null ? tipRow(C.cy, s.curLabel, num(s.cur[i]) + ' kg') : ''}${tipRow(C.ly, s.prevLabel, num(s.prev[i]) + ' kg', true)}`, e.clientX, e.clientY);
        });
        hit.addEventListener('mouseleave', () => { guide.style.display = 'none'; hpC.style.display = 'none'; hpL.style.display = 'none'; hideTip(); });
    }

    // ── Events ───────────────────────────────────────────────────────────
    function wire(root) {
        if (root.dataset.dbxWired) return;
        root.dataset.dbxWired = '1';
        root.addEventListener('mousemove', e => {
            const el = e.target.closest('[data-dbx-tip]');
            if (el && root.contains(el)) showTip(el.dataset.dbxTip, e.clientX, e.clientY);
            else if (!e.target.closest('.dbx-hit')) hideTip();
        });
        root.addEventListener('mouseleave', hideTip);
        root.addEventListener('click', e => {
            const b = e.target.closest('#dbx-sales .dbx-seg button[data-mode]');
            if (!b || b.dataset.mode === state.mode) return;
            state.mode = b.dataset.mode;
            try { localStorage.setItem('sales-cum-mode', state.mode); } catch (_) { /* per-viewer only */ }
            root.querySelectorAll('#dbx-sales .dbx-seg button').forEach(x => { const on = x.dataset.mode === state.mode; x.classList.toggle('on', on); x.setAttribute('aria-selected', on); });
            root.querySelector('#dbx-sales-title').textContent = state.mode === 'fy' ? 'Sales, financial year' : 'Sales, calendar year';
            paintSales();
        });
    }

    // Redraw the two width-measured blocks when their width changes (window
    // resize, or the view coming back after being hidden).
    function relayout() {
        if (!state.root || !state.root.offsetParent) return;
        const sc = state.root.querySelector('#dbx-weeks .dbx-tl-scroll');
        const sb = state.root.querySelector('#dbx-sales .dbx-sales-body');
        if (sc && state.d && state.events && sc.clientWidth !== state.widths.weeks) paintWeeks();
        if (sb && state.d && sb.clientWidth !== state.widths.sales) paintSales();
    }
    let resizeT = null;
    window.addEventListener('resize', () => { clearTimeout(resizeT); resizeT = setTimeout(relayout, 150); });

    return { render, relayout };
})();
