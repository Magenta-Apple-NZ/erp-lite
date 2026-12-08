// POST /api/orders/inbound-pdf — a customer's PO as a PDF, read by Claude and
// entered as a New order. Replaces the DocuPipe step in Make: Make sends the
// PDF here instead of to DocuPipe, and this does the rest.
//
// Auth: X-Hub-Key (HUB_WEBHOOK_KEY), like /api/orders/inbound — it needs the
// same Cloudflare Access bypass.
// Body (JSON): { data: <base64 PDF, no data: prefix>, filename?, source? }
// Replies 201 { id, status, poNumber, lines, unmatched } for a new order;
// 200 { duplicate: true, id } when an order already holds that PO number
// (so a Make retry never makes a second order); 422 when the PDF has no
// product lines Claude could read.

import { jsonResponse, errResponse } from '../_xero.js';
import { loadItemsMap } from '../catalog/items.js';
import { extractPo, poToInbound } from './_poextract.js';
import { onRequestPost as inboundPost } from './inbound.js';

const normalisePo = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

export async function onRequestPost({ env, request }) {
    const key = request.headers.get('X-Hub-Key');
    if (!key || key !== env.HUB_WEBHOOK_KEY) return jsonResponse({ error: 'Unauthorized' }, 401);
    try {
        const body = await request.json();
        const data = String(body?.data || '').replace(/^data:[^,]*,/, '');
        if (!data) return errResponse('data (the PDF as base64) is required', 400);

        const fields = await extractPo(env, data, 'application/pdf');
        const items = [...(await loadItemsMap(env).catch(() => new Map())).values()];
        const source = String(body.source || 'Make · PDF read by Claude').slice(0, 60)
            + (body.filename ? ` · ${String(body.filename).slice(0, 80)}` : '');
        const order = poToInbound(fields, items, source);
        if (!order.lines.length) return jsonResponse({ error: 'No product lines could be read from the PDF', fields }, 422);
        if (!order.customer.name) return jsonResponse({ error: 'No customer could be read from the PDF', fields }, 422);

        // One order per PO: a retry, or the same PO sent twice, comes back
        // with the order that already has it.
        const po = normalisePo(order.poNumber);
        if (po) {
            const ids = JSON.parse(await env.ORDERS_KV.get('orders_index') || '[]');
            for (const id of ids) {
                const o = await env.ORDERS_KV.get('order:' + id, { type: 'json' });
                if (o && o.status !== 'void' && normalisePo(o.poNumber) === po) return jsonResponse({ duplicate: true, id, poNumber: o.poNumber });
            }
        }

        const res = await inboundPost({ env, request: new Request(request.url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Hub-Key': key },
            body: JSON.stringify(order),
        }) });
        const created = await res.json();
        if (!res.ok) return jsonResponse(created, res.status);
        return jsonResponse({
            ...created, poNumber: order.poNumber,
            lines: order.lines.length,
            unmatched: order.lines.filter(l => !l.sku).map(l => l.description),
        }, 201);
    } catch (e) {
        return errResponse(e.message || String(e), 500);
    }
}
