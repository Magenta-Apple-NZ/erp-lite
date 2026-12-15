// GET /api/orders/next-number — what a new order would be numbered:
// { auto: 'PKS-0148', manual: 'PKS-1050' } (see _numbers.js).

import { jsonResponse, errResponse } from '../_xero.js';
import { nextManual, peekAutoId } from './_numbers.js';
import { listOrderIds } from './_store.js';

export async function onRequestGet({ env }) {
    try {
        const ids = await listOrderIds(env);
        return jsonResponse({ auto: await peekAutoId(env), manual: 'PKS-' + String(nextManual(ids)).padStart(4, '0') });
    } catch (e) {
        return errResponse(e.message);
    }
}
