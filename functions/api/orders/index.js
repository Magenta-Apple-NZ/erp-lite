// GET  /api/orders       — list all orders, newest first
// POST /api/orders       — create a new order

import { jsonResponse, errResponse } from '../_xero.js';
import { syncSalesHistory } from '../sales-history/_writer.js';
import { appendEvent } from './_events.js';
import { checkOrderNumber, nextAutoId } from './_numbers.js';

export async function onRequestGet({ env }) {
    try {
        const indexRaw = await env.ORDERS_KV.get('orders_index');
        if (!indexRaw) return jsonResponse([]);

        const ids = JSON.parse(indexRaw);
        // Self-heal: if a concurrent-POST race ever doubled an id in the
        // index, dedupe in-memory for this response and persist the cleaned
        // index so the dupe doesn't reappear on the next read.
        const dedupedIds = [...new Set(ids)];
        if (dedupedIds.length !== ids.length) {
            await env.ORDERS_KV.put('orders_index', JSON.stringify(dedupedIds));
        }
        const orders = await Promise.all(
            dedupedIds.map(id => env.ORDERS_KV.get('order:' + id, { type: 'json' }))
        );
        return jsonResponse(orders.filter(Boolean));
    } catch (e) {
        return errResponse(e.message);
    }
}

export async function onRequestPost({ env, request }) {
    try {
        const body = await request.json();
        const { customer, poNumber, shipTo, lines, packingNotes } = body;

        if (!customer?.name) {
            return errResponse('customer.name is required', 400);
        }
        if (!Array.isArray(lines) || lines.length === 0) {
            return errResponse('at least one line item is required', 400);
        }
        for (const line of lines) {
            if (!line.description || line.quantity == null || line.unitPrice == null) {
                return errResponse('each line needs description, quantity, and unitPrice', 400);
            }
        }

        // Numbering (_numbers.js): blank = the next automatic 0-series
        // number; typed = the 1-series; made in Xero = Xero's 2-series.
        let id;
        const numOverride = body.orderNumber ? String(body.orderNumber).trim().replace(/^(?:PKS|INV)-/i, '') : '';
        if (numOverride && !/^\d+$/.test(numOverride)) return errResponse('Order number must be digits, e.g. 1050', 400);
        if (numOverride) {
            const bad = checkOrderNumber(Number(numOverride), body.xeroSourced === true);
            if (bad) return errResponse(bad, 400);
            id = `PKS-${numOverride.padStart(4, '0')}`;
            const conflict = await env.ORDERS_KV.get('order:' + id);
            if (conflict) return errResponse(`Order ${id} already exists`, 409);
        } else if (body.xeroSourced === true) {
            return errResponse('Enter the number Xero gave the invoice (2000–2999)', 400);
        } else {
            id = await nextAutoId(env);
        }

        const order = {
            id,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            status: 'new',
            customer,
            poNumber: poNumber || '',
            shipTo: shipTo || {},
            lines: lines.map(l => {
                const line = {
                    sku: l.sku || '',
                    description: l.description,
                    quantity: Number(l.quantity),
                    unitPrice: Number(l.unitPrice),
                    accountCode: l.accountCode || '200',
                };
                if (l.kgPerUnit != null && !isNaN(Number(l.kgPerUnit))) {
                    line.kgPerUnit = Number(l.kgPerUnit);
                }
                return line;
            }),
            packingNotes: packingNotes || '',
            fulfilmentMethod: body.fulfilmentMethod || 'courier',
            xeroInvoiceId: null,
            xeroInvoiceNumber: null,
            xeroSourced: body.xeroSourced === true,
        };
        appendEvent(order, {
            action: 'Order created',
            detail: [order.customer?.name, order.poNumber && `PO ${order.poNumber}`, `${order.lines.length} line(s)`].filter(Boolean).join(' · '),
        }, request);

        await env.ORDERS_KV.put('order:' + id, JSON.stringify(order));

        // Dedupe on write — KV has no atomic ops, so a concurrent POST that
        // read the same orders_index snapshot can unshift the same id twice.
        // Worst case is now one duplicated entry that gets squashed on the
        // next write rather than a permanently doubled list row.
        const existing = JSON.parse(await env.ORDERS_KV.get('orders_index') || '[]');
        existing.unshift(id);
        await env.ORDERS_KV.put('orders_index', JSON.stringify([...new Set(existing)]));

        // Every Hub order is reflected in sales_history at creation time —
        // not waiting for a Xero push. Inbound webhooks + xeroSourced
        // orders that never go through /api/xero/push now show up too.
        await syncSalesHistory(env, order);

        return jsonResponse(order, 201);
    } catch (e) {
        return errResponse(e.message);
    }
}
