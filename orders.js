// ── Orders module ──
// Handles all views under #orders, #orders/new, #orders/<id>, #orders/<id>/edit

const Orders = (() => {

    // ── State ──
    let xeroConnected = false;
    let customersCache = null;
    let storesCache = null;
    let currentUser = null;
    let courierStatus = null; // { configured, mock, carrier } from /api/courier/status

    // label = display name, xeroName = exact Xero contact name, xeroCode = Xero account number for lookup
    // isExport = true means: zero-rated tax, freetext customer name, create Xero contact on push
    const CUSTOMER_PRESETS = [
        { key: 'farmlands',   label: 'Farmlands',     xeroName: 'Farmlands',       xeroCode: 'C1010' },
        { key: 'pgg',         label: 'PGG Wrightson', xeroName: 'PGG Wrightson',   xeroCode: 'C1020' },
        { key: 'horicentre',  label: 'HortiCentre',   xeroName: 'HortiCentre Ltd', xeroCode: 'C1030' },
        { key: 'cash',        label: 'Cash Sale',     xeroName: 'Cash Sale',        xeroCode: '' },
        { key: 'export',      label: 'Export',        xeroName: '',                 xeroCode: '', isExport: true },
    ];

    // Activity log filter (log is re-rendered, so delegate from document).
    document.addEventListener('click', e => {
        const btn = e.target.closest('[data-event-filter]');
        if (!btn) return;
        const log = btn.closest('.event-log');
        log.dataset.filter = btn.dataset.eventFilter;
        log.querySelectorAll('[data-event-filter]').forEach(b => b.classList.toggle('active', b === btn));
    });
    // Close overflow menus when clicking outside; close on item click (capture so it fires before any stopPropagation)
    document.addEventListener('click', e => {
        const trigger = e.target.closest('.overflow-trigger');
        if (trigger) {
            // Close every OTHER open menu; this one is toggled by its inline onclick
            document.querySelectorAll('.overflow-menu.open').forEach(m => {
                if (m !== trigger.closest('.overflow-menu')) m.classList.remove('open');
            });
        } else {
            document.querySelectorAll('.overflow-menu.open').forEach(m => m.classList.remove('open'));
        }
    }, true);

    // ── Status helpers ──
    // The lifecycle is: new → (reviewed) → sent_to_xero → dispatched → paid.
    // We expose them with friendlier labels that match the operational flow:
    //   Entered → Sent to Xero → (auto-print slip at depot) → Complete → Paid.
    // "reviewed" is a legacy intermediate kept so old orders still display.
    const STATUS_LABELS = {
        new:          'New',
        reviewed:     'Reviewed',
        sent_to_xero: 'Sent to Xero',
        dispatched:   'Complete',
        backorder:    'Backorder',
        void:         'Void',
        paid:         'Paid',
    };
    // The three non-linear stages offered in the status dropdown. Legacy
    // 'reviewed' folds into 'New'; 'paid' is derived and never picked here.
    const STATUS_STAGES = [
        { value: 'new',          label: 'New' },
        { value: 'sent_to_xero', label: 'Sent to Xero' },
        { value: 'dispatched',   label: 'Complete' },
        { value: 'backorder',    label: 'Backorder' },
        { value: 'void',         label: 'Void' },
    ];
    function statusStageOptions(order) {
        const cur = order.status === 'reviewed' ? 'new' : order.status;
        return STATUS_STAGES
            .map(s => `<option value="${s.value}"${cur === s.value ? ' selected' : ''}>${s.label}</option>`)
            .join('');
    }
    const STATUS_COLOURS = {
        new:          '#3b82f6',
        reviewed:     '#f59e0b',
        sent_to_xero: '#8b5cf6',
        dispatched:   '#10b981',
        backorder:    '#ea580c',
        void:         '#64748b',
        paid:         '#047857',
    };

    function isWarehouseRole() {
        return document.body.classList.contains('role-warehouse');
    }
    function statusLabelForRole(status) {
        if (isWarehouseRole() && status === 'sent_to_xero') return 'Invoiced';
        return STATUS_LABELS[status] || status;
    }

    function statusBadge(status) {
        const label = statusLabelForRole(status);
        const colour = STATUS_COLOURS[status] || '#94a3b8';
        return `<span class="order-status-badge" style="background:${colour}20;color:${colour};border:1px solid ${colour}40">${label}</span>`;
    }

    // ── API helpers ──
    async function api(path, opts = {}) {
        // Abort a hung request instead of spinning forever. Callers can pass
        // opts.timeout (ms); default 20s.
        const { timeout = 20000, ...fetchOpts } = opts;
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), timeout);
        let resp;
        try {
            resp = await fetch(path, { ...fetchOpts, signal: ctrl.signal });
        } catch (e) {
            if (e.name === 'AbortError') throw new Error('Request timed out — check your connection and retry.');
            throw new Error('Network error — could not reach the Hub. ' + (e.message || ''));
        } finally {
            clearTimeout(t);
        }
        if (!resp.ok) {
            const err = await resp.json().catch(() => ({ error: resp.statusText }));
            const e = new Error(err.error || resp.statusText);
            e.status = resp.status;
            e.data = err;
            throw e;
        }
        try {
            return await resp.json();
        } catch {
            // A Cloudflare Access re-auth returns an HTML login page, not JSON.
            throw new Error('Unexpected response — you may need to reload and sign in again.');
        }
    }

    async function getUser() {
        if (currentUser) return currentUser;
        try {
            const u = await api('/api/me');
            if (u && u.name && u.name !== 'Unknown') {
                currentUser = u;
            } else {
                return u || { name: 'Unknown', email: null };
            }
        } catch {
            return { name: 'Unknown', email: null };
        }
        return currentUser;
    }

    // Append an activity event. The server stamps the time and the Access
    // identity; `user` here only matters in local dev. `extra` tags document
    // events: { kind: 'document', doc: 'slip'|'address'|'label',
    // channel: 'printnode'|'browser'|'download'|'view' }. Writes that change
    // data should send `event` in the same PATCH instead (the server attaches
    // the diff) — this is for actions that don't touch the order's fields.
    async function logEvent(orderId, action, detail = '', extra = {}) {
        const user = await getUser();
        return api('/api/orders/' + orderId, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                event: { user: user.name, action, detail, ...extra },
            }),
        }).catch(() => {}); // non-blocking
    }
    const docEvent = (doc, channel) => ({ kind: 'document', doc, channel });

    async function checkXeroStatus() {
        try {
            const s = await api('/api/xero/status');
            xeroConnected = s.connected;
        } catch {
            xeroConnected = false;
        }
    }

    async function checkCourierStatus() {
        if (courierStatus) return courierStatus;
        try {
            courierStatus = await api('/api/courier/status');
        } catch {
            courierStatus = { configured: false, mock: true, carrier: 'Post Haste' };
        }
        return courierStatus;
    }

    // Total shipping weight from line items (kgPerUnit × quantity), min 0.1kg.
    function orderTotalKg(order) {
        const kg = (order.lines || []).reduce((sum, l) => {
            const per = Number(l.kgPerUnit);
            return sum + (isNaN(per) ? 0 : per * (Number(l.quantity) || 0));
        }, 0);
        return Math.round(Math.max(kg, 0.1) * 100) / 100;
    }

    async function loadCustomers(bust = false) {
        if (customersCache && !bust) return customersCache;
        customersCache = await api('/api/xero/customers' + (bust ? '?bust=1' : ''));
        return customersCache;
    }

    async function loadCatalogStores(bust = false) {
        if (storesCache && !bust) return storesCache;
        storesCache = await api('/api/catalog/stores' + (bust ? '?bust=1' : ''));
        return storesCache;
    }

    // ── Currency format ──
    function fmt(n) {
        return Number(n).toLocaleString('en-NZ', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    }

    function orderTotal(order) {
        return order.lines.reduce((sum, l) => sum + l.quantity * l.unitPrice, 0);
    }
    // Cost breakdowns (all excl. GST unless noted). Freight = courier/freight
    // lines (FR-*/courier/label); product = everything else.
    const lineAmt = l => (Number(l.quantity) || 0) * (Number(l.unitPrice) || 0);
    function orderFreightCost(order) {
        return (order.lines || []).filter(isCourierLine).reduce((s, l) => s + lineAmt(l), 0);
    }
    function orderProductCost(order) {
        return (order.lines || []).filter(l => !isCourierLine(l)).reduce((s, l) => s + lineAmt(l), 0);
    }

    // Optional, user-toggled columns for the Orders table (a column picker).
    const ORDER_COLS = [
        { key: 'productCost', label: 'Product Cost',           get: o => '$' + fmt(orderProductCost(o)) },
        { key: 'freightCost', label: 'Freight Cost',           get: o => '$' + fmt(orderFreightCost(o)) },
        { key: 'netCost',     label: 'Net Cost (excl. GST)',   get: o => '$' + fmt(orderTotal(o)) },
        { key: 'totalCost',   label: 'Total Cost (incl. GST)', get: o => '$' + fmt(orderTotal(o) * (zeroRatedOf(o) ? 1 : 1.15)) },
    ];
    const ORDER_COLS_KEY = 'hub-orders-cols';
    function getOrderCols() {
        try { const v = JSON.parse(localStorage.getItem(ORDER_COLS_KEY) || '[]'); return Array.isArray(v) ? v : []; }
        catch { return []; }
    }
    function setOrderCols(keys) {
        try { localStorage.setItem(ORDER_COLS_KEY, JSON.stringify(keys)); } catch {}
    }

    // ── Date format ──
    function fmtDate(iso) {
        return new Date(iso).toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', year: 'numeric' });
    }

    function fmtDateTime(iso) {
        return new Date(iso).toLocaleString('en-NZ', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    }

    // ── Xero connection banner ──
    function xeroConnectBanner() {
        return `
        <div class="xero-banner">
            <div class="xero-banner-text">
                <strong>Xero not connected.</strong>
                Connect Xero to pull customer names, push approved invoices, and close the loop on dispatch.
            </div>
            <a href="/api/xero/auth" class="btn-primary xero-connect-btn">Connect Xero</a>
        </div>`;
    }

    // ── Orders list view ──
    async function renderList(container) {
        container.innerHTML = `
        <div class="view-header">
            <div>
                <h1 class="view-title">Orders</h1>
                <p class="view-subtitle">Track orders from creation through to dispatch.</p>
            </div>
            <a href="#orders/new" class="btn-primary orders-new-btn">+ New Order</a>
        </div>
        <button class="orders-filters-toggle" id="orders-filters-toggle" type="button" aria-expanded="false" aria-controls="orders-filter-bar">
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
                <line x1="2" y1="4" x2="14" y2="4"/><line x1="4" y1="8" x2="12" y2="8"/><line x1="6" y1="12" x2="10" y2="12"/>
            </svg>
            Filters
        </button>
        <div class="orders-filter-bar" id="orders-filter-bar">
            <input type="text" id="filter-customer" placeholder="Customer…" class="orders-filter-input">
            <input type="text" id="filter-branch" placeholder="Branch…" class="orders-filter-input">
            <select id="filter-status" class="orders-filter-select">
                <option value="">All statuses</option>
                <option value="new">New</option>
                <option value="reviewed">Reviewed</option>
                <option value="sent_to_xero">${statusLabelForRole('sent_to_xero')}</option>
                <option value="dispatched">Dispatched</option>
                <option value="backorder">Backorder</option>
                <option value="void">Void</option>
                <option value="paid">Paid</option>
            </select>
            <button class="btn-secondary btn-sm" id="filter-clear">Clear</button>
            <div class="overflow-menu orders-col-menu">
                <button class="btn-secondary btn-sm overflow-trigger" type="button" title="Show / hide columns" onclick="event.stopPropagation();this.closest('.overflow-menu').classList.toggle('open')">Columns ▾</button>
                <div class="overflow-dropdown">
                    ${ORDER_COLS.map(col => `<label class="overflow-item col-toggle"><input type="checkbox" data-col="${col.key}"${getOrderCols().includes(col.key) ? ' checked' : ''}> ${escHtml(col.label)}</label>`).join('')}
                </div>
            </div>
            <button class="btn-secondary btn-sm" id="orders-sync-pay" title="Check Xero for payments and mark orders paid" style="display:none;margin-left:auto">Sync payments</button>
            <button class="btn-secondary btn-sm" id="orders-remittance" title="Upload a customer remittance PDF and post its payments + rebates to Xero" style="display:none">Remittance…</button>
        </div>
        <a href="#orders/new" class="orders-new-fab" aria-label="New order" title="New order">+</a>
        <div id="orders-list-body"><div class="orders-loading">Loading…</div></div>
        <div class="orders-bulk" id="orders-bulk" hidden></div>`;

        await checkXeroStatus();

        let orders = [];
        try {
            orders = await api('/api/orders');
        } catch (e) {
            document.getElementById('orders-list-body').innerHTML =
                `<div class="orders-error">Could not load orders: ${escHtml(e.message)} <button class="btn-secondary btn-sm" onclick="location.reload()">↻ Retry</button></div>`;
            return;
        }

        // Stores drive the pickup-aware "No freight" badge — load before rendering.
        await loadCatalogStores().catch(() => {});

        const body = document.getElementById('orders-list-body');

        function applyFilters() {
            const cust   = document.getElementById('filter-customer')?.value.toLowerCase().trim() || '';
            const branch = document.getElementById('filter-branch')?.value.toLowerCase().trim() || '';
            const status = document.getElementById('filter-status')?.value || '';
            return orders.filter(o =>
                (!cust   || (o.customer?.name || '').toLowerCase().includes(cust)) &&
                (!branch || (o.shipTo?.branch || '').toLowerCase().includes(branch)) &&
                // "Paid" is a payment flag (paidAt), independent of workflow status.
                (!status || (status === 'paid' ? !!o.paidAt : o.status === status))
            );
        }

        function renderTable() {
            renderOrdersTable(applyFilters());
            drawBulkBar();
        }

        // ── Multi-select: tick orders, then set their status in one go ──
        // Each order is changed in turn through the same PATCH the order
        // page's status dropdown uses (activity log, sales history, Void's
        // rules). Warehouse logins can't change status, so they get none.
        const canBulk = !isWarehouseRole();
        const selected = new Set();
        let bulkBusy = '', bulkNote = '';
        function drawBulkBar() {
            const bar = document.getElementById('orders-bulk');
            if (!bar) return;
            for (const id of [...selected]) if (!orders.some(o => o.id === id)) selected.delete(id);
            body.querySelectorAll('.order-sel').forEach(cb => { cb.checked = selected.has(cb.dataset.sel); });
            const shown = [...body.querySelectorAll('.order-sel')];
            const all = document.getElementById('order-sel-all');
            if (all) {
                const n = shown.filter(cb => cb.checked).length;
                all.checked = n > 0 && n === shown.length;
                all.indeterminate = n > 0 && n < shown.length;
            }
            bar.hidden = !canBulk || !selected.size;
            document.body.classList.toggle('orders-bulk-open', !bar.hidden);
            if (bar.hidden) return;
            bar.innerHTML = `
                <span class="orders-bulk-count">${selected.size} selected</span>
                ${bulkNote && !bulkBusy ? `<span class="orders-bulk-note">${escHtml(bulkNote)}</span>` : ''}
                ${bulkBusy ? `<span class="orders-bulk-busy">${escHtml(bulkBusy)}</span>` : `
                <span class="orders-bulk-label">Set status</span>
                <span class="orders-bulk-stages">${STATUS_STAGES.map(st => `<button type="button" class="orders-bulk-btn" data-bulk-status="${st.value}"><i class="orders-bulk-dot" style="background:${STATUS_COLOURS[st.value] || '#94a3b8'}"></i>${escHtml(statusLabelForRole(st.value) || st.label)}</button>`).join('')}</span>
                <button type="button" class="btn-link orders-bulk-clear" data-bulk-clear>Clear</button>`}`;
        }
        async function bulkSetStatus(status) {
            const ids = [...selected];
            const picked = orders.filter(o => ids.includes(o.id) && o.status !== status);
            const label = (STATUS_STAGES.find(st => st.value === status) || {}).label || status;
            if (!picked.length) { showToast(`Already ${label}`); return; }
            if (status === 'void') {
                const invoiced = picked.filter(o => o.xeroInvoiceNumber).map(o => o.xeroInvoiceNumber);
                if (!confirm(`Void ${picked.length} order${picked.length === 1 ? '' : 's'}?\n\nThey come off sales history and stock, and can't be sent to Xero. Change the status back to undo.${invoiced.length ? `\n\nTheir Xero invoices (${invoiced.join(', ')}) are not changed — void them in Xero too.` : ''}`)) return;
            } else if (!confirm(`Set ${picked.length} order${picked.length === 1 ? '' : 's'} to ${label}?`)) return;
            const failed = [];
            for (let i = 0; i < picked.length; i++) {
                bulkBusy = `Updating ${i + 1} of ${picked.length}…`;
                drawBulkBar();
                const o = picked[i];
                try {
                    const updated = await api('/api/orders/' + o.id, {
                        method: 'PATCH',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ status, event: { action: 'Status changed', detail: `${picked.length} orders at once` } }),
                    });
                    Object.assign(o, updated);
                } catch (err) {
                    failed.push(`${o.id}: ${err.message}`);
                }
            }
            bulkBusy = '';
            const done = picked.length - failed.length;
            // Untick every order now at that status (including any that already were).
            for (const id of [...selected]) if (orders.find(x => x.id === id)?.status === status) selected.delete(id);
            renderTable();
            bulkNote = failed.length ? `${done} of ${picked.length} set to ${label}. Still ticked, not changed: ${failed.join(' · ')}` : '';
            drawBulkBar();
            if (!failed.length) showToast(`${done} order${done === 1 ? '' : 's'} set to ${label}`);
        }
        document.getElementById('orders-bulk')?.addEventListener('click', e => {
            if (bulkBusy) return;
            bulkNote = '';
            const b = e.target.closest('[data-bulk-status]');
            if (b) { bulkSetStatus(b.dataset.bulkStatus); return; }
            if (e.target.closest('[data-bulk-clear]')) { selected.clear(); drawBulkBar(); }
        });
        body.addEventListener('change', e => {
            const cb = e.target.closest('.order-sel');
            if (cb) { cb.checked ? selected.add(cb.dataset.sel) : selected.delete(cb.dataset.sel); drawBulkBar(); return; }
            if (e.target.id === 'order-sel-all') {
                const on = e.target.checked;
                body.querySelectorAll('.order-sel').forEach(c => { on ? selected.add(c.dataset.sel) : selected.delete(c.dataset.sel); });
                drawBulkBar();
            }
        });

        ['filter-customer', 'filter-branch', 'filter-status'].forEach(id => {
            const el = document.getElementById(id);
            el?.addEventListener('input', renderTable);
            el?.addEventListener('change', renderTable);
        });
        // Column picker — toggle optional cost columns, persist, re-render.
        document.querySelectorAll('.orders-col-menu [data-col]').forEach(cb => {
            cb.addEventListener('change', () => {
                const keys = [...document.querySelectorAll('.orders-col-menu [data-col]:checked')].map(x => x.dataset.col);
                setOrderCols(keys);
                renderTable();
            });
        });

        document.getElementById('filter-clear')?.addEventListener('click', () => {
            document.getElementById('filter-customer').value = '';
            document.getElementById('filter-branch').value = '';
            document.getElementById('filter-status').value = '';
            renderTable();
        });

        // Mobile-only filter disclosure. Toggle button is hidden on desktop
        // (filter bar always visible there). On narrow viewports the bar
        // starts collapsed; tapping the toggle expands it and updates the
        // aria-expanded state for screen readers.
        const filterToggle = document.getElementById('orders-filters-toggle');
        const filterBar    = document.getElementById('orders-filter-bar');
        if (filterToggle && filterBar) {
            filterToggle.addEventListener('click', () => {
                const expanded = filterBar.classList.toggle('orders-filter-bar--open');
                filterToggle.setAttribute('aria-expanded', String(expanded));
            });
        }

        if (!xeroConnected) {
            body.insertAdjacentHTML('beforebegin', xeroConnectBanner());
        }

        function renderOrdersTable(els) {
            if (!els.length) {
                body.innerHTML = `
                <div class="orders-empty">
                    <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="#94a3b8" stroke-width="1.5">
                        <path d="M9 5H7a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2"/>
                        <rect x="9" y="3" width="6" height="4" rx="1"/>
                        <line x1="9" y1="12" x2="15" y2="12"/>
                        <line x1="9" y1="16" x2="12" y2="16"/>
                    </svg>
                    <p>${orders.length ? 'No orders match the current filter.' : 'No orders yet. <a href="#orders/new">Create the first one.</a>'}</p>
                </div>`;
                return;
            }
            const cols = ORDER_COLS.filter(c => getOrderCols().includes(c.key));
            const colHead = cols.map(c => `<th class="order-num">${escHtml(c.label)}</th>`).join('');
            body.innerHTML = `
            <div class="orders-table-wrap">
                <table class="orders-table">
                    <thead>
                        <tr>
                            <th>${canBulk ? '<input type="checkbox" class="order-sel-all" id="order-sel-all" aria-label="Select every order shown">' : ''}Order</th>
                            <th>Customer</th>
                            <th>Ship To</th>
                            <th>PO</th>
                            <th>Date</th>
                            <th>Total</th>
                            ${colHead}
                            <th>Status</th>
                            <th class="order-xero">Xero</th>
                            <th></th>
                        </tr>
                    </thead>
                    <tbody>
                        ${els.map(o => {
                            return `
                        <tr class="order-row" data-id="${o.id}">
                            <td class="order-id">${canBulk ? `<input type="checkbox" class="order-sel" data-sel="${escHtml(o.id)}" aria-label="Select ${escHtml(o.id)}"${selected.has(o.id) ? ' checked' : ''}>` : ''}${o.id}</td>
                            <td>${escHtml(o.customer.name)}</td>
                            <td class="order-ship-to">${escHtml(o.shipTo?.branch || '—')}</td>
                            <td class="order-po">${escHtml(o.poNumber || '—')}</td>
                            <td class="order-date">${fmtDate(o.createdAt)}</td>
                            <td class="order-total">$${fmt(orderTotal(o))}</td>
                            ${cols.map(c => `<td class="order-num">${c.get(o)}</td>`).join('')}
                            <td class="order-status-cell">${statusBadge(o.status)}${o.paidAt ? '<span class="paid-badge" title="Paid">✓ Paid</span>' : ''}${!o.xeroInvoiceNumber && o.status !== 'void' && orderMissingFreight(o)
                                ? '<span class="paid-badge" style="background:#fff4e5;color:#9a4b00;border:1px solid #f0c38e;" title="Product lines but no courier/freight line — add one before pushing to Xero (unless pickup)">🚚 No freight</span>'
                                : ''}</td>
                            <td class="order-xero">${o.xeroInvoiceNumber
                                ? `<span class="xero-inv-num">${escHtml(o.xeroInvoiceNumber)}</span>`
                                : '<span class="xero-pending">—</span>'}</td>
                            <td class="order-actions-col">
                                <div class="row-actions">
                                    <a class="row-action-btn" href="#orders/${o.id}" title="Packing slip" onclick="event.stopPropagation()">
                                        <svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>
                                    </a>
                                    <button class="row-action-btn"
                                        title="Delivery address"
                                        data-pa-to="${escHtml(o.shipTo?.branch || o.customer.name)}"
                                        data-pa-addr="${escHtml(o.shipTo?.address || '')}"
                                        data-pa-ref="${escHtml(o.xeroInvoiceNumber || o.id)}"
                                        data-pa-id="${o.id}"
                                        data-pa-po="${escHtml(o.poNumber || '')}">
                                        <svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="1" y="6" width="14" height="11" rx="1"/><path d="M15 9h4l3 3v5h-7"/><circle cx="5.5" cy="18.5" r="2"/><circle cx="18.5" cy="18.5" r="2"/></svg>
                                    </button>
                                    ${o.status === 'dispatched'
                                        ? `<span class="row-action-btn row-action-btn--dim" title="Dispatched">
                                            <svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="5 12 10 17 19 8"/></svg>
                                          </span>`
                                        : `<button class="row-action-btn" title="Mark as dispatched" data-dispatch-order="${o.id}">
                                            <svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="5" y1="12" x2="19" y2="12"/><polyline points="12 5 19 12 12 19"/></svg>
                                          </button>`}
                                    <div class="overflow-menu">
                                        <button class="row-action-btn overflow-trigger" title="More actions" onclick="event.stopPropagation();this.closest('.overflow-menu').classList.toggle('open')">•••</button>
                                        <div class="overflow-dropdown">
                                            ${o.xeroInvoiceId
                                                ? `<a href="https://go.xero.com/AccountsReceivable/Edit.aspx?InvoiceID=${encodeURIComponent(o.xeroInvoiceId)}" target="_blank" rel="noopener" class="overflow-item xero-only">Go to Xero invoice ${escHtml(o.xeroInvoiceNumber || '')} ↗</a>
                                                   <hr class="overflow-divider xero-only">`
                                                : ''}
                                            <div class="overflow-section overflow-section--slip">Send Packing Slip</div>
                                            ${printerMenuItems('slip', { indent: true, orderId: o.id })}
                                            <button class="overflow-item overflow-indent" data-download-slip="${o.id}">Download as PDF</button>
                                            <hr class="overflow-divider">
                                            ${printerMenuItems('address', { prefix: 'Send Address to ', orderId: o.id })}
                                            <hr class="overflow-divider">
                                            <button class="overflow-item overflow-danger" data-delete-order="${o.id}">Delete</button>
                                        </div>
                                    </div>
                                </div>
                            </td>
                        </tr>`;
                        }).join('')}
                    </tbody>
                </table>
            </div>`;
        }

        // Delegated events on body — survive re-renders of body.innerHTML
        body.addEventListener('click', e => {
            // Row-level send-to-printer (slip / address) via PrintNode
            const sendBtn = e.target.closest('[data-print-doc][data-order-id]');
            if (sendBtn) {
                const orderId   = sendBtn.dataset.orderId;
                const doc       = sendBtn.dataset.printDoc;
                const printerId = Number(sendBtn.dataset.printId);
                const label     = sendBtn.dataset.printLabel || ('Printer #' + printerId);
                const order     = orders.find(o => o.id === orderId);
                if (!order) return;
                if (doc === 'slip')    sendSlipToPrinter(order, sendBtn, { printerId, label });
                if (doc === 'address') sendAddressToPrinter(order, sendBtn, { printerId, label });
                return;
            }
            // Row-level download packing slip as PDF
            const downloadBtn = e.target.closest('[data-download-slip]');
            if (downloadBtn) {
                const order = orders.find(o => o.id === downloadBtn.dataset.downloadSlip);
                if (order) downloadSlipAsPdf(order, downloadBtn);
                return;
            }
            // Browser-print delivery address (truck icon + any other data-pa-id button)
            const printBtn = e.target.closest('[data-pa-id]');
            if (printBtn) {
                printAddressPopup({
                    id:                printBtn.dataset.paId,
                    shipTo:            { branch: printBtn.dataset.paTo, address: printBtn.dataset.paAddr },
                    customer:          { name: printBtn.dataset.paTo },
                    xeroInvoiceNumber: printBtn.dataset.paRef !== printBtn.dataset.paId ? printBtn.dataset.paRef : null,
                    poNumber:          printBtn.dataset.paPo || '',
                });
                return;
            }
            const deleteBtn = e.target.closest('[data-delete-order]');
            if (deleteBtn) {
                const orderId = deleteBtn.dataset.deleteOrder;
                if (!confirm(`Delete order ${orderId}? This cannot be undone.`)) return;
                api('/api/orders/' + orderId, { method: 'DELETE' })
                    .then(() => { orders = orders.filter(o => o.id !== orderId); renderTable(); })
                    .catch(err => alert('Delete failed: ' + err.message));
                return;
            }
            // Mark as dispatched (right-arrow icon on each row)
            const dispatchBtn = e.target.closest('[data-dispatch-order]');
            if (dispatchBtn) {
                const orderId = dispatchBtn.dataset.dispatchOrder;
                api('/api/orders/' + orderId, {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ status: 'dispatched' }),
                }).then(() => {
                    const o = orders.find(x => x.id === orderId);
                    if (o) o.status = 'dispatched';
                    renderTable();
                    showToast(`Order ${orderId} marked as dispatched`);
                }).catch(err => showToast('Update failed: ' + err.message));
                return;
            }
            if (e.target.closest('.overflow-menu')) return;
            if (e.target.closest('.order-sel, .order-sel-all')) return;   // ticking a row doesn't open it
            const row = e.target.closest('tr.order-row');
            if (row) {
                // Admin defaults to the edit form; warehouse to the packing slip.
                const suffix = isWarehouseRole() ? '' : '/edit';
                location.hash = 'orders/' + row.dataset.id + suffix;
            }
        });

        renderTable();

        // ── Xero payment reconciliation ──
        // Stamps paidAt on orders whose Xero invoice is fully paid. Fulfilment
        // status is untouched. The endpoint self-throttles to one Xero call
        // per 5 min, so the on-load call is cheap; the button forces a refresh.
        async function reconcilePayments(bust) {
            return api('/api/xero/reconcile-payments' + (bust ? '?bust=1' : ''), { method: 'POST' });
        }
        async function refreshAfterReconcile(r, opts = {}) {
            if (r && r.marked > 0) {
                try { orders = await api('/api/orders'); renderTable(); } catch (_) {}
                showToast(`${r.marked} order${r.marked === 1 ? '' : 's'} marked paid from Xero`);
            } else if (opts.announceNoop) {
                showToast('No new payments in Xero');
            }
        }

        if (xeroConnected) {
            const syncBtn = document.getElementById('orders-sync-pay');
            if (syncBtn) {
                syncBtn.style.display = '';
                syncBtn.addEventListener('click', async () => {
                    syncBtn.disabled = true;
                    const label = syncBtn.textContent;
                    syncBtn.textContent = 'Syncing…';
                    try {
                        await refreshAfterReconcile(await reconcilePayments(true), { announceNoop: true });
                    } catch (e) {
                        showToast('Payment sync failed: ' + (e.message || 'Xero error'));
                    } finally {
                        syncBtn.disabled = false; syncBtn.textContent = label;
                    }
                });
            }
            // Remittance PDF → credit notes + batch payment in Xero (admin only).
            const remBtn = document.getElementById('orders-remittance');
            if (remBtn && !isWarehouseRole() && typeof Remittance !== 'undefined') {
                remBtn.style.display = '';
                remBtn.addEventListener('click', () => Remittance.open({
                    onApplied: () => reconcilePayments(true).then(r => refreshAfterReconcile(r)).catch(() => {}),
                }));
            }
            // Automatic, non-blocking reconcile on load.
            reconcilePayments(false).then(r => refreshAfterReconcile(r)).catch(() => {});
        }
    }

    // ── Customer section HTML (shared by new + edit forms) ──
    function customerSectionHtml(customers, selectedName = '', selectedId = '', selectedIsExport = false) {
        const presetMatch = selectedIsExport
            ? CUSTOMER_PRESETS.find(p => p.key === 'export')
            : CUSTOMER_PRESETS.find(p =>
                selectedName && p.xeroName && (
                    selectedName.toLowerCase() === p.xeroName.toLowerCase() ||
                    selectedName.toLowerCase().includes(p.label.toLowerCase())
                )
            );
        const selectedKey = presetMatch ? presetMatch.key : (selectedName ? 'other' : '');

        const radios = CUSTOMER_PRESETS.map(p => `
            <label class="customer-preset-opt ${selectedKey === p.key ? 'selected' : ''}">
                <input type="radio" name="customer-preset" value="${p.key}" ${selectedKey === p.key ? 'checked' : ''}>
                <span>${p.label}</span>
            </label>`).join('') + `
            <label class="customer-preset-opt ${selectedKey === 'other' ? 'selected' : ''}">
                <input type="radio" name="customer-preset" value="other" ${selectedKey === 'other' ? 'checked' : ''}>
                <span>Other</span>
            </label>`;

        const otherOrExport = selectedKey === 'other' || selectedKey === 'export';
        const otherDisplay = otherOrExport ? '' : 'none';
        const searchValue = otherOrExport ? selectedName : '';
        const searchPlaceholder = selectedKey === 'export' ? 'Customer / company name' : 'Search customers…';

        const otherSearch = customers.length
            ? `<div class="customer-search-wrap">
                <input type="text" id="customer-search" placeholder="${searchPlaceholder}" autocomplete="off" value="${escHtml(searchValue)}">
                <div id="customer-dropdown" class="customer-dropdown" style="display:none"></div>
               </div>`
            : `<input type="text" id="customer-search" placeholder="${searchPlaceholder}" value="${escHtml(searchValue)}">`;

        return `
        <div class="customer-presets">${radios}</div>
        <div id="customer-other-wrap" style="display:${otherDisplay};margin-top:10px">
            ${otherSearch}
        </div>
        <input type="hidden" id="customer-id" value="${escHtml((selectedKey === 'other' || selectedKey === 'export') ? selectedId : '')}">
        <input type="hidden" id="customer-name-val" value="${escHtml(selectedName)}">
        <input type="hidden" id="customer-is-export" value="${selectedIsExport ? '1' : ''}">`;
    }

    // The Xero contact behind a preset chip: exact name, then a name that
    // contains it, then the account number — only when the preset has one
    // (a blank code matched the first contact with no account number).
    function presetContactId(preset, customers) {
        const want = preset.xeroName.toLowerCase();
        const code = (preset.xeroCode || '').toUpperCase();
        const match = customers.find(c => c.name.toLowerCase() === want)
            || customers.find(c => c.name.toLowerCase().includes(want))
            || (code ? customers.find(c => (c.accountNumber || '').toUpperCase() === code) : null);
        return match ? match.xeroContactId : '';
    }

    function wireCustomerSection(customers) {
        wireGstToggle();
        document.querySelectorAll('input[name="customer-preset"]').forEach(radio => {
            radio.addEventListener('change', () => {
                const otherWrap = document.getElementById('customer-other-wrap');
                const idInput = document.getElementById('customer-id');
                const nameInput = document.getElementById('customer-name-val');
                // Update selected styling
                document.querySelectorAll('.customer-preset-opt').forEach(l => l.classList.remove('selected'));
                radio.closest('.customer-preset-opt').classList.add('selected');

                const exportInput = document.getElementById('customer-is-export');
                setZeroRated(radio.value === 'export');
                if (radio.value === 'export') {
                    otherWrap.style.display = '';
                    idInput.value = '';
                    nameInput.value = '';
                    if (exportInput) exportInput.value = '1';
                    const searchInput = document.getElementById('customer-search');
                    if (searchInput) { searchInput.placeholder = 'Customer / company name'; searchInput.value = ''; searchInput.focus(); }
                    return;
                }
                if (exportInput) exportInput.value = '';

                if (radio.value === 'other') {
                    otherWrap.style.display = '';
                    idInput.value = '';
                    nameInput.value = '';
                    const searchInput = document.getElementById('customer-search');
                    if (searchInput) searchInput.placeholder = 'Search customers…';
                    document.getElementById('customer-search')?.focus();
                    return;
                }

                otherWrap.style.display = 'none';
                const preset = CUSTOMER_PRESETS.find(p => p.key === radio.value);
                nameInput.value = preset.xeroName;

                // Match by exact xeroName first, then partial, then xeroCode
                idInput.value = presetContactId(preset, customers);
            });
        });

        // If "Other" is pre-selected, wire up the search
        if (customers.length) wireCustomerSearch(customers);

        // If a preset is already checked (edit mode pre-population), set the hidden fields
        const checked = document.querySelector('input[name="customer-preset"]:checked');
        if (checked && checked.value !== 'other' && checked.value !== 'export') {
            const preset = CUSTOMER_PRESETS.find(p => p.key === checked.value);
            if (preset) {
                document.getElementById('customer-id').value = presetContactId(preset, customers);
                document.getElementById('customer-name-val').value = preset.xeroName;
            }
        }
    }

    // ── New order form ──
    async function renderNew(container) {
        container.innerHTML = `
        <div class="view-header">
            <div>
                <h1 class="view-title">New Order</h1>
            </div>
            <div class="view-header-actions">
                <label class="btn-secondary" title="Extract a customer's PO PDF into this form">
                    📄 Import PO (PDF)
                    <input type="file" id="po-import-file" accept="application/pdf,.pdf" style="display:none">
                </label>
                <a href="#orders" class="btn-secondary">← Back to Orders</a>
            </div>
        </div>
        <div id="po-import-status" class="po-import-status" hidden></div>
        <div id="new-order-body"><div class="orders-loading">Loading…</div></div>`;

        await checkXeroStatus();

        let customers = [], catalogStores = [], catalogItems = [];
        try {
            if (xeroConnected) customers = await loadCustomers();
        } catch (e) { /* manual entry fallback */ }
        try { catalogStores = await loadCatalogStores(true); } catch (e) { /* optional */ }
        try { catalogItems = await api('/api/catalog/items?bust=1'); } catch (e) { /* optional */ }

        // Compute next sequential PKS ID for pre-population
        let nextOrderNum = '';
        try {
            const allOrders = await api('/api/orders');
            let max = 0;
            for (const o of (allOrders || [])) {
                const m = (o.id || '').match(/^PKS-(\d+)$/);
                if (m) max = Math.max(max, parseInt(m[1]));
            }
            nextOrderNum = String(max + 1).padStart(4, '0');
        } catch (e) { /* non-critical */ }

        const body = document.getElementById('new-order-body');
        if (!xeroConnected) body.insertAdjacentHTML('beforebegin', xeroConnectBanner());

        body.innerHTML = orderFormHtml({ customers, catalogStores, submitLabel: 'Create Order', nextOrderNum });

        wireOrderForm({ customers, catalogStores, catalogItems });
        document.getElementById('submit-order-btn').addEventListener('click', () => submitNewOrder());
        wirePoImport({ catalogStores, catalogItems });
    }

    // ── Import a customer PO PDF → pre-fill the New Order form (review first) ──
    function wirePoImport({ catalogStores, catalogItems }) {
        const input = document.getElementById('po-import-file');
        if (!input) return;
        const status = document.getElementById('po-import-status');
        const setStatus = (msg, cls = '') => {
            if (!status) return;
            status.className = 'po-import-status' + (cls ? ' ' + cls : '');
            status.textContent = msg;
            status.hidden = !msg;
        };

        input.addEventListener('change', async () => {
            const file = input.files && input.files[0];
            input.value = ''; // allow re-picking the same file
            if (!file) return;
            setStatus('Reading the PO with AI…', 'po-import-status--busy');
            try {
                const dataUrl = await new Promise((res, rej) => {
                    const r = new FileReader();
                    r.onload = () => res(String(r.result));
                    r.onerror = () => rej(new Error('Could not read the file'));
                    r.readAsDataURL(file);
                });
                const base64 = dataUrl.split(',')[1] || '';
                const resp = await api('/api/orders/extract-pdf', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ data: base64, mediaType: file.type || 'application/pdf' }),
                    timeout: 60000, // extraction can take a while
                });
                applyPoFields(resp.fields || {}, { catalogStores, catalogItems });
                setStatus('Imported from PO — review every field (customer, store, SKUs) before creating.', 'po-import-status--ok');
            } catch (e) {
                setStatus('PO import failed: ' + e.message, 'po-import-status--err');
            }
        });
    }

    // Match an extracted line description to a catalogue item (so we set our
    // SKU + kg-per-unit rather than the customer's code). Fuzzy: exact name,
    // then type + size keywords.
    function matchCatalogItem(desc, catalogItems) {
        const d = String(desc || '').toLowerCase();
        if (!d || !Array.isArray(catalogItems)) return null;
        let m = catalogItems.find(i => (i.name || '').toLowerCase() === d);
        if (m) return m;
        const type = /eco/.test(d) ? 'ecoTies' : /bundl/.test(d) ? 'bundles' : /loose/.test(d) ? 'loose' : null;
        const size = /\b10\s*kg\b/.test(d) ? 'tenKg' : /\b1\s*kg\b/.test(d) ? 'oneKg' : null;
        if (type && size) m = catalogItems.find(i => i.type === type && i.size === size);
        return m || null;
    }

    function applyPoFields(f, { catalogStores, catalogItems }) {
        const set = (id, v) => { const el = document.getElementById(id); if (el != null && v != null && v !== '') el.value = v; };
        set('customer-search', f.customerName);
        set('po-number', f.poNumber);
        set('ship-address', f.shipToAddress);
        set('ship-city', f.shipToCity);
        set('ship-postcode', f.shipToPostcode);
        set('packing-notes', f.notes);
        const fm = document.getElementById('fulfilment-method');
        if (fm && (f.fulfilment === 'pickup' || f.fulfilment === 'courier')) fm.value = f.fulfilment;

        // Ship-to branch + try to resolve to a store (fills storeId/zones so
        // freight works). Fall back to the extracted branch/customer text.
        const branchText = [f.customerName, f.branch].filter(Boolean).join(' - ') || f.branch || '';
        set('ship-branch', branchText || f.customerName || '');
        const store = (f.storeId && (catalogStores || []).find(s => s.id === f.storeId))
            || resolveStore({ shipTo: { branch: branchText || f.branch || f.customerName || '' } }, catalogStores || []);
        if (store) {
            set('ship-branch', [store.customer, store.branch].filter(Boolean).join(' - '));
            const s = id => { const el = document.getElementById(id); return el; };
            if (s('ship-storeid')) s('ship-storeid').value = store.id || '';
            if (store.city)     set('ship-city', store.city);
            if (store.postcode) set('ship-postcode', store.postcode);
            if (store.zoneCourier && s('ship-zone-courier')) s('ship-zone-courier').value = store.zoneCourier;
            if (store.zoneFreight && s('ship-zone-freight')) s('ship-zone-freight').value = store.zoneFreight;
            if (store.pickup && fm) fm.value = 'pickup'; // pickup store overrides
        }
        paintStoreDot(catalogStores);
        const isPickup = fm && fm.value === 'pickup';

        // Rebuild line items from the PO. Clear existing rows first.
        const tbody = document.getElementById('line-items-body');
        if (tbody) tbody.innerHTML = '';
        const lines = Array.isArray(f.lines) ? f.lines : [];
        for (const l of lines) {
            // The server matched the line (customer code, SKU, description);
            // fall back to the description here if it didn't.
            const item = (l.sku && (catalogItems || []).find(i => i.id === l.sku)) || matchCatalogItem(l.description, catalogItems);
            addLineItem(catalogItems, {
                sku: item ? item.id : '',
                description: item ? item.name : (l.description || ''),
                quantity: Number(l.quantity) || 0,
                unitPrice: item && item.defaultPrice != null && (l.unitPrice == null) ? item.defaultPrice : (Number(l.unitPrice) || 0),
                kgPerUnit: item && item.kgPerUnit != null ? item.kgPerUnit : undefined,
            });
        }
        if (!lines.length && tbody) addLineItem(catalogItems); // keep one blank row
        if (!isPickup) recalcFreight(); // don't auto-add freight to a pickup order
        updateFormTotal();
    }

    // ── Edit order form ──
    async function renderEdit(container, orderId) {
        container.innerHTML = `<div id="new-order-body"><div class="orders-loading">Loading…</div></div>`;

        await checkXeroStatus();

        let order, customers = [], catalogStores = [], catalogItems = [];
        try {
            order = await api('/api/orders/' + orderId);
        } catch (e) {
            document.getElementById('new-order-body').innerHTML =
                `<div class="orders-error">${e.message}</div>`;
            return;
        }
        try { if (xeroConnected) customers = await loadCustomers(); } catch (e) {}
        try { catalogStores = await loadCatalogStores(); } catch (e) {}
        try { catalogItems = await api('/api/catalog/items?bust=1'); } catch (e) {}

        // Opening the edit view counts as reviewing — auto-advance new → reviewed
        // (matches the old detail-view behaviour now that detail is gone for admin).
        if (order.status === 'new') {
            order.status = 'reviewed';
            api('/api/orders/' + orderId, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ status: 'reviewed' }),
            }).catch(() => {});
        }

        // Render the Xero-not-connected banner once at the top of the container.
        // renderEditBody can be called repeatedly (after each save) so don't
        // inject the banner from there or it'll duplicate.
        if (!xeroConnected) {
            const container = document.getElementById('new-order-body');
            container?.insertAdjacentHTML('beforebegin', xeroConnectBanner());
        }

        renderEditBody(order, customers, catalogStores, catalogItems);
    }

    // Pulled out so submitEditOrder can re-render after save without re-fetching
    // customers/catalog (those don't change between saves).
    function renderEditBody(order, customers, catalogStores, catalogItems) {
        const body = document.getElementById('new-order-body');
        if (!body) return;

        const xeroWarn = order.xeroInvoiceId
            ? `<div class="form-warn xero-only">This order has already been pushed to Xero (${escHtml(order.xeroInvoiceNumber)}). Editing it here will not update the Xero invoice.</div>`
            : '';

        const formHtml = orderFormHtml({
            customers,
            catalogStores,
            submitLabel: 'Save Changes',
            defaults: order,
        });

        // Promote the Xero push whenever an order still lacks an invoice —

        body.innerHTML = `
        <!-- Action bar (hidden when printing) -->
        <div class="order-actions no-print">
            <div class="order-actions-left">
                <a href="#orders" class="btn-secondary btn-sm">← Orders</a>
                <select id="order-status-sel" class="order-status-sel">
                    ${statusStageOptions(order)}
                </select>
            </div>
            <div class="order-actions-right" id="action-btns">
                ${actionButtons(order, xeroConnected)}
            </div>
        </div>

        <div class="edit-with-preview">
            <div class="edit-form-col">${xeroWarn}${formHtml}</div>
            <aside class="edit-preview" aria-label="Packing slip preview">
                <div class="edit-preview-label no-print">Packing slip</div>
                <div class="edit-preview-scaler">
                    <div class="packing-slip" id="packing-slip">${slipBodyHTML(order)}</div>
                </div>
            </aside>
        </div>

        ${renderEventLog(order.events || [])}`;

        wireOrderForm({ customers, catalogStores, catalogItems, defaults: order });
        wireDetailButtons(order);
        document.getElementById('submit-order-btn').addEventListener('click',
            () => submitEditOrder(order.id, customers, catalogStores, catalogItems));
    }

    // ── Shared order form HTML ──
    function orderFormHtml({ customers, catalogStores, submitLabel, defaults = {}, nextOrderNum = '' }) {
        // Strip the prefix to show just the numeric portion in the input
        const numericId = defaults.id
            ? defaults.id.replace(/^(?:PKS|ORD)-(?:\d{4}-)?/, '')
            : nextOrderNum;
        return `
        <form id="new-order-form" class="order-form" onsubmit="return false">
            <!-- Customer + Ship To grouped -->
            <section class="form-section">
                <h2 class="form-section-title">Customer & Ship To</h2>
                <div class="form-row" style="align-items:flex-start">
                    <div class="form-field" style="flex:2;min-width:0">
                        <label>Branch / Store</label>
                        ${catalogStores.length ? `
                        <div class="customer-search-wrap">
                            <input type="text" id="ship-branch" class="ostore-input" placeholder="Search stores…" autocomplete="off" value="${escHtml(defaults.shipTo?.branch || '')}">
                            <span id="ship-store-dot" class="ostore-dot" tabindex="0"></span>
                            <div id="store-dropdown" class="customer-dropdown" style="display:none"></div>
                        </div>` : `
                        <input type="text" id="ship-branch" placeholder="e.g. Martinborough Branch" value="${escHtml(defaults.shipTo?.branch || '')}">`}
                    </div>
                    <div class="form-field" style="flex:1;min-width:0">
                        <label>Customer</label>
                        ${customerSectionHtml(customers, defaults.customer?.name || '', defaults.customer?.xeroContactId || '', defaults.customer?.isExport || false)}
                    </div>
                </div>
                <div class="form-row">
                    <div class="form-field">
                        <label>Delivery address <span class="form-hint">optional</span></label>
                        <textarea id="ship-address" rows="3" placeholder="Street address…">${escHtml(defaults.shipTo?.address || '')}</textarea>
                    </div>
                </div>
                <!-- Structured ship-to captured silently for the (currently hidden)
                     courier integration; no visible courier UI. -->
                <input type="hidden" id="fulfilment-method" value="${escHtml(defaults.fulfilmentMethod || 'courier')}">
                <input type="hidden" id="ship-phone" value="${escHtml(defaults.shipTo?.phone || '')}">
                <input type="hidden" id="ship-storeid" value="${escHtml(defaults.shipTo?.storeId || '')}">
                <input type="hidden" id="ship-city" value="${escHtml(defaults.shipTo?.city || '')}">
                <input type="hidden" id="ship-postcode" value="${escHtml(defaults.shipTo?.postcode || '')}">
                <input type="hidden" id="ship-zone-courier" value="${escHtml(defaults.shipTo?.zoneCourier || '')}">
                <input type="hidden" id="ship-zone-freight" value="${escHtml(defaults.shipTo?.zoneFreight || '')}">
            </section>

            <!-- Reference -->
            <section class="form-section">
                <h2 class="form-section-title">Reference</h2>
                <div class="form-row">
                    <div class="form-field" style="flex:1">
                        ${defaults.id ? '<label>Order Number</label>' : `<label>Order Number</label>
                        <div class="onum-seg" role="radiogroup" aria-label="How this order is numbered">
                            <button type="button" class="on" data-onum="auto" role="radio" aria-checked="true">Automatic</button>
                            <button type="button" data-onum="manual" role="radio" aria-checked="false">Manual</button>
                            <button type="button" data-onum="xero" role="radio" aria-checked="false">From Xero</button>
                        </div>`}
                        <div class="order-num-wrap">
                            <span class="order-num-prefix">PKS-</span>
                            <input type="text" id="order-number" placeholder="${defaults.id ? '' : '…'}" pattern="[0-9]*" inputmode="numeric"
                                value="${escHtml(numericId)}"${defaults.id ? ' readonly style="background:#f8fafc;color:#64748b"' : ' readonly'}>
                        </div>
                        <span class="form-hint xero-only" style="display:block;margin-top:4px">Xero invoice: INV-<span id="order-num-preview">${numericId || '…'}</span></span>
                    </div>
                    <div class="form-field" style="flex:1">
                        <label>PO Number <span class="form-hint">optional</span></label>
                        <input type="text" id="po-number" placeholder="e.g. PO-12345" value="${escHtml(defaults.poNumber || '')}">
                    </div>
                </div>
                ${defaults.id ? `<div class="form-row">
                    <label class="form-checkbox-row">
                        <input type="checkbox" id="xero-sourced"${defaults.xeroSourced ? ' checked' : ''}>
                        <span>Don't push to Xero — invoice was created in Xero, I'll link it manually</span>
                    </label>
                </div>` : '<input type="checkbox" id="xero-sourced" hidden>'}
            </section>

            <!-- Line Items -->
            <section class="form-section">
                <h2 class="form-section-title">Items</h2>
                <div class="line-items-wrap">
                    <table class="line-items-table">
                        <thead>
                            <tr>
                                <th style="flex:1.5">SKU</th>
                                <th style="flex:3">Description</th>
                                <th style="flex:1;text-align:right">Qty</th>
                                <th style="flex:1;text-align:right">Unit Price</th>
                                <th style="flex:1;text-align:right">Total</th>
                                <th style="flex:none;width:36px"></th>
                            </tr>
                        </thead>
                        <tbody id="line-items-body"></tbody>
                    </table>
                    <button type="button" id="add-line-btn" class="add-line-btn">+ Add line</button>
                </div>
                <div class="order-totals">
                    <div class="totals-row">
                        <span>Subtotal (excl. GST)</span>
                        <span id="form-total">$0.00</span>
                    </div>
                    <div class="totals-row">
                        <span class="ogst-label">GST
                            <span class="onum-seg ogst-seg" id="ogst-seg">
                                <button type="button" data-gst="15" class="${zeroRatedOf(defaults) ? '' : 'on'}">15%</button>
                                <button type="button" data-gst="0" class="${zeroRatedOf(defaults) ? 'on' : ''}">Zero-rated</button>
                            </span>
                        </span>
                        <span id="form-gst">$0.00</span>
                    </div>
                    <input type="hidden" id="order-zero-rated" value="${zeroRatedOf(defaults) ? '1' : ''}">
                    <div class="totals-row totals-grand totals-gst-border">
                        <span>Total incl. GST</span>
                        <span id="form-total-gst">$0.00</span>
                    </div>
                </div>
            </section>

            <!-- Packing Notes -->
            <section class="form-section">
                <h2 class="form-section-title">Packing Notes <span class="form-hint">optional</span></h2>
                <div class="form-field">
                    <textarea id="packing-notes" rows="3" placeholder="Any special handling, packaging instructions, or delivery notes…">${escHtml(defaults.packingNotes || '')}</textarea>
                </div>
            </section>

            <div class="form-actions">
                <div id="form-error" class="form-error" style="display:none"></div>
                <button type="button" id="submit-order-btn" class="btn-primary btn-lg">${submitLabel}</button>
            </div>
        </form>`;
    }

    // ── Wire form interactions (shared by new + edit) ──
    // New orders pick how they're numbered — the first digit says where the
    // number came from: Automatic 0-series (the Hub's counter), Manual
    // 1-series (from 1050), From Xero 2-series (an invoice made in Xero, which
    // is linked rather than pushed). See functions/api/orders/_numbers.js.
    function wireOrderNumbering() {
        const seg = document.querySelector('.onum-seg');
        const input = document.getElementById('order-number');
        const xeroBox = document.getElementById('xero-sourced');
        if (!seg || !input) return;
        const next = { auto: '', manual: '' };
        const typed = { manual: '', xero: '' };
        let mode = 'auto';
        const digits = id => String(id || '').replace(/^PKS-/, '');
        const show = m => {
            if (mode !== 'auto') typed[mode] = input.value.trim();
            mode = m;
            seg.querySelectorAll('button').forEach(b => { const on = b.dataset.onum === m; b.classList.toggle('on', on); b.setAttribute('aria-checked', on); });
            input.readOnly = m === 'auto';
            input.value = m === 'auto' ? next.auto : m === 'manual' ? (typed.manual || next.manual) : typed.xero;
            input.placeholder = m === 'xero' ? '2001' : '…';
            if (xeroBox) xeroBox.checked = m === 'xero';
            const preview = document.getElementById('order-num-preview');
            if (preview) preview.textContent = input.value || '…';
            if (m !== 'auto') input.focus();
        };
        seg.addEventListener('click', e => { const b = e.target.closest('button[data-onum]'); if (b && b.dataset.onum !== mode) show(b.dataset.onum); });
        api('/api/orders/next-number').then(n => {
            next.auto = digits(n.auto); next.manual = digits(n.manual);
            if (mode === 'auto' || (mode === 'manual' && !typed.manual && !input.value)) show(mode);
        }).catch(() => {});
    }

    function wireOrderForm({ customers, catalogStores, catalogItems, defaults = {} }) {
        wireCustomerSection(customers);
        _formCatalogItems = catalogItems || [];
        if (catalogStores.length) wireStoreSearch(catalogStores);

        // Live preview: PKS-1050 → INV-1050
        document.getElementById('order-number')?.addEventListener('input', e => {
            const preview = document.getElementById('order-num-preview');
            if (preview) preview.textContent = e.target.value.trim() || '…';
        });
        wireOrderNumbering();

        lineCount = 0;
        // Pre-populate existing lines or add a blank one
        const existingLines = defaults.lines || [];
        if (existingLines.length) {
            existingLines.forEach(l => addLineItem(catalogItems, l));
        } else {
            addLineItem(catalogItems);
        }

        document.getElementById('add-line-btn').addEventListener('click', () => addLineItem(catalogItems));
    }

    function wireCustomerSearch(customers) {
        const searchEl = document.getElementById('customer-search');
        const dropdown = document.getElementById('customer-dropdown');
        const idInput = document.getElementById('customer-id');
        const nameInput = document.getElementById('customer-name-val');
        if (!searchEl || !dropdown) return;

        const show = () => {
            const q = searchEl.value.toLowerCase().trim();
            const words = q.split(/\s+/).filter(Boolean);
            const matches = customers.filter(c => words.every(w => c.name.toLowerCase().includes(w))).slice(0, 10);
            if (!matches.length) { dropdown.style.display = 'none'; return; }
            dropdown.innerHTML = matches.map(c =>
                `<div class="customer-option" data-id="${c.xeroContactId}" data-name="${escHtml(c.name)}">${escHtml(c.name)}</div>`
            ).join('');
            dropdown.style.display = '';
        };
        searchEl.addEventListener('input', () => {
            nameInput.value = searchEl.value;
            idInput.value = '';
            show();
        });
        searchEl.addEventListener('focus', show);

        dropdown.addEventListener('mousedown', e => {
            const opt = e.target.closest('.customer-option');
            if (!opt) return;
            // Export orders can pick an existing Xero contact too; a typed name
            // that matches nothing is created in Xero on push.
            searchEl.value = opt.dataset.name;
            idInput.value = opt.dataset.id;
            nameInput.value = opt.dataset.name;
            dropdown.style.display = 'none';
        });

        document.addEventListener('click', e => {
            if (!e.target.closest('.customer-search-wrap')) dropdown.style.display = 'none';
        });
    }

    // The dot in the Branch / Store field: green when the order is linked to
    // a row in Catalogue → Stores (labels, freight zones, store sales), amber
    // when it isn't. Intake links it; typing unlinks it until a store is picked.
    function paintStoreDot(stores) {
        const dot = document.getElementById('ship-store-dot');
        if (!dot) return;
        const sid = document.getElementById('ship-storeid')?.value || '';
        const s = sid && (stores || []).find(x => x.id === sid);
        dot.classList.toggle('is-linked', !!s);
        dot.dataset.tip = s
            ? `Store: ${[s.customer, s.branch].filter(Boolean).join(' — ')}${s.zoneCourier ? ' · ' + s.zoneCourier : ''}`
            : 'Not linked to a store: pick one from the list';
    }

    function wireStoreSearch(stores) {
        const input = document.getElementById('ship-branch');
        const dropdown = document.getElementById('store-dropdown');
        if (!input || !dropdown) return;
        paintStoreDot(stores);

        input.addEventListener('input', () => {
            const sidEl = document.getElementById('ship-storeid');
            if (sidEl && sidEl.value) { sidEl.value = ''; paintStoreDot(stores); }
            const q = input.value.toLowerCase().trim();
            if (!q) { dropdown.style.display = 'none'; return; }
            // Match across customer/branch/city, sort alphabetically by
            // customer then branch so wholesalers with many branches return
            // a stable, predictable list. Cap is mostly a safety net — the
            // dropdown's max-height + overflow:auto handles long lists, so
            // it's fine to show everything that matches up to ~200 rows.
            const matches = stores.filter(s =>
                (s.customer || '').toLowerCase().includes(q) ||
                (s.branch || '').toLowerCase().includes(q) ||
                (s.city || '').toLowerCase().includes(q)
            ).sort((a, b) =>
                (a.customer || '').localeCompare(b.customer || '') ||
                (a.branch || '').localeCompare(b.branch || '')
            ).slice(0, 200);
            if (!matches.length) { dropdown.style.display = 'none'; return; }
            dropdown.innerHTML = matches.map(s => {
                const label = [s.customer, s.branch].filter(Boolean).join(' — ');
                // The stores endpoint returns the street column as `address`
                // (see functions/api/catalog/stores.js); reading
                // `s.streetAddress` was always undefined and silently
                // dropped the street line from the delivery address.
                const addr  = [s.address, s.city, s.postcode].filter(Boolean).join('\n');
                const displayName = [s.customer, s.branch].filter(Boolean).join(' - ');
                return `<div class="customer-option"
                    data-name="${escHtml(displayName)}"
                    data-addr="${escHtml(addr)}"
                    data-customer="${escHtml(s.customer || '')}"
                    data-accountid="${escHtml(s.accountId || '')}"
                    data-storeid="${escHtml(s.id || '')}"
                    data-street="${escHtml(s.address || '')}"
                    data-city="${escHtml(s.city || '')}"
                    data-postcode="${escHtml(s.postcode || '')}"
                    data-phone="${escHtml(s.phone || '')}"
                    data-zone-courier="${escHtml(s.zoneCourier || '')}"
                    data-zone-freight="${escHtml(s.zoneFreight || '')}">
                    ${escHtml(label)}<span class="store-city">${escHtml(s.city)}</span>
                </div>`;
            }).join('');
            dropdown.style.display = '';
        });

        dropdown.addEventListener('mousedown', e => {
            const opt = e.target.closest('.customer-option');
            if (!opt) return;
            input.value = opt.dataset.name;
            document.getElementById('ship-address').value = opt.dataset.addr;
            // Capture structured store fields so courier labels need no re-keying
            const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v || ''; };
            setVal('ship-storeid', opt.dataset.storeid);
            paintStoreDot(stores);
            setVal('ship-city', opt.dataset.city);
            setVal('ship-postcode', opt.dataset.postcode);
            setVal('ship-zone-courier', opt.dataset.zoneCourier);
            setVal('ship-zone-freight', opt.dataset.zoneFreight);
            if (opt.dataset.phone) setVal('ship-phone', opt.dataset.phone);
            // Picking a store is a fresh freight decision — re-enable auto-freight
            // even if the operator had removed it on the previous selection.
            const _lb = document.getElementById('line-items-body');
            if (_lb) delete _lb.dataset.freightSuppressed;
            recalcFreight(); // store zone changed → refresh the freight line
            const storeCustName = opt.dataset.customer || '';
            if (storeCustName) {
                // Try to match a preset radio button first
                const preset = CUSTOMER_PRESETS.find(p =>
                    storeCustName.toLowerCase() === p.xeroName.toLowerCase() ||
                    storeCustName.toLowerCase().includes(p.label.toLowerCase())
                );
                const radioToCheck = document.querySelector(
                    `input[name="customer-preset"][value="${preset ? preset.key : 'other'}"]`
                );
                if (radioToCheck && !radioToCheck.checked) {
                    radioToCheck.checked = true;
                    radioToCheck.dispatchEvent(new Event('change', { bubbles: true }));
                }
                // If matched "other", also fill the text field
                if (!preset) {
                    const customerSearch = document.getElementById('customer-search');
                    const customerNameVal = document.getElementById('customer-name-val');
                    if (customerSearch) customerSearch.value = storeCustName;
                    if (customerNameVal) customerNameVal.value = storeCustName;
                }
            }
            dropdown.style.display = 'none';
        });

        document.addEventListener('click', e => {
            if (!e.target.closest('.customer-search-wrap')) dropdown.style.display = 'none';
        });
    }

    let lineCount = 0;
    let _formCatalogItems = []; // items catalogue for the open order form (freight lookup)

    function getPriceForQty(item, qty) {
        // Use || (not ??) so a stored 0 falls through to the next field rather than returning 0
        const base = item.defaultPrice || item.unitPrice || item.price || 0;
        if (item.pb3Quantity && qty >= item.pb3Quantity) return item.pb3Price || base;
        if (item.pb2Quantity && qty >= item.pb2Quantity) return item.pb2Price || base;
        if (item.pb1Quantity && qty >= item.pb1Quantity) return item.pb1Price || base;
        return base;
    }

    function addLineItem(catalogItems = [], prefill = null) {
        const idx = lineCount++;
        const tbody = document.getElementById('line-items-body');
        const tr = document.createElement('tr');
        tr.className = 'line-item-row';
        tr.dataset.idx = idx;
        if (prefill?.kgPerUnit != null) tr.dataset.kgPerUnit = prefill.kgPerUnit;
        tr.innerHTML = `
            <td style="flex:1.5">
                <input type="text" class="line-sku" placeholder="e.g. PT-I-10" autocomplete="off" value="${escHtml(prefill?.sku || '')}">
            </td>
            <td style="flex:3">
                <input type="text" class="line-desc" placeholder="Product / description" required value="${escHtml(prefill?.description || '')}">
            </td>
            <td style="flex:1">
                <input type="number" class="line-qty" value="${prefill?.quantity ?? 1}" min="0" step="any" required>
            </td>
            <td style="flex:1">
                <input type="number" class="line-price" value="${prefill?.unitPrice ?? ''}" min="0" step="0.01" placeholder="0.00" required>
            </td>
            <td style="flex:1" class="line-total">$0.00</td>
            <td style="flex:none;width:36px">
                <button type="button" class="line-remove-btn" title="Remove">×</button>
            </td>`;

        tbody.appendChild(tr);

        const skuEl   = tr.querySelector('.line-sku');
        const descEl  = tr.querySelector('.line-desc');
        const qtyEl   = tr.querySelector('.line-qty');
        const priceEl = tr.querySelector('.line-price');
        const totalEl = tr.querySelector('.line-total');

        function updateRow() {
            const qty = parseFloat(qtyEl.value) || 0;
            if (tr._catalogItem) {
                priceEl.value = getPriceForQty(tr._catalogItem, qty).toFixed(2);
            }
            const price = parseFloat(priceEl.value) || 0;
            totalEl.textContent = '$' + fmt(qty * price);
            updateFormTotal();
        }

        // Flag a line red when its SKU/name doesn't correspond to the pricing
        // sheet — surfaces mismatched imports (e.g. Farmlands) to fix or alias.
        function validateRow() {
            // Size mismatch (SKU vs description) — independent of the pricing sheet.
            const ss = skuSizeFromCatalog(skuEl.value), ds = descSizeFrom(descEl.value);
            const sizeMismatch = ss != null && ds != null && ss !== ds;
            tr.classList.toggle('line-size-warn', sizeMismatch);

            if (!_formCatalogItems.length) { tr.classList.remove('line-unmatched'); }
            else {
                const s = skuEl.value.trim().toLowerCase();
                const d = descEl.value.trim().toLowerCase();
                if (!s && !d) { tr.classList.remove('line-unmatched'); }
                else {
                    const matched = (s && _formCatalogItems.some(i => (i.id || '').toLowerCase() === s))
                                 || (d && _formCatalogItems.some(i => (i.name || '').toLowerCase() === d));
                    tr.classList.toggle('line-unmatched', !matched);
                }
            }
            const tip = sizeMismatch
                ? `⚠ SKU implies ${ss}kg but the description says ${ds}kg — sales kg is taken from the SKU. Check the SKU.`
                : (tr.classList.contains('line-unmatched') ? 'Not found in the pricing sheet — check the SKU/name or add a find/replace rule' : '');
            skuEl.title = tip; descEl.title = tip;
        }

        // Initialise total for pre-filled rows
        if (prefill) {
            const qty = parseFloat(qtyEl.value) || 0;
            const price = parseFloat(priceEl.value) || 0;
            totalEl.textContent = '$' + fmt(qty * price);
            updateFormTotal();
        }
        validateRow();

        // A manual edit to a freight row hands control back to the operator.
        const dropAutoIfFreight = () => { if (tr._autoFreight) tr._autoFreight = false; };

        qtyEl.addEventListener('input', () => { dropAutoIfFreight(); updateRow(); if (!isCourierRow(tr)) recalcFreight(); });
        priceEl.addEventListener('input', () => {
            dropAutoIfFreight();
            tr._catalogItem = null;
            const qty = parseFloat(qtyEl.value) || 0;
            const price = parseFloat(priceEl.value) || 0;
            totalEl.textContent = '$' + fmt(qty * price);
            updateFormTotal();
        });
        skuEl.addEventListener('input', () => { dropAutoIfFreight(); validateRow(); });
        descEl.addEventListener('input', () => { dropAutoIfFreight(); validateRow(); });
        tr._validateRow = validateRow;
        tr.querySelector('.line-remove-btn').addEventListener('click', () => {
            // Removing a freight line (auto-added this session OR loaded from an
            // inbound order) is a deliberate choice — suppress auto-freight so
            // recalcFreight() doesn't immediately re-add it.
            if (isCourierRow(tr)) {
                const tb = document.getElementById('line-items-body');
                if (tb) tb.dataset.freightSuppressed = '1';
            }
            tr.remove();
            updateFormTotal();
            recalcFreight();
        });

        // Item autocomplete from catalog (shared pick logic)
        if (catalogItems.length) {
            const pickCatalogItem = item => {
                tr._catalogItem = item;
                if (item.kgPerUnit != null) tr.dataset.kgPerUnit = item.kgPerUnit;
                else delete tr.dataset.kgPerUnit;
                descEl.value = item.name;
                skuEl.value = item.id;
                if (item.isLoose) {
                    qtyEl.min = 10; qtyEl.step = 10;
                    if ((parseFloat(qtyEl.value) || 0) < 10) qtyEl.value = 10;
                } else {
                    qtyEl.min = 0; qtyEl.step = 'any';
                }
                const qty = parseFloat(qtyEl.value) || 1;
                priceEl.value = (getPriceForQty(item, qty) ?? 0).toFixed(2);
                updateRow();
                validateRow();
                if (!isCourierRow(tr)) recalcFreight();
            };

            // SKU field autocomplete
            const skuDropdown = document.createElement('div');
            skuDropdown.className = 'customer-dropdown';
            skuDropdown.style.display = 'none';
            skuEl.parentNode.style.position = 'relative';
            skuEl.parentNode.appendChild(skuDropdown);

            skuEl.addEventListener('input', () => {
                tr._catalogItem = null;
                const q = skuEl.value.toLowerCase().trim();
                if (!q) { skuDropdown.style.display = 'none'; return; }
                const matches = catalogItems.filter(i =>
                    (i.id && i.id.toLowerCase().includes(q)) || (i.name || '').toLowerCase().includes(q)
                ).slice(0, 10);
                if (!matches.length) { skuDropdown.style.display = 'none'; return; }
                skuDropdown.innerHTML = matches.map(i =>
                    `<div class="customer-option item-opt" data-idx="${catalogItems.indexOf(i)}"><span class="item-opt-id">${escHtml(i.id)}</span><span class="item-opt-name">${escHtml(i.name)}</span></div>`
                ).join('');
                skuDropdown.style.display = '';
            });
            skuDropdown.addEventListener('mousedown', e => {
                const opt = e.target.closest('.customer-option');
                if (!opt) return;
                const item = catalogItems[parseInt(opt.dataset.idx)];
                if (item) { pickCatalogItem(item); skuDropdown.style.display = 'none'; }
            });
            skuEl.addEventListener('blur', () => setTimeout(() => { skuDropdown.style.display = 'none'; }, 150));

            // Description field autocomplete
            const itemDropdown = document.createElement('div');
            itemDropdown.className = 'customer-dropdown';
            itemDropdown.style.display = 'none';
            descEl.parentNode.style.position = 'relative';
            descEl.parentNode.appendChild(itemDropdown);

            descEl.addEventListener('input', () => {
                tr._catalogItem = null;
                const q = descEl.value.toLowerCase().trim();
                if (!q) { itemDropdown.style.display = 'none'; return; }
                const matches = catalogItems.filter(i =>
                    (i.name || '').toLowerCase().includes(q) || (i.id && i.id.toLowerCase().includes(q))
                ).slice(0, 10);
                if (!matches.length) { itemDropdown.style.display = 'none'; return; }
                itemDropdown.innerHTML = matches.map(i =>
                    `<div class="customer-option item-opt" data-idx="${catalogItems.indexOf(i)}"><span class="item-opt-id">${escHtml(i.id)}</span><span class="item-opt-name">${escHtml(i.name)}</span></div>`
                ).join('');
                itemDropdown.style.display = '';
            });
            itemDropdown.addEventListener('mousedown', e => {
                const opt = e.target.closest('.customer-option');
                if (!opt) return;
                const item = catalogItems[parseInt(opt.dataset.idx)];
                if (item) { pickCatalogItem(item); itemDropdown.style.display = 'none'; }
            });
            descEl.addEventListener('blur', () => setTimeout(() => { itemDropdown.style.display = 'none'; }, 150));
        }
        return tr;
    }

    // ── Auto-calculated freight ─────────────────────────────────────────────
    // A row currently holding a courier/freight product.
    function isCourierRow(tr) {
        return isCourierLine({
            sku: tr.querySelector('.line-sku')?.value,
            description: tr.querySelector('.line-desc')?.value,
        });
    }

    // Find the freight catalogue item for a zone, e.g. zone "Inner Island" →
    // the item named "Courier - Inner Island" (FR-02). Returns the item or null.
    function freightItemForZone(zone) {
        const z = (zone || '').toLowerCase().replace(/\s+/g, ' ').trim();
        if (!z) return null;
        return _formCatalogItems.find(i =>
            isCourierLine({ sku: i.id, description: i.name }) &&
            (i.name || '').toLowerCase().replace(/\s+/g, ' ').replace(/^courier\s*-\s*/, '').trim() === z
        ) || null;
    }

    // Boxes for the order = Σ ceil(qty ÷ unitsPerBox) over product (non-freight)
    // rows, using the pricing catalogue's units-per-box (default 1 if unset).
    function boxCountFromForm() {
        let boxes = 0;
        document.querySelectorAll('.line-item-row').forEach(tr => {
            if (isCourierRow(tr)) return;
            const qty = parseFloat(tr.querySelector('.line-qty')?.value) || 0;
            if (qty <= 0) return;
            const sku = (tr.querySelector('.line-sku')?.value || '').trim().toLowerCase();
            const item = _formCatalogItems.find(i => (i.id || '').toLowerCase() === sku);
            // Catalogue units-per-box; if the catalogue isn't loaded yet, a 1kg
            // bag (kg/unit < 5) is 10 to a box, anything else 1 — never 1 per bag.
            const kpu = parseFloat(tr.querySelector('.line-kg')?.value || tr.dataset.kgPerUnit || '') || Number(item?.kgPerUnit) || 0;
            const per = item && item.unitsPerBox > 0 ? item.unitsPerBox : (kpu > 0 && kpu < 5 ? 10 : 1);
            boxes += Math.ceil(qty / per);
        });
        return boxes;
    }

    // Insert or refresh the auto-managed freight line from the store zone,
    // pricing catalogue rate, and computed box count. No-op without a zone or a
    // matching freight item, or if the operator has manually taken over the line.
    function recalcFreight() {
        // Small orders default to the courier method (fixed FR-01..04 rate).
        // Freight (single variable-priced product) stays an operator judgement
        // call, so the auto line is courier only.
        const zone = (document.getElementById('ship-zone-courier')?.value || '').trim();
        const tbody = document.getElementById('line-items-body');
        if (!tbody) return;
        // The operator removed the auto freight line — don't re-add it.
        if (tbody.dataset.freightSuppressed === '1') return;
        const rows = [...tbody.querySelectorAll('.line-item-row')];
        const existingFreight = rows.filter(isCourierRow);
        // Respect a manually-entered freight line — don't fight the operator.
        const manual = existingFreight.some(tr => !tr._autoFreight);
        if (manual) return;

        const item = zone ? freightItemForZone(zone) : null;
        const boxes = boxCountFromForm();

        if (!item || boxes <= 0) {
            // Nothing to bill — remove any auto row we previously added.
            existingFreight.forEach(tr => { if (tr._autoFreight) { tr.remove(); updateFormTotal(); } });
            return;
        }

        const price = item.defaultPrice != null ? item.defaultPrice : 0;
        let tr = existingFreight.find(t => t._autoFreight);
        if (!tr) {
            tr = addLineItem(_formCatalogItems, { sku: item.id, description: item.name, quantity: boxes, unitPrice: price });
            tr._autoFreight = true;
        } else {
            tr.querySelector('.line-sku').value   = item.id;
            tr.querySelector('.line-desc').value  = item.name;
            tr.querySelector('.line-qty').value   = boxes;
            tr.querySelector('.line-price').value = Number(price).toFixed(2);
        }
        const total = tr.querySelector('.line-total');
        if (total) total.textContent = '$' + fmt(boxes * price);
        updateFormTotal();
    }

    function updateFormTotal() {
        let subtotal = 0;
        document.querySelectorAll('.line-item-row').forEach(tr => {
            const qty = parseFloat(tr.querySelector('.line-qty').value) || 0;
            const price = parseFloat(tr.querySelector('.line-price').value) || 0;
            subtotal += qty * price;
        });
        const gst = document.getElementById('order-zero-rated')?.value === '1' ? 0 : subtotal * 0.15;
        const elSub  = document.getElementById('form-total');
        const elGst  = document.getElementById('form-gst');
        const elIncl = document.getElementById('form-total-gst');
        if (elSub)  elSub.textContent  = '$' + fmt(subtotal);
        if (elGst)  elGst.textContent  = '$' + fmt(gst);
        if (elIncl) elIncl.textContent = '$' + fmt(subtotal + gst);
    }

    // Size a SKU implies — catalogue kg-per-unit, else the -10 / -1B suffix.
    // Used to catch mis-keyed lines (a 1kg SKU on a 10kg line), since sales kg
    // is computed from the SKU, not the description.
    function skuSizeFromCatalog(sku) {
        const s = String(sku || '').trim().toUpperCase();
        if (!s) return null;
        const item = _formCatalogItems.find(i => (i.id || '').toUpperCase() === s);
        if (item && item.kgPerUnit != null && !isNaN(Number(item.kgPerUnit))) {
            const k = Number(item.kgPerUnit); if (k === 10 || k === 1) return k;
        }
        if (/-10$/.test(s)) return 10;
        if (/-1B?$/.test(s)) return 1;
        return null;
    }
    function descSizeFrom(desc) {
        const m = String(desc || '').match(/\b(10|1)\s*kg\b/i);
        return m ? Number(m[1]) : null;
    }
    // Lines whose SKU size disagrees with their description size. Returns
    // human-readable strings for a confirm() prompt.
    function lineSizeMismatches(lines) {
        const out = [];
        for (const l of lines || []) {
            const ss = skuSizeFromCatalog(l.sku), ds = descSizeFrom(l.description);
            if (ss != null && ds != null && ss !== ds) {
                out.push(`• ${l.sku || '(no SKU)'} — SKU is ${ss}kg but "${l.description}" says ${ds}kg`);
            }
        }
        return out;
    }
    // Warn (not block) before saving a mis-keyed line. Returns true to proceed.
    function confirmSizeMismatches(lines) {
        const m = lineSizeMismatches(lines);
        if (!m.length) return true;
        return confirm(
            'Check these line SKUs — the SKU and the description disagree on size:\n\n' +
            m.join('\n') +
            '\n\nSales-history kg is taken from the SKU, so a 1kg SKU on a 10kg line records 10× too little.\n\nOK = save as-is · Cancel = go back and fix the SKU.'
        );
    }

    function getLineItems() {
        const lines = [];
        document.querySelectorAll('.line-item-row').forEach(tr => {
            const sku = tr.querySelector('.line-sku').value.trim();
            const desc = tr.querySelector('.line-desc').value.trim();
            const qty = parseFloat(tr.querySelector('.line-qty').value);
            const price = parseFloat(tr.querySelector('.line-price').value);
            if (desc && !isNaN(price)) {
                const line = { sku, description: desc, quantity: isNaN(qty) ? 0 : qty, unitPrice: price };
                const kgPerUnit = parseFloat(tr.dataset.kgPerUnit);
                if (!isNaN(kgPerUnit)) line.kgPerUnit = kgPerUnit;
                lines.push(line);
            }
        });
        return lines;
    }

    function getCustomerFromForm() {
        const isExport = document.getElementById('customer-is-export')?.value === '1';
        const zeroRated = document.getElementById('order-zero-rated')?.value === '1';
        return {
            xeroContactId: document.getElementById('customer-id')?.value || '',
            name: document.getElementById('customer-name-val')?.value.trim() ||
                  document.getElementById('customer-search')?.value.trim() || '',
            ...(isExport && { isExport: true }),
            zeroRated,
        };
    }

    // Zero-rated GST: the order's own choice, else on for export orders.
    function zeroRatedOf(order) {
        const c = order?.customer;
        return c?.zeroRated ?? !!c?.isExport;
    }

    function setZeroRated(on) {
        const inp = document.getElementById('order-zero-rated');
        if (!inp) return;
        inp.value = on ? '1' : '';
        document.querySelectorAll('#ogst-seg [data-gst]').forEach(b => b.classList.toggle('on', (b.dataset.gst === '0') === on));
        updateFormTotal();
    }

    function wireGstToggle() {
        document.getElementById('ogst-seg')?.addEventListener('click', e => {
            const b = e.target.closest('[data-gst]');
            if (b) setZeroRated(b.dataset.gst === '0');
        });
    }

    function showFormError(msg) {
        const el = document.getElementById('form-error');
        if (!el) return;
        el.textContent = msg;
        el.style.display = msg ? '' : 'none';
    }

    // Assemble the ship-to from the form, keeping the structured fields
    // (storeId/city/postcode/phone) courier labels need, not just branch+address.
    function shipToFromForm() {
        const val = id => (document.getElementById(id)?.value || '').trim();
        const shipTo = { branch: val('ship-branch'), address: val('ship-address') };
        if (val('ship-storeid'))  shipTo.storeId  = val('ship-storeid');
        if (val('ship-city'))     shipTo.city     = val('ship-city');
        if (val('ship-postcode')) shipTo.postcode = val('ship-postcode');
        if (val('ship-phone'))    shipTo.phone    = val('ship-phone');
        if (val('ship-zone-courier')) shipTo.zoneCourier = val('ship-zone-courier');
        if (val('ship-zone-freight')) shipTo.zoneFreight = val('ship-zone-freight');
        return shipTo;
    }

    async function submitNewOrder() {
        showFormError('');
        const customer = getCustomerFromForm();
        if (!customer.name) { showFormError('Customer name is required.'); return; }
        const lines = getLineItems();
        if (!lines.length) { showFormError('Add at least one line item.'); return; }
        if (!confirmSizeMismatches(lines)) return;

        const btn = document.getElementById('submit-order-btn');
        btn.disabled = true; btn.textContent = 'Creating…';

        try {
            const order = await api('/api/orders', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    customer,
                    // Automatic leaves the number to the server's counter.
                    orderNumber: document.querySelector('.onum-seg button.on')?.dataset.onum === 'auto' ? '' : document.getElementById('order-number')?.value.trim() || '',
                    poNumber: document.getElementById('po-number').value.trim(),
                    shipTo: shipToFromForm(),
                    fulfilmentMethod: document.getElementById('fulfilment-method')?.value || 'courier',
                    lines,
                    packingNotes: document.getElementById('packing-notes').value.trim(),
                    xeroSourced: document.getElementById('xero-sourced')?.checked === true,
                }),
            });
            location.hash = 'orders/' + order.id;
        } catch (e) {
            showFormError(e.message);
            btn.disabled = false; btn.textContent = 'Create Order';
        }
    }

    async function submitEditOrder(orderId, customers, catalogStores, catalogItems) {
        showFormError('');
        const customer = getCustomerFromForm();
        if (!customer.name) { showFormError('Customer name is required.'); return; }
        const lines = getLineItems();
        if (!lines.length) { showFormError('Add at least one line item.'); return; }
        if (!confirmSizeMismatches(lines)) return;

        const btn = document.getElementById('submit-order-btn');
        btn.disabled = true; btn.textContent = 'Saving…';

        try {
            const updated = await api('/api/orders/' + orderId, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    customer,
                    poNumber: document.getElementById('po-number').value.trim(),
                    shipTo: shipToFromForm(),
                    fulfilmentMethod: document.getElementById('fulfilment-method')?.value || 'courier',
                    lines,
                    packingNotes: document.getElementById('packing-notes').value.trim(),
                    xeroSourced: document.getElementById('xero-sourced')?.checked === true,
                    event: { action: 'Order edited' },
                }),
            });
            showToast('Saved');
            // Re-render in place so the slip preview, activity log, and action
            // bar reflect the saved state (status / xeroInvoiceNumber etc.).
            renderEditBody(updated, customers, catalogStores, catalogItems);
        } catch (e) {
            showFormError(e.message);
            btn.disabled = false; btn.textContent = 'Save Changes';
        }
    }

    // Read the printer registry from the loaded config. Each entry:
    //   { id: <PrintNode printer id>, label: "Warehouse", documents: ["slip","address","label"] }
    function getPrinters() {
        // currentConfig is declared with `let` at top of app.js — shared across non-module scripts.
        const cfg = (typeof currentConfig !== 'undefined') ? currentConfig : null;
        return Array.isArray(cfg?.printers) ? cfg.printers : [];
    }

    // Pick the depot printer for auto-printing slips after "Send to Xero".
    // Prefers an explicit `"depot": true` flag, then a printer whose label
    // matches /warehouse|depot/i, then the first printer that handles slips.
    function getDepotPrinter() {
        const slipPrinters = getPrinters().filter(p =>
            Array.isArray(p.documents) && p.documents.includes('slip'));
        return slipPrinters.find(p => p.depot === true)
            || slipPrinters.find(p => /warehouse|depot/i.test(p.label || ''))
            || slipPrinters[0]
            || null;
    }

    // Render one overflow-menu button per printer that supports the given document type.
    // `prefix` is prepended to the label ("Send address to Warehouse" etc.).
    // `indent` adds left padding so items sit visually beneath a section heading.
    function printerMenuItems(docType, { prefix = '', indent = false, orderId = null } = {}) {
        return getPrinters()
            .filter(p => Array.isArray(p.documents) && p.documents.includes(docType))
            .map(p => {
                const label = (p.label || ('Printer #' + p.id));
                const cls = 'overflow-item' + (indent ? ' overflow-indent' : '');
                const orderAttr = orderId ? ` data-order-id="${escHtml(orderId)}"` : '';
                return `<button class="${cls}" data-print-doc="${escHtml(docType)}" data-print-id="${escHtml(p.id)}" data-print-label="${escHtml(label)}"${orderAttr}>${escHtml(prefix + label)}</button>`;
            })
            .join('');
    }

    // Courier UI toggle. The courier control now lives inline in the action bar
    // (see actionButtons); this flag also gates the modal-hint status fetch.
    const COURIER_UI_ENABLED = true;

    // A split button: a primary action joined to a ▾ caret that opens a dropdown
    // of secondary actions. Reuses the .overflow-menu machinery so the global
    // click-outside closer applies. `mainHtml` is the primary element; `items`
    // is the dropdown's inner HTML (empty → caret omitted, plain button).
    function splitButton(mainHtml, items, opts = {}) {
        const cls = 'split-btn' + (opts.done ? ' split-btn--done' : '');
        if (!items) return `<div class="${cls}">${mainHtml}</div>`;
        return `<div class="${cls}">${mainHtml}<div class="overflow-menu split-btn-menu">`
            + `<button class="overflow-trigger split-btn-caret" title="More" onclick="event.stopPropagation();this.closest('.overflow-menu').classList.toggle('open')">▾</button>`
            + `<div class="overflow-dropdown">${items}</div></div></div>`;
    }

    // ── Action bar — three fixed split buttons + a slim kebab ──
    // Non-linear: every action is available at any stage. The status dropdown
    // (rendered separately) sets the stage; these buttons perform the work.
    function actionButtons(order, xeroConnected) {
        const invoiced = !!order.xeroInvoiceId;
        const xeroUrl  = invoiced ? `https://go.xero.com/AccountsReceivable/Edit.aspx?InvoiceID=${encodeURIComponent(order.xeroInvoiceId)}` : '';

        // 1) Send to Xero — primary pushes; dropdown links / views the invoice.
        // Turns green once invoiced; the dropdown still allows re-linking.
        let xeroMain;
        if (invoiced) {
            xeroMain = `<a class="btn-primary split-btn-main" href="${xeroUrl}" target="_blank" rel="noopener">View in Xero ↗</a>`;
        } else if (order.xeroSourced) {
            // Created in Xero — pushing would duplicate, so link instead.
            xeroMain = `<button id="link-xero-primary-btn" class="btn-primary split-btn-main">Link Xero Invoice</button>`;
        } else {
            xeroMain = `<button id="push-xero-btn" class="btn-primary split-btn-main"${!xeroConnected || order.status === 'void' ? ' disabled' : ''}>Send to Xero</button>`;
        }
        const xeroItems = `<button class="overflow-item" id="link-xero-btn">Link to Xero…</button>`
            + (invoiced
                ? `<a class="overflow-item xero-only" href="${xeroUrl}" target="_blank" rel="noopener">✓ ${escHtml(order.xeroInvoiceNumber || 'Invoice')} — View in Xero ↗</a>`
                : '');
        const xeroBtn = splitButton(xeroMain, xeroItems, { done: invoiced });

        // 2) Dispatch label — courier vs freight. Under the courier box ceiling
        //    (≤14) the priority is Create Courier Label; above it (freight /
        //    pallet) it's Print Address, with courier labels de-prioritised into
        //    the dropdown. Green once a courier label exists.
        let courierMain, courierItems;
        const c = order.courier;
        const hasLabel = !!(c && c.connote);
        const freight = shipsAsFreight(order);
        const boxes = physicalBoxCount(order);
        const createCourierItem = `<button class="overflow-item" id="create-courier-btn">📦 Create Courier Label${boxes ? ' (' + boxes + ')' : ''}</button>`;
        const printAddrItem   = `<button class="overflow-item" id="print-address-btn">🏷 Print Address</button>`;
        // Print Packing Slip is the primary action for this stack — always the
        // main button. The courier / address actions sit in the dropdown, with
        // the most relevant one first for the shipment type.
        courierMain = `<button id="print-slip-btn" class="btn-primary split-btn-main">🖨 Print Packing Slip</button>`;
        if (hasLabel) {
            // A created label — open the popup (PDF preview + condensed details
            // + actions). Ticked to show a label already exists.
            const courierLabelItem = `<button class="overflow-item" id="courier-label-btn" title="${escHtml(c.carrier)} ${escHtml(c.connote)} · created ${escHtml(fmtDateTime(c.createdAt))}">📦 Courier Label ✓</button>`;
            courierItems = courierLabelItem + printAddrItem;
        } else if (freight) {
            // Freight / over 14 boxes — ships on a pallet, so Print Address leads;
            // courier labels stay available but demoted.
            courierItems = printAddrItem + createCourierItem;
        } else {
            courierItems = createCourierItem + printAddrItem;
        }
        // Send-to-printer (PrintNode) — one item per printer that handles the
        // document, from config.printers. Slips first, then address sheets.
        const printerItems = printerMenuItems('slip', { prefix: '🖨 Send slip to ' })
            + printerMenuItems('address', { prefix: '🏷 Send address to ' });
        courierItems = (printerItems ? printerItems + '<div class="overflow-sep"></div>' : '') + courierItems;
        const courierBtn = splitButton(courierMain, courierItems, {});

        // 3) Dispatch — primary dispatches as Jake; dropdown as Andrew (admin only).
        // Once dispatched it turns green ("✓ Complete · who") but stays a split
        // button so the operator can re-stamp / change who dispatched it.
        const dispatched = order.status === 'dispatched';
        let dispatchMain, dispatchItems;
        if (dispatched) {
            const who = order.dispatchedBy || 'Jake';
            dispatchMain = `<button id="dispatch-btn" class="btn-primary split-btn-main" data-dispatch-by="${escHtml(who)}">✓ Complete · ${escHtml(who)}</button>`;
            dispatchItems = (isWarehouseRole()
                ? `<button class="overflow-item" data-dispatch-by="Jake">Re-dispatch (Jake)</button>`
                : `<button class="overflow-item" data-dispatch-by="Jake">Dispatched by Jake</button>`
                  + `<button class="overflow-item" data-dispatch-by="Andrew">Dispatched by Andrew</button>`)
                + `<button class="overflow-item" id="undispatch-btn">Unmark as dispatched</button>`;
        } else {
            dispatchMain = `<button id="dispatch-btn" class="btn-primary split-btn-main" data-dispatch-by="Jake">Dispatch (Jake)</button>`;
            dispatchItems = isWarehouseRole()
                ? ''
                : `<button class="overflow-item" data-dispatch-by="Andrew">Dispatched (Andrew)</button>`;
        }
        const dispatchBtn = splitButton(dispatchMain, dispatchItems, { done: dispatched });

        // Kebab — duplicate / delete only.
        const kebab = isWarehouseRole() ? '' : `
            <div class="overflow-menu">
                <button class="overflow-trigger btn-secondary btn-sm" title="More actions" onclick="event.stopPropagation();this.closest('.overflow-menu').classList.toggle('open')">•••</button>
                <div class="overflow-dropdown">
                    <button class="overflow-item" id="duplicate-order-btn">Duplicate</button>
                    <button class="overflow-item overflow-danger" id="delete-order-btn">Delete</button>
                </div>
            </div>`;

        const printedTag = order.printedAt
            ? `<span class="status-printed-tag" title="Slip auto-printed at ${escHtml(order.printedTo || 'depot')} on ${escHtml(new Date(order.printedAt).toLocaleString('en-NZ'))}">🖨 Printed at ${escHtml(order.printedTo || 'depot')}</span>`
            : '';

        // Warehouse staff don't touch Xero — omit that button for them entirely.
        const xeroSlot = isWarehouseRole() ? '' : xeroBtn;
        return `${printedTag}${xeroSlot}${courierBtn}${dispatchBtn}${kebab}`;
    }

    function refreshActionBar(order) {
        const sel = document.getElementById('order-status-sel');
        if (sel) sel.value = order.status;
        const actionBtns = document.getElementById('action-btns');
        if (!actionBtns) return; // not on the detail view — nothing to refresh
        actionBtns.innerHTML = actionButtons(order, xeroConnected);
        wireDetailButtons(order);
    }

    // The order-detail container element. Looked up by id rather than threaded
    // through every handler — wireDetailButtons runs in a closure over `order`
    // but not `container`, so anywhere a full re-render is needed we resolve it
    // here.
    function getDetailContainer() {
        return document.getElementById('orders-detail-container');
    }

    // ── Order detail / packing slip ──
    async function renderDetail(container, orderId) {
        container.classList.add('slip-view');
        container.innerHTML = `<div id="order-detail-body"><div class="orders-loading">Loading…</div></div>`;

        let order;
        try {
            order = await api('/api/orders/' + orderId);
        } catch (e) {
            const body = document.getElementById('order-detail-body');
            body.innerHTML = `<div class="orders-error">${escHtml(e.message)} <button class="btn-secondary btn-sm" id="detail-retry">↻ Retry</button></div>`;
            document.getElementById('detail-retry')?.addEventListener('click', () => renderDetail(container, orderId));
            return;
        }

        // Load the items catalogue so box counts (courier CTA, freight priority,
        // courier modal) match the server's unitsPerBox-based maths; and the
        // stores so the pickup flag can silence the missing-freight warning.
        await Promise.all([
            loadCatalogItemsMap().catch(() => {}),
            loadCatalogStores().catch(() => {}),
        ]);

        // Opening the detail view counts as reviewing — auto-advance new → reviewed.
        if (order.status === 'new') {
            order.status = 'reviewed';
            api('/api/orders/' + orderId, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ status: 'reviewed' }),
            }).catch(() => {});
        }

        await checkXeroStatus();
        if (COURIER_UI_ENABLED) checkCourierStatus(); // non-blocking — only used for modal hints

        const body = document.getElementById('order-detail-body');


        body.innerHTML = `
        <!-- Action bar (hidden when printing) -->
        <div class="order-actions no-print">
            <div class="order-actions-left">
                <a href="#orders" class="btn-secondary btn-sm">← Orders</a>
                ${isWarehouseRole() ? '' : `<select id="order-status-sel" class="order-status-sel">
                    ${statusStageOptions(order)}
                </select>`}
            </div>
            <div class="order-actions-right" id="action-btns">
                ${actionButtons(order, xeroConnected)}
            </div>
        </div>

        <!-- Detail tabs (Letter of Credit is admin-only — redundant for warehouse) -->
        ${isWarehouseRole() ? '' : `
        <div class="order-detail-tabs no-print">
            <button class="order-detail-tab order-detail-tab--active" data-tab="overview">Overview</button>
            <button class="order-detail-tab" data-tab="lc">Letter of Credit</button>
        </div>`}

        <!-- Overview panel -->
        <div id="order-tab-overview" class="order-tab-panel">
            ${orderMissingFreight(order) ? `<div class="form-warn no-print">No freight line on this order — it will invoice without freight. ${order.source === 'inbound' ? 'Received from the portal (common on PGG orders). ' : ''}Edit the order to add one before pushing to Xero.</div>` : ''}
            ${shouldOfferCourierLabels(order) ? `
            <div class="courier-cta-banner no-print" id="courier-cta-banner">
                <div class="courier-cta-text">
                    <strong>📦 Looks like a courier order</strong>
                    <span>Create the Post Haste label${invoicedLabelCount(order) > 1 ? 's (' + invoicedLabelCount(order) + ')' : ''} when you're ready.</span>
                </div>
                <div class="courier-cta-actions">
                    <button class="btn-primary btn-sm" id="courier-cta-create">Create labels</button>
                    <button class="btn-secondary btn-sm" id="courier-cta-dismiss">Not now</button>
                </div>
            </div>` : ''}
            <div class="packing-slip" id="packing-slip">${slipBodyHTML(order)}</div>
            ${renderEventLog(order.events || [])}
        </div>

        <!-- LC panel — loaded lazily on first switch -->
        <div id="order-tab-lc" class="order-tab-panel" hidden>
            <div class="order-lc-loading">Loading LC data…</div>
        </div>`;

        wireDetailButtons(order);

        // Courier CTA banner (overview panel, wired once — it's not re-rendered
        // by refreshActionBar). "Create labels" opens the modal; on success the
        // banner is removed. "Not now" just dismisses it.
        document.getElementById('courier-cta-create')?.addEventListener('click', async () => {
            await runCreateCourier(order);
            if (order.courier?.connote) document.getElementById('courier-cta-banner')?.remove();
        });
        document.getElementById('courier-cta-dismiss')?.addEventListener('click', () =>
            document.getElementById('courier-cta-banner')?.remove());

        // Tab switching
        body.querySelectorAll('.order-detail-tab').forEach(btn => {
            btn.addEventListener('click', () => {
                body.querySelectorAll('.order-detail-tab').forEach(b => b.classList.remove('order-detail-tab--active'));
                btn.classList.add('order-detail-tab--active');
                const tab = btn.dataset.tab;
                body.querySelector('#order-tab-overview').hidden = (tab !== 'overview');
                const lcPanel = body.querySelector('#order-tab-lc');
                lcPanel.hidden = (tab !== 'lc');
                if (tab === 'lc' && lcPanel.querySelector('.order-lc-loading')) {
                    loadOrderLcPanel(lcPanel, orderId);
                }
            });
        });
    }

    async function loadOrderLcPanel(panel, orderId) {
        try {
            const lcs = await api('/api/lc');
            const linked = (lcs.lcs || lcs || []).find(l => l.linkedOrderId === orderId);
            if (!linked) {
                panel.innerHTML = '<div class="order-lc-empty">No LC linked to this shipment. Open an LC and use the "Shipment" dropdown to link it.</div>';
                return;
            }
            const fmtD = iso => iso ? new Date(iso + 'T00:00:00').toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', year: 'numeric' }) : '—';
            const expDays = linked.expiryDate ? Math.round((new Date(linked.expiryDate + 'T00:00:00') - new Date()) / 86400000) : null;
            const expCls  = expDays === null ? '' : expDays < 0 ? 'order-lc-exp--crit' : expDays <= 21 ? 'order-lc-exp--warn' : 'order-lc-exp--ok';
            const readyCount = Object.values(linked.docStatus || {}).filter(s => s === 'ready').length;
            panel.innerHTML = `
            <div class="order-lc-card">
                <div class="order-lc-card-hd">
                    <span class="order-lc-ref lc-mono">#${escHtml(linked.lcNumber)}</span>
                    <a href="#lc/${escHtml(linked.id)}" class="order-lc-open">Open LC →</a>
                </div>
                <div class="order-lc-meta">
                    <div class="order-lc-row"><span class="order-lc-label">Beneficiary</span><span>${escHtml(linked.beneficiary || 'Enviroware Ltd')}</span></div>
                    <div class="order-lc-row"><span class="order-lc-label">Applicant</span><span>${escHtml((linked.applicant || {}).name || '—')}</span></div>
                    <div class="order-lc-row"><span class="order-lc-label">Amount</span><span class="lc-mono">${escHtml((linked.currency || 'USD') + ' ' + (linked.amount || 0).toLocaleString('en-NZ', { minimumFractionDigits: 2 }))}</span></div>
                    <div class="order-lc-row"><span class="order-lc-label">Issued</span><span>${fmtD(linked.issuedDate)}</span></div>
                    <div class="order-lc-row"><span class="order-lc-label">Expiry</span><span class="${expCls}">${fmtD(linked.expiryDate)}${expDays !== null ? ' <small>(' + (expDays < 0 ? 'expired' : expDays + ' days') + ')</small>' : ''}</span></div>
                    <div class="order-lc-row"><span class="order-lc-label">Latest Ship</span><span>${fmtD(linked.latestShipDate)}</span></div>
                    ${linked.shipmentDate ? `<div class="order-lc-row"><span class="order-lc-label">Shipped</span><span class="order-lc-shipped">${fmtD(linked.shipmentDate)}</span></div>` : ''}
                    <div class="order-lc-row"><span class="order-lc-label">Documents</span><span>${readyCount} / 8 ready</span></div>
                </div>
            </div>`;
        } catch (e) {
            panel.innerHTML = `<div class="order-lc-empty">Could not load LC data: ${escHtml(e.message)}</div>`;
        }
    }

    // Activity log, newest first. Reads every event shape the log has ever
    // held: legacy { ts, msg }, client { timestamp, user, action, detail } and
    // the server-normalised one with kind / changes / doc (orders/_events.js).
    const EVENT_ICONS = { change: '✎', document: '📄', system: '⚙' };
    const DOC_CHANNEL_ICONS = { printnode: '🖨', browser: '🖨', download: '⬇', view: '👁' };
    function renderEventLog(events) {
        const list = (events || [])
            .map((e, i) => ({
                i,
                timestamp: e.timestamp || e.ts || '',
                user:   e.user || '',
                email:  e.email || '',
                action: e.action || e.msg || '',
                detail: e.detail || '',
                kind:   e.kind || (/print|download|label pdf/i.test(e.action || e.msg || '') ? 'document' : 'change'),
                channel: e.channel || '',
                changes: Array.isArray(e.changes) ? e.changes : [],
            }))
            .filter(e => e.action)
            .sort((a, b) => (b.timestamp || '').localeCompare(a.timestamp || '') || b.i - a.i);
        if (!list.length) return `<div class="event-log no-print"><p class="event-log-empty">No activity yet.</p></div>`;
        const n = k => list.filter(e => e.kind === k).length;
        const full = iso => { const d = new Date(iso); return isNaN(d) ? '' : d.toLocaleString('en-NZ', { dateStyle: 'full', timeStyle: 'medium' }); };
        return `
        <div class="event-log no-print" data-filter="all">
            <div class="event-log-hd">
                <h3 class="event-log-title">Activity · ${list.length}</h3>
                <div class="event-filter">
                    <button type="button" class="active" data-event-filter="all">All</button>
                    <button type="button" data-event-filter="change">Changes · ${n('change')}</button>
                    <button type="button" data-event-filter="document">Documents · ${n('document')}</button>
                    ${n('system') ? `<button type="button" data-event-filter="system">System · ${n('system')}</button>` : ''}
                </div>
            </div>
            <div class="event-list">
                ${list.map(e => `
                <div class="event-item event-item--${e.kind}">
                    <span class="event-icon" aria-hidden="true">${(e.kind === 'document' && DOC_CHANNEL_ICONS[e.channel]) || EVENT_ICONS[e.kind] || '•'}</span>
                    <div class="event-main">
                        <div class="event-line">
                            <span class="event-who"${e.email ? ` title="${escHtml(e.email)}"` : ''}>${escHtml(e.user || '—')}</span>
                            <span class="event-action">${escHtml(e.action)}</span>
                            ${e.detail ? `<span class="event-detail">${escHtml(e.detail)}</span>` : ''}
                            <span class="event-time" title="${escHtml(full(e.timestamp))}">${e.timestamp ? fmtDateTime(e.timestamp) : ''}</span>
                        </div>
                        ${e.changes.length ? `<ul class="event-changes">${e.changes.map(c => `<li>${escHtml(c)}</li>`).join('')}</ul>` : ''}
                    </div>
                </div>`).join('')}
            </div>
        </div>`;
    }

    // Address sheet — A4 landscape. The body markup and styles are shared between
    // the "Print Address" popup (browser print) and the "Send Address to Printer"
    // PrintNode flow (off-screen html2pdf capture).
    const ADDRESS_PAGE_STYLES = `
        * { box-sizing: border-box; margin: 0; padding: 0; }
        body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: white; }
        .page {
            width: 297mm; min-height: 210mm;
            padding: 16mm 22mm 14mm;
            display: flex; flex-direction: column;
        }
        .addr-header {
            display: flex; justify-content: space-between; align-items: flex-start;
            border-bottom: 2px solid #1e293b; padding-bottom: 7mm; margin-bottom: 9mm;
        }
        .addr-from { font-size: 9pt; color: #475569; line-height: 1.6; }
        .addr-from strong { display: block; font-size: 11pt; color: #1e293b; margin-bottom: 2mm; }
        .addr-label {
            font-size: 9pt; font-weight: 700; text-transform: uppercase;
            letter-spacing: 0.12em; color: #94a3b8; margin-bottom: 5mm;
        }
        .addr-to { flex: 1; }
        .addr-name { font-size: 36pt; font-weight: 700; color: #1e293b; line-height: 1.15; margin-bottom: 5mm; }
        .addr-street { font-size: 22pt; color: #334155; line-height: 1.5; white-space: pre-line; }
        .addr-refs {
            margin-top: auto; padding-top: 8mm; border-top: 1px solid #e2e8f0;
            font-size: 10pt; color: #64748b; display: flex; gap: 12mm;
        }
        @media print { @page { size: A4 landscape; margin: 0; } body { print-color-adjust: exact; } }
    `;

    // Inner content of the printable .packing-slip element. Pulled out so the
    // same markup can be rendered on the detail view, off-screen for PrintNode
    // sends, or in a popup for browser-print.
    // Render an address as one element per line. Accepts comma- or newline-
    // separated input ("62 Hautapu Road, Cambridge, 3493" or with \n).
    function formatAddressLines(addr) {
        if (!addr) return '';
        return addr
            .split(/[,\n]/)
            .map(s => s.trim())
            .filter(Boolean)
            .map(escHtml)
            .join('<br>');
    }

    function slipBodyHTML(order) {
        return `
            <div class="slip-top">
                <img src="enviroware_logo_clean.png" alt="Enviroware" class="slip-logo">
                <div class="slip-title">PACKING SLIP</div>
            </div>

            <hr class="slip-rule">

            <div class="slip-body">
                <div class="slip-from">
                    <div class="slip-col-label">FROM</div>
                    <div class="slip-from-name">Enviroware</div>
                    <div class="slip-from-addr">93 Tetley Road,<br>Katikati</div>

                    <div class="slip-inv-details">
                        <div class="slip-col-label">INVOICE DETAILS</div>
                        ${order.xeroInvoiceNumber
                            ? `<div class="slip-inv-row"><span>Invoice No.</span><strong>${escHtml(order.xeroInvoiceNumber)}</strong></div>`
                            : ''}
                        <div class="slip-inv-row"><span>Packing Slip No.</span><strong>${escHtml(order.id)}</strong></div>
                        ${order.poNumber
                            ? `<div class="slip-inv-row"><span>Purchase Order</span><strong>${escHtml(order.poNumber)}</strong></div>`
                            : ''}
                        ${order.createdAt
                            ? `<div class="slip-inv-row"><span>Date</span><strong>${escHtml(fmtDate(order.createdAt))}</strong></div>`
                            : ''}
                    </div>
                </div>

                <div class="slip-shipto">
                    <div class="slip-col-label">SHIP TO</div>
                    ${order.shipTo?.branch
                        ? `<div class="slip-shipto-name">${escHtml(order.shipTo.branch)}</div>`
                        : `<div class="slip-shipto-name">${escHtml(order.customer.name)}</div>`}
                    ${order.shipTo?.address
                        ? `<div class="slip-shipto-addr">${formatAddressLines(order.shipTo.address)}</div>`
                        : ''}
                </div>
            </div>

            <hr class="slip-rule">

            <table class="slip-lines">
                <thead>
                    <tr>
                        <th class="sl-qty">QTY</th>
                        <th class="sl-sku">SKU</th>
                        <th class="sl-desc">DESCRIPTION</th>
                        <th class="sl-num">UNIT PRICE</th>
                    </tr>
                </thead>
                <tbody>
                    ${(order.lines || []).map(l => `
                    <tr>
                        <td class="sl-qty">${l.quantity || ''}</td>
                        <td class="sl-sku">${escHtml(l.sku || '')}</td>
                        <td class="sl-desc">${escHtml(l.description)}</td>
                        <td class="sl-num">$${fmt(l.unitPrice)}</td>
                    </tr>`).join('')}
                </tbody>
            </table>

            ${order.packingNotes ? `
            <div class="slip-notes">
                <div class="slip-notes-label">Packing Notes</div>
                <div class="slip-notes-text">${escHtml(order.packingNotes).replace(/\n/g, '<br>')}</div>
            </div>` : ''}

            <div class="slip-footer">
                Enviroware &middot; orders@primetie.co.nz &middot; (07) 549-1716 &middot; 93 Tetley Road, Katikati
            </div>`;
    }

    function addressPageBodyHTML(order) {
        const to   = order.shipTo?.branch || order.customer?.name || '';
        const addr = order.shipTo?.address || '';
        return `
            <div class="page">
                <div class="addr-header">
                    <div class="addr-from">
                        <strong>Enviroware</strong>
                        93 Tetley Road, Katikati<br>
                        orders@primetie.co.nz · (07) 549-1716
                    </div>
                </div>
                <div class="addr-label">Deliver to</div>
                <div class="addr-to">
                    <div class="addr-name">${escHtml(to)}</div>
                    ${addr ? `<div class="addr-street">${formatAddressLines(addr)}</div>` : ''}
                </div>
                <div class="addr-refs">
                    <span>Packing Slip No. : <strong>${escHtml(order.id)}</strong></span>
                    ${order.xeroInvoiceNumber
                        ? `<span>Invoice No. : <strong>${escHtml(order.xeroInvoiceNumber)}</strong></span>`
                        : ''}
                    ${order.poNumber
                        ? `<span>Purchase Order : <strong>${escHtml(order.poNumber)}</strong></span>`
                        : ''}
                </div>
            </div>`;
    }

    // Modal for "Link to Xero Invoice" — replaces the older two-prompt() flow.
    // Returns a Promise that resolves to { invoiceId, invoiceNumber } on Link
    // or null on Cancel/Esc/click-outside.
    // The order's invoice number is already in Xero: show which invoice holds
    // it, then link this order to it (same sale) or send under the next free
    // number. Resolves { link: true }, { number } or null.
    function openXeroClashModal(c, suggest) {
        return new Promise(resolve => {
            const money = n => (c.currency && c.currency !== 'NZD' ? c.currency + ' ' : '$') + Number(n || 0).toLocaleString('en-NZ', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
            const status = { AUTHORISED: 'Awaiting payment', PAID: 'Paid', DRAFT: 'Draft', SUBMITTED: 'Awaiting approval', VOIDED: 'Voided' }[c.status] || c.status;
            const overlay = document.createElement('div');
            overlay.className = 'modal-overlay';
            overlay.innerHTML = `
                <div class="modal-box xc-box">
                    <h3 class="modal-title">${escHtml(c.invoiceNumber)} is already in Xero</h3>
                    <p class="xc-inv"><a href="https://go.xero.com/AccountsReceivable/View.aspx?InvoiceID=${encodeURIComponent(c.invoiceId)}" target="_blank" rel="noopener"><strong>${escHtml(c.invoiceNumber)}</strong> ↗</a>
                        · ${escHtml(c.contact || 'Unknown contact')} · ${escHtml(money(c.total))} · ${escHtml(fmtDate(c.date))} · ${escHtml(status)}${c.reference ? ` · ref ${escHtml(c.reference)}` : ''}</p>
                    <div class="modal-actions">
                        <button class="btn-primary" id="xc-link">Link to ${escHtml(c.invoiceNumber)}</button>
                        ${suggest ? `<button class="btn-secondary" id="xc-new">Send as ${escHtml(suggest)}</button>` : ''}
                        <button class="btn-secondary" id="xc-cancel">Cancel</button>
                    </div>
                </div>`;
            document.body.appendChild(overlay);
            const close = v => { document.removeEventListener('keydown', onKey); overlay.remove(); resolve(v); };
            const onKey = e => { if (e.key === 'Escape') close(null); };
            overlay.querySelector('#xc-link').addEventListener('click', () => close({ link: true }));
            overlay.querySelector('#xc-new')?.addEventListener('click', () => close({ number: suggest }));
            overlay.querySelector('#xc-cancel').addEventListener('click', () => close(null));
            overlay.addEventListener('click', e => { if (e.target === overlay) close(null); });
            document.addEventListener('keydown', onKey);
        });
    }

    function openLinkXeroModal({ invoiceId = '', invoiceNumber = '' } = {}) {
        return new Promise(resolve => {
            const overlay = document.createElement('div');
            overlay.className = 'modal-overlay';
            overlay.innerHTML = `
                <div class="modal-box">
                    <h3 class="modal-title">Link to Xero Invoice</h3>
                    <div class="modal-field">
                        <label>Xero invoice URL or ID</label>
                        <input type="text" id="lx-id" placeholder="Paste URL or InvoiceID" value="${escHtml(invoiceId)}">
                        <span class="modal-hint">Accepts the full Edit.aspx URL or just the GUID.</span>
                    </div>
                    <div class="modal-field">
                        <label>Invoice number <span class="modal-hint">optional</span></label>
                        <input type="text" id="lx-num" placeholder="INV-1042" value="${escHtml(invoiceNumber)}">
                    </div>
                    <div id="lx-error" style="display:none;color:#dc2626;font-size:0.9em;margin-bottom:0.65rem"></div>
                    <div class="modal-actions">
                        <button class="btn-primary" id="lx-save">Link</button>
                        <button class="btn-secondary" id="lx-cancel">Cancel</button>
                    </div>
                </div>`;
            document.body.appendChild(overlay);

            const idInput  = overlay.querySelector('#lx-id');
            const numInput = overlay.querySelector('#lx-num');
            const errEl    = overlay.querySelector('#lx-error');
            const saveBtn  = overlay.querySelector('#lx-save');

            const close = value => {
                document.removeEventListener('keydown', onKey);
                overlay.remove();
                resolve(value);
            };
            const onKey = e => {
                if (e.key === 'Escape') close(null);
                if (e.key === 'Enter' && (e.target === idInput || e.target === numInput)) save();
            };
            const save = () => {
                const raw = idInput.value.trim();
                if (!raw) { errEl.textContent = 'Paste a Xero URL or invoice ID.'; errEl.style.display = ''; return; }
                const guidMatch = raw.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
                const id = guidMatch ? guidMatch[0] : raw;
                if (!guidMatch && !/^[0-9a-f-]{20,}$/i.test(id)) {
                    errEl.textContent = "Couldn't find an InvoiceID GUID in that input.";
                    errEl.style.display = '';
                    return;
                }
                close({ invoiceId: id, invoiceNumber: numInput.value.trim() || null });
            };

            saveBtn.addEventListener('click', save);
            overlay.querySelector('#lx-cancel').addEventListener('click', () => close(null));
            overlay.addEventListener('click', e => { if (e.target === overlay) close(null); });
            document.addEventListener('keydown', onKey);

            setTimeout(() => idInput.focus(), 0);
        });
    }

    // Courier label confirm modal. Pre-fills from the order; the operator
    // completes the fields orders don't store (suburb / postcode / phone /
    // package dims) then confirms. Resolves the GSS payload or null on cancel.
    // A line that represents courier boxes/labels rather than product.
    // Prime Ties freight SKUs are FR-01..FR-04 ("Courier - <Zone>").
    function isCourierLine(l) {
        const sku  = String(l?.sku || '').toUpperCase();
        const desc = String(l?.description || '').toLowerCase();
        return /^FR-\d|COURIER|FREIGHT|CARTAGE|LABEL/.test(sku) || /courier|freight|cartage|\blabel/.test(desc);
    }

    // True when an order would invoice without freight but probably shouldn't —
    // it has product lines, no courier/freight line, and isn't a pickup or an
    // export. Orders received from PGG via the portal commonly arrive like this.
    // True when the order ships to a Pickup store (catalogue flag) — those
    // legitimately carry no freight, so the missing-freight warning is moot.
    // Uses the stores cache; resolves by stored storeId, else fuzzy match.
    function orderStoreIsPickup(order) {
        const stores = storesCache;
        if (!Array.isArray(stores) || !stores.length) return false;
        const st = order?.shipTo || {};
        const store = (st.storeId && stores.find(s => s.id === st.storeId)) || resolveStore(order, stores);
        return !!(store && store.pickup);
    }

    function orderMissingFreight(order) {
        const method = String(order?.fulfilmentMethod || 'courier').toLowerCase();
        if (method === 'pickup') return false;
        if (order?.customer?.isExport) return false;
        if (orderStoreIsPickup(order)) return false; // pickup store → no freight expected
        const lines = order?.lines || [];
        const hasProduct = lines.some(l => !isCourierLine(l) && (Number(l.quantity) || 0) !== 0);
        const hasFreight = lines.some(l => isCourierLine(l));
        return hasProduct && !hasFreight;
    }

    // A freight (not courier) shipment — carries a per-carton/pallet freight
    // line (FR-05/FR-06). Those go on a pallet/transport run, not Post Haste.
    function isFreightShipment(order) {
        return (order?.lines || []).some(l =>
            /^FR-0[56]\b/i.test(String(l.sku || '')) || /\bpallet\b/i.test(String(l.description || '')));
    }

    // Prompt to create courier labels? Courier-shippable, not yet labelled,
    // and not a freight / pickup / export order.
    function shouldOfferCourierLabels(order) {
        if (order?.courier?.connote) return false;
        if (order?.customer?.isExport) return false;
        if (String(order?.fulfilmentMethod || 'courier').toLowerCase() === 'pickup') return false;
        if (shipsAsFreight(order)) return false;
        return (order?.lines || []).some(l => !isCourierLine(l) && (Number(l.quantity) || 0) > 0);
    }

    // Number of courier labels invoiced on the order (sum of courier-line qty).
    // null when the order carries no courier/freight line to reconcile against.
    function invoicedLabelCount(order) {
        const lines = (order.lines || []).filter(isCourierLine);
        if (!lines.length) return null;
        return lines.reduce((s, l) => s + (Number(l.quantity) || 0), 0);
    }

    // Warning chip for a courier label whose count is off — either from the
    // boxes the order needs, or from the labels invoiced. Empty when both agree.
    function courierMismatchTag(c) {
        if (!c) return '';
        const created = c.boxesOrdered;
        const bits = [], titles = [];
        if (c.boxMismatch) { bits.push(`${created}≠${c.boxesExpected}📦`); titles.push(`${created} label(s) created but ${c.boxesExpected} box(es) needed`); }
        if (c.invoiceMismatch) { bits.push(`${created}≠${c.invoicedLabels}💲`); titles.push(`${created} label(s) created but ${c.invoicedLabels} invoiced`); }
        // Legacy labels stored before the split flags — fall back to the single flag.
        if (!bits.length && c.labelMismatch && c.invoicedLabels != null) {
            bits.push(`${created}≠${c.invoicedLabels}`); titles.push(`${created} label(s) created but ${c.invoicedLabels} invoiced`);
        }
        if (!bits.length) return '';
        return `<span class="courier-chip-warn" title="${escHtml(titles.join('; '))}">⚠ ${escHtml(bits.join(' '))}</span>`;
    }

    // Items catalogue (SKU → item incl. unitsPerBox), cached. Used so the client
    // counts boxes the SAME way the server does (functions/api/_freight.js
    // boxCount → itemsMap.unitsPerBox) rather than guessing from the line alone.
    let _catalogItemsMap = null;
    async function loadCatalogItemsMap() {
        if (_catalogItemsMap) return _catalogItemsMap;
        try {
            const items = await api('/api/catalog/items');
            const m = new Map();
            for (const it of items || []) if (it.id) m.set(String(it.id).toUpperCase(), it);
            _catalogItemsMap = m;
        } catch { _catalogItemsMap = new Map(); }
        return _catalogItemsMap;
    }
    // Units per box for a line. Authoritative: the catalogue's unitsPerBox
    // (e.g. 10 for 1kg bags, 1 for 10kg). Fallbacks when the catalogue isn't
    // loaded / the SKU is unknown: infer from kgPerUnit (1kg → 10/box), else 1.
    function unitsPerBoxForLine(line) {
        const it = _catalogItemsMap && _catalogItemsMap.get(String(line.sku || '').toUpperCase());
        if (it && Number(it.unitsPerBox) > 0) return Number(it.unitsPerBox);
        const per = Number(line.kgPerUnit);
        if (!isNaN(per) && per > 0 && per < 5) return 10;
        return 1;
    }

    // Boxes the order PHYSICALLY needs, from product lines only — deliberately
    // ignoring any courier/freight line (that reflects what was *invoiced*, not
    // what ships). Mirrors the server: Σ ceil(qty ÷ unitsPerBox). Returns null
    // when there are no shippable product lines to judge by.
    function physicalBoxCount(order) {
        let boxes = 0, hasProduct = false;
        (order.lines || []).filter(l => !isCourierLine(l)).forEach(l => {
            const qty = Number(l.quantity) || 0;
            if (!qty) return;
            hasProduct = true;
            boxes += Math.ceil(qty / unitsPerBoxForLine(l));
        });
        return hasProduct ? boxes : null;
    }

    // Above this box count an order ships as freight (pallet/transport), not as
    // individual Post Haste courier labels — mirrors COURIER_MAX_BOXES in
    // functions/api/_freight.js. Keep the two in sync.
    const COURIER_MAX_BOXES = 14;

    // True when the order should ship as FREIGHT rather than courier: it already
    // carries a freight/pallet line, OR it exceeds the courier box ceiling. In
    // that case the priority action is the address label, not courier labels.
    function shipsAsFreight(order) {
        if (isFreightShipment(order)) return true;
        const boxes = physicalBoxCount(order);
        return boxes != null && boxes > COURIER_MAX_BOXES;
    }

    // Derive courier packages from an order. Every carton is the standard
    // 36×46×35 cm box weighing 11.5 kg (product + packaging), so packages are
    // uniform — only the box COUNT varies:
    //  1. If the order carries a courier/freight line, its quantity IS the box
    //     count (one courier label per box).
    //  2. Otherwise derive it: bundles (kgPerUnit ≥ 5) = 1 box per unit;
    //     1kg bags = 1 box per 10.
    // Returns { boxes, totalKg, packages, source }.
    function derivePackages(order) {
        const BOX = { length: 46, width: 45, height: 36 }; // cm, standard carton
        const BOX_KG = 11.5; // standard full-box weight (product + packaging)
        const lines = order.lines || [];

        // (1) What physically ships: Σ ceil(qty ÷ unitsPerBox) over the product
        //     lines (10 × 1kg bags = 1 box). The courier line is what was
        //     INVOICED and is checked against this separately — it must never
        //     drive the label count (a wrong quantity there meant 10 labels).
        let boxes = 0;
        let source = 'derived';
        lines.filter(l => !isCourierLine(l)).forEach(l => {
            const qty = Number(l.quantity) || 0;
            if (!qty) return;
            boxes += Math.ceil(qty / unitsPerBoxForLine(l));
        });
        // (2) No product lines at all — fall back to the courier line, then 1.
        if (boxes <= 0) {
            source = 'courier-line';
            boxes = lines.filter(isCourierLine).reduce((t, l) => t + (Number(l.quantity) || 0), 0);
        }
        if (boxes <= 0) boxes = 1;

        const packages = Array.from({ length: boxes }, () => ({ ...BOX, kg: BOX_KG }));
        const totalKg = Math.round(boxes * BOX_KG * 100) / 100;
        return { boxes, totalKg, packages, source };
    }

    // Package presets — dims (cm) + per-box weight (kg). "custom" leaves the
    // fields free. Standard box is the default.
    const COURIER_PRESETS = {
        box:    { label: 'Standard box · 11.5 kg (46×45×36)', l: 46, w: 45, h: 36, kg: 11.5 },
        bag:    { label: 'Standard bag · 1.5 kg (30×20×10)',  l: 30, w: 20, h: 10, kg: 1.5 },
        custom: { label: 'Custom (enter dims + weight)',       l: null, w: null, h: null, kg: null },
    };

    function openCourierModal(order, store) {
        return new Promise(resolve => {
            const st   = order.shipTo || {};
            store = store || {};
            // Prefer the order's own structured fields (captured at creation for
            // new orders), then fall back to the resolved store catalogue row.
            const street   = (st.street || store.address || (st.address || '').split('\n')[0] || '').trim();
            // We don't capture a Suburb in the store list — but "Branch" is the
            // local town/suburb GoSweetSpot needs, so fall back to it. Use the
            // catalogue row's clean branch (st.branch is often "Customer - Branch").
            const suburb   = (st.suburb || store.suburb || store.branch || '').trim();
            const city     = st.city     || store.city     || '';
            const postcode = st.postcode || store.postcode || '';
            const phone    = st.phone    || store.phone    || '';
            const name = (order.customer && order.customer.name) || store.customer || st.branch || order.id;
            const contact = st.branch || [store.customer, store.branch].filter(Boolean).join(' - ');
            const ref  = order.poNumber || order.id;
            const derived = derivePackages(order);
            const invoiced = invoicedLabelCount(order);   // labels invoiced (null if no courier line)
            const boxesExpected = physicalBoxCount(order); // boxes the order physically needs (null if no products)
            const defaultBoxes = boxesExpected || derived.boxes || 1;
            // Print-options page: available label printers + the depot slip printer.
            const labelPrinters = getPrinters().filter(p => Array.isArray(p.documents) && p.documents.includes('label'));
            const depotPrinter  = getDepotPrinter();

            const overlay = document.createElement('div');
            overlay.className = 'modal-overlay';
            overlay.innerHTML = `
                <div class="modal-box modal-box--wide courier-modal-box">
                    <h3 class="modal-title">Create Courier Label</h3>
                    <p class="modal-hint" style="margin:-0.35rem 0 0.85rem">
                        ⚠ Live — this creates a real, billable Post Haste consignment.
                    </p>
                    <div class="cm-steps">
                        <button type="button" class="cm-step cm-step--active" data-goto="1"><span class="cm-step-num">1</span> Recipient</button>
                        <span class="cm-step-line"></span>
                        <button type="button" class="cm-step" data-goto="2"><span class="cm-step-num">2</span> Items</button>
                        <span class="cm-step-line"></span>
                        <button type="button" class="cm-step" data-goto="3"><span class="cm-step-num">3</span> Print</button>
                    </div>

                    <div class="cm-page" data-page="1">
                        <div class="courier-modal-grid">
                            <div class="modal-field cm-span2">
                                <label>Recipient name</label>
                                <input type="text" id="cm-name" data-required="1" value="${escHtml(name)}">
                            </div>
                            <div class="modal-field">
                                <label>Contact person <span class="modal-hint">optional</span></label>
                                <input type="text" id="cm-contact" value="${escHtml(contact)}">
                            </div>
                            <div class="modal-field">
                                <label>Phone <span class="modal-hint">optional</span></label>
                                <input type="text" id="cm-phone" value="${escHtml(phone)}" placeholder="021 …">
                            </div>
                            <div class="modal-field cm-span2">
                                <label>Street address</label>
                                <input type="text" id="cm-street" data-required="1" value="${escHtml(street)}">
                            </div>
                            <div class="modal-field">
                                <label>Suburb</label>
                                <input type="text" id="cm-suburb" data-required="1" value="${escHtml(suburb)}">
                            </div>
                            <div class="modal-field">
                                <label>City</label>
                                <input type="text" id="cm-city" data-required="1" value="${escHtml(city)}">
                            </div>
                            <div class="modal-field">
                                <label>Postcode</label>
                                <input type="text" id="cm-postcode" data-required="1" value="${escHtml(postcode)}">
                            </div>
                            <div class="modal-field">
                                <label>Country</label>
                                <input type="text" id="cm-country" data-required="1" value="NZ">
                            </div>
                            <div class="modal-field cm-span2">
                                <label>Delivery instructions <span class="modal-hint">optional</span></label>
                                <input type="text" id="cm-instructions" value="" placeholder="e.g. leave at door, call on arrival…">
                            </div>
                        </div>
                    </div>

                    <div class="cm-page" data-page="2" hidden>
                        <div class="courier-modal-grid">
                            <div class="modal-field cm-span2">
                                <label>Package type</label>
                                <select id="cm-preset">
                                    ${Object.entries(COURIER_PRESETS).map(([k, p]) => `<option value="${k}">${escHtml(p.label)}</option>`).join('')}
                                </select>
                            </div>
                            <div class="modal-field">
                                <label>Labels (one per box) <span class="modal-hint">${boxesExpected != null ? boxesExpected + ' box' + (boxesExpected === 1 ? '' : 'es') + ' needed' : 'auto'}</span></label>
                                <input type="number" id="cm-boxes" data-required="1" value="${defaultBoxes}" min="1" step="1">
                            </div>
                            <div class="modal-field">
                                <label>Total weight (kg) <span class="modal-hint">auto</span></label>
                                <input type="number" id="cm-kg" data-required="1" value="${derived.totalKg}" min="0.1" step="0.1">
                            </div>
                            <div class="modal-field cm-span2">
                                <label>Box L×W×H (cm)</label>
                                <div class="cm-dims">
                                    <input type="number" id="cm-l" value="46" min="1" step="1">
                                    <input type="number" id="cm-w" value="45" min="1" step="1">
                                    <input type="number" id="cm-h" value="36" min="1" step="1">
                                </div>
                            </div>
                            <div class="modal-field cm-span2">
                                <label>Reference</label>
                                <input type="text" id="cm-ref" data-required="1" value="${escHtml(ref)}" maxlength="50">
                            </div>
                            <div class="modal-field cm-span2 cm-options-field">
                                <div class="cm-options">
                                    <button type="button" class="cm-options-toggle" id="cm-options-toggle" aria-expanded="false">
                                        <span class="cm-options-tick">✓</span>
                                        <span class="cm-options-summary" id="cm-options-summary">Signature required</span>
                                        <span class="cm-options-chev">▾</span>
                                    </button>
                                    <div class="cm-options-body" id="cm-options-body" hidden>
                                        <label class="cm-check"><input type="checkbox" id="cm-sig" checked> Signature required</label>
                                        <label class="cm-check"><input type="checkbox" id="cm-sat"> Saturday delivery</label>
                                        <label class="cm-check"><input type="checkbox" id="cm-rural"> Rural delivery</label>
                                    </div>
                                </div>
                            </div>
                        </div>
                        <div id="cm-recon" class="cm-recon" style="display:none"></div>
                    </div>

                    <div class="cm-page" data-page="3" hidden>
                        <div class="cm-created" id="cm-created"></div>
                        <div class="courier-modal-grid">
                            <div class="modal-field cm-span2">
                                <label>Send label to</label>
                                <select id="cm-print-target">
                                    ${labelPrinters.map(p => `<option value="${escHtml(String(p.id))}">🖨 ${escHtml(p.label || ('Printer #' + p.id))}</option>`).join('')}
                                    <option value="pdf"${labelPrinters.length ? '' : ' selected'}>Open PDF (print manually)</option>
                                </select>
                            </div>
                            <div class="modal-field cm-span2">
                                <label class="cm-check"><input type="checkbox" id="cm-print-slip"> Also print packing slip${depotPrinter ? ' → ' + escHtml(depotPrinter.label || 'depot') : ''}</label>
                            </div>
                            ${labelPrinters.length ? '' : `<div class="modal-field cm-span2"><p class="modal-hint">No label printer configured yet — the label will open as a PDF to print manually. Add one in config.json with <code>documents: ["label"]</code>.</p></div>`}
                        </div>
                    </div>

                    <div id="cm-error" style="display:none;color:#dc2626;font-size:0.9em;margin:0.4rem 0"></div>
                    <div class="modal-actions">
                        <button class="btn-secondary" id="cm-cancel">Cancel</button>
                        <button class="btn-secondary" id="cm-back" hidden>← Back</button>
                        <button class="btn-primary" id="cm-next" hidden>Next →</button>
                        <button class="btn-primary" id="cm-create" hidden>Create label</button>
                        <button class="btn-secondary" id="cm-done" hidden>Done</button>
                        <button class="btn-primary" id="cm-print" hidden>🖨 Print label</button>
                    </div>
                </div>`;
            document.body.appendChild(overlay);

            const $ = sel => overlay.querySelector(sel);
            const errEl = $('#cm-error');
            let createdResult = null; // set once the label is created (page 2 → 3)
            const close = value => { document.removeEventListener('keydown', onKey); overlay.remove(); resolve(value); };
            // Dismissing (Esc / backdrop) after the label was created must still
            // return it so the order updates — the consignment already exists.
            const dismiss = () => close(createdResult ? { result: createdResult, print: null } : null);
            const onKey = e => { if (e.key === 'Escape') dismiss(); };

            // Two-fold reconciliation, live as the label count changes:
            //   1) labels vs boxes the order physically needs
            //   2) labels vs labels invoiced on the order
            const reconEl = $('#cm-recon');
            // Only surface reconciliation when something is OFF — when the label
            // count matches the boxes needed and the invoiced count, stay silent.
            function updateRecon() {
                const boxes = Math.max(1, parseInt($('#cm-boxes').value, 10) || 1); // labels to create
                const rows = [];
                const plural = n => n === 1 ? '' : 's';
                if (boxesExpected != null && boxes !== boxesExpected) {
                    rows.push(`⚠ ${boxes} label${plural(boxes)} but ${boxesExpected} box${boxesExpected === 1 ? '' : 'es'} needed`);
                }
                if (invoiced != null && boxes !== invoiced) {
                    rows.push(`⚠ ${boxes} label${plural(boxes)} but ${invoiced} invoiced`);
                }
                // A mismatch blocks creation — the counts must line up first.
                const create = $('#cm-create');
                if (create) {
                    create.disabled = rows.length > 0;
                    create.title = rows.length ? 'Resolve the label vs box/invoiced mismatch before creating' : '';
                }
                if (!rows.length) { reconEl.style.display = 'none'; return; }
                reconEl.className = 'cm-recon cm-recon--warn';
                reconEl.innerHTML = rows.join('<br>') + '<br><span class="cm-recon-note">Match the label count before creating.</span>';
                reconEl.style.display = '';
            }
            // Package presets — set dims + per-box weight; "custom" frees them.
            const presetEl = $('#cm-preset');
            function syncWeight() {
                const p = COURIER_PRESETS[presetEl.value];
                if (presetEl.value !== 'custom' && p) {
                    const boxes = Math.max(1, parseInt($('#cm-boxes').value, 10) || 1);
                    $('#cm-kg').value = Math.round(boxes * p.kg * 100) / 100;
                }
            }
            function applyPreset() {
                const p = COURIER_PRESETS[presetEl.value];
                const custom = presetEl.value === 'custom';
                if (!custom && p) { $('#cm-l').value = p.l; $('#cm-w').value = p.w; $('#cm-h').value = p.h; }
                $('#cm-l').disabled = $('#cm-w').disabled = $('#cm-h').disabled = $('#cm-kg').disabled = !custom;
                syncWeight();
            }
            presetEl.addEventListener('change', applyPreset);
            $('#cm-boxes').addEventListener('input', () => { updateRecon(); syncWeight(); });
            applyPreset();
            updateRecon();

            // ── Field validation colouring — green outline when populated, red
            //    when a required field is empty (optional fields stay neutral). ──
            function markField(el) {
                const req = el.dataset.required === '1';
                const val = (el.value || '').trim();
                el.classList.toggle('cm-valid', !!val);
                el.classList.toggle('cm-invalid', req && !val);
            }
            overlay.querySelectorAll('.courier-modal-grid input:not([type=checkbox])').forEach(el => {
                el.addEventListener('input', () => markField(el));
                markField(el);
            });
            const pageValid = page => [...overlay.querySelectorAll(`.cm-page[data-page="${page}"] input[data-required="1"]`)]
                .every(el => (el.value || '').trim());
            const markPage = page => overlay.querySelectorAll(`.cm-page[data-page="${page}"] input`).forEach(markField);

            // ── Three-page wizard: 1 Recipient → 2 Items → 3 Print ──
            const TOTAL_STEPS = 3;
            let step = 1;
            function showStep(n) {
                step = n;
                overlay.querySelectorAll('.cm-page').forEach(p => { p.hidden = p.dataset.page !== String(n); });
                overlay.querySelectorAll('.cm-step').forEach(s => {
                    s.classList.toggle('cm-step--active', s.dataset.goto === String(n));
                    s.classList.toggle('cm-step--done', Number(s.dataset.goto) < n);
                });
                // Buttons per step: 1 Cancel/Next · 2 Cancel/Back/Create · 3 Done/Print
                $('#cm-cancel').hidden = n === 3;
                $('#cm-back').hidden   = n !== 2;
                $('#cm-next').hidden   = n !== 1;
                $('#cm-create').hidden = n !== 2;
                $('#cm-done').hidden   = n !== 3;
                $('#cm-print').hidden  = n !== 3;
                if (n === 2) updateRecon();
                const first = overlay.querySelector(`.cm-page[data-page="${n}"] input:not([disabled]), .cm-page[data-page="${n}"] select`);
                setTimeout(() => first && first.focus(), 0);
            }
            // Validate the page being left before moving forward.
            function canLeave(page) {
                if (pageValid(page)) { errEl.style.display = 'none'; return true; }
                markPage(page);
                errEl.textContent = page === 1
                    ? 'Fill in the required recipient fields (highlighted red) before continuing.'
                    : 'Fill in the required item fields (highlighted red) before continuing.';
                errEl.style.display = '';
                return false;
            }
            function goTo(target) {
                if (createdResult) return;          // locked once the label exists
                if (target === 3) return;           // page 3 is only reached by creating
                if (target > step) { for (let p = step; p < target; p++) if (!canLeave(p)) return; }
                showStep(target);
            }
            $('#cm-next').addEventListener('click', () => goTo(step + 1));
            $('#cm-back').addEventListener('click', () => { errEl.style.display = 'none'; showStep(step - 1); });
            overlay.querySelectorAll('.cm-step').forEach(s => s.addEventListener('click', () => goTo(Number(s.dataset.goto))));

            // ── Delivery options collapsed to a tick; expand to change ──
            const optBody = $('#cm-options-body');
            function updateOptSummary() {
                const on = [];
                if ($('#cm-sig').checked)   on.push('Signature');
                if ($('#cm-sat').checked)   on.push('Saturday');
                if ($('#cm-rural').checked) on.push('Rural');
                $('#cm-options-summary').textContent = on.length ? on.join(' · ') : 'No extra options';
                $('#cm-options-toggle').classList.toggle('cm-options-none', !on.length);
            }
            $('#cm-options-toggle').addEventListener('click', () => {
                const open = optBody.hasAttribute('hidden');
                optBody.toggleAttribute('hidden', !open);
                $('#cm-options-toggle').setAttribute('aria-expanded', String(open));
                $('#cm-options-toggle').classList.toggle('cm-options-open', open);
            });
            ['#cm-sig', '#cm-sat', '#cm-rural'].forEach(id => $(id).addEventListener('change', updateOptSummary));
            updateOptSummary();

            // Build the GSS API payload from the Recipient + Items pages.
            function buildPayload() {
                const boxes = Math.max(1, parseInt($('#cm-boxes').value, 10) || 1);
                const totalKg = Math.max(0.1, parseFloat($('#cm-kg').value) || 0.1);
                const preset = COURIER_PRESETS[presetEl.value];
                const L = Number($('#cm-l').value) || 46, W = Number($('#cm-w').value) || 45, H = Number($('#cm-h').value) || 36;
                // Per-box weight comes from the preset; custom splits the total.
                const perBoxKg = (presetEl.value !== 'custom' && preset)
                    ? preset.kg
                    : Math.round((totalKg / boxes) * 100) / 100;
                const packages = Array.from({ length: boxes }, (_, i) => ({
                    name: `${order.id} box ${i + 1}/${boxes}`,
                    length: L, width: W, height: H, kg: Math.max(0.1, Math.round(perBoxKg * 100) / 100),
                }));
                return {
                    orderId: order.id,
                    destination: {
                        name: $('#cm-name').value.trim(),
                        contactPerson: $('#cm-contact').value.trim(),
                        phone: $('#cm-phone').value.trim(),
                        street: $('#cm-street').value.trim(),
                        suburb: $('#cm-suburb').value.trim(),
                        city: $('#cm-city').value.trim(),
                        postcode: $('#cm-postcode').value.trim(),
                        countryCode: $('#cm-country').value.trim() || 'NZ',
                        isRural: $('#cm-rural').checked,
                        instructions: $('#cm-instructions').value.trim(),
                    },
                    packages,
                    invoicedLabels: invoiced,       // labels charged on the order (null if none)
                    boxesExpected,                  // boxes the order physically needs (null if no products)
                    reference: $('#cm-ref').value.trim(),
                    signatureRequired: $('#cm-sig').checked,
                    saturday: $('#cm-sat').checked,
                    carrier: 'Post Haste',
                };
            }

            // Create the label (between Items and Print). On success advance to
            // the Print page; the consignment now exists server-side.
            $('#cm-create').addEventListener('click', async () => {
                if (!pageValid(1)) { markPage(1); showStep(1); errEl.textContent = 'Fill in the required recipient fields (highlighted red).'; errEl.style.display = ''; return; }
                if (!canLeave(2)) return;
                const btn = $('#cm-create');
                btn.disabled = true; btn.textContent = 'Creating…';
                errEl.style.display = 'none';
                try {
                    createdResult = await api('/api/courier/label', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify(buildPayload()),
                    });
                    $('#cm-created').textContent = `✓ Label created · ${createdResult.carrier} ${createdResult.connote}${createdResult.mock ? ' (TEST)' : ''}`;
                    showStep(3);
                } catch (e) {
                    errEl.textContent = 'Courier label failed: ' + e.message;
                    errEl.style.display = '';
                    btn.disabled = false; btn.textContent = 'Create label';
                }
            });

            // Print page — resolve with the created label + the print choice.
            $('#cm-print').addEventListener('click', () => close({
                result: createdResult,
                print: { target: $('#cm-print-target').value, slip: $('#cm-print-slip').checked },
            }));
            $('#cm-done').addEventListener('click', () => close({ result: createdResult, print: null }));

            $('#cm-cancel').addEventListener('click', () => close(null));
            overlay.addEventListener('click', e => { if (e.target === overlay) dismiss(); });
            document.addEventListener('keydown', onKey);
            showStep(1);
        });
    }

    // Print a courier label PDF (base64) to a PrintNode 'label' printer, or fall
    // back to opening it in a new tab for manual printing.
    // opts.pdf → open the PDF (no print); opts.printerId → send to that printer;
    // neither → auto-pick the first 'label' printer. Falls back to PDF on failure.
    async function printCourierLabel(order, labelBase64, opts = {}) {
        if (!labelBase64) {
            showToast('No printable label in test mode — go live to fetch the real PDF.');
            return;
        }
        const openPdf = (why = '') => {
            const win = window.open('', '_blank');
            if (win) win.document.write(`<iframe src="data:application/pdf;base64,${labelBase64}" style="width:100%;height:100%;border:0"></iframe>`);
            logEvent(order.id, 'Opened courier label PDF', [order.courier?.connote, why].filter(Boolean).join(' · '), docEvent('label', 'view'));
        };
        if (opts.pdf) { openPdf(); return; }
        const labelPrinter = opts.printerId
            ? getPrinters().find(p => p.id === opts.printerId)
            : getPrinters().find(p => Array.isArray(p.documents) && p.documents.includes('label'));
        if (labelPrinter) {
            try {
                const result = await sendToPrintNode({ order, document: 'label', pdfBase64: labelBase64, printerId: labelPrinter.id, printerLabel: labelPrinter.label });
                if (result.success) {
                    showToast(`Label printed at ${labelPrinter.label}`);
                    return;
                }
                showErrorBanner(`Label print not confirmed at ${labelPrinter.label} — opening PDF instead.`);
            } catch (e) {
                showErrorBanner('Label print failed: ' + e.message + ' — opening PDF instead.');
                logEvent(order.id, 'Print error — courier label', `${labelPrinter.label} · ${e.message}`, docEvent('label', 'printnode'));
            }
            openPdf('fallback after print failed');
            return;
        }
        openPdf();
    }

    // Resolve an order back to its store catalogue row — by stored storeId
    // (new orders), else by matching the branch/customer text (legacy orders).
    function resolveStore(order, stores) {
        if (!Array.isArray(stores) || !stores.length) return null;
        const st = order.shipTo || {};
        if (st.storeId) {
            const byId = stores.find(s => s.id === st.storeId);
            if (byId) return byId;
        }
        const norm = v => (v || '').toLowerCase().replace(/\s*[-—]\s*/g, ' ').replace(/\s+/g, ' ').trim();
        const branch = norm(st.branch);
        if (!branch) return null;
        // st.branch is usually "Customer - Branch"; match on the joined display name first.
        return stores.find(s => norm([s.customer, s.branch].join(' ')) === branch)
            || stores.find(s => branch && norm(s.branch) && branch.includes(norm(s.branch))
                                 && norm(s.customer) && branch.includes(norm(s.customer)))
            || null;
    }

    async function runCreateCourier(order) {
        const [stores] = await Promise.all([
            loadCatalogStores().catch(() => []),
            loadCatalogItemsMap().catch(() => {}), // ensures correct box count in the modal
        ]);
        const store  = resolveStore(order, stores);
        // The modal now creates the label itself (between Items and Print) and
        // resolves with { result, print }. It resolves null if cancelled before
        // creation.
        const outcome = await openCourierModal(order, store);
        if (!outcome || !outcome.result) return;
        clearErrorBanner();
        const result = outcome.result;
        order.courier = {
            carrier: result.carrier, connote: result.connote, trackingUrl: result.trackingUrl,
            consignmentId: result.consignmentId, cost: result.cost, mock: result.mock,
            boxesOrdered: result.boxesOrdered, boxesExpected: result.boxesExpected,
            invoicedLabels: result.invoicedLabels,
            boxMismatch: result.boxMismatch, invoiceMismatch: result.invoiceMismatch,
            labelMismatch: result.labelMismatch,
            createdAt: result.createdAt || new Date().toISOString(),
        };
        refreshActionBar(order);
        showToast(`Label created: ${result.carrier} ${result.connote}${result.mock ? ' (TEST)' : ''}`);
        const warns = [];
        if (result.boxMismatch)     warns.push(`${result.boxesOrdered} label(s) created but ${result.boxesExpected} box(es) needed`);
        if (result.invoiceMismatch) warns.push(`${result.boxesOrdered} label(s) created but ${result.invoicedLabels} invoiced`);
        if (warns.length) showErrorBanner('⚠ Label mismatch: ' + warns.join('; ') + '.');
        // Print per the Print page (skipped when the user chose Done).
        const pc = outcome.print;
        if (pc) {
            await printCourierLabel(order, result.labelBase64,
                (pc.target && pc.target !== 'pdf') ? { printerId: Number(pc.target) } : { pdf: true });
            if (pc.slip) {
                const depot = getDepotPrinter();
                if (depot) await sendSlipToPrinter(order, null, { printerId: depot.id, label: depot.label });
            }
        }
    }

    // Reprint an existing label — refetches the PDF via GET (no new consignment).
    async function runReprintCourier(order) {
        try {
            const result = await api('/api/courier/label?orderId=' + encodeURIComponent(order.id));
            await printCourierLabel(order, result.labelBase64);
        } catch (e) {
            showErrorBanner('Reprint failed: ' + e.message);
        }
    }

    // Trigger a browser download of a base64 PDF.
    function downloadPdfBase64(base64, filename) {
        const bytes = atob(base64);
        const arr = new Uint8Array(bytes.length);
        for (let i = 0; i < bytes.length; i++) arr[i] = bytes.charCodeAt(i);
        const url = URL.createObjectURL(new Blob([arr], { type: 'application/pdf' }));
        const a = document.createElement('a');
        a.href = url; a.download = filename;
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 2000);
    }

    // Popup for a created label: PDF preview + condensed recipient/label details
    // + Print (PrintNode) / Download PDF / View Tracking (and Clear).
    function openCourierLabelModal(order) {
        const c = order.courier || {};
        const st = order.shipTo || {};
        const recipName = (order.customer && order.customer.name) || st.branch || order.id;
        const addr = [st.street || st.address, st.suburb, [st.city, st.postcode].filter(Boolean).join(' ')]
            .map(s => (s || '').trim()).filter(Boolean).map(escHtml).join('<br>');
        const labels = c.boxesOrdered || (c.packages && c.packages.length) || 1;

        const overlay = document.createElement('div');
        overlay.className = 'modal-overlay';
        overlay.innerHTML = `
            <div class="modal-box clv-box">
                <h3 class="modal-title">Courier Label</h3>
                <div class="clv-body">
                    <div class="clv-pdf" id="clv-pdf"><div class="clv-loading">Loading label…</div></div>
                    <div class="clv-side">
                        <div class="clv-detail">
                            <div class="clv-connote">📦 ${escHtml(c.connote || '—')}${c.mock ? ' <span class="courier-chip-test">TEST</span>' : ''}</div>
                            <div class="clv-meta">${escHtml(c.carrier || 'Post Haste')} · ${labels} label${labels === 1 ? '' : 's'}${c.createdAt ? ' · ' + escHtml(fmtDateTime(c.createdAt)) : ''}</div>
                            <div class="clv-recip"><strong>${escHtml(recipName)}</strong>${addr ? '<br>' + addr : ''}</div>
                        </div>
                        <div class="clv-actions">
                            <button class="btn-primary" id="clv-print">🖨 Print label</button>
                            <button class="btn-secondary" id="clv-download">⬇ Download PDF</button>
                            ${c.trackingUrl ? `<a class="btn-secondary" href="${escHtml(c.trackingUrl)}" target="_blank" rel="noopener">📍 View Tracking</a>` : `<button class="btn-secondary" disabled title="No tracking URL">📍 View Tracking</button>`}
                            <button class="btn-text clv-clear" id="clv-clear">Clear label</button>
                        </div>
                    </div>
                </div>
                <div class="modal-actions"><button class="btn-secondary" id="clv-close">Close</button></div>
            </div>`;
        document.body.appendChild(overlay);
        const $ = sel => overlay.querySelector(sel);
        const close = () => { document.removeEventListener('keydown', onKey); overlay.remove(); };
        const onKey = e => { if (e.key === 'Escape') close(); };
        $('#clv-close').addEventListener('click', close);
        overlay.addEventListener('click', e => { if (e.target === overlay) close(); });
        document.addEventListener('keydown', onKey);

        // Fetch the label PDF once; reuse it for preview / print / download.
        let labelBase64 = null;
        (async () => {
            try {
                const result = await api('/api/courier/label?orderId=' + encodeURIComponent(order.id));
                labelBase64 = result.labelBase64 || null;
                const pdf = $('#clv-pdf');
                if (labelBase64) {
                    pdf.innerHTML = `<iframe title="Courier label" src="data:application/pdf;base64,${labelBase64}"></iframe>`;
                } else {
                    pdf.innerHTML = `<div class="clv-loading">${result.mock ? 'No preview in test mode.' : 'Label PDF unavailable.'}</div>`;
                    $('#clv-download').disabled = true;
                }
            } catch (e) {
                $('#clv-pdf').innerHTML = `<div class="clv-loading">Could not load label: ${escHtml(e.message)}</div>`;
                $('#clv-download').disabled = true;
            }
        })();

        // Print label → send to PrintNode (never open the PDF; that's Download).
        $('#clv-print').addEventListener('click', async () => {
            const btn = $('#clv-print');
            const orig = btn.textContent;
            // Prefer a label-tagged printer, then the depot, then any printer.
            const printer = getPrinters().find(p => Array.isArray(p.documents) && p.documents.includes('label'))
                || getDepotPrinter() || getPrinters()[0];
            if (!printer) { showErrorBanner('No PrintNode printer configured — add one in config.json.'); return; }
            let base64 = labelBase64;
            btn.disabled = true; btn.textContent = 'Printing…';
            try {
                if (!base64) { // not loaded yet (or reopened) — refetch
                    const r = await api('/api/courier/label?orderId=' + encodeURIComponent(order.id));
                    base64 = r.labelBase64;
                }
                if (!base64) { showErrorBanner('No label PDF available to print (test mode?).'); return; }
                const result = await sendToPrintNode({ order, document: 'label', pdfBase64: base64, printerId: printer.id, printerLabel: printer.label });
                if (result.success) {
                    showToast(`Label sent to ${printer.label}`);
                } else {
                    showErrorBanner(`Print not confirmed at ${printer.label}: ${describePrintFailure(result)}`);
                }
            } catch (e) {
                showErrorBanner('Print failed: ' + e.message);
                logEvent(order.id, 'Print error — courier label', `${printer.label} · ${e.message}`, docEvent('label', 'printnode'));
            } finally {
                btn.disabled = false; btn.textContent = orig;
            }
        });
        $('#clv-download').addEventListener('click', () => {
            if (!labelBase64) return;
            const filename = `${c.connote || order.id}-label.pdf`;
            downloadPdfBase64(labelBase64, filename);
            logEvent(order.id, 'Downloaded courier label', filename, docEvent('label', 'download'));
        });
        $('#clv-clear').addEventListener('click', async () => { await runClearCourier(order); if (!order.courier) close(); });
    }

    // Clear the stored courier label so a new one can be created. Hub-side only
    // — a live Post Haste consignment is NOT voided here (do that in GoSweetSpot
    // if it shouldn't be billed).
    async function runClearCourier(order) {
        const c = order.courier || {};
        const live = c.connote && !c.mock;
        const msg = live
            ? `Clear courier label ${c.connote} from this order?\n\nThis only unlinks it in the Hub so you can create a new label. The Post Haste consignment is NOT voided — void it in GoSweetSpot if it shouldn't be billed.`
            : 'Clear the test label so you can create a new one?';
        if (!confirm(msg)) return;
        try {
            await api('/api/orders/' + order.id, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ courier: null, event: { action: 'Cleared courier label', detail: live ? 'Post Haste consignment not voided' : '' } }),
            });
            order.courier = null;
            refreshActionBar(order);
            showToast('Courier label cleared — you can create a new one');
        } catch (e) {
            showErrorBanner('Clear failed: ' + e.message);
        }
    }

    function printAddressPopup(order) {
        const ref = order.xeroInvoiceNumber || order.id;
        const win = window.open('', '_blank', 'width=1100,height=780');
        win.document.write(`<!DOCTYPE html><html><head><meta charset="UTF-8">
            <title>Address – ${escHtml(ref)}</title>
            <style>${ADDRESS_PAGE_STYLES}</style>
            </head><body>${addressPageBodyHTML(order)}</body></html>`);
        win.document.close();
        win.focus();
        setTimeout(() => { win.print(); }, 400);
        logEvent(order.id, 'Browser print — address sheet', 'print dialog opened; not confirmed', docEvent('address', 'browser'));
    }

    // Render an element to a base64-encoded PDF (no data: prefix) using html2pdf.
    // Element must already be in the DOM so it has computed dimensions.
    async function elementToPdfBase64(el, { orientation = 'portrait' } = {}) {
        if (typeof html2pdf === 'undefined') {
            throw new Error('PDF library not loaded — refresh the page and try again');
        }
        const dataUri = await html2pdf()
            .set({
                margin: 0,
                html2canvas: { scale: 2, backgroundColor: '#ffffff', useCORS: true, logging: false },
                jsPDF: { unit: 'mm', format: 'a4', orientation },
                // avoid-all + an explicit avoid selector keeps html2pdf
                // from splitting the slip across pages on near-overflow.
                pagebreak: { mode: 'avoid-all', avoid: '.packing-slip, .page' },
            })
            .from(el)
            .outputPdf('datauristring');
        // Strip "data:application/pdf;base64,"
        return dataUri.split(',')[1];
    }

    // The server polls PrintNode for up to 25s and logs the job's outcome on
    // the order itself, so callers only log failures that happen before a
    // job exists. Timeout sits above the server's poll window.
    async function sendToPrintNode({ order, document: doc, pdfBase64, printerId, printerLabel }) {
        return api('/api/print', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ orderId: order.id, document: doc, pdfBase64, printerId, printerLabel }),
            timeout: 40000,
        });
    }

    // Translate a PrintNode terminal failure into a single line for both
    // the on-screen banner and the order log.
    function describePrintFailure(result) {
        return result.message ? `${result.state}: ${result.message}` : result.state;
    }

    async function sendSlipToPrinter(order, btn, { printerId, label } = {}) {
        const orig = btn?.textContent;
        const dest = label || 'printer';
        if (btn) { btn.disabled = true; btn.textContent = `Printing → ${dest}…`; }

        // Render the slip off-screen so this works from the list view too
        // (where #packing-slip isn't on the page). Same .packing-slip class
        // means the page's existing CSS is applied at capture time.
        const host = document.createElement('div');
        host.style.cssText = 'position:fixed;left:-100000px;top:0;background:#fff;';
        host.innerHTML = `<div class="packing-slip">${slipBodyHTML(order)}</div>`;
        document.body.appendChild(host);

        let printResult = null;
        try {
            const slipEl = host.querySelector('.packing-slip');
            const pdfBase64 = await elementToPdfBase64(slipEl, { orientation: 'portrait' });
            const result = await sendToPrintNode({ order, document: 'slip', pdfBase64, printerId, printerLabel: dest });
            printResult = result;

            const jobRef = `PrintNode job #${result.jobId}`;

            if (result.success) {
                // Confirmed printed — terminal state was 'done'.
                showToast(`Slip printed at ${dest} (${jobRef})`);
                if (order.status === 'new') {
                    api('/api/orders/' + order.id, {
                        method: 'PATCH',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ status: 'reviewed' }),
                    }).then(() => {
                        order.status = 'reviewed';
                        refreshActionBar(order);
                    }).catch(() => {});
                }
            } else if (result.confirmed) {
                // Terminal failure (error/cancelled/expired) — surface PrintNode's verbatim message.
                const detail = describePrintFailure(result);
                showErrorBanner(`Print FAILED at ${dest} — ${detail}. Use "Print in browser" as a fallback. (${jobRef})`);
            } else {
                // Polling closed without a terminal state — likely the local PrintNode Client is offline.
                const stateLabel = result.state || 'pending';
                showErrorBanner(`Slip not confirmed at ${dest} after 25s — last state: ${stateLabel}. The PrintNode Client may be offline. Use "Print in browser" as a fallback. (${jobRef})`);
            }
        } catch (e) {
            showErrorBanner('Print failed: ' + e.message);
            logEvent(order.id, 'Print error — packing slip', `${dest} · ${e.message}`, docEvent('slip', 'printnode'));
        } finally {
            host.remove();
            if (btn) { btn.disabled = false; btn.textContent = orig; }
        }
        return printResult; // caller can check .success to know if it actually printed
    }

    // Generate the packing slip as a downloadable PDF — same render path as
    // the printer flow, but saved to disk instead of POSTed to PrintNode.
    // Filename matches the PrintNode job title so it lines up with the order log.
    async function downloadSlipAsPdf(order, btn) {
        const orig = btn?.textContent;
        if (btn) { btn.disabled = true; btn.textContent = 'Generating PDF…'; }

        // Render off-screen so this works from the list view too.
        const host = document.createElement('div');
        host.style.cssText = 'position:fixed;left:-100000px;top:0;background:#fff;';
        host.innerHTML = `<div class="packing-slip">${slipBodyHTML(order)}</div>`;
        document.body.appendChild(host);

        try {
            if (typeof html2pdf === 'undefined') {
                throw new Error('PDF library not loaded — refresh the page and try again');
            }
            const slipEl = host.querySelector('.packing-slip');
            const ref = order.xeroInvoiceNumber || order.id;
            const filename = `Packing Slip — ${ref}.pdf`;

            await html2pdf()
                .set({
                    margin: 0,
                    html2canvas: { scale: 2, backgroundColor: '#ffffff', useCORS: true, logging: false },
                    jsPDF:      { unit: 'mm', format: 'a4', orientation: 'portrait' },
                    filename,
                })
                .from(slipEl)
                .save();

            showToast(`Downloaded ${filename}`);
            logEvent(order.id, 'Downloaded packing slip', filename, docEvent('slip', 'download'));
        } catch (e) {
            showErrorBanner('Download failed: ' + e.message);
            logEvent(order.id, 'Download error — packing slip', e.message, docEvent('slip', 'download'));
        } finally {
            host.remove();
            if (btn) { btn.disabled = false; btn.textContent = orig; }
        }
    }

    async function sendAddressToPrinter(order, btn, { printerId, label } = {}) {
        const orig = btn?.textContent;
        const dest = label || 'printer';
        if (btn) { btn.disabled = true; btn.textContent = `Printing → ${dest}…`; }

        // Render the address sheet off-screen so html2canvas can capture it at its
        // declared 297mm × 210mm size, then remove it.
        const host = document.createElement('div');
        host.style.cssText = 'position:fixed;left:-100000px;top:0;background:#fff;';
        host.innerHTML =
            `<style>${ADDRESS_PAGE_STYLES}</style>${addressPageBodyHTML(order)}`;
        document.body.appendChild(host);

        try {
            const page = host.querySelector('.page');
            const pdfBase64 = await elementToPdfBase64(page, { orientation: 'landscape' });
            const result = await sendToPrintNode({ order, document: 'address', pdfBase64, printerId, printerLabel: dest });

            const jobRef = `PrintNode job #${result.jobId}`;

            if (result.success) {
                showToast(`Address printed at ${dest} (${jobRef})`);
            } else if (result.confirmed) {
                const detail = describePrintFailure(result);
                showErrorBanner(`Address print FAILED at ${dest} — ${detail}. (${jobRef})`);
            } else {
                const stateLabel = result.state || 'pending';
                showErrorBanner(`Address not confirmed at ${dest} after 25s — last state: ${stateLabel}. The PrintNode Client may be offline. (${jobRef})`);
            }
        } catch (e) {
            showErrorBanner('Print failed: ' + e.message);
            logEvent(order.id, 'Print error — address sheet', `${dest} · ${e.message}`, docEvent('address', 'printnode'));
        } finally {
            host.remove();
            if (btn) { btn.disabled = false; btn.textContent = orig; }
        }
    }

    function wireDetailButtons(order) {
        const orderId = order.id;

        // Status override dropdown — guard against duplicate listeners since the select
        // persists across refreshActionBar() calls (it's outside #action-btns).
        const statusSel = document.getElementById('order-status-sel');
        if (statusSel && !statusSel._wired) {
            statusSel._wired = true;
            statusSel.addEventListener('change', async e => {
                const newStatus = e.target.value;
                const prev = order.status;
                if (newStatus === 'void' && prev !== 'void') {
                    const ref = order.id;
                    const xero = order.xeroInvoiceNumber
                        ? `\n\nIts Xero invoice ${order.xeroInvoiceNumber} is not changed — void it in Xero too.` : '';
                    if (!confirm(`Void ${ref}?\n\nIt comes off sales history and stock, and can't be sent to Xero. Change the status back to undo.${xero}`)) {
                        e.target.value = prev;
                        return;
                    }
                }
                try {
                    await api('/api/orders/' + orderId, {
                        method: 'PATCH',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ status: newStatus, event: { action: 'Status changed' } }),
                    });
                    order.status = newStatus;
                    // Only rebuild action buttons — status-sel already has its listener
                    document.getElementById('action-btns').innerHTML = actionButtons(order, xeroConnected);
                    wireDetailButtons(order); // safe: _wired prevents re-adding status listener
                } catch (err) {
                    showErrorBanner('Could not update status: ' + err.message);
                    e.target.value = prev;
                }
            });
        }

        // Link to an existing Xero invoice (manual reconciliation). Same flow
        // for both the overflow menu item and, when the order was created
        // externally in Xero, the primary action button.
        async function runLinkXero(prefill) {
            const pre = prefill && prefill.invoiceId ? prefill : null;
            const result = await openLinkXeroModal({
                invoiceId: pre ? pre.invoiceId : order.xeroInvoiceId || '',
                invoiceNumber: pre ? pre.invoiceNumber : order.xeroInvoiceNumber || '',
            });
            if (!result) return;
            const { invoiceId, invoiceNumber } = result;
            // xeroSourced orders skip 'reviewed' — once linked they're ready
            // for dispatch, since the invoice already exists in Xero.
            const nextStatus = order.xeroSourced
                ? 'sent_to_xero'
                : (order.status === 'new' ? 'reviewed' : order.status);
            try {
                const updated = await api('/api/orders/' + orderId, {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        xeroInvoiceId: invoiceId,
                        xeroInvoiceNumber: invoiceNumber,
                        status: nextStatus,
                        event: { action: 'Linked to Xero invoice', detail: invoiceNumber || invoiceId },
                    }),
                });
                Object.assign(order, updated);
                showToast('Linked to Xero');
                // Refresh the slip preview, drop the banner, redraw action bar.
                // Works for both the edit view and the warehouse slip view —
                // both have a `#packing-slip` and an `#action-btns`.
                const slip = document.getElementById('packing-slip');
                if (slip) slip.innerHTML = slipBodyHTML(order);
                refreshActionBar(order);
            } catch (e) {
                showErrorBanner('Link failed: ' + e.message);
            }
        }
        document.getElementById('link-xero-btn')?.addEventListener('click', () => runLinkXero());
        document.getElementById('link-xero-primary-btn')?.addEventListener('click', () => runLinkXero());


        // Delete order
        document.getElementById('delete-order-btn')?.addEventListener('click', async () => {
            if (!confirm(`Delete order ${orderId}? This cannot be undone.`)) return;
            try {
                await api('/api/orders/' + orderId, { method: 'DELETE' });
                location.hash = 'orders';
            } catch (e) {
                showErrorBanner('Delete failed: ' + e.message);
            }
        });

        // Print address sheet
        document.getElementById('print-address-btn')?.addEventListener('click', () => {
            printAddressPopup(order);
        });

        // Courier label — create / reprint
        document.getElementById('create-courier-btn')?.addEventListener('click', e => runCreateCourier(order, e.currentTarget));
        document.getElementById('courier-label-btn')?.addEventListener('click', () => openCourierLabelModal(order));

        // Download packing slip as PDF
        document.getElementById('download-slip-btn')?.addEventListener('click', e => {
            downloadSlipAsPdf(order, e.currentTarget);
        });

        // Send-to-printer buttons are rendered dynamically from config.printers — one per
        // (printer × document) combo. Wire them via data attributes rather than fixed ids.
        document.querySelectorAll('#action-btns [data-print-doc]').forEach(btn => {
            btn.addEventListener('click', e => {
                const doc       = btn.dataset.printDoc;
                const printerId = Number(btn.dataset.printId);
                const label     = btn.dataset.printLabel || ('Printer #' + printerId);
                if (doc === 'slip')    sendSlipToPrinter(order, e.currentTarget, { printerId, label });
                if (doc === 'address') sendAddressToPrinter(order, e.currentTarget, { printerId, label });
            });
        });

        // Print — opens clean popup, advances new → reviewed
        document.getElementById('print-slip-btn')?.addEventListener('click', async () => {
            const slipEl = document.getElementById('packing-slip');
            if (!slipEl) return;
            const styles = Array.from(document.styleSheets)
                .map(s => { try { return Array.from(s.cssRules).map(r => r.cssText).join('\n'); } catch { return ''; } })
                .join('\n');
            const win = window.open('', '_blank', 'width=900,height=700');
            win.document.write(`<!DOCTYPE html><html><head><meta charset="UTF-8">
                <title>${escHtml(order.xeroInvoiceNumber || order.id)}</title>
                <style>${styles}
                html, body { margin: 0; padding: 0; background: white; height: auto; }
                /* 290mm leaves an 7mm buffer under A4 (297mm) so subpixel
                   rounding can't push the slip onto a second page. */
                .packing-slip { box-shadow: none; border-radius: 0; width: 100%; min-height: 290mm; padding: 14mm 18mm; box-sizing: border-box; }
                @media print { @page { margin: 0; size: A4; } }
                </style>
                </head><body>${slipEl.outerHTML}</body></html>`);
            win.document.close();
            win.focus();
            setTimeout(() => { win.print(); win.close(); }, 400);

            logEvent(orderId, 'Browser print — packing slip', 'print dialog opened; not confirmed', docEvent('slip', 'browser'));
        });

        // Send to Xero — advances reviewed → sent_to_xero AND auto-prints the
        // slip at the depot printer so the warehouse has it by the time
        // Andrew's finished pushing the invoice. The whole flow is:
        //   Entered → Sent to Xero → Printed at Depot → Complete.
        // Wired to both the action-bar button and the prominent banner.
        async function pushToXero(btn, { invoiceNumber = null, freightOk = false } = {}) {
            // Guard against invoicing without freight — the common PGG case.
            if (!freightOk && orderMissingFreight(order)) {
                const ok = confirm(
                    'No freight line on this order.\n\n' +
                    'It will be invoiced to Xero WITHOUT freight (common on PGG orders received via the portal).\n\n' +
                    'OK = push without freight.\nCancel = go back and add a freight line first.'
                );
                if (!ok) return;
            }
            if (btn) { btn.disabled = true; btn.textContent = 'Sending to Xero…'; }
            clearErrorBanner();
            try {
                const result = await api('/api/xero/push', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(invoiceNumber ? { orderId, invoiceNumber } : { orderId }),
                });
                // Only advance status when the order hasn't already moved past
                // this stage — a late push (dispatched before Xero) must not
                // regress a completed order back to "sent to Xero".
                const advance = order.status === 'new' || order.status === 'reviewed';
                if (advance) {
                    await api('/api/orders/' + orderId, {
                        method: 'PATCH',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ status: 'sent_to_xero' }),
                    });
                    order.status = 'sent_to_xero';
                    const sel = document.getElementById('order-status-sel');
                    if (sel) sel.value = 'sent_to_xero';
                }
                const invRow = document.querySelector('.slip-inv-details .slip-inv-row strong');
                if (invRow) invRow.textContent = result.invoiceNumber;
                order.xeroInvoiceId = result.invoiceId;
                order.xeroInvoiceNumber = result.invoiceNumber;
                refreshActionBar(order);
                showToast('Invoice created in Xero: ' + result.invoiceNumber);

                // Prompt the user to print rather than auto-printing — some
                // export and pickup orders don't need a slip at the depot.
                // Only on the normal advance flow (a late push was already
                // dispatched, so its slip is done).
                const depot = advance ? getDepotPrinter() : null;
                if (depot) {
                    const existing = document.getElementById('print-confirm-banner');
                    if (existing) existing.remove();
                    const actionBar = document.querySelector('.order-actions');
                    if (actionBar) {
                        actionBar.insertAdjacentHTML('afterend', `
                        <div class="print-confirm-banner no-print" id="print-confirm-banner">
                            <div class="print-confirm-text">
                                <strong>Send packing slip to printer?</strong>
                                <span>Prints to <em>${escHtml(depot.label)}</em> via PrintNode</span>
                            </div>
                            <div class="print-confirm-actions">
                                <button id="print-confirm-yes" class="btn-primary btn-sm">Print it</button>
                                <button id="print-confirm-skip" class="btn-secondary btn-sm">Not now</button>
                            </div>
                        </div>`);
                        document.getElementById('print-confirm-yes').addEventListener('click', () => {
                            document.getElementById('print-confirm-banner')?.remove();
                            sendSlipToPrinter(order, null, { printerId: depot.id, label: depot.label })
                                .then(printResult => {
                                    if (!printResult?.success) return;
                                    order.printedAt = new Date().toISOString();
                                    order.printedTo = depot.label;
                                    api('/api/orders/' + orderId, {
                                        method: 'PATCH',
                                        headers: { 'Content-Type': 'application/json' },
                                        body: JSON.stringify({ printedAt: order.printedAt, printedTo: order.printedTo }),
                                    }).catch(() => {});
                                    refreshActionBar(order);
                                })
                                .catch(() => {});
                        });
                        document.getElementById('print-confirm-skip').addEventListener('click', () => {
                            document.getElementById('print-confirm-banner')?.remove();
                        });
                    }
                }
            } catch (e) {
                if (e.status === 409 && e.data && e.data.conflict) {
                    if (btn) { btn.disabled = false; btn.textContent = 'Send to Xero'; }
                    const pick = await openXeroClashModal(e.data.conflict, e.data.suggest);
                    if (pick && pick.link) runLinkXero(e.data.conflict);
                    else if (pick && pick.number) pushToXero(btn, { invoiceNumber: pick.number, freightOk: true });
                    return;
                }
                console.error('Xero push failed:', e);
                const msg = e.message || 'Unknown error — check browser console';
                showErrorBanner('Xero push failed: ' + msg);
                showToast('Xero push failed: ' + msg);
                if (btn) { btn.disabled = false; btn.textContent = 'Send to Xero'; }
            }
        }
        document.getElementById('push-xero-btn')?.addEventListener('click', e => pushToXero(e.currentTarget));

        // Mark as Dispatched
        // Dispatch — primary button dispatches as Jake, dropdown item as Andrew.
        // Both carry data-dispatch-by so one handler covers them.
        async function runDispatch(e) {
            const btn = e.currentTarget;
            const dispatchedBy = btn.dataset.dispatchBy || 'Jake';
            const label = btn.textContent;
            btn.disabled = true;
            btn.textContent = 'Saving…';
            clearErrorBanner();
            try {
                await api('/api/orders/' + orderId, {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ status: 'dispatched', dispatchedBy, event: { action: 'Marked complete', detail: `by ${dispatchedBy}` } }),
                });
                order.status = 'dispatched';
                order.dispatchedBy = dispatchedBy;
                const sel = document.getElementById('order-status-sel');
                if (sel) sel.value = 'dispatched';
                refreshActionBar(order);
                showToast(`Order marked complete by ${dispatchedBy}`);
            } catch (err) {
                showErrorBanner('Error: ' + err.message);
                btn.disabled = false;
                btn.textContent = label;
            }
        }
        document.querySelectorAll('#action-btns [data-dispatch-by]').forEach(btn => btn.addEventListener('click', runDispatch));

        // Unmark as dispatched — revert to the prior stage (Sent to Xero if
        // invoiced, else New) and clear who dispatched it.
        document.getElementById('undispatch-btn')?.addEventListener('click', async () => {
            const revert = order.xeroInvoiceId ? 'sent_to_xero' : 'new';
            clearErrorBanner();
            try {
                await api('/api/orders/' + orderId, {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ status: revert, dispatchedBy: null, event: { action: 'Unmarked as dispatched' } }),
                });
                order.status = revert;
                order.dispatchedBy = null;
                const sel = document.getElementById('order-status-sel');
                if (sel) sel.value = revert;
                refreshActionBar(order);
                showToast('Unmarked as dispatched');
            } catch (e) {
                showErrorBanner('Error: ' + e.message);
            }
        });

        // Duplicate — clone this order (customer, ship-to, lines, notes) into a
        // fresh draft and open it for editing.
        document.getElementById('duplicate-order-btn')?.addEventListener('click', async () => {
            if (!confirm('Duplicate this order?\n\nA new draft is created with the same customer, ship-to and lines. It will not be linked to Xero or have a courier label.')) return;
            clearErrorBanner();
            try {
                const created = await api('/api/orders', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        customer:         order.customer,
                        poNumber:         order.poNumber,
                        shipTo:           order.shipTo,
                        lines:            (order.lines || []).map(l => ({ ...l })),
                        packingNotes:     order.packingNotes,
                        fulfilmentMethod: order.fulfilmentMethod,
                    }),
                });
                showToast('Order duplicated' + (created && created.id ? ': ' + created.id : ''));
                if (created && created.id) location.hash = 'orders/' + created.id + (isWarehouseRole() ? '' : '/edit');
            } catch (e) {
                showErrorBanner('Duplicate failed: ' + e.message);
            }
        });
    }

    // ── Error banner (persistent, above action bar) ──
    function showErrorBanner(msg) {
        let banner = document.getElementById('order-error-banner');
        if (!banner) {
            banner = document.createElement('div');
            banner.id = 'order-error-banner';
            banner.className = 'order-error-banner no-print';
            const actionsEl = document.querySelector('.order-actions');
            if (actionsEl) actionsEl.insertAdjacentElement('beforebegin', banner);
        }
        // A stale/consumed Xero token needs a reconnect — offer it inline.
        const needsReconnect = /reconnect xero|session expired|invalid_grant|refresh token/i.test(msg);
        const reconnectLink = needsReconnect
            ? ` <a href="/api/xero/auth" class="order-error-reconnect">Reconnect Xero →</a>`
            : '';
        banner.innerHTML = `<span>${escHtml(msg)}${reconnectLink}</span><button onclick="document.getElementById('order-error-banner').remove()">✕</button>`;
    }

    function clearErrorBanner() {
        document.getElementById('order-error-banner')?.remove();
    }

    // ── Escape HTML ──
    function escHtml(str) {
        return String(str || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    // ── Toast ──
    function showToast(msg) {
        const t = document.getElementById('toast');
        if (!t) return;
        t.textContent = msg;
        t.classList.add('show');
        setTimeout(() => t.classList.remove('show'), 3000);
    }

    // ── Public API ──
    return {
        renderList,
        renderNew,
        renderEdit,
        renderDetail,
        handleXeroQueryParams() {
            const params = new URLSearchParams(location.search);
            if (params.get('xero_connected')) {
                showToast('Xero connected successfully');
                history.replaceState(null, '', location.pathname + location.hash);
            } else if (params.get('xero_error')) {
                showToast('Xero error: ' + params.get('xero_error'));
                history.replaceState(null, '', location.pathname + location.hash);
            }
        },
    };

})();
