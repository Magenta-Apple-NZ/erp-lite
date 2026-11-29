// Pure helpers behind GET /api/dashboard (tests/dashboard.test.js).
//   salesPace      — kg sold this month and FY to date against the same days
//                    last year (−364, so weekdays line up), plus kg by month.
//   stockAttention — the stock lines the Dashboard's Needs attention lists:
//                    products out or running out before the next shipment,
//                    consumables out, to order now, or to order soon.

import { addDays } from './_dates.js';

const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const kgOf = r => (Number(r.bundlesKg) || 0) + (Number(r.looseKg) || 0) + (Number(r.ecoTiesKg) || 0);
const pad2 = n => String(n).padStart(2, '0');

// NZ financial year runs April → March.
export function fyStartOf(ymd) {
    const [y, m] = ymd.split('-').map(Number);
    return `${m >= 4 ? y : y - 1}-04-01`;
}

export function salesPace(rows, today) {
    const list = rows || [];
    const between = (from, to) => r2(list.reduce((s, r) => {
        const d = String(r.date || '').slice(0, 10);
        return d >= from && d <= to ? s + kgOf(r) : s;
    }, 0));
    const period = from => {
        const lyFrom = addDays(from, -364), lyTo = addDays(today, -364);
        return { from, to: today, kg: between(from, today), ly: { from: lyFrom, to: lyTo, kg: between(lyFrom, lyTo) } };
    };
    // By month on the row's year/month, as Sales History and /api/sales/monthly do.
    const monthly = {};
    for (const r of list) {
        const kg = kgOf(r);
        if (!kg || !(Number(r.year) > 0) || !(Number(r.month) >= 1 && Number(r.month) <= 12)) continue;
        const ym = `${r.year}-${pad2(r.month)}`;
        monthly[ym] = r2((monthly[ym] || 0) + kg);
    }
    return { month: period(today.slice(0, 8) + '01'), fy: period(fyStartOf(today)), monthly };
}

// levels: computeLevels output. cf: consumablesForecast output. projection:
// dailyProjection for the shipment-fed product (or null). next: the next
// shipment due ({ number, eta, kg }) or null. Red lines first, then amber,
// each by date.
export function stockAttention({ levels, cf, projection, productId, next, today, scenario = 'great', soonDays = 90 }) {
    const out = [];
    if (!levels || levels.beforeEpoch) return out;
    for (const it of levels.items || []) {
        if (it.class !== 'product' || it.onHand == null) continue;
        if (it.onHand <= 0) {
            out.push({ level: 'red', kind: 'out', id: it.id, name: it.name, unit: it.unit, onHand: it.onHand, next: it.id === productId ? next : null });
            continue;
        }
        if (it.id === productId && projection) {
            const hit = projection.points.find(p => p.date > today && p.onHand <= 0);
            if (hit) out.push({ level: 'amber', kind: 'runs-out', id: it.id, name: it.name, unit: it.unit, onHand: it.onHand, date: hit.date, next });
        }
    }
    const soon = addDays(today, soonDays);
    for (const c of (cf && !cf.beforeEpoch ? cf.items : []) || []) {
        const sc = c.scenarios?.[scenario];
        const base = { id: c.id, name: c.name, unit: c.unit, unitLabel: c.unitLabel, onHand: c.onHand, runOut: sc?.runOutDate || null, reorderBy: sc?.reorderBy || null };
        if (c.onHand != null && c.onHand <= 0) out.push({ level: 'red', kind: 'out', ...base });
        else if (sc?.orderNow) out.push({ level: 'red', kind: 'order-now', ...base });
        else if (sc?.reorderBy && sc.reorderBy <= soon) out.push({ level: 'amber', kind: 'reorder-by', ...base, date: sc.reorderBy });
    }
    const rank = { red: 0, amber: 1 };
    return out.sort((a, b) => rank[a.level] - rank[b.level] || String(a.date || '').localeCompare(String(b.date || '')));
}
