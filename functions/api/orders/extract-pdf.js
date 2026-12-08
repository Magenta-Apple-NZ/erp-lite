// POST /api/orders/extract-pdf — extract order fields from a customer's
// purchase-order PDF for the New Order form (review-before-create).
//
// Body: { data: <base64 PDF (no data: prefix)>, mediaType }
// Returns: { ok, fields } — the schema is EXTRACT_PROMPT in _poextract.js,
// shared with hands-free intake (inbound-pdf.js). Needs ANTHROPIC_API_KEY.

import { jsonResponse, errResponse } from '../_xero.js';
import { extractPo } from './_poextract.js';

export async function onRequestPost({ env, request }) {
    try {
        const body = await request.json();
        if (!body?.data) return errResponse('No file data in request body', 400);
        const fields = await extractPo(env, body.data, body.mediaType || 'application/pdf');
        return jsonResponse({ ok: true, fields });
    } catch (e) {
        return errResponse(e.message || String(e), 500);
    }
}
