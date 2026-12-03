// ── State ──
let currentConfig = {};

// ── Chart.js registry ──
window._chartQ    = {};
window._chartInst = {};

function initCharts(container) {
    if (typeof Chart === 'undefined') return;
    (container || document).querySelectorAll('canvas[data-chart-id]').forEach(canvas => {
        const id = canvas.dataset.chartId;
        const cfg = window._chartQ[id];
        if (!cfg) return;
        if (window._chartInst[id]) {
            try { window._chartInst[id].destroy(); } catch (_) {}
            delete window._chartInst[id];
        }
        // Any chart already bound to this canvas element (e.g. from a previous
        // render that lost its registry entry) must go first, or Chart.js throws.
        try { const prev = Chart.getChart(canvas); if (prev) prev.destroy(); } catch (_) {}
        try {
            window._chartInst[id] = new Chart(canvas, cfg);
        } catch (err) {
            // Never let one chart kill the rest of the page's wiring. Retry
            // without annotations (the usual culprit), then surface the error.
            console.error('Chart "' + id + '" failed:', err);
            try {
                const bare = { ...cfg, options: { ...cfg.options, plugins: { ...(cfg.options?.plugins || {}), annotation: undefined } } };
                window._chartInst[id] = new Chart(canvas, bare);
            } catch (err2) {
                console.error('Chart "' + id + '" failed again:', err2);
                const wrap = canvas.parentElement;
                if (wrap) wrap.innerHTML = '<p style="padding:1rem;color:#b91c1c;font-size:0.85rem">Chart failed to render: ' + String(err2 && err2.message || err2) + '</p>';
            }
        }
        delete window._chartQ[id];
    });
}

// ── Config load ──
function loadConfig() {
    fetch('config.json?_=' + Date.now())
        .then(r => r.json())
        .then(applyConfig)
        .catch(err => {
            console.error('Error loading config:', err);
            const el = document.getElementById('db-widgets');
            if (el) el.innerHTML = '<p style="padding:2rem;color:#ef4444;">Error loading config.json — check the console.</p>';
        });
}

function applyConfig(config) {
    currentConfig = config;
    renderDashboardWidgets();
    updateTimestamp();
}

function updateTimestamp() {
    const el = document.getElementById('last-updated');
    if (!el) return;
    const now = new Date();
    el.textContent = 'Loaded ' + now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

// ── Dashboard ────────────────────────────────────────────────────────────
// The page itself is DashboardView (dashboard.js); the nav badge still
// counts active notifications.
function renderDashboardWidgets() {
    DashboardView.render(document.getElementById('db-widgets'));
    loadDashboardAlerts();
}

// ── Notification system ──────────────────────────────────────────────────
// Shared data fetch + dismiss persistence for dashboard banner and #notifications view.

const _notifEsc = s => String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
const NOTIF_DISMISS_KEY = 'hub-notif-dismissed';
const NOTIF_TTL = 86400000;            // 24h — ordinary notifications come back tomorrow
const NOTIF_STICKY_TTL = 180 * 86400000; // sticky ones stay dismissed (per occurrence) ~6 months

// Dismissals: { id: timestamp } for 24h items, { id: { ts, sticky: true } }
// for sticky reminders (calendar events like "Pay Suppliers" / tax dates)
// that must be dismissed by hand and never auto-return.
function notifGetDismissed() {
    try {
        const raw = JSON.parse(localStorage.getItem(NOTIF_DISMISS_KEY) || '{}');
        const now = Date.now();
        const clean = {};
        for (const [k, v] of Object.entries(raw)) {
            const sticky = v && typeof v === 'object' && v.sticky;
            const ts = typeof v === 'number' ? v : Number(v && v.ts) || 0;
            if (now - ts < (sticky ? NOTIF_STICKY_TTL : NOTIF_TTL)) clean[k] = v;
        }
        return clean;
    } catch { return {}; }
}
function notifDismiss(id, sticky = false) {
    const d = notifGetDismissed();
    d[id] = sticky ? { ts: Date.now(), sticky: true } : Date.now();
    localStorage.setItem(NOTIF_DISMISS_KEY, JSON.stringify(d));
}

// Local YYYY-MM-DD (toISOString would shift NZ evenings to the next UTC day).
const _ymd = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
function notifRestoreAll() {
    localStorage.removeItem(NOTIF_DISMISS_KEY);
}

async function confirmShipmentArrival(shipId) {
    try {
        const forecast  = await fetch('/api/import/forecast').then(r => r.json());
        const today     = _ymd(new Date());
        const shipments = (forecast.shipments || []).map(s => {
            if (s.id !== shipId) return s;
            // Mark the last milestone as done (that's what triggered the notification)
            const milestones = (s.milestones || []).map((m, i, arr) =>
                i === arr.length - 1 && !m.done
                    ? { ...m, done: true, date: m.date || today, confirmedAt: today }
                    : m
            );
            return { ...s, milestones };
        });
        const res = await fetch('/api/import/forecast', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ shipments }),
        });
        const j = await res.json();
        return j.ok === true;
    } catch { return false; }
}

async function fetchNotificationItems() {
    const [ordersRes, forecastRes] = await Promise.allSettled([
        fetch('/api/orders').then(r => r.ok ? r.json() : []).catch(() => []),
        fetch('/api/import/forecast').then(r => r.ok ? r.json() : {}).catch(() => ({})),
    ]);
    const orders   = ordersRes.status   === 'fulfilled' ? ordersRes.value   : [];
    const forecast = forecastRes.status === 'fulfilled' ? forecastRes.value : {};

    const items = [];

    // 1. Orders pending Xero push
    const pendingPush = (orders || []).filter(o => !o.xeroInvoiceId && o.status !== 'cancelled' && o.status !== 'void');
    if (pendingPush.length) {
        items.push({
            id: 'orders-pending-xero',
            type: 'push',
            severity: 'info',
            icon: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 8v4M12 16h.01"/></svg>`,
            text: `<strong>${pendingPush.length} order${pendingPush.length === 1 ? '' : 's'}</strong> not yet sent to Xero`,
            link: '#orders',
            linkLabel: 'Open Orders →',
        });
    }

    // 2. Shipments — overdue and upcoming (≤60 days)
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const cutoff = new Date(today); cutoff.setDate(cutoff.getDate() + 60);
    const overdueShips = [], arrivingShips = [];
    for (const s of (forecast.shipments || [])) {
        const ms = s.milestones || [];
        const last = ms[ms.length - 1];
        if (last && last.date && !last.done) {
            const d = new Date(last.date + 'T00:00:00');
            const days = Math.round((d - today) / 86400000);
            if (days < 0) overdueShips.push({ seq: s.seq, id: s.id, label: last.label, days });
            else if (d <= cutoff) arrivingShips.push({ seq: s.seq, id: s.id, label: last.label, days });
        }
    }
    overdueShips.sort((a, b) => a.days - b.days);
    arrivingShips.sort((a, b) => a.days - b.days);

    for (const s of overdueShips) {
        const daysAgo = Math.abs(s.days);
        const when = daysAgo === 0 ? 'today' : daysAgo === 1 ? 'yesterday' : `${daysAgo} days ago`;
        items.push({
            id: `shipment-overdue-${s.id}`,
            type: 'ship',
            severity: 'critical',
            icon: '🚢',
            text: `<strong>Shipment #${_notifEsc(s.seq)}</strong> ${_notifEsc(s.label)} was due ${when}`,
            link: `#imports/ship/${encodeURIComponent(s.id || '')}`,
            linkLabel: 'Open shipment →',
            confirmable: true,
            shipId: s.id,
        });
    }
    for (const s of arrivingShips) {
        const when = s.days === 0 ? 'today' : s.days === 1 ? 'tomorrow' : `in ${s.days} days`;
        items.push({
            id: `shipment-arriving-${s.id}`,
            type: 'ship',
            severity: 'warning',
            icon: '🚢',
            text: `<strong>Shipment #${_notifEsc(s.seq)}</strong> ${_notifEsc(s.label)} arriving ${when}`,
            link: `#imports/ship/${encodeURIComponent(s.id || '')}`,
            linkLabel: 'Open shipment →',
        });
    }

    // (Overdue Xero invoices live on the dashboard — Needs attention and the
    //  P&L card in dashboard.js — rather than as a notification.)

    // 3. Sticky calendar reminders — tax due dates and keyword-matched
    //    Google Calendar events (e.g. "Pay Suppliers"). Unlike the items
    //    above these persist until dismissed by hand, and a dismissal only
    //    covers that occurrence (next month's "Pay Suppliers" shows again).
    //    Keywords/lookahead live in config.json → notifications.
    try {
        const cfgN = (typeof currentConfig !== 'undefined' && currentConfig && currentConfig.notifications) || {};
        const keywords  = (cfgN.stickyEventKeywords || ['pay suppliers']).map(k => String(k).toLowerCase());
        const stickyTax = cfgN.stickyTaxDates !== false;
        const ahead = Number(cfgN.lookaheadDays) || 7;
        const back  = Number(cfgN.lookbackDays)  || 30;
        if (typeof CalendarView !== 'undefined' && CalendarView.loadEvents) {
            const { eventsByDate } = await CalendarView.loadEvents({ rangeDays: ahead + 1 });
            const todayStr = _ymd(today);
            const from = new Date(today); from.setDate(from.getDate() - back);
            const to   = new Date(today); to.setDate(to.getDate() + ahead);
            const fromStr = _ymd(from), toStr = _ymd(to);
            const slug = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
            for (const date of Object.keys(eventsByDate).sort()) {
                if (date < fromStr || date > toStr) continue;
                for (const ev of eventsByDate[date]) {
                    const label = String(ev.label || '');
                    const isSticky = (ev.type === 'tax' && stickyTax) ||
                        (ev.type === 'gcal' && keywords.some(k => k && label.toLowerCase().includes(k)));
                    if (!isSticky) continue;
                    const d = new Date(date + 'T00:00:00');
                    const days = Math.round((d - today) / 86400000);
                    const when = days === 0 ? 'today' : days === 1 ? 'tomorrow'
                        : days > 1 ? `in ${days} days`
                        : days === -1 ? 'yesterday' : `${Math.abs(days)} days ago`;
                    const dateLbl = d.toLocaleDateString('en-NZ', { weekday: 'short', day: 'numeric', month: 'short' });
                    items.push({
                        id: `cal-${ev.type}-${date}-${slug(label)}`,
                        type: 'cal',
                        sticky: true,
                        severity: days < 0 ? 'critical' : days <= 1 ? 'warning' : 'info',
                        icon: '📌',
                        text: `<strong>${_notifEsc(label)}</strong> · ${dateLbl} (${when})${days < 0 ? ' <span class="db-alert-badge db-alert-badge--red">overdue</span>' : ''}`,
                        link: ev.url || '#calendar',
                        linkLabel: ev.url ? 'Open event ↗' : 'Open Calendar →',
                        external: !!ev.url,
                    });
                }
            }
        }
    } catch (_) { /* calendar is optional — never block other notifications */ }

    return items;
}

function notifUpdateBadge(activeCount) {
    const badge = document.getElementById('notif-nav-badge');
    if (!badge) return;
    badge.textContent = activeCount || '';
    badge.hidden = !activeCount;
}

// Dashboard no longer renders notification banners (they duplicated the
// calendar). We still tally active notifications to keep the nav badge current;
// the full list lives in the Notifications view.
async function loadDashboardAlerts() {
    const [items, dismissed] = [await fetchNotificationItems(), notifGetDismissed()];
    const active = items.filter(n => !dismissed[n.id]);
    notifUpdateBadge(active.length);
}

async function loadNotificationsView(container) {
    container.innerHTML = '<div class="notif-loading">Loading…</div>';
    const [items, dismissed] = [await fetchNotificationItems(), notifGetDismissed()];

    const active = items.filter(n => !dismissed[n.id]);
    const dimCount = items.filter(n => dismissed[n.id]).length;
    notifUpdateBadge(active.length);

    if (!items.length) {
        container.innerHTML = `
            <div class="notif-page">
                <h2 class="notif-page-title">Notifications</h2>
                <div class="notif-empty">
                    <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>
                    <p>No active notifications</p>
                </div>
            </div>`;
        return;
    }

    const rows = active.map(n => `
        <div class="notif-row notif-row--${n.severity}" data-id="${_notifEsc(n.id)}">
            <span class="notif-row-icon">${n.icon}</span>
            <span class="notif-row-body">
                <span class="notif-row-text">${n.text}</span>
                <a class="notif-row-link" href="${n.link}"${n.external ? ' target="_blank" rel="noopener"' : ''}>${n.linkLabel}</a>
            </span>
            <span class="notif-row-actions">
                ${n.confirmable ? `<button class="notif-confirm-btn" data-ship-id="${_notifEsc(n.shipId)}" data-notif-id="${_notifEsc(n.id)}">✓ Confirm arrival</button>` : ''}
                <button class="notif-dismiss-btn" data-id="${_notifEsc(n.id)}" data-sticky="${n.sticky ? '1' : ''}" title="${n.sticky ? 'Dismiss (stays gone until the next occurrence)' : 'Dismiss for 24h'}">✕</button>
            </span>
        </div>`).join('');

    const footer = dimCount > 0
        ? `<div class="notif-footer"><button class="notif-restore-btn">${dimCount} dismissed — restore all</button></div>` : '';

    container.innerHTML = `
        <div class="notif-page">
            <h2 class="notif-page-title">Notifications</h2>
            <div class="notif-list">${rows}</div>
            ${footer}
        </div>`;

    container.querySelectorAll('.notif-confirm-btn').forEach(btn => {
        btn.addEventListener('click', async e => {
            e.stopPropagation();
            btn.disabled = true;
            btn.textContent = 'Confirming…';
            const ok = await confirmShipmentArrival(btn.dataset.shipId);
            if (ok) {
                notifDismiss(btn.dataset.notifId);
                btn.closest('.notif-row').remove();
                notifUpdateBadge(container.querySelectorAll('.notif-row').length);
                if (!container.querySelectorAll('.notif-row').length) loadNotificationsView(container);
            } else {
                btn.disabled = false;
                btn.textContent = '✓ Confirm arrival';
            }
        });
    });

    container.querySelectorAll('.notif-dismiss-btn').forEach(btn => {
        btn.addEventListener('click', e => {
            e.stopPropagation();
            notifDismiss(btn.dataset.id, btn.dataset.sticky === '1');
            btn.closest('.notif-row').remove();
            const remaining = container.querySelectorAll('.notif-row').length;
            notifUpdateBadge(remaining);
            if (!remaining) loadNotificationsView(container);
        });
    });

    container.querySelector('.notif-restore-btn')?.addEventListener('click', () => {
        notifRestoreAll();
        loadNotificationsView(container);
    });
}

// ── Helpers ──
function showToast(msg) {
    const toast = document.getElementById('toast');
    toast.textContent = msg;
    toast.classList.add('show');
    setTimeout(() => toast.classList.remove('show'), 2000);
}

// ── Reload button — hard reload to pick up new JS/CSS deployments ──
document.getElementById('reload-btn').addEventListener('click', () => { location.reload(); });

// ── Hash router ──
const VIEWS = ['view-dashboard', 'view-orders', 'view-orders-new', 'view-orders-detail', 'view-orders-edit', 'view-warehouse', 'view-admin', 'view-imports', 'view-payslips', 'view-sales', 'view-calendar', 'view-notifications'];

function setActiveView(viewId) {
    VIEWS.forEach(id => {
        const el = document.getElementById(id);
        if (el) el.style.display = id === viewId ? '' : 'none';
    });
    // Remove slip-view class from detail container when navigating away
    if (viewId !== 'view-orders-detail') {
        document.getElementById('orders-detail-container')?.classList.remove('slip-view');
    }
    const topbar = document.getElementById('dashboard-topbar');
    if (topbar) topbar.style.display = viewId === 'view-dashboard' ? '' : 'none';
}

function setActiveNav(navId) {
    document.querySelectorAll('.nav-item').forEach(el => el.classList.remove('active'));
    const el = document.getElementById(navId);
    if (el) el.classList.add('active');
}

// Worker mode: a sticky UI restriction (not a security boundary — Cloudflare
// Access still gates the site). Set by visiting #worker once, cleared via
// #worker-exit. Persists across reloads so Andrew can share #worker with Jake
// and Jake never needs to navigate sidebar tabs again.
function applyWorkerModeClass() {
    const on = localStorage.getItem('hub-worker-mode') === '1';
    document.body.classList.toggle('body--worker', on);
}
applyWorkerModeClass();

// Role-based UI hiding. Cloudflare Access verifies identity at the edge;
// /api/me reads that and returns a role. Anything tagged .nav-item--admin-only
// is hidden when the user's role is not 'admin'.
let currentRole = 'admin';
async function applyRole() {
    try {
        const me = await fetch('/api/me').then(r => r.json());
        currentRole = me?.role || 'admin';
        document.body.classList.toggle('role-warehouse', currentRole === 'warehouse');
        // Warehouse role lands on orders, not dashboard.
        if (currentRole === 'warehouse' && (!location.hash || location.hash === '#dashboard')) {
            location.hash = 'orders';
        }
    } catch (_) { /* default admin */ }
}

async function handleRoute() {
    const hash = location.hash.replace(/^#\/?/, '');

    // Worker-mode toggles. These set the flag and bounce to the orders list
    // so the URL the user actually lands on is #orders (cleaner share link).
    if (hash === 'worker') {
        localStorage.setItem('hub-worker-mode', '1');
        applyWorkerModeClass();
        location.hash = 'orders';
        return;
    }
    if (hash === 'worker-exit') {
        localStorage.removeItem('hub-worker-mode');
        applyWorkerModeClass();
        location.hash = '';
        return;
    }

    // In worker mode (or warehouse role), only orders/* and payslips are
    // reachable; any other hash bounces to orders. UI restriction only;
    // Cloudflare Access remains the actual security boundary at email level.
    const inWorkerMode = localStorage.getItem('hub-worker-mode') === '1';
    const restrictedRole = currentRole === 'warehouse';
    const allowedForRestricted = (h) => h.startsWith('orders') || h === 'payslips';
    if ((inWorkerMode || restrictedRole) && hash && !allowedForRestricted(hash)) {
        location.hash = 'orders';
        return;
    }

    if (!hash || hash === 'dashboard') {
        if (inWorkerMode || restrictedRole) {
            location.hash = 'orders';
            return;
        }
        setActiveView('view-dashboard');
        setActiveNav('nav-dashboard');
        DashboardView.relayout();
        // Silently prefetch data-heavy tabs so they open instantly
        SalesView?.prefetch?.();
        Warehouse?.prefetchImports?.();
        return;
    }

    if (hash === 'orders') {
        setActiveView('view-orders');
        setActiveNav('nav-orders');
        await Orders.renderList(document.getElementById('orders-list-container'));
        Orders.handleXeroQueryParams();
        return;
    }

    if (hash === 'orders/new') {
        setActiveView('view-orders-new');
        setActiveNav('nav-orders');
        await Orders.renderNew(document.getElementById('orders-new-container'));
        return;
    }

    const editMatch = hash.match(/^orders\/([^/]+)\/edit$/);
    if (editMatch && currentRole === 'warehouse') {
        // Warehouse gets the slip-only detail view, never the admin edit form.
        location.hash = 'orders/' + editMatch[1];
        return;
    }
    if (editMatch) {
        setActiveView('view-orders-edit');
        setActiveNav('nav-orders');
        await Orders.renderEdit(document.getElementById('orders-edit-container'), editMatch[1]);
        return;
    }

    if (hash.startsWith('orders/')) {
        const orderId = hash.slice('orders/'.length);
        // Admin's home for an order is the merged edit/preview view.
        // Warehouse stays on the slip-only view (no form, no admin actions).
        if (currentRole !== 'warehouse') {
            location.hash = 'orders/' + orderId + '/edit';
            return;
        }
        setActiveView('view-orders-detail');
        setActiveNav('nav-orders');
        await Orders.renderDetail(document.getElementById('orders-detail-container'), orderId);
        return;
    }

    if (hash === 'warehouse') {
        setActiveView('view-warehouse');
        setActiveNav('nav-warehouse');
        await Warehouse.render(document.getElementById('warehouse-container'));
        return;
    }

    // #admin, #admin/<tab>, #admin/<tab>?xero_connected=1 (OAuth round trips land here).
    const adminMatch = hash.match(/^admin(?:\/([a-z]+))?\/?(?:\?(.*))?$/);
    if (adminMatch) {
        setActiveView('view-admin');
        setActiveNav('nav-admin');
        await Admin.renderAdmin(document.getElementById('admin-container'), adminMatch[1] || 'prices', new URLSearchParams(adminMatch[2] || ''));
        return;
    }

    // #imports/ship/<id>, or #imports/ship/<id>/<tab> to open on a tab (docs, lc).
    const shipMatch = hash.match(/^imports\/ship\/([^/]+)(?:\/(overview|docs|lc))?$/);
    if (hash === 'imports' || shipMatch) {
        setActiveView('view-imports');
        setActiveNav('nav-imports');
        document.getElementById('imports-container').style.display = '';
        document.getElementById('lc-container').style.display = 'none';
        if (shipMatch && typeof Warehouse !== 'undefined') {
            Warehouse._pendingShipId = decodeURIComponent(shipMatch[1]);
            Warehouse._pendingShipTab = shipMatch[2] || null;
        }
        await ImportsView.render(document.getElementById('imports-container'));
        return;
    }

    if (hash === 'lc' || hash.startsWith('lc/')) {
        setActiveView('view-imports');
        setActiveNav('nav-imports');
        document.getElementById('imports-container').style.display = 'none';
        document.getElementById('lc-container').style.display = '';
        const subpath = hash.startsWith('lc/') ? hash.slice(3) : '';
        await LC.render(document.getElementById('lc-container'), subpath);
        return;
    }

    if (hash === 'payslips' || hash === 'dispatch-log') {
        setActiveView('view-payslips');
        setActiveNav('nav-payslips');
        await Payslips.render(document.getElementById('payslips-container'));
        return;
    }

    if (hash === 'sales') {
        setActiveView('view-sales');
        setActiveNav('nav-sales');
        await SalesView.render(document.getElementById('sales-container'));
        return;
    }

    if (hash === 'calendar') {
        setActiveView('view-calendar');
        setActiveNav('nav-calendar');
        await CalendarView.render(document.getElementById('calendar-container'));
        return;
    }

    if (hash === 'notifications') {
        setActiveView('view-notifications');
        setActiveNav('nav-notifications');
        await loadNotificationsView(document.getElementById('notifications-container'));
        return;
    }

    // Unknown hash — fall back to dashboard
    location.hash = '';
}

window.addEventListener('hashchange', handleRoute);

// ── Nav items ──
document.getElementById('nav-dashboard').addEventListener('click', e => {
    e.preventDefault();
    location.hash = '';
});

// Make Orders nav item active (it was nav-item--soon)
const ordersNavItem = document.querySelector('.nav-item--soon[data-phase="Phase 1"]');
if (ordersNavItem) {
    ordersNavItem.classList.remove('nav-item--soon');
    ordersNavItem.id = 'nav-orders';
    ordersNavItem.querySelector('.nav-soon-badge')?.remove();
    const ordersBadge = document.createElement('span');
    ordersBadge.className = 'nav-badge';
    ordersBadge.id = 'nav-orders-badge';
    ordersBadge.style.display = 'none';
    ordersNavItem.appendChild(ordersBadge);
    ordersNavItem.addEventListener('click', e => {
        e.preventDefault();
        location.hash = 'orders';
    });
}

document.getElementById('nav-warehouse')?.addEventListener('click', e => {
    e.preventDefault();
    location.hash = 'warehouse';
});

document.getElementById('nav-admin')?.addEventListener('click', e => {
    e.preventDefault();
    location.hash = 'admin';
});

// Make Imports nav item active (Phase 5)
const importsNavItem = document.querySelector('.nav-item--soon[data-phase="Phase 5"]');
if (importsNavItem) {
    importsNavItem.classList.remove('nav-item--soon');
    importsNavItem.id = 'nav-imports';
    importsNavItem.querySelector('.nav-soon-badge')?.remove();
    importsNavItem.addEventListener('click', e => {
        e.preventDefault();
        location.hash = 'imports';
    });
}

// Make Sales History nav item active
const salesNavItem = document.querySelector('.nav-item--soon[data-phase="Sales"]');
if (salesNavItem) {
    salesNavItem.classList.remove('nav-item--soon');
    salesNavItem.id = 'nav-sales';
    salesNavItem.querySelector('.nav-soon-badge')?.remove();
    salesNavItem.addEventListener('click', e => {
        e.preventDefault();
        location.hash = 'sales';
    });
}

// Make Calendar nav item active
const calendarNavItem = document.querySelector('.nav-item--soon[data-phase="Calendar"]');
if (calendarNavItem) {
    calendarNavItem.classList.remove('nav-item--soon');
    calendarNavItem.id = 'nav-calendar';
    calendarNavItem.querySelector('.nav-soon-badge')?.remove();
    calendarNavItem.addEventListener('click', e => {
        e.preventDefault();
        location.hash = 'calendar';
    });
}

// Remaining coming-soon nav items
document.querySelectorAll('.nav-item--soon').forEach(el => {
    el.addEventListener('click', e => {
        e.preventDefault();
        const label = el.textContent.replace(/\s*Soon\s*/gi, '').trim();
        showToast(label + ' — ' + el.dataset.phase + ', coming soon');
    });
});

// ── GitHub version ──
async function fetchGitHubVersion() {
    const el = document.querySelector('.sidebar-version');
    if (!el) return;
    try {
        const d = await fetch('https://api.github.com/repos/Magenta-Apple-NZ/erp-lite/commits/main',
            { headers: { Accept: 'application/vnd.github.v3+json' } }).then(r => r.ok ? r.json() : null);
        if (!d?.sha) return;
        const sha  = d.sha.slice(0, 7);
        const date = (d.commit?.committer?.date || d.commit?.author?.date || '').slice(0, 10);
        el.textContent = date ? date + ' · ' + sha : sha;
    } catch (_) {}
}

// ── Init ──
loadConfig();
applyRole().then(handleRoute);
fetchGitHubVersion();
setTimeout(() => {
    SalesView?.prefetch?.();
    Warehouse?.prefetchImports?.();
}, 400);
