// Chain-customer rules (orders/_customers.js): PGG Wrightson branch POs
// always go to the PGG Wrightson Xero contact.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { overrideFor, applyCustomerRule, deliverByNote } from '../functions/api/orders/_customers.js';
import { poToInbound } from '../functions/api/orders/_poextract.js';

const PGG = '9277d75a-95c0-4d2e-9b64-0842e728004c';
const items = [{ id: 'PT-b-1b', name: 'Prime Ties - Bundled - 1kg Bag', type: 'bundles', size: 'oneKg', kgPerUnit: 1, defaultPrice: 16.99 }];

test('a PGG Wrightson PO is known by its sender or its issuer; HortiCentre is not one', () => {
    assert.equal(overrideFor({ from: 'centralorders@pggwrightson.co.nz' }).customer.xeroContactId, PGG);
    assert.equal(overrideFor({ from: 'Email · centralorders@pggwrightson.co.nz · PGW_PO_80640289.pdf' }).key, 'pgg-wrightson');
    assert.equal(overrideFor({ from: 'buyer@branch.pggwrightson.co.nz' }).key, 'pgg-wrightson');
    assert.equal(overrideFor({ issuer: 'PGG Wrightson Limited' }).key, 'pgg-wrightson');
    assert.equal(overrideFor({ from: 'Email · Andrew <andrew@primetie.co.nz>', issuer: 'PGG Wrightson Limited' }).key, 'pgg-wrightson', 'a forwarded PO still matches on its issuer');
    assert.equal(overrideFor({ from: 'orders@horticentre.co.nz', issuer: 'HortiCentre Limited' }), null);
    assert.equal(overrideFor({ from: 'notpggwrightson.co.nz.evil.com' }), null);
});

test('PO 80640289 becomes PGG Wrightson, branch as printed, Deliver To address, deliver-by note', () => {
    const f = {
        poNumber: '80640289', customerName: 'PGG Wrightson Martinborough', branch: 'Martinborough', branchField: 'PGG Wrightson Martinborough',
        issuer: 'PGG Wrightson Limited', deliveryDate: '2026-12-24', shipToAddress: '43-45 Jellicoe Street', shipToCity: 'Martinborough', shipToPostcode: '5711',
        lines: [{ description: 'Prime Ties Bundled 1kg Bag', customerSku: 'PT01b', quantity: 20, unitPrice: 15.9 }],
    };
    const b = poToInbound(f, items, 'Email', { from: 'centralorders@pggwrightson.co.nz' });
    assert.deepEqual(b.customer, { name: 'PGG Wrightson', xeroContactId: PGG });
    assert.deepEqual(b.shipTo, { branch: 'PGG Wrightson Martinborough', address: '43-45 Jellicoe Street', city: 'Martinborough', postcode: '5711' });
    assert.equal(b.packingNotes, 'Deliver by 24/12/2026');
    // A Fruitfed branch is a PGG Wrightson branch on the same form.
    const ff = poToInbound({ ...f, customerName: 'Fruitfed Horticulture Te Puke', branch: 'Te Puke', branchField: 'Fruitfed Horticulture Te Puke' }, items, 'Email', { from: 'centralorders@pggwrightson.co.nz' });
    assert.deepEqual([ff.customer.name, ff.shipTo.branch], ['PGG Wrightson', 'Fruitfed Horticulture Te Puke']);
});

test('a HortiCentre PO is unaffected', () => {
    const b = poToInbound({ poNumber: 'PO327784', customerName: 'HortiCentre Ltd', branch: 'Blenheim', issuer: 'HortiCentre Limited', lines: [{ description: 'Prime Ties Bundled 1kg Bag', quantity: 10, unitPrice: 15 }] }, items, 'Email', { from: 'orders@horticentre.co.nz' });
    assert.deepEqual(b.customer, { name: 'HortiCentre Ltd' });
    assert.equal(b.shipTo.branch, 'HortiCentre Ltd - Blenheim');
    assert.equal(b.packingNotes, '');
});

test('saved orders: PKS-0159 and PKS-0158 corrected, PKS-0149 gets the real contact, PKS-0138 and HortiCentre untouched', () => {
    const o159 = { id: 'PKS-0159', source: 'Email · centralorders@pggwrightson.co.nz · PGW_PO_80640289.pdf', customer: { name: 'PGG Wrightson Martinborough' }, shipTo: { branch: 'PGG Wrightson Martinborough - Martinborough', address: '43-45 Jellicoe Street' } };
    const f159 = applyCustomerRule(o159);
    assert.deepEqual(f159.order.customer, { name: 'PGG Wrightson', xeroContactId: PGG });
    assert.equal(f159.order.shipTo.branch, 'PGG Wrightson Martinborough');
    assert.equal(f159.order.shipTo.address, '43-45 Jellicoe Street');
    assert.equal(f159.changes.length, 3);
    const f158 = applyCustomerRule({ id: 'PKS-0158', source: 'Email · centralorders@pggwrightson.co.nz · PGW_PO_80633897.pdf', customer: { name: 'Fruitfed Horticulture Te Puke' }, shipTo: { branch: 'Fruitfed Horticulture Te Puke - Te Puke' } });
    assert.deepEqual([f158.order.customer.name, f158.order.shipTo.branch], ['PGG Wrightson', 'Fruitfed Horticulture Te Puke']);
    const f149 = applyCustomerRule({ id: 'PKS-0149', source: 'Make Scenario', customer: { name: 'PGG Wrightson', xeroContactId: 'C1020' }, shipTo: { branch: 'Fruitfed Horticulture Katikati' } });
    assert.deepEqual([f149.order.customer.xeroContactId, f149.order.shipTo.branch, f149.changes.length], [PGG, 'Fruitfed Horticulture Katikati', 1]);
    assert.equal(applyCustomerRule({ id: 'PKS-0138', source: 'Make Scenario', customer: { name: 'PGG Wrightson', xeroContactId: PGG }, shipTo: { branch: 'PGG Wrightson Martinborough' } }), null);
    assert.equal(applyCustomerRule({ id: 'PKS-1050', source: 'Email · orders@horticentre.co.nz', customer: { name: 'HortiCentre Ltd' }, shipTo: { branch: 'Horticentre Limited - Blenheim' } }), null);
    assert.equal(deliverByNote('2026-12-24'), 'Deliver by 24/12/2026');
    assert.equal(deliverByNote(null), '');
});

test('a dry run reads the PDF and reports the order it would make and what it duplicates, saving nothing', async () => {
    const { onRequestPost } = await import('../functions/api/orders/inbound-pdf.js');
    const kv = store => ({ get: async (k, o) => { const v = store[k]; return v == null ? null : o && o.type === 'json' ? JSON.parse(v) : v; }, put: async (k, v) => { store[k] = v; }, delete: async k => { delete store[k]; }, list: async ({ prefix }) => ({ keys: Object.keys(store).filter(k => k.startsWith(prefix)).map(name => ({ name })), list_complete: true }) });
    const store = { 'order:PKS-0159': JSON.stringify({ id: 'PKS-0159', poNumber: '80640289', status: 'new', createdAt: '2026-12-20T23:27:57Z' }), orders_index: '["PKS-0159"]', order_counter: '159' };
    const env = { ORDERS_KV: kv(store), XERO_KV: kv({}), HUB_WEBHOOK_KEY: 'k', ANTHROPIC_API_KEY: 'sk' };
    const fields = { poNumber: '80640289', customerName: 'PGG Wrightson Martinborough', branch: 'Martinborough', branchField: 'PGG Wrightson Martinborough', issuer: 'PGG Wrightson Limited', deliveryDate: '2026-12-24', lines: [{ description: 'Prime Ties Bundled 1kg Bag', customerSku: 'PT01b', quantity: 20, unitPrice: 15.9 }] };
    const realFetch = globalThis.fetch;
    globalThis.fetch = async url => String(url).includes('anthropic') ? new Response(JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(fields) }] })) : new Response('', { status: 404 });
    try {
        const before = JSON.stringify(store);
        const r = await onRequestPost({ env, request: new Request('https://hub/api/orders/inbound-pdf', { method: 'POST', headers: { 'X-Hub-Key': 'k' }, body: JSON.stringify({ data: 'JVBERi0x', source: 'Email · centralorders@pggwrightson.co.nz · PGW_PO_80640289.pdf', dryRun: true }) }) });
        const j = await r.json();
        assert.equal(r.status, 200);
        assert.equal(j.duplicate, 'PKS-0159', 'PO seen');
        assert.deepEqual([j.order.customer.name, j.order.customer.xeroContactId, j.order.shipTo.branch, j.order.packingNotes], ['PGG Wrightson', PGG, 'PGG Wrightson Martinborough', 'Deliver by 24/12/2026']);
        assert.equal(JSON.stringify(store), before, 'nothing saved');
    } finally { globalThis.fetch = realFetch; }
});
