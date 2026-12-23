// POST /api/orders/match-stores[?dry=1] — link every order whose ship-to
// has no store to its row in Catalogue → Stores (catalog/_storematch.js),
// the way intake now does for new orders. Only storeId and blank city,
// postcode, phone and zones are filled; the branch and address stay as
// printed. Each link is logged on the order and its sales rows pick up the
// store. dry=1 lists what would link and what can't, saving nothing.
// Behind Cloudflare Access like the rest of /api.

import { jsonResponse, errResponse } from '../_xero.js';
import { syncSalesHistory } from '../sales-history/_writer.js';
import { getStoresWithBootstrap } from '../catalog/stores.js';
import { matchStore, stampStore, storeLabel } from '../catalog/_storematch.js';
import { appendEvent } from './_events.js';
import { loadOrders } from './_store.js';

export async function onRequestPost({ env, request }) {
    try {
        const dry = new URL(request.url).searchParams.get('dry') === '1';
        const stores = await getStoresWithBootstrap(env);
        const linked = [], unmatched = [];
        for (const o of await loadOrders(env)) {
            if (o.status === 'void' || o.customer?.isExport || o.shipTo?.storeId) continue;
            const store = matchStore({ ...(o.shipTo || {}), customer: o.customer?.name }, stores);
            if (!store) { unmatched.push({ id: o.id, branch: o.shipTo?.branch || '' }); continue; }
            linked.push({ id: o.id, branch: o.shipTo?.branch || '', store: storeLabel(store) });
            if (dry) continue;
            o.shipTo = stampStore(o.shipTo, store);
            appendEvent(o, { action: 'Store linked', kind: 'system', user: 'Hub', detail: storeLabel(store) }, request);
            o.updatedAt = new Date().toISOString();
            await env.ORDERS_KV.put('order:' + o.id, JSON.stringify(o));
            await syncSalesHistory(env, o);
        }
        return jsonResponse({ dry, linked, unmatched });
    } catch (e) {
        return errResponse(e.message || String(e), 500);
    }
}
