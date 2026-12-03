// GET   /api/orders/:id   — fetch a single order
// PATCH /api/orders/:id   — update status, fields, or append an event
// DELETE /api/orders/:id  — remove (a tombstone keeps the last version)
//
// Every PATCH that changes data records an activity event with a field-level
// diff (see _events.js), attributed to the Cloudflare Access user — whether
// or not the client sent an event of its own.

import { jsonResponse, errResponse } from '../_xero.js';
import { syncSalesHistory, removeRow } from '../sales-history/_writer.js';
import { userFromRequest } from '../_users.js';
import { appendEvent, diffOrder } from './_events.js';

const VALID_STATUSES = ['new', 'reviewed', 'sent_to_xero', 'dispatched', 'backorder', 'void'];

export async function onRequestGet({ env, params }) {
    try {
        const order = await env.ORDERS_KV.get('order:' + params.id, { type: 'json' });
        if (!order) return errResponse('Order not found', 404);
        return jsonResponse(order);
    } catch (e) {
        return errResponse(e.message);
    }
}

export async function onRequestDelete({ env, params, request }) {
    try {
        const order = await env.ORDERS_KV.get('order:' + params.id, { type: 'json' });
        if (!order) return errResponse('Order not found', 404);

        // Tombstone: the deleted order, its activity log and who deleted it,
        // so a deletion is itself on the record and recoverable from KV.
        const who = userFromRequest(request);
        await env.ORDERS_KV.put('deleted:order:' + params.id, JSON.stringify({
            deletedAt: new Date().toISOString(), deletedBy: who.email || who.name, order,
        }));

        await env.ORDERS_KV.delete('order:' + params.id);

        const index = JSON.parse(await env.ORDERS_KV.get('orders_index') || '[]');
        // Filter out the deleted id AND dedupe any pre-existing duplicates.
        const updated = [...new Set(index.filter(id => id !== params.id))];
        await env.ORDERS_KV.put('orders_index', JSON.stringify(updated));

        // Drop the corresponding sales_history row so the reporting view
        // doesn't keep a sale that no longer has an underlying order.
        await removeRow(env, params.id);

        return jsonResponse({ deleted: params.id });
    } catch (e) {
        return errResponse(e.message);
    }
}

export async function onRequestPatch({ env, params, request }) {
    try {
        const order = await env.ORDERS_KV.get('order:' + params.id, { type: 'json' });
        if (!order) return errResponse('Order not found', 404);

        const updates = await request.json();
        const before = structuredClone(order);

        if (updates.status !== undefined) {
            if (!VALID_STATUSES.includes(updates.status)) {
                return errResponse('Invalid status: ' + updates.status, 400);
            }
            // Stamp the moment of dispatch + who did it so the Dispatch Log can
            // attribute work. Only stamp on the first transition into 'dispatched'.
            if (updates.status === 'dispatched' && order.status !== 'dispatched') {
                order.dispatchedAt = new Date().toISOString();
                order.dispatchedBy = updates.dispatchedBy || 'Jake';
            }
            order.status = updates.status;
        }
        // Allow correcting who dispatched an already-dispatched order.
        if (updates.dispatchedBy !== undefined) order.dispatchedBy = updates.dispatchedBy;

        // Full order field updates (edit order)
        if (updates.customer !== undefined) order.customer = updates.customer;
        if (updates.poNumber !== undefined) order.poNumber = updates.poNumber;
        if (updates.shipTo !== undefined) order.shipTo = updates.shipTo;
        if (updates.lines !== undefined) order.lines = updates.lines;
        if (updates.packingNotes !== undefined) order.packingNotes = updates.packingNotes;
        if (updates.fulfilmentMethod !== undefined) order.fulfilmentMethod = updates.fulfilmentMethod === 'pickup' ? 'pickup' : 'courier';
        if (updates.xeroInvoiceId !== undefined) order.xeroInvoiceId = updates.xeroInvoiceId;
        if (updates.xeroInvoiceNumber !== undefined) order.xeroInvoiceNumber = updates.xeroInvoiceNumber;
        if (updates.xeroSourced !== undefined) order.xeroSourced = updates.xeroSourced === true;
        if (updates.paidAt !== undefined) order.paidAt = updates.paidAt;
        // Courier label link — set by /api/courier/label, or cleared (null)
        // from the UI to allow creating a fresh label.
        if (updates.courier !== undefined) order.courier = updates.courier;
        // Slip print receipt (set by the order-detail view after auto-print
        // to the depot succeeds). Lets the UI show "🖨 Printed at <where>".
        if (updates.printedAt !== undefined) order.printedAt = updates.printedAt;
        if (updates.printedTo !== undefined) order.printedTo = updates.printedTo;
        // Payslip label (set by the Dispatch Log "Assign to Payslip" action).
        // Free-form string — typically "May 2026" or similar. Used to group
        // dispatched orders into payslip tallies in the log.
        if (updates.payslipLabel !== undefined) {
            order.payslipLabel = String(updates.payslipLabel || '').trim() || null;
        }
        // Manual pay-month reassignment (YYYY-MM) — overrides the dispatch-date
        // month for payroll. Null clears it (back to the dispatch date's month).
        if (updates.payslipMonth !== undefined) {
            const m = String(updates.payslipMonth || '').trim();
            order.payslipMonth = /^\d{4}-\d{2}$/.test(m) ? m : null;
        }

        // Activity log: the client's event (if any) carries the diff of what
        // this write changed; a data change with no event still gets one.
        const changes = diffOrder(before, order);
        if (updates.event || changes.length) {
            appendEvent(order, {
                ...(updates.event || { action: 'Updated' }),
                ...(changes.length && { changes }),
            }, request);
        }

        order.updatedAt = new Date().toISOString();
        await env.ORDERS_KV.put('order:' + params.id, JSON.stringify(order));

        // Any field that affects sales reporting (customer/branch/lines/
        // invoice/date) might have changed — re-derive and upsert. No-op
        // if nothing material moved.
        await syncSalesHistory(env, order);

        return jsonResponse(order);
    } catch (e) {
        return errResponse(e.message);
    }
}
