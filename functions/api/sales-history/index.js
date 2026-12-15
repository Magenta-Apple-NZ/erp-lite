// GET    /api/sales-history              — JSON: { count, byYear, byMonth, rows? }
// GET    /api/sales-history?format=csv   — CSV download (same shape as seed input)
// POST   /api/sales-history              — seed from CSV; ?apply=true commits
//
// The denormalised sales-history table is one JSON array stored under the
// single KV key `sales_history`. Each row represents one sale (one row per
// invoice/order) with the three product volume columns the business cares
// about: PT Bundles, PT Loose, eco Ties.
//
// Source taxonomy:
//   source: 'historical'   — seeded from the legacy sales CSV (pre-cutoff)
//   source: 'hub'          — appended by the Hub when a live order is pushed
//                            to Xero (handled in functions/api/xero/push.js)
//
// On seed apply, historical rows are replaced wholesale; `hub` rows are
// preserved so a re-seed doesn't wipe live activity.

import { jsonResponse, errResponse } from '../_xero.js';
import { loadLiveSales } from './_writer.js';

// ── CSV parsing (RFC-4180-ish) ──
function parseCsv(text) {
    const rows = [];
    let row = [], field = '', inQuotes = false;
    for (let i = 0; i < text.length; i++) {
        const c = text[i], next = text[i + 1];
        if (inQuotes) {
            if (c === '"' && next === '"') { field += '"'; i++; }
            else if (c === '"') inQuotes = false;
            else field += c;
        } else {
            if (c === '"') inQuotes = true;
            else if (c === ',') { row.push(field); field = ''; }
            else if (c === '\n' || c === '\r') {
                if (field.length || row.length) {
                    row.push(field);
                    rows.push(row);
                    row = []; field = '';
                }
                if (c === '\r' && next === '\n') i++;
            } else field += c;
        }
    }
    if (field.length || row.length) { row.push(field); rows.push(row); }
    return rows;
}

function parseNum(s) {
    if (s == null || s === '') return 0;
    const n = parseFloat(String(s).replace(/[,$\s]/g, ''));
    return isNaN(n) ? 0 : n;
}

// Parse any reasonable date string we might receive from a CSV column
// and return ISO `YYYY-MM-DD`. Handles:
//   - ISO: 2019-12-02
//   - NZ slash:  2/12/19, 02/12/2019  (DD/MM/[YY]YY)
//   - US slash (heuristic): treated as DD/MM only when the first part is > 12
//     so an actual US-format date that's ambiguous still parses as NZ.
function parseAnyDate(s) {
    const raw = String(s || '').trim();
    if (!raw) return null;

    // ISO YYYY-MM-DD (allow time suffix)
    const iso = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (iso) {
        const yr = parseInt(iso[1], 10);
        const mo = parseInt(iso[2], 10);
        const dy = parseInt(iso[3], 10);
        if (mo >= 1 && mo <= 12 && dy >= 1 && dy <= 31) {
            return `${yr}-${String(mo).padStart(2, '0')}-${String(dy).padStart(2, '0')}`;
        }
    }

    // D/M/Y or D-M-Y with 2- or 4-digit year. NZ convention is DD/MM.
    const slash = raw.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);
    if (slash) {
        let dy = parseInt(slash[1], 10);
        let mo = parseInt(slash[2], 10);
        let yr = parseInt(slash[3], 10);
        if (yr < 100) yr += 2000;
        if (mo < 1 || mo > 12 || dy < 1 || dy > 31) return null;
        return `${yr}-${String(mo).padStart(2, '0')}-${String(dy).padStart(2, '0')}`;
    }

    return null;
}

// Legacy alias — historical-sales-CSV path still uses this name.
function parseNzDate(s) { return parseAnyDate(s); }

// NZ financial year ends 31 Mar. April–Dec belong to FY ending the next year.
function fyLabel(year, month) {
    const endY = month >= 4 ? year + 1 : year;
    const startY = endY - 1;
    return `${String(startY).slice(-2)}/${String(endY).slice(-2)}`;
}

// Parse the historical Prime Tie sales CSV into sales rows. Throws on
// missing required columns. Returns { rows, skipped }.
function parseHistoricalCsv(csv) {
    const lines = parseCsv(csv);
    if (lines.length < 2) throw new Error('CSV has no data rows');

    const header = lines[0].map(h => h.trim());
    const findCol = pred => header.findIndex(pred);

    const dateCol     = findCol(h => h.toLowerCase() === 'date');
    const customerCol = findCol(h => h.toLowerCase() === 'customer');
    const branchCol   = findCol(h => h.toLowerCase() === 'branch');
    const poCol       = findCol(h => /^po#?$/i.test(h.trim()));
    const invCol      = findCol(h => h.toLowerCase() === 'invoice');
    // Products are a 3×2 cross: type (Prime Tie Bundles / Loose / eco Ties) ×
    // size (1kg / 10kg) = six columns. We sum the cross to get both the type
    // totals (Type chart) and the size totals (Size chart). Falls back to the
    // legacy single "… Volume" type columns + separate 1kg/10kg totals.
    // Type is identified by keyword alone — the historical sheet heads the
    // columns "Bundled - 10kg", "Loose - 1kg", "ecoTies - 10kg" (no "prime
    // tie" prefix), so don't require it. No other column carries these words.
    const is1    = l => /\b1\s*kg\b/.test(l);
    const is10   = l => /\b10\s*kg\b/.test(l);
    const bundle = l => /bundl/.test(l);
    const loose  = l => /loose/.test(l);
    const eco    = l => /eco/.test(l);
    const isTotal = l => (l.includes('volume') || /\bkg\b/.test(l)) && !is1(l) && !is10(l);
    const crossCol = (t, s) => findCol(h => { const l = h.toLowerCase(); return t(l) && s(l); });
    const xb1 = crossCol(bundle, is1), xb10 = crossCol(bundle, is10);
    const xl1 = crossCol(loose, is1),  xl10 = crossCol(loose, is10);
    const xe1 = crossCol(eco, is1),    xe10 = crossCol(eco, is10);
    const hasCross = [xb1, xb10, xl1, xl10, xe1, xe10].some(i => i >= 0);
    const bundleCol = findCol(h => bundle(h.toLowerCase()) && isTotal(h.toLowerCase()));
    const looseCol  = findCol(h => loose(h.toLowerCase())  && isTotal(h.toLowerCase()));
    const ecoCol    = findCol(h => eco(h.toLowerCase())    && isTotal(h.toLowerCase()));
    const oneKgCol  = findCol(h => /^\s*1\s*kg\b/i.test(h) || /\b1kg\b.*volume/i.test(h));
    const tenKgCol  = findCol(h => /^\s*10\s*kg\b/i.test(h) || /\b10kg\b.*volume/i.test(h));

    if (dateCol < 0 || customerCol < 0) {
        throw new Error('CSV missing required Date / Customer columns. Found: ' + header.join(', '));
    }

    const rows = [];
    const skipped = { blank: 0, noDate: 0, noCustomer: 0, cancelled: 0, allZero: 0 };
    let idx = 0;

    for (let i = 1; i < lines.length; i++) {
        const r = lines[i];
        if (!r.length || r.every(c => !String(c || '').trim())) { skipped.blank++; continue; }
        idx++;

        const isoDate = parseNzDate(r[dateCol]);
        if (!isoDate) { skipped.noDate++; continue; }
        const customer = (r[customerCol] || '').trim();
        if (!customer) { skipped.noCustomer++; continue; }

        const invoice = (r[invCol] || '').trim();
        if (invoice.toUpperCase() === 'CANCELLED') { skipped.cancelled++; continue; }

        const num = c => c >= 0 ? parseNum(r[c]) : 0;
        let bundleKg, looseKg, ecoKg, oneKg, tenKg, cross = null;
        if (hasCross) {
            const B1 = num(xb1), B10 = num(xb10), L1 = num(xl1), L10 = num(xl10), E1 = num(xe1), E10 = num(xe10);
            bundleKg = B1 + B10; looseKg = L1 + L10; ecoKg = E1 + E10;
            oneKg = B1 + L1 + E1; tenKg = B10 + L10 + E10;
            cross = { b1: B1, b10: B10, l1: L1, l10: L10, e1: E1, e10: E10 };
        } else {
            bundleKg = num(bundleCol); looseKg = num(looseCol); ecoKg = num(ecoCol);
            oneKg = num(oneKgCol); tenKg = num(tenKgCol);
        }
        if (bundleKg === 0 && looseKg === 0 && ecoKg === 0) { skipped.allZero++; continue; }

        const [yr, mo] = isoDate.split('-').map(n => parseInt(n, 10));
        rows.push({
            id:        'historical-' + String(idx).padStart(4, '0'),
            source:    'historical',
            date:      isoDate,
            month:     mo,
            year:      yr,
            fy:        fyLabel(yr, mo),
            customer,
            branch:    (r[branchCol] || '').trim(),
            poNumber:  (r[poCol] || '').replace(/\s+/g, ''),
            invoice,
            bundlesKg: bundleKg,
            looseKg,
            ecoTiesKg: ecoKg,
            oneKg,
            tenKg,
            ...(cross ? { xkg: cross } : {}),
        });
    }

    return { rows, skipped };
}

function statsByYear(rows) {
    const out = {};
    for (const r of rows) {
        const y = String(r.year);
        if (!out[y]) out[y] = { count: 0, bundlesKg: 0, looseKg: 0, ecoTiesKg: 0 };
        out[y].count++;
        out[y].bundlesKg += Number(r.bundlesKg) || 0;
        out[y].looseKg   += Number(r.looseKg)   || 0;
        out[y].ecoTiesKg += Number(r.ecoTiesKg) || 0;
    }
    return out;
}

function statsByMonth(rows) {
    const out = {};
    for (const r of rows) {
        const ym = `${r.year}-${String(r.month).padStart(2, '0')}`;
        if (!out[ym]) out[ym] = 0;
        out[ym] += (Number(r.bundlesKg) || 0) + (Number(r.looseKg) || 0) + (Number(r.ecoTiesKg) || 0);
    }
    return out;
}

function statsBySource(rows) {
    const out = {};
    for (const r of rows) {
        const src = r.source || 'unknown';
        out[src] = (out[src] || 0) + 1;
    }
    return out;
}

function csvEscape(v) {
    const s = v == null ? '' : String(v);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function rowsToCsv(rows) {
    const sorted = rows.slice().sort((a, b) => (a.date || '').localeCompare(b.date || ''));
    const out = [
        ['Date','Month','Year','Financial Year','Customer','Branch','PO#','Invoice',
         'Prime Tie Bundles kg','Prime Tie Loose kg','eco Ties kg','1kg','10kg','Source','Id','StoreId'].join(',')
    ];
    for (const r of sorted) {
        out.push([
            r.date, r.month, r.year, r.fy,
            r.customer, r.branch, r.poNumber, r.invoice,
            r.bundlesKg, r.looseKg, r.ecoTiesKg,
            r.oneKg || 0, r.tenKg || 0,
            r.source, r.id, r.storeId || '',
        ].map(csvEscape).join(','));
    }
    return out.join('\n') + '\n';
}

async function loadAll(env) {
    const raw = await env.ORDERS_KV.get('sales_history');
    if (!raw) return [];
    try { return JSON.parse(raw); } catch { return []; }
}

export async function onRequestGet({ env, request }) {
    try {
        // Live rows only: a deleted or void order's row is left out (loadLiveSales).
        const rows = await loadLiveSales(env);
        const { searchParams } = new URL(request.url);

        if (searchParams.get('format') === 'csv') {
            return new Response(rowsToCsv(rows), {
                headers: {
                    'Content-Type': 'text/csv; charset=utf-8',
                    'Content-Disposition': 'attachment; filename="sales-history.csv"',
                },
            });
        }

        return jsonResponse({
            count: rows.length,
            bySource: statsBySource(rows),
            byYear: statsByYear(rows),
            byMonth: statsByMonth(rows),
            // Only ship rows when explicitly requested — payload grows fast
            // and most consumers want aggregates.
            rows: searchParams.get('rows') === 'true' ? rows : undefined,
        });
    } catch (e) {
        return errResponse(e.message);
    }
}

// Detect whether the upload is the original historical sales CSV (no
// Id column, kg in "Volume" columns) or a round-trip edit of our own
// export (has Id + Source columns). Each takes a different code path.
function looksLikeRoundTripExport(headerCells) {
    const lower = headerCells.map(h => h.trim().toLowerCase());
    return lower.includes('id') && lower.some(h => h === 'source');
}

// Parse our own export shape (one row per sale with id + source columns
// and per-product "kg" columns). Returns parsed rows ready to upsert.
function parseRoundTripExport(csv) {
    const lines = parseCsv(csv);
    if (lines.length < 2) throw new Error('CSV has no data rows');

    const header = lines[0].map(h => h.trim());
    const lower = header.map(h => h.toLowerCase());
    const col = name => lower.indexOf(name);

    const idCol       = col('id');
    const storeIdCol  = col('storeid');
    const sourceCol   = col('source');
    const dateCol     = col('date');
    const monthCol    = col('month');
    const yearCol     = col('year');
    const customerCol = col('customer');
    const branchCol   = col('branch');
    const poCol       = col('po#');
    const invCol      = col('invoice');
    // Tolerate "Bundles kg" / "Bundles Volume" / "Bundled Volume" etc.
    const bundleCol = header.findIndex(h => {
        const l = h.toLowerCase();
        return /bundle/.test(l) && (l.includes('kg') || l.includes('volume'));
    });
    const looseCol = header.findIndex(h => {
        const l = h.toLowerCase();
        return /loose/.test(l) && (l.includes('kg') || l.includes('volume'));
    });
    const ecoCol = header.findIndex(h => {
        const l = h.toLowerCase();
        return /eco\s*ti/.test(l) && (l.includes('kg') || l.includes('volume'));
    });
    const oneKgCol = header.findIndex(h => /^\s*1\s*kg\b/i.test(h) || /\b1kg\b.*(kg|volume)/i.test(h));
    const tenKgCol = header.findIndex(h => /^\s*10\s*kg\b/i.test(h) || /\b10kg\b.*(kg|volume)/i.test(h));

    const rows = [];
    const skipped = { blank: 0, noId: 0, noDate: 0 };
    let nextHistIdx = 0;

    for (let i = 1; i < lines.length; i++) {
        const r = lines[i];
        if (!r.length || r.every(c => !String(c || '').trim())) { skipped.blank++; continue; }

        // Date column normalises ISO / NZ slash / Excel-reformatted alike.
        const rawMonth = monthCol >= 0 ? String(r[monthCol] || '').trim() : '';
        const rawYear  = yearCol  >= 0 ? String(r[yearCol]  || '').trim() : '';
        let isoDate = parseAnyDate(r[dateCol] || '');
        // Date-column rescue: some spreadsheets land the full date in the
        // Year (or Month) column with Date/Month blank. If the Date column
        // gave nothing, pull a full date from whichever column holds one.
        // A plain year like "2019" won't parse here, so this is a no-op for
        // well-formed rows.
        if (!isoDate) isoDate = parseAnyDate(rawYear) || parseAnyDate(rawMonth);

        // Month and Year columns are first-class — if the user edits Month
        // or Year in the spreadsheet, those win over the Date column. The
        // stored `date`, `month`, `year` are then kept internally consistent.
        let yr = NaN, mo = NaN, day = 1;
        if (isoDate) {
            [yr, mo, day] = isoDate.split('-').map(n => parseInt(n, 10));
        }
        // Only override from Month/Year columns when they are plain numbers —
        // a date sitting in the Year column must not be parsed as a year.
        if (/^\d+$/.test(rawMonth)) {
            const m = parseInt(rawMonth, 10);
            if (m >= 1 && m <= 12) mo = m;
        }
        if (/^\d+$/.test(rawYear)) {
            let y = parseInt(rawYear, 10);
            if (y > 0 && y < 100) y += 2000;
            if (y >= 1900 && y <= 2100) yr = y;
        }
        if (!Number.isInteger(yr) || !Number.isInteger(mo) || mo < 1 || mo > 12) {
            skipped.noDate++;
            continue;
        }
        // Rebuild a consistent ISO date so the stored row is internally
        // coherent regardless of which column the user edited.
        if (!day || day < 1 || day > 31) day = 1;
        isoDate = `${yr}-${String(mo).padStart(2, '0')}-${String(day).padStart(2, '0')}`;

        let id = idCol >= 0 ? (r[idCol] || '').trim() : '';
        // Allow new rows (blank id) by minting a fresh historical id. Keeps
        // the workflow flexible for spreadsheet additions, not just edits.
        if (!id) {
            id = 'historical-edit-' + (++nextHistIdx).toString().padStart(4, '0');
        }
        const source = (sourceCol >= 0 ? (r[sourceCol] || '').trim().toLowerCase() : '')
                       || (id.startsWith('PKS-') ? 'hub' : 'historical');

        rows.push({
            id,
            source,
            date: isoDate,
            month: mo,
            year: yr,
            fy: fyLabel(yr, mo),
            customer: customerCol >= 0 ? (r[customerCol] || '').trim() : '',
            branch:   branchCol   >= 0 ? (r[branchCol]   || '').trim() : '',
            poNumber: poCol       >= 0 ? (r[poCol]       || '').trim() : '',
            invoice:  invCol      >= 0 ? (r[invCol]      || '').trim() : '',
            bundlesKg: bundleCol >= 0 ? parseNum(r[bundleCol]) : 0,
            looseKg:   looseCol  >= 0 ? parseNum(r[looseCol])  : 0,
            ecoTiesKg: ecoCol    >= 0 ? parseNum(r[ecoCol])    : 0,
            oneKg:     oneKgCol  >= 0 ? parseNum(r[oneKgCol])  : 0,
            tenKg:     tenKgCol  >= 0 ? parseNum(r[tenKgCol])  : 0,
            ...(storeIdCol >= 0 && (r[storeIdCol] || '').trim() ? { storeId: (r[storeIdCol]).trim() } : {}),
        });
    }
    return { rows, skipped };
}

export async function onRequestPost({ env, request }) {
    try {
        const { searchParams } = new URL(request.url);
        const apply = searchParams.get('apply') === 'true';
        const replaceHistorical = searchParams.get('replace') === 'historical';

        // JSON body → store-mapping action (assign a stable storeId to rows by
        // their captured customer/branch text). Non-destructive: only storeId is
        // written; the original customer/branch names are left intact.
        if ((request.headers.get('Content-Type') || '').includes('application/json')) {
            const body = await request.json();
            if (body.action === 'assign-stores') {
                return await handleAssignStores(env, body.mappings || []);
            }
            return errResponse('Unknown action', 400);
        }

        const csv = await request.text();
        if (!csv || !csv.trim()) return errResponse('Empty CSV body', 400);

        // Explicit wholesale rebuild of history from an export-layout file.
        if (replaceHistorical) {
            return await handleReplaceHistorical(env, csv, apply);
        }

        // Branch on column shape: round-trip edit vs seed-from-source.
        const headerLine = parseCsv(csv)[0] || [];
        const isRoundTrip = looksLikeRoundTripExport(headerLine);

        if (isRoundTrip) {
            return await handleRoundTrip(env, csv, apply);
        }
        // Fall through to legacy seed mode (the original Prime Tie sales CSV).

        const { rows: parsedRows, skipped } = parseHistoricalCsv(csv);
        const byYear = statsByYear(parsedRows);
        const negativeCount = parsedRows.filter(r =>
            r.bundlesKg < 0 || r.looseKg < 0 || r.ecoTiesKg < 0
        ).length;

        const summary = {
            mode: 'seed',
            csvRowsParsed: parsedRows.length,
            skipped,
            byYear,
            negativeRows: negativeCount,
            sampleIds: parsedRows.slice(0, 3).map(r => r.id),
        };

        if (!apply) {
            return jsonResponse({ mode: 'dry-run', summary });
        }

        // ── Apply seed ──
        // 1) Snapshot current sales_history + orders_index to backup keys
        // 2) Wipe HST-* legacy orders (the misstep this seed replaces)
        // 3) Replace historical rows in sales_history, preserve hub rows
        const backupTs = new Date().toISOString().replace(/[:.]/g, '-');

        const existingHistory = await loadAll(env);
        await env.ORDERS_KV.put(
            `backup:sales_history:${backupTs}`,
            JSON.stringify(existingHistory)
        );

        let hstDeleted = 0;
        const indexRaw = await env.ORDERS_KV.get('orders_index');
        if (indexRaw) {
            await env.ORDERS_KV.put(`backup:orders_index:${backupTs}`, indexRaw);
            const ids = [...new Set(JSON.parse(indexRaw))];
            const hstIds = ids.filter(id => id.startsWith('HST-'));
            for (const id of hstIds) {
                await env.ORDERS_KV.delete('order:' + id);
                hstDeleted++;
            }
            const liveIds = ids.filter(id => !id.startsWith('HST-'));
            await env.ORDERS_KV.put('orders_index', JSON.stringify(liveIds));
        }

        const hubRows = existingHistory.filter(r => r.source === 'hub');
        const merged = [...parsedRows, ...hubRows];
        await env.ORDERS_KV.put('sales_history', JSON.stringify(merged));

        return jsonResponse({
            mode: 'apply',
            summary: {
                ...summary,
                backupTs,
                hstOrdersDeleted: hstDeleted,
                hubRowsPreserved: hubRows.length,
                totalRowsAfter: merged.length,
            },
        });
    } catch (e) {
        return errResponse(e.message);
    }
}

// Store-mapping flow: stamp a stable storeId onto historical/hub rows keyed by
// their captured (customer, branch) text, so a store rename no longer splits its
// history. Only storeId is written — names are untouched. A blank storeId in a
// mapping clears it. Backs up first.
async function handleAssignStores(env, mappings) {
    const norm = s => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
    const key = (c, b) => norm(c) + '|||' + norm(b);
    const map = new Map();
    for (const m of (mappings || [])) {
        if (m && (m.customer != null || m.branch != null)) {
            map.set(key(m.customer, m.branch), String(m.storeId || '').trim());
        }
    }
    if (!map.size) return errResponse('No mappings provided', 400);

    const rows = await loadAll(env);
    let updated = 0, cleared = 0;
    for (const r of rows) {
        const sid = map.get(key(r.customer, r.branch));
        if (sid === undefined) continue;          // this pair wasn't mapped
        if (sid) { if (r.storeId !== sid) { r.storeId = sid; updated++; } }
        else if (r.storeId) { delete r.storeId; cleared++; }
    }

    const backupTs = new Date().toISOString().replace(/[:.]/g, '-');
    await env.ORDERS_KV.put(`backup:sales_history:${backupTs}`, JSON.stringify(rows));
    await env.ORDERS_KV.put('sales_history', JSON.stringify(rows));
    return jsonResponse({ action: 'assign-stores', pairsMapped: map.size, updated, cleared, backupTs, totalRows: rows.length });
}

// Round-trip edit flow: user downloads sales-history.csv, fixes things
// in a spreadsheet, uploads the file back. Match rows by id and update
// in place. Rows present in KV but absent from the upload are left
// alone (no deletes). Rows with a blank id are added as new historicals.
async function handleRoundTrip(env, csv, apply) {
    const { rows: parsed, skipped } = parseRoundTripExport(csv);
    const existing = await loadAll(env);
    const byId = new Map(existing.map(r => [r.id, r]));

    const updates = []; // id whose tracked fields changed
    const adds = [];    // id new to KV
    const tracked = ['date','customer','branch','poNumber','invoice',
                     'bundlesKg','looseKg','ecoTiesKg','source'];

    for (const row of parsed) {
        const prev = byId.get(row.id);
        if (!prev) { adds.push(row); continue; }
        const changed = tracked.some(k => (prev[k] ?? null) !== (row[k] ?? null));
        if (changed) updates.push(row);
    }

    const summary = {
        mode: 'round-trip',
        csvRowsParsed: parsed.length,
        skipped,
        adds: adds.length,
        updates: updates.length,
        unchanged: parsed.length - adds.length - updates.length,
        sampleAdds:    adds.slice(0, 5).map(r => r.id),
        sampleUpdates: updates.slice(0, 5).map(r => r.id),
    };

    if (!apply) return jsonResponse({ mode: 'dry-run', summary });

    const backupTs = new Date().toISOString().replace(/[:.]/g, '-');
    await env.ORDERS_KV.put(`backup:sales_history:${backupTs}`, JSON.stringify(existing));

    for (const r of adds) byId.set(r.id, r);
    // Keep fields the CSV doesn't carry (type×size split, label counts,
    // storeId) — otherwise one round-trip silently stops consumables burning.
    for (const r of updates) byId.set(r.id, { ...(byId.get(r.id) || {}), ...r });
    const merged = [...byId.values()];
    await env.ORDERS_KV.put('sales_history', JSON.stringify(merged));

    return jsonResponse({
        mode: 'apply',
        summary: { ...summary, backupTs, totalRowsAfter: merged.length },
    });
}

// Derive the type×size cross (xkg) from a row's type + size totals when the
// row is a single type — the export layout carries totals, not the six cross
// cells, so a mixed-type row can't be split and gets no xkg (the frontend
// falls back gracefully). Returns {} or { xkg: {...} }.
function deriveXkg(r) {
    const one = Number(r.oneKg) || 0, ten = Number(r.tenKg) || 0;
    if (!one && !ten) return {};
    const b = Number(r.bundlesKg) || 0, l = Number(r.looseKg) || 0, e = Number(r.ecoTiesKg) || 0;
    if ((b > 0) + (l > 0) + (e > 0) !== 1) return {};
    const letter = b > 0 ? 'b' : l > 0 ? 'l' : 'e';
    const cross = { b1: 0, b10: 0, l1: 0, l10: 0, e1: 0, e10: 0 };
    cross[letter + '1'] = one;
    cross[letter + '10'] = ten;
    return { xkg: cross };
}

// Replace-historical flow: the user maintains corrections in the export
// layout (or any Date/Month/Year + kg/1kg/10kg CSV) and wants a wholesale
// rebuild of the historical set — deletions and edits both take effect —
// rather than the round-trip's edit-by-id-with-no-deletes. Non-hub rows in
// the file become the new source:'historical' set; existing hub rows in KV
// are preserved (they're owned by the order writer, not this file).
async function handleReplaceHistorical(env, csv, apply) {
    const { rows: parsed, skipped } = parseRoundTripExport(csv);
    const newHist = parsed
        .filter(r => r.source !== 'hub')
        .map((r, i) => ({
            ...r,
            id: 'historical-' + String(i + 1).padStart(4, '0'),
            source: 'historical',
            ...deriveXkg(r),
        }));

    const existing = await loadAll(env);
    const hubRows = existing.filter(r => r.source === 'hub');

    const summary = {
        mode: 'replace-historical',
        csvRowsParsed: parsed.length,
        historicalRows: newHist.length,
        hubRowsPreserved: hubRows.length,
        skipped,
        sampleIds: newHist.slice(0, 3).map(r => r.id),
    };

    if (!apply) return jsonResponse({ mode: 'dry-run', summary });

    const backupTs = new Date().toISOString().replace(/[:.]/g, '-');
    await env.ORDERS_KV.put(`backup:sales_history:${backupTs}`, JSON.stringify(existing));

    const merged = [...newHist, ...hubRows];
    await env.ORDERS_KV.put('sales_history', JSON.stringify(merged));

    return jsonResponse({
        mode: 'apply',
        summary: { ...summary, backupTs, totalRowsAfter: merged.length },
    });
}
