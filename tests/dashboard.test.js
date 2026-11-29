// Dashboard helpers (functions/api/_dashboard.js). npm test runs these under
// TZ=UTC and TZ=Pacific/Auckland.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { salesPace, stockAttention, fyStartOf } from '../functions/api/_dashboard.js';

const row = (date, kg, extra = {}) => ({ id: date + kg, date, year: Number(date.slice(0, 4)), month: Number(date.slice(5, 7)), bundlesKg: kg, looseKg: 0, ecoTiesKg: 0, ...extra });

test('the financial year starts on 1 April', () => {
    assert.equal(fyStartOf('2026-11-29'), '2026-04-01');
    assert.equal(fyStartOf('2027-03-31'), '2026-04-01');
    assert.equal(fyStartOf('2026-04-01'), '2026-04-01');
});

test('sales pace compares this month and FY to date with the same days last year (−364)', () => {
    const rows = [
        row('2026-11-03', 100), row('2026-11-29', 23, { looseKg: 0, ecoTiesKg: 0 }),
        row('2026-04-01', 1000),
        row('2025-11-01', 50),   // the day before last year's month window — out of it, inside last FY's
        row('2025-11-02', 400),  // 1 Nov 2026 − 364
        row('2025-11-30', 20),   // 29 Nov 2026 − 364
        row('2025-12-01', 999),  // after — out
        row('2025-04-02', 500),  // 1 Apr 2026 − 364
    ];
    const p = salesPace(rows, '2026-11-29');
    assert.deepEqual(p.month, { from: '2026-11-01', to: '2026-11-29', kg: 123, ly: { from: '2025-11-02', to: '2025-11-30', kg: 420 } });
    assert.equal(p.fy.from, '2026-04-01');
    assert.equal(p.fy.kg, 1123);
    assert.deepEqual(p.fy.ly, { from: '2025-04-02', to: '2025-11-30', kg: 970 });
    assert.equal(p.monthly['2026-11'], 123);
    assert.equal(p.monthly['2025-11'], 470);
});

test('sales pace counts loose and eco Ties kg too, and skips rows with no kg or no month', () => {
    const p = salesPace([row('2026-11-05', 10, { looseKg: 5, ecoTiesKg: 2 }), { id: 'x', date: '2026-11-06', bundlesKg: 0 }, { id: 'y', date: '', bundlesKg: 9 }], '2026-11-29');
    assert.equal(p.month.kg, 17);
    assert.deepEqual(Object.keys(p.monthly), ['2026-11']);
});

const levels = { items: [
    { id: 'prime-tie-bundled', name: 'Prime Tie Bundled', class: 'product', unit: 'kg', onHand: 0 },
    { id: 'prime-tie-loose', name: 'Prime Tie Loose', class: 'product', unit: 'kg', onHand: null },
    { id: 'box', name: 'Box', class: 'consumable', unit: 'each', onHand: 50 },
] };
const sc = (runOutDate, reorderBy, orderNow = false) => ({ great: { runOutDate, reorderBy, orderNow }, avg: { runOutDate: null, reorderBy: null, orderNow: false } });
const cf = { items: [
    { id: 'lab-local', name: 'Labels · Local', unit: 'each', onHand: 12, scenarios: sc('2027-03-04', '2027-02-11') },
    { id: 'lab-outer', name: 'Labels · Outer', unit: 'each', onHand: -9, scenarios: sc('2026-12-01', '2026-11-10', true) },
    { id: 'tape', name: 'Tape', unit: 'each', onHand: 11, scenarios: sc('2026-12-20', '2026-11-29', true) },
    { id: 'box', name: 'Box', unit: 'each', onHand: 3000, scenarios: sc('2027-09-01', '2027-08-10') },
] };
const next = { id: 'ship-42', number: 42, eta: '2026-12-29', kg: 16691 };

test('needs attention lists products out and consumables out, to order now or soon — red first, then by date', () => {
    const a = stockAttention({ levels, cf, projection: null, productId: 'prime-tie-bundled', next, today: '2026-11-29' });
    assert.deepEqual(a.map(x => [x.level, x.kind, x.id]), [
        ['red', 'out', 'prime-tie-bundled'], ['red', 'out', 'lab-outer'], ['red', 'order-now', 'tape'],
        ['amber', 'reorder-by', 'lab-local'],
    ]);
    assert.deepEqual(a[0].next, next, 'the product out of stock says when the next shipment lands');
    assert.equal(a[3].reorderBy, '2027-02-11');
    // 90 days is the "soon" horizon: from 12 Nov it reaches 10 Feb, short of 11 Feb.
    assert.equal(stockAttention({ levels, cf, projection: null, productId: 'prime-tie-bundled', next, today: '2026-11-12' }).some(x => x.id === 'lab-local'), false);
});

test('a product in stock that the projection runs dry before the next shipment is amber with the date', () => {
    const lv = { items: [{ id: 'prime-tie-bundled', name: 'Prime Tie Bundled', class: 'product', unit: 'kg', onHand: 300 }] };
    const projection = { points: [{ date: '2026-11-29', onHand: 300 }, { date: '2026-12-10', onHand: 10 }, { date: '2026-12-11', onHand: -5 }, { date: '2026-12-29', onHand: 16000 }] };
    const a = stockAttention({ levels: lv, cf: null, projection, productId: 'prime-tie-bundled', next, today: '2026-11-29' });
    assert.deepEqual(a.map(x => [x.level, x.kind, x.date]), [['amber', 'runs-out', '2026-12-11']]);
    assert.deepEqual(stockAttention({ levels: { beforeEpoch: true }, cf, projection, today: '2026-11-29' }), []);
});
