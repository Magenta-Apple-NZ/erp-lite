// PO PDF → order (functions/api/orders/_poextract.js).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchCatalogItem, poToInbound } from '../functions/api/orders/_poextract.js';

const items = [
    { id: 'PT-b-10', name: 'Prime Ties - Bundled - 10kg Box', type: 'bundles', size: 'tenKg', kgPerUnit: 10, defaultPrice: 138 },
    { id: 'PT-b-1b', name: 'Prime Ties - Bundled - 1kg Bag', type: 'bundles', size: 'oneKg', kgPerUnit: 1, defaultPrice: 16.99 },
    { id: 'ET-b-10', name: 'eco Ties - Bundled - 10kg Box', type: 'ecoTies', size: 'tenKg', kgPerUnit: 10, defaultPrice: 120 },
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
