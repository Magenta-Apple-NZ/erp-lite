// Order / invoice number series (functions/api/orders/_numbers.js).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkOrderNumber, nextManual, nextAutoId } from '../functions/api/orders/_numbers.js';

test('a hand-typed number is in the 1-series; one made in Xero is in the 2-series', () => {
    assert.equal(checkOrderNumber(1050, false), null);
    assert.equal(checkOrderNumber(1027, false), null, 'older 1-series numbers stay valid');
    assert.match(checkOrderNumber(148, false), /1-series/, 'the 0-series is the automatic counter');
    assert.match(checkOrderNumber(2001, false), /1-series/);
    assert.equal(checkOrderNumber(2001, true), null);
    assert.match(checkOrderNumber(1050, true), /made in Xero/);
    assert.match(checkOrderNumber(0, false), /whole number/);
});

test('the next hand-typed number is one past the highest 1-series order, from 1050', () => {
    assert.equal(nextManual(['PKS-0147', 'PKS-1045', 'ORD-1022', 'PKS-1031']), 1050);
    assert.equal(nextManual(['PKS-1050', 'PKS-1052', 'PKS-2003', 'PKS-0999']), 1053);
    assert.equal(nextManual([]), 1050);
});

test('automatic numbers come off the counter as 0-series and stop at 0999', async () => {
    const store = { order_counter: '147' };
    const env = { ORDERS_KV: { get: async k => store[k] ?? null, put: async (k, v) => { store[k] = v; } } };
    assert.equal(await nextAutoId(env), 'PKS-0148');
    assert.equal(store.order_counter, '148');
    store['order:PKS-0149'] = '{}';
    assert.equal(await nextAutoId(env), 'PKS-0150', 'steps past a number already taken');
    store.order_counter = '999';
    await assert.rejects(nextAutoId(env), /0-series is full/);
    assert.equal(store.order_counter, '999', 'a full series takes no number');
});
