// POST /api/orders/inbound — webhook for Chrome Extension and other trusted sources.
// Bypasses Cloudflare Access; authenticated by X-Hub-Key header instead.
// Set HUB_WEBHOOK_KEY as an env var in Cloudflare Pages settings.
// Also add an Access bypass policy for /api/orders/inbound in Zero Trust dashboard.

import { jsonResponse, errResponse } from '../_xero.js';
import { appendEvent } from './_events.js';
import { nextAutoId } from './_numbers.js';
import { syncSalesHistory } from '../sales-history/_writer.js';
import { computeAutoFreightLines } from '../_freight.js';
import { getStoresWithBootstrap } from '../catalog/stores.js';
import { matchStore, stampStore } from '../catalog/_storematch.js';

export async function onRequestPost({ env, request }) {
    // ── Auth: shared secret ──
    const key = request.headers.get('X-Hub-Key');
    if (!key || key !== env.HUB_WEBHOOK_KEY) {
        return jsonResponse({ error: 'Unauthorized' }, 401);
    }

    try {
        const body = await request.json();

        // Accept multiple payload shapes:
        //   Native Hub:    { customer, poNumber, shipTo (obj), lines, packingNotes, source }
        //   Extension:     { customerName, poNumber, shipTo (obj), items, source }
        //   Make/DocuPipe: { po, ship_to (array), line_items, invoice_no, ... }

        // ── Customer ──
        const customer = body.customer ?? {
            xeroContactId: body.xeroContactId || '',
            name: body.customerName || body.customer_name || '',
        };
        // Derive from ship_to[0] (branch/customer name) when not explicitly provided
        if (!customer.name && Array.isArray(body.ship_to) && body.ship_to[0]) {
            customer.name = body.ship_to[0];
        }
        if (!customer.name) return errResponse('customer name is required (add customerName or ship_to[0])', 400);

        // ── shipTo: accept object or address-lines array ──
        let shipTo = body.shipTo || body.ship_to || {};
        if (Array.isArray(shipTo)) {
            shipTo = {
                branch:  shipTo[0] || '',
                address: shipTo.slice(1).filter(Boolean).join(', '),
            };
        }

        // ── Line items: accept lines / items / line_items; object or array ──
        let rawLines = body.lines ?? body.items ?? body.line_items ?? [];
        if (!Array.isArray(rawLines)) rawLines = [rawLines];
        if (!rawLines.length) return errResponse('at least one line item is required', 400);

        const lines = rawLines.map(l => {
            const line = {
                sku:         l.sku || l.itemCode || l.ItemCode || l.item_code || '',
                description: l.description || l.Description || l.name || l.item_description || '',
                quantity:    Number(l.quantity ?? l.Quantity ?? l.qty ?? 1),
                unitPrice:   Number(l.unitPrice ?? l.UnitAmount ?? l.unit_price ?? l.price ?? 0),
                accountCode: (l.accountCode || l.AccountCode || l.account_code || '200').split(' ')[0],
            };
            const kgRaw = l.kgPerUnit ?? l.kg_per_unit ?? l.kg;
            const kg = kgRaw != null ? Number(kgRaw) : NaN;
            if (!isNaN(kg)) line.kgPerUnit = kg;
            return line;
        }).filter(l => l.description);

        if (!lines.length) return errResponse('no valid line items', 400);

        const id = await nextAutoId(env);

        const order = {
            id,
            createdAt:        new Date().toISOString(),
            updatedAt:        new Date().toISOString(),
            status:           'new',
            source:           body.source || 'inbound',
            customer,
            poNumber:         body.poNumber || body.po || body.invoice_no || '',
            // WebSupplier deep link (Order.action?order=NNNN) captured by the
            // extension — lets other surfaces link back to the Farmlands order.
            farmlandsOrderUrl: String(body.farmlandsOrderUrl || body.farmlands_order_url || '').slice(0, 500) || null,
            shipTo,
            lines,
            packingNotes:     body.packingNotes || body.packing_notes || body.notes || '',
            fulfilmentMethod: body.fulfilmentMethod === 'pickup' ? 'pickup' : 'courier',
            xeroInvoiceId:    null,
            xeroInvoiceNumber: null,
            xeroSourced:      body.xeroSourced === true || body.xero_sourced === true,
        };

        // Link the ship-to to its row in Catalogue → Stores (storeId, city,
        // postcode, phone, zones) so labels, freight and store sales work
        // without picking the store by hand.
        if (!order.shipTo.storeId) {
            const stores = await getStoresWithBootstrap(env).catch(() => []);
            const store = matchStore({ ...order.shipTo, customer: customer.name }, stores);
            if (store) {
                order.shipTo = stampStore(order.shipTo, store);
                if (store.pickup) order.fulfilmentMethod = 'pickup';
            }
        }

        // Auto-add a courier freight line the way the order form would — orders
        // arriving here (e.g. PGG portal orders) never touch recalcFreight, so
        // without this they'd invoice without freight. No-op if the payload
        // already includes a freight line, or the store has no courier zone.
        try {
            const freightLines = await computeAutoFreightLines(env, order);
            if (freightLines && freightLines.length) order.lines.push(...freightLines);
        } catch (_) { /* freight is best-effort; never block intake */ }

        // Webhooks bypass Access, so attribute to the sending source.
        appendEvent(order, {
            action: 'Order received', kind: 'system', user: `Inbound (${String(order.source).slice(0, 40)})`,
            detail: [customer?.name, order.poNumber && `PO ${order.poNumber}`, `${order.lines.length} line(s)`].filter(Boolean).join(' · '),
        }, request);

        await env.ORDERS_KV.put('order:' + id, JSON.stringify(order));

        // Dedupe on write — KV is eventually consistent; if Make.com retries
        // a webhook (e.g. on 504) two invocations can both unshift the same
        // id from the same snapshot. Set squashes the duplicate.
        const existing = JSON.parse(await env.ORDERS_KV.get('orders_index') || '[]');
        existing.unshift(id);
        await env.ORDERS_KV.put('orders_index', JSON.stringify([...new Set(existing)]));

        // Webhook-received orders go straight into sales_history too. This
        // is the path Farmlands / Make.com / DocuPipe orders arrive on.
        await syncSalesHistory(env, order);

        return jsonResponse({ id, status: order.status, createdAt: order.createdAt }, 201);

    } catch (e) {
        return errResponse(e.message);
    }
}
