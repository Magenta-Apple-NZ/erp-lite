// GET /api/dashboard — the Dashboard's stock, shipment and sales figures in
// one call: Prime Tie on hand with 13 weekly points back and a 42-day daily
// projection (Great scenario, as the Stock view), the stock lines that need
// attention, open shipments with their milestones, and kg sold this month
// and FY to date against the same days last year (_dashboard.js).

import { jsonResponse, errResponse } from './_xero.js';
import { nzToday, addDays } from './_dates.js';
import { loadWorld, getJson } from './stock/_store.js';
import {
    computeLevels, consumablesForecast, dailyProjection, onHandFor,
    deriveShipStatus, shipmentEta, shipNumber, shipKg, SHIPMENT_PRODUCT_ID,
} from './stock/_engine.js';
import { salesPace, stockAttention } from './_dashboard.js';

const DAYS = 42;
const SCENARIO = 'great';

export async function onRequestGet({ env }) {
    try {
        const today = nzToday();
        const [world, fc] = await Promise.all([loadWorld(env), getJson(env, 'import:forecast', null)]);
        const monthlyAvg = fc && Array.isArray(fc.monthlyAvg) ? fc.monthlyAvg : null;
        const monthOverrides = (fc && fc.monthOverrides) || null;

        const shipments = (world.shipments || [])
            .map(s => ({
                id: s.id, number: shipNumber(s), kg: shipKg(s), eta: shipmentEta(s), status: deriveShipStatus(s),
                milestones: (s.milestones || []).map(m => ({ label: m.label === 'Order placed' ? 'Start LC' : m.label, date: m.date ? String(m.date).slice(0, 10) : null, done: !!m.done })),
            }))
            .filter(s => s.status !== 'delivered')
            .sort((a, b) => String(a.eta || '9999').localeCompare(String(b.eta || '9999')));
        const nextShip = shipments.find(s => s.eta && s.eta >= today) || null;
        const next = nextShip ? { id: nextShip.id, number: nextShip.number, eta: nextShip.eta, kg: nextShip.kg } : null;

        const levels = computeLevels(world, today);
        const item = (world.items || []).find(i => i.id === SHIPMENT_PRODUCT_ID);
        let primeTie = null, projection = null;
        if (item && !levels.beforeEpoch) {
            const lv = levels.items.find(i => i.id === item.id);
            projection = dailyProjection(item, world, { monthlyAvg, monthOverrides, today, days: DAYS, scenario: SCENARIO });
            const history = [];
            for (let i = 12; i >= 0; i--) {
                const date = addDays(today, -7 * i);
                const oh = date >= (world.settings?.stockEpoch || '') ? onHandFor(item, world, date).onHand : null;
                history.push({ date, onHand: oh });
            }
            primeTie = lv ? { id: lv.id, name: lv.name, unit: lv.unit, onHand: lv.onHand, status: lv.status, history, projection: projection ? projection.points : [] } : null;
        }
        const cf = levels.beforeEpoch ? null : consumablesForecast(world, { monthlyAvg, monthOverrides, today, months: 13 });
        const attention = stockAttention({ levels, cf, projection, productId: SHIPMENT_PRODUCT_ID, next, today, scenario: SCENARIO });

        return jsonResponse({ today, scenario: SCENARIO, primeTie, next, shipments, attention, sales: salesPace(world.sales, today) });
    } catch (e) {
        return errResponse(e.message);
    }
}
