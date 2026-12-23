// POST /api/orders/inbound-pdf — a customer's PO as a PDF, read by Claude and
// entered as a New order. Replaces the DocuPipe step in Make: Make sends the
// PDF here instead of to DocuPipe, and this does the rest.
//
// Auth: X-Hub-Key (HUB_WEBHOOK_KEY), like /api/orders/inbound — it needs the
// same Cloudflare Access bypass.
// Body (JSON): { data: <base64 PDF, no data: prefix>, filename?, source?, from?, dryRun? }
// from: the sender's address (else read from source) — a chain customer's
// POs go to its Xero contact (orders/_customers.js). dryRun: true reads the
// PDF and returns the order it would make, and any order it duplicates,
// without saving anything.
// Replies 201 { id, status, poNumber, lines, unmatched } for a new order;
// 200 { duplicate: true, id } when that same PDF, or an order with that PO
// number, has already come in (a retry or a re-sent email never makes a
// second order — invoices have no PO number, so the PDF's own fingerprint
// is checked first); 422 when the PDF has no product lines Claude could read.

import { jsonResponse, errResponse } from '../_xero.js';
import { loadItemsMap } from '../catalog/items.js';
import { extractPo, poToInbound } from './_poextract.js';
import { onRequestPost as inboundPost } from './inbound.js';
import { loadOrders } from './_store.js';
import { getStoresWithBootstrap } from '../catalog/stores.js';
import { matchStore, storeLabel } from '../catalog/_storematch.js';

const normalisePo = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

export async function onRequestPost({ env, request }) {
    const key = request.headers.get('X-Hub-Key');
    if (!key || key !== env.HUB_WEBHOOK_KEY) return jsonResponse({ error: 'Unauthorized' }, 401);
    try {
        const body = await request.json();
        const data = String(body?.data || '').replace(/^data:[^,]*,/, '');
        if (!data) return errResponse('data (the PDF as base64) is required', 400);

        // The same PDF twice → the order it made the first time (while it exists).
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(data));
        const pdfKey = 'po-pdf:' + [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
        const dryRun = body.dryRun === true;
        const seen = await env.ORDERS_KV.get(pdfKey);
        const seenLive = seen && await env.ORDERS_KV.get('order:' + seen) ? seen : null;
        if (seenLive && !dryRun) return jsonResponse({ duplicate: true, id: seenLive, reason: 'same PDF' });

        const fields = await extractPo(env, data, 'application/pdf');
        const items = [...(await loadItemsMap(env).catch(() => new Map())).values()];
        const source = String(body.source || 'Make · PDF read by Claude').slice(0, 60)
            + (body.filename ? ` · ${String(body.filename).slice(0, 80)}` : '');
        const order = poToInbound(fields, items, source, { from: body.from || body.source || '' });
        if (!order.lines.length) return jsonResponse({ error: 'No product lines could be read from the PDF', fields }, 422);
        if (!order.customer.name) return jsonResponse({ error: 'No customer could be read from the PDF', fields }, 422);

        // One order per PO: a retry, or the same PO sent twice, comes back
        // with the order that already has it.
        const po = normalisePo(order.poNumber);
        const poHit = po ? (await loadOrders(env)).find(o => o.status !== 'void' && normalisePo(o.poNumber) === po) : null;
        if (dryRun) {
            const store = matchStore({ ...order.shipTo, customer: order.customer.name }, await getStoresWithBootstrap(env).catch(() => []));
            return jsonResponse({ dryRun: true, order, store: store ? { id: store.id, name: storeLabel(store) } : null, duplicate: seenLive || (poHit && poHit.id) || null, fields });
        }
        if (poHit) return jsonResponse({ duplicate: true, id: poHit.id, poNumber: poHit.poNumber });

        const res = await inboundPost({ env, request: new Request(request.url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Hub-Key': key },
            body: JSON.stringify(order),
        }) });
        const created = await res.json();
        if (!res.ok) return jsonResponse(created, res.status);
        await env.ORDERS_KV.put(pdfKey, created.id, { expirationTtl: 60 * 60 * 24 * 180 });
        return jsonResponse({
            ...created, poNumber: order.poNumber,
            lines: order.lines.length,
            unmatched: order.lines.filter(l => !l.sku).map(l => l.description),
        }, 201);
    } catch (e) {
        return errResponse(e.message || String(e), 500);
    }
}
