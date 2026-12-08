// PO PDF → order (functions/api/orders/_poextract.js).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchCatalogItem, poToInbound } from '../functions/api/orders/_poextract.js';

const items = [
    { id: 'PT-b-10', name: 'Prime Ties - Bundled - 10kg Box', type: 'bundles', size: 'tenKg', kgPerUnit: 10, defaultPrice: 138 },
    { id: 'PT-b-1b', name: 'Prime Ties - Bundled - 1kg Bag', type: 'bundles', size: 'oneKg', kgPerUnit: 1, defaultPrice: 16.99 },
    { id: 'ET-b-10', name: 'eco Ties - Bundled - 10kg Box', type: 'ecoTies', size: 'tenKg', kgPerUnit: 10, defaultPrice: 120 },
    { id: 'ET-b-1b', name: 'eco Ties - Bundled - 1kg', type: 'ecoTies', size: 'oneKg', kgPerUnit: 1, defaultPrice: 15 },
];

test('PO lines match the catalogue by exact name, else by product type and size', () => {
    assert.equal(matchCatalogItem('Prime Ties - Bundled - 1kg Bag', items).id, 'PT-b-1b');
    assert.equal(matchCatalogItem('PRIME TIES BUNDLED 10 KG CARTON', items).id, 'PT-b-10');
    assert.equal(matchCatalogItem('Eco ties bundled 10kg', items).id, 'ET-b-10');
    assert.equal(matchCatalogItem('Tie wire 2.5mm', items), null);
});

test('extracted PO fields become an inbound order body', () => {
    const f = {
        poNumber: 'PO324396', customerName: 'HortiCentre Ltd', branch: 'Motueka', shipToAddress: '12 High St', shipToCity: 'Motueka', shipToPostcode: '7120',
        fulfilment: 'pickup', notes: 'Collect Wednesday',
        lines: [
            { description: 'Prime Ties Bundled 10kg', quantity: 50, unitPrice: 135 },
            { description: 'Prime Ties Bundled 1kg bag', quantity: 20, unitPrice: null },
            { description: 'Tie wire 2.5mm', quantity: 3, unitPrice: 40 },
            { description: 'Freight', quantity: 0, unitPrice: 0 },
        ],
    };
    const b = poToInbound(f, items, 'Make');
    assert.deepEqual(b.customer, { name: 'HortiCentre Ltd' });
    assert.equal(b.shipTo.branch, 'HortiCentre Ltd - Motueka');
    assert.equal(b.fulfilmentMethod, 'pickup');
    assert.equal(b.packingNotes, 'Collect Wednesday');
    assert.deepEqual(b.lines.map(l => [l.sku, l.quantity, l.unitPrice, l.kgPerUnit]), [
        ['PT-b-10', 50, 135, 10],
        ['PT-b-1b', 20, 16.99, 1],
        ['', 3, 40, undefined],
    ], 'catalogue lines carry SKU and kg; a missing price takes the list price; a zero-quantity line is dropped');
    assert.equal(b.lines[2].description, 'Tie wire 2.5mm', 'an unmatched line keeps the PO wording');
});

import { parseProductCode, matchPoLine } from '../functions/api/orders/_poextract.js';

test('customer item codes read as product + size + type, whatever the order or punctuation', () => {
    // The codes from Make's Product Codes table.
    const cases = { 'PT-10-b': 'PT-b-10', 'PT-1-b': 'PT-b-1b', 'PT-b-10': 'PT-b-10', 'PT01b': 'PT-b-1b', 'PT10b': 'PT-b-10', 'et-b-10': 'ET-b-10', 'et-b-1b': 'ET-b-1b' };
    for (const [code, sku] of Object.entries(cases)) {
        assert.equal(matchPoLine({ customerSku: code, description: 'whatever' }, items).item.id, sku, code);
    }
    assert.deepEqual(parseProductCode('PT-l-10'), { type: 'loose', size: 'tenKg' });
    assert.equal(parseProductCode('PT-5-b'), null, 'no 5 kg product');
    assert.equal(parseProductCode('HSN-01'), null);
    assert.equal(parseProductCode('PT-10-1-b'), null, 'two sizes is not a code');
});

test('a code listed on the item wins; otherwise the description still matches', () => {
    const withCodes = items.map(i => i.id === 'PT-b-10' ? { ...i, customerCodes: ['8812345', 'PRIME TIE CTN'] } : i);
    assert.deepEqual([matchPoLine({ customerSku: '8812345' }, withCodes).item.id, matchPoLine({ customerSku: '8812345' }, withCodes).how], ['PT-b-10', 'customer code']);
    assert.equal(matchPoLine({ customerSku: 'prime tie ctn' }, withCodes).item.id, 'PT-b-10');
    assert.deepEqual([matchPoLine({ customerSku: '99999', description: 'Prime Ties Bundled 1kg bag' }, items).item.id, matchPoLine({ customerSku: '99999', description: 'Prime Ties Bundled 1kg bag' }, items).how], ['PT-b-1b', 'description']);
    assert.equal(matchPoLine({ customerSku: '', description: 'Tie wire' }, items), null);
});
