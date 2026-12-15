// Orders and sales history stay in step even when two writes race
// (orders/_store.js, sales-history/_writer.js liveRows, orders/inbound-pdf.js).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { liveRows } from '../functions/api/sales-history/_writer.js';
import { listOrderIds, loadOrders } from '../functions/api/orders/_store.js';

function fakeKv(store) {
    return {
        get: async (k, o) => { const v = store[k]; return v == null ? null : o && o.type === 'json' ? JSON.parse(v) : v; },
        put: async (k, v) => { store[k] = v; },
        delete: async k => { delete store[k]; },
        list: async ({ prefix, cursor }) => {
            const names = Object.keys(store).filter(k => k.startsWith(prefix)).sort();
            const start = cursor ? Number(cursor) : 0;
            const page = names.slice(start, start + 2);   // tiny pages, to exercise the cursor
            const done = start + 2 >= names.length;
            return { keys: page.map(name => ({ name })), list_complete: done, cursor: done ? undefined : String(start + 2) };
        },
    };
}
const order = (id, extra = {}) => JSON.stringify({ id, createdAt: '2026-12-' + id.slice(-2) + 'T00:00:00Z', status: 'new', ...extra });

test('every stored order is listed, even one the index lost; legacy HST- placeholders are not', async () => {
    const store = {
        'order:PKS-0150': order('PKS-0150'), 'order:PKS-0151': order('PKS-0151'), 'order:PKS-0158': order('PKS-0158'),
        'order:HST-0001': order('HST-0001'), order_counter: '158',
        orders_index: JSON.stringify(['PKS-0158', 'PKS-0150', 'PKS-0160']),   // 0151 dropped by a race; 0160 just written
    };
    const ids = await listOrderIds({ ORDERS_KV: fakeKv(store) });
    assert.deepEqual(ids.sort(), ['PKS-0150', 'PKS-0151', 'PKS-0158', 'PKS-0160']);
    const orders = await loadOrders({ ORDERS_KV: fakeKv(store) });
    assert.deepEqual(orders.map(o => o.id), ['PKS-0158', 'PKS-0151', 'PKS-0150'], 'newest first; an id with no order behind it is dropped');
});

test('a Hub sales row counts only while its order exists and is not void; historical rows always count', () => {
    const rows = [
        { id: 'HIST-1', source: 'historical', bundlesKg: 500 },
        { id: 'PKS-0150', source: 'hub', bundlesKg: 80 },
        { id: 'PKS-0152', source: 'hub', bundlesKg: 2080 },   // order deleted, row written back by a race
        { id: 'PKS-0142', source: 'hub', bundlesKg: 70 },     // order void
    ];
    const orders = [{ id: 'PKS-0150', status: 'new' }, { id: 'PKS-0142', status: 'void' }];
    assert.deepEqual(liveRows(rows, orders).map(r => r.id), ['HIST-1', 'PKS-0150']);
});

test('the same PDF sent twice makes one order, PO number or not', async () => {
    const { onRequestPost } = await import('../functions/api/orders/inbound-pdf.js');
    const store = { order_counter: '150', orders_index: '[]' };
    const env = { ORDERS_KV: fakeKv(store), XERO_KV: fakeKv({}), HUB_WEBHOOK_KEY: 'k', ANTHROPIC_API_KEY: 'sk' };
    const fields = { poNumber: '', customerName: 'Gridley Packing', lines: [{ description: 'Prime Ties - Bundled - 10kg', customerSku: 'PT-b-10', quantity: 208, unitPrice: 138 }] };
    let claude = 0;
    const realFetch = globalThis.fetch;
    globalThis.fetch = async url => {
        if (String(url).includes('anthropic')) { claude++; return new Response(JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(fields) }] })); }
        return new Response('', { status: 404 });
    };
    try {
        const post = async data => { const r = await onRequestPost({ env, request: new Request('https://hub/api/orders/inbound-pdf', { method: 'POST', headers: { 'X-Hub-Key': 'k' }, body: JSON.stringify({ data, filename: 'INV-2058.pdf' }) }) }); return [r.status, await r.json()]; };
        const [s1, j1] = await post('JVBERi0xLjQ=');
        const [s2, j2] = await post('JVBERi0xLjQ=');
        assert.equal(s1, 201);
        assert.deepEqual([s2, j2.duplicate, j2.id, j2.reason], [200, true, j1.id, 'same PDF']);
        assert.equal(claude, 1, 'the repeat is caught before Claude reads it');
        const [s3] = await post('JVBERi0xLjU=');
        assert.equal(s3, 201, 'a different PDF is a new order');
    } finally { globalThis.fetch = realFetch; }
});
