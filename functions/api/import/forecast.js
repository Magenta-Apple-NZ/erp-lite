// GET  /api/import/forecast — retrieve Prime Ties stock forecast config
// POST /api/import/forecast — patch forecast config (startingKg, monthlyAvg, shipments)
//
// One number, one source: when a committed stock count exists for Prime Tie
// Bundled, GET overrides the hand-typed startingKg / stocktakeDate with that
// count (and reports the engine's on-hand now), so the Stock Trajectory, the
// Monthly Forecast and the Warehouse dashboard all run from the same figure:
//   count − sales (orders) + shipments landed ± adjustments = stock now
// The manual pair is kept as a fallback until the first count is committed.

import { jsonResponse, errResponse } from '../_xero.js';
import { nzToday } from '../_dates.js';
import { loadWorld } from '../stock/_store.js';
import { stockAnchor, actualsByMonth } from '../stock/_engine.js';

const KEY = 'import:forecast';

// Seed defaults derived from FY25/FY26 actuals + FY27 forward estimates
const DEFAULTS = {
    startingKg: 10200,
    // Monthly average sales kg [Jan..Dec], FY27 forward estimates
    monthlyAvg: [2000, 750, 1000, 2000, 3000, 5500, 7000, 5000, 1000, 200, 50, 400],
    shipments: [
        {
            id: 'ship-41',
            ym: '2026-06',
            kg: 18888,
            note: 'Shipment 41',
            milestones: [
                { label: 'Request for documents', date: null, done: false },
                { label: 'Left Italy',             date: null, done: false },
                { label: 'Arrived in Bangladesh',  date: null, done: false },
                { label: 'Left Bangladesh',        date: null, done: false },
                { label: 'Arrived in New Zealand', date: null, done: false },
            ],
        },
        { id: 'ship-42', ym: '2026-12', kg: 17313, note: 'Shipment 42', milestones: [] },
        { id: 'ship-43', ym: '2027-07', kg: 17313, note: 'Shipment 43', milestones: [] },
    ],
};

// The stock engine's anchor for Prime Tie Bundled, or null before the first
// committed count. Never lets an engine error break the forecast.
async function loadAnchor(env) {
    try {
        const world = await loadWorld(env);
        const anchor = stockAnchor(world, nzToday());
        // A count is the opening stock at 12:00am on its date, so the count
        // month's Actual is everything sold from that date on — exactly what
        // "Stock now" subtracts. Earlier months aren't shown by the forecast.
        // Identical filter to the stock engine's consumption: after the count
        // date AND on/after the stock epoch — so Actual can never diverge from
        // the kg the engine actually takes off stock.
        const epoch = world.settings?.stockEpoch || '';
        const rows = world.sales.filter(r => { const d = String(r.date || ''); return (!anchor || d >= anchor.date) && (!epoch || d >= epoch); });
        return { anchor, actuals: actualsByMonth(rows, 'bundles') };
    } catch {
        return { anchor: null, actuals: null };
    }
}

export async function onRequestGet({ env }) {
    try {
        const raw = await env.ORDERS_KV.get(KEY);
        const config = raw ? JSON.parse(raw) : { ...DEFAULTS };
        const { anchor, actuals } = await loadAnchor(env);
        // Actual kg sold by month — Prime Tie Bundled only, from Sales History
        // (the same rows the stock engine depletes from). The client used to
        // sum every order line's kg, which let Hessian / Loose / eco inflate it.
        if (actuals) config.actuals = actuals;
        if (anchor) {
            config.manualStartingKg    = config.startingKg;
            config.manualStocktakeDate = config.stocktakeDate;
            config.startingKg    = anchor.kg;
            config.stocktakeDate = anchor.date;
            config.stocktake     = anchor;
            // Shipments sub-counted in that count are already on the shelf —
            // the forecast must not add them as "incoming" a second time.
            const counted = new Set(anchor.countedShipmentIds || []);
            config.shipments = (config.shipments || []).map(s => counted.has(s.id) ? { ...s, inCount: true } : s);
        } else {
            config.stocktake = { source: 'manual', kg: config.startingKg ?? 0, date: config.stocktakeDate || null };
        }
        return jsonResponse(config);
    } catch (e) {
        return errResponse(e.message);
    }
}

export async function onRequestPost({ env, request }) {
    try {
        const body = await request.json();
        const raw = await env.ORDERS_KV.get(KEY);
        const existing = raw ? JSON.parse(raw) : { ...DEFAULTS };
        if (body.startingKg    !== undefined) existing.startingKg    = body.startingKg;
        if (body.stocktakeDate !== undefined) existing.stocktakeDate = body.stocktakeDate;
        if (body.monthlyAvg    !== undefined) existing.monthlyAvg    = body.monthlyAvg;
        // Month figures, merged: { 'YYYY-MM': kg } sets a month, null clears it.
        if (body.monthOverrides !== undefined) {
            const next = { ...(existing.monthOverrides || {}) };
            for (const [ym, v] of Object.entries(body.monthOverrides || {})) {
                if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(ym)) return errResponse('Month must be YYYY-MM: ' + ym, 400);
                if (v === null || v === '') { delete next[ym]; continue; }
                const kg = Number(v);
                if (!Number.isFinite(kg) || kg < 0) return errResponse(`Forecast for ${ym} must be 0 or more kg`, 400);
                next[ym] = Math.round(kg * 100) / 100;
            }
            existing.monthOverrides = next;
        }
        if (body.shipments     !== undefined) existing.shipments     = body.shipments.map(s => { const { inCount, ...rest } = s || {}; return rest; });
        if (body.stageDefaults !== undefined) existing.stageDefaults = body.stageDefaults;
        if (body.lineDefaults  !== undefined) existing.lineDefaults  = body.lineDefaults;  // default cost lines for new shipments
        existing.version  = (existing.version || 1) + 1;
        existing.savedAt  = new Date().toISOString();
        await env.ORDERS_KV.put(KEY, JSON.stringify(existing));
        return jsonResponse({ ok: true });
    } catch (e) {
        return errResponse(e.message);
    }
}
