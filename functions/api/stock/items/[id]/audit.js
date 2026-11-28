// GET /api/stock/items/:id/audit?from=&to= — an item's stock month by month
// across counts: opening, in, out, adjustments, count differences, closing,
// and every entry behind them (auditFor). from defaults to the stock epoch,
// to to today (NZ).

import { jsonResponse, errResponse } from '../../../_xero.js';
import { nzToday, isYmd } from '../../../_dates.js';
import { loadWorld } from '../../_store.js';
import { auditFor } from '../../_engine.js';

export async function onRequestGet({ env, params, request }) {
    try {
        const url = new URL(request.url);
        const to = isYmd(url.searchParams.get('to')) ? url.searchParams.get('to') : nzToday();
        const from = isYmd(url.searchParams.get('from')) ? url.searchParams.get('from') : null;
        const world = await loadWorld(env);
        const item = world.items.find(i => i.id === params.id);
        if (!item) return errResponse('Item not found', 404);
        return jsonResponse({ name: item.name, unitLabel: item.unitLabel || null, ...auditFor(item, world, { from, to }) });
    } catch (e) {
        return errResponse(e.message);
    }
}
