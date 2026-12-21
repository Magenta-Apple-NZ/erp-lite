// POST /api/orders/customer-rules[?dry=1] — bring every order not yet in
// Xero into line with the customer rules (orders/_customers.js): a chain
// customer's PO gets that customer's Xero contact and its branch as
// printed. Each change is logged on the order. dry=1 lists what would
// change and saves nothing. Behind Cloudflare Access like the rest of /api.

import { jsonResponse, errResponse } from '../_xero.js';
import { syncSalesHistory } from '../sales-history/_writer.js';
import { appendEvent } from './_events.js';
import { applyCustomerRule } from './_customers.js';
import { loadOrders } from './_store.js';

export async function onRequestPost({ env, request }) {
    try {
        const dry = new URL(request.url).searchParams.get('dry') === '1';
        const changed = [];
        for (const o of await loadOrders(env)) {
            if (o.xeroInvoiceId || o.status === 'void') continue;
            const fix = applyCustomerRule(o);
            if (!fix) continue;
            changed.push({ id: o.id, changes: fix.changes });
            if (dry) continue;
            const order = fix.order;
            appendEvent(order, { action: 'Customer rule applied', kind: 'system', user: 'Hub', detail: order.customer.name, changes: fix.changes }, request);
            order.updatedAt = new Date().toISOString();
            await env.ORDERS_KV.put('order:' + order.id, JSON.stringify(order));
            await syncSalesHistory(env, order);
        }
        return jsonResponse({ dry, changed });
    } catch (e) {
        return errResponse(e.message);
    }
}
