// POST /api/orders/extract-pdf — extract order fields from a customer's
// purchase-order PDF for the New Order form (review-before-create).
//
// Body: { data: <base64 PDF (no data: prefix)>, mediaType }
// Returns: { ok, fields } — the schema is EXTRACT_PROMPT in _poextract.js,
// shared with hands-free intake (inbound-pdf.js). Needs ANTHROPIC_API_KEY.

import { jsonResponse, errResponse } from '../_xero.js';
import { extractPo, matchPoLine } from './_poextract.js';
import { loadItemsMap } from '../catalog/items.js';
import { getStoresWithBootstrap } from '../catalog/stores.js';
import { matchStore } from '../catalog/_storematch.js';
import { overrideFor } from './_customers.js';

export async function onRequestPost({ env, request }) {
    try {
        const body = await request.json();
        if (!body?.data) return errResponse('No file data in request body', 400);
        const fields = await extractPo(env, body.data, body.mediaType || 'application/pdf');
        // Each line carries the SKU it matches (matchPoLine), so the form and
        // hands-free intake match the same way.
        const items = [...(await loadItemsMap(env).catch(() => new Map())).values()];
        for (const l of Array.isArray(fields.lines) ? fields.lines : []) {
            const m = matchPoLine(l, items);
            if (m) { l.sku = m.item.id; l.matchedBy = m.how; }
        }
        // The store the PO's branch belongs to, matched the way intake does.
        const rule = overrideFor({ issuer: fields.issuer });
        const branch = rule ? (fields.branchField || fields.customerName || fields.branch)
            : [fields.customerName, fields.branch].filter(Boolean).join(' - ');
        const store = matchStore({ branch, address: fields.shipToAddress, city: fields.shipToCity, postcode: fields.shipToPostcode,
            customer: rule ? rule.customer.name : fields.customerName }, await getStoresWithBootstrap(env).catch(() => []));
        if (store) fields.storeId = store.id;
        return jsonResponse({ ok: true, fields });
    } catch (e) {
        return errResponse(e.message || String(e), 500);
    }
}
