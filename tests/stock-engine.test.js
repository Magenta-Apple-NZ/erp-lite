// Stock engine acceptance tests (Stock-Rebuild.md §9). Zero dependencies:
//   npm test   → runs under TZ=UTC and TZ=Pacific/Auckland and must agree.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nzYmd, addDays, daysBetween } from '../functions/api/_dates.js';
import {
    consumption, receipts, pendingShipments, onHandFor, computeLevels,
    commitCount, expectedForCount, valuationRows, statusFor, recipesFor,
    SHIPMENT_PRODUCT_ID,
} from '../functions/api/stock/_engine.js';

// ── Fixture ──────────────────────────────────────────────────────────────
const settings = { stockEpoch: '2026-10-01', consumptionWindowDays: 28, defaultSafetyDays: 7, watchMultiplier: 1.25, perDespatch: [{ consumableId: 'label-courier', qty: 1 }], valuation: { defaultAccountCode: '1440', gstBasis: 'ex' } };

const items = [
    { id: 'prime-tie-bundled', name: 'Prime Tie Bundled', class: 'product', unit: 'kg', active: true, key: true, sortOrder: 10, salesKey: 'bundles', unitValue: 12.5, accountCode: '1440', reorder: { mode: 'manual', manualPoint: 2000 } },
    { id: 'prime-tie-loose',   name: 'Prime Tie Loose',   class: 'product', unit: 'kg', active: true, key: true, sortOrder: 20, salesKey: 'loose',   unitValue: 11,   accountCode: '1440', reorder: { mode: 'manual', manualPoint: 500 } },
    { id: 'eco-ties',          name: 'eco Ties',          class: 'product', unit: 'kg', active: true, key: true, sortOrder: 30, salesKey: 'ecoTies', unitValue: 8,    accountCode: '1440', reorder: { mode: 'manual', manualPoint: 100 } },
    { id: 'box-10kg',      name: '10kg Box',      class: 'consumable', unit: 'each', active: true, sortOrder: 100, unitValue: 0.85, accountCode: '1450', profile: { leadTimeDays: 14 }, reorder: { mode: 'auto', safetyDays: 7 } },
    { id: 'staple',        name: 'Staples',       class: 'consumable', unit: 'each', active: true, sortOrder: 110, unitValue: 0.01, accountCode: '1450', profile: { leadTimeDays: 3 },  reorder: { mode: 'auto', safetyDays: 7 } },
    { id: 'bag-red',       name: 'Red Bag',       class: 'consumable', unit: 'each', active: true, sortOrder: 120, unitValue: 0.1,  accountCode: '1450', profile: { leadTimeDays: 10 }, reorder: { mode: 'auto', safetyDays: 7 } },
    { id: 'bag-eco',       name: 'eco Bag',       class: 'consumable', unit: 'each', active: true, sortOrder: 130, unitValue: 0.1,  accountCode: '1450', profile: { leadTimeDays: 10 }, reorder: { mode: 'auto', safetyDays: 7 } },
    { id: 'label-courier', name: 'Courier Label', class: 'consumable', unit: 'each', active: true, sortOrder: 140, unitValue: 0.05, accountCode: '1450', profile: { leadTimeDays: 5 },  reorder: { mode: 'auto', safetyDays: 7 } },
];

const bom = { versions: [{ effectiveFrom: '2026-10-01', recipes: {
    'PT-l-10': [{ consumableId: 'box-10kg', qty: 1 }, { consumableId: 'staple', qty: 4 }, { consumableId: 'bag-red', qty: 1 }],
    'PT-b-10': [{ consumableId: 'box-10kg', qty: 1 }, { consumableId: 'staple', qty: 4 }],
    'PT-b-1b': [{ consumableId: 'box-10kg', qty: 0.1 }, { consumableId: 'bag-red', qty: 1 }],
    'ET-b-10': [{ consumableId: 'box-10kg', qty: 1 }, { consumableId: 'bag-eco', qty: 2 }],
} }] };

// One order: 5 × PT-l-10 on 3 Oct.
const saleLoose5 = { id: 'PKS-0001', date: '2026-10-03', bundlesKg: 0, looseKg: 50, ecoTiesKg: 0, xkg: { b1: 0, b10: 0, l1: 0, l10: 50, e1: 0, e10: 0 } };
// One order: 2 × ET-b-10 on 5 Oct.
const saleEco2   = { id: 'PKS-0002', date: '2026-10-05', bundlesKg: 0, looseKg: 0, ecoTiesKg: 20, xkg: { b1: 0, b10: 0, l1: 0, l10: 0, e1: 0, e10: 20 } };
// Pre-epoch row — must be ignored entirely.
const salePre    = { id: 'PKS-0000', date: '2026-09-30', bundlesKg: 100, looseKg: 100, ecoTiesKg: 100, xkg: { b10: 100, l10: 100, e10: 100 } };

const opening = {
    id: 'cnt_open', label: 'Opening count', date: '2026-10-01', status: 'committed', committedAt: '2026-10-01T05:00:00Z',
    lines: [
        { itemId: 'prime-tie-bundled', counted: true, countedQty: 5000 },
        { itemId: 'prime-tie-loose',   counted: true, countedQty: 800 },
        { itemId: 'eco-ties',          counted: true, countedQty: 300 },
        { itemId: 'box-10kg',          counted: true, countedQty: 400 },
        { itemId: 'staple',            counted: true, countedQty: 10000 },
        { itemId: 'bag-red',           counted: true, countedQty: 1000 },
        { itemId: 'bag-eco',           counted: true, countedQty: 500 },
        // label-courier deliberately NOT counted → must report unknown
        { itemId: 'label-courier',     counted: false, countedQty: null },
    ],
};

const shipArrived = { id: 'ship-41', ym: '2026-10', kg: 1000, note: 'Shipment 41', pricePerKg: 4.5, milestones: [
    { label: 'Request for documents', date: '2026-08-01', done: true },
    { label: 'Left Italy',            date: '2026-08-10', done: true },
    { label: 'Arrived in Bangladesh', date: '2026-09-01', done: true },
    { label: 'Left Bangladesh',       date: '2026-09-15', done: true },
    { label: 'Arrived in New Zealand', date: '2026-10-10', done: true },
] };
const shipInTransit = { id: 'ship-42', ym: '2026-11', kg: 1500, note: 'Shipment 42', milestones: [
    { label: 'Request for documents', date: '2026-09-01', done: true },
    { label: 'Left Italy',            date: '2026-09-20', done: true },
    { label: 'Arrived in Bangladesh', date: '2026-10-05', done: true },
    { label: 'Left Bangladesh',       date: null, done: false },
    { label: 'Arrived in New Zealand', date: '2026-11-20', done: false },
] };

function world(overrides = {}) {
    return { settings, items, bom, counts: [opening], movements: {}, sales: [salePre, saleLoose5, saleEco2], shipments: [shipArrived, shipInTransit], ...overrides };
}

// ── Dates (§8.1) ─────────────────────────────────────────────────────────
test('nzYmd buckets a UTC timestamp into the NZ calendar day, whatever the host TZ', () => {
    assert.equal(nzYmd('2026-09-30T13:00:00Z'), '2026-10-01'); // 2am NZDT on 1 Oct
    assert.equal(nzYmd('2026-10-01T10:59:00Z'), '2026-10-01'); // 11:59pm NZDT
    assert.equal(nzYmd('2026-10-01T11:00:00Z'), '2026-10-02'); // midnight rolls over
});

test('a row dated 2026-10-01 falls inside an October range regardless of TZ', () => {
    const rows = [{ id: 'x', date: '2026-10-01', bundlesKg: 10, looseKg: 0, ecoTiesKg: 0, xkg: { b10: 10 } }];
    const c = consumption({ rows, items, bom, settings, from: '2026-09-30', to: '2026-10-31' });
    assert.equal(c.byItem['prime-tie-bundled'], 10);
    const c2 = consumption({ rows, items, bom, settings, from: '2026-10-01', to: '2026-10-31' });
    assert.equal(c2.byItem['prime-tie-bundled'], undefined, 'inRange: from is exclusive');
});

test('addDays / daysBetween are pure calendar arithmetic across the NZ DST change', () => {
    assert.equal(addDays('2026-09-26', 1), '2026-09-27'); // NZ DST starts 27 Sep 2026
    assert.equal(addDays('2026-10-01', -28), '2026-09-03');
    assert.equal(daysBetween('2026-10-01', '2026-10-31'), 30);
});

// ── BOM expansion (§9 #4, #5) ────────────────────────────────────────────
test('5 × PT-l-10 reduces loose by 50 kg and each consumable by 5 × its recipe qty', () => {
    const c = consumption({ rows: [saleLoose5], items, bom, settings, from: '2026-10-01', to: '2026-10-31' }).byItem;
    assert.equal(c['prime-tie-loose'], 50);
    assert.equal(c['box-10kg'], 5);
    assert.equal(c['staple'], 20);
    assert.equal(c['bag-red'], 5);
    assert.equal(c['label-courier'], 1, 'per-despatch consumable once per order');
    assert.equal(c['prime-tie-bundled'], undefined);
});

test('eco Ties is governed by its own recipe, not an exclusion', () => {
    const c = consumption({ rows: [saleEco2], items, bom, settings, from: '2026-10-01', to: '2026-10-31' }).byItem;
    assert.equal(c['eco-ties'], 20);
    assert.equal(c['box-10kg'], 2);
    assert.equal(c['bag-eco'], 4);
});

test('1kg bags use fractional box quantities', () => {
    const row = { id: 'p', date: '2026-10-04', bundlesKg: 7, looseKg: 0, ecoTiesKg: 0, xkg: { b1: 7 } }; // 7 bags
    const c = consumption({ rows: [row], items, bom, settings, from: '2026-10-01', to: '2026-10-31' }).byItem;
    assert.equal(c['box-10kg'], 0.7);
    assert.equal(c['bag-red'], 7);
});

test('rows before the stock epoch are ignored; rows without xkg are counted, not silently dropped', () => {
    const c = consumption({ rows: [salePre], items, bom, settings, from: null, to: '2026-10-31' });
    assert.equal(c.rowCount, 0);
    const noX = { id: 'n', date: '2026-10-06', bundlesKg: 10, looseKg: 0, ecoTiesKg: 0 };
    const c2 = consumption({ rows: [noX], items, bom, settings, from: null, to: '2026-10-31' });
    assert.equal(c2.byItem['prime-tie-bundled'], 10);
    assert.equal(c2.rowsWithoutXkg, 1);
});

test('BOM versions apply by effective date; a SKU with no recipe consumes nothing', () => {
    const v2 = { versions: [
        { effectiveFrom: '2026-10-01', recipes: { 'PT-l-10': [{ consumableId: 'staple', qty: 4 }] } },
        { effectiveFrom: '2026-11-01', recipes: { 'PT-l-10': [{ consumableId: 'staple', qty: 2 }] } },
    ] };
    assert.equal(recipesFor(v2, '2026-10-15')['PT-l-10'][0].qty, 4);
    assert.equal(recipesFor(v2, '2026-11-01')['PT-l-10'][0].qty, 2);
    // Before any version is "in force" the earliest applies — a matrix saved
    // with a future stamp must not silently zero every consumable.
    assert.equal(recipesFor(v2, '2026-09-01')['PT-l-10'][0].qty, 4);
    assert.deepEqual(recipesFor({ versions: [] }, '2026-09-01'), {});
    const c = consumption({ rows: [saleEco2], items, bom: v2, settings: { ...settings, perDespatch: [] }, from: null, to: '2026-12-31' }).byItem;
    assert.equal(c['box-10kg'], undefined);
});

// ── On hand / on order / receipts (§9 #6, #7, #8) ────────────────────────
test('on hand = baseline − consumption + movements + receipts, per item, in its own unit', () => {
    const w = world({ movements: { 'box-10kg': [{ id: 'm1', itemId: 'box-10kg', date: '2026-10-08', qty: -10, type: 'wastage' }] } });
    const loose = onHandFor(items[1], w, '2026-10-31');
    assert.equal(loose.onHand, 750);
    const box = onHandFor(items[3], w, '2026-10-31');
    assert.equal(box.onHand, 400 - 5 - 2 - 10);
    const bundled = onHandFor(items[0], w, '2026-10-31');
    assert.equal(bundled.receipts, 1000, 'arrived shipment is a receipt');
    assert.equal(bundled.onHand, 6000);
});

test('a shipment ticked "Arrived" is received exactly once, however many times it is saved', () => {
    const twice = [shipArrived, { ...shipArrived, milestones: shipArrived.milestones.map(m => ({ ...m })) }];
    // Two objects with the same id = the same shipment saved twice; dedupe by id.
    const unique = [...new Map(twice.map(s => [s.id, s])).values()];
    assert.equal(receipts({ shipments: unique, from: '2026-10-01', to: '2026-10-31' }).length, 1);
    // And re-deriving is idempotent by construction.
    const a = receipts({ shipments: [shipArrived], from: '2026-10-01', to: '2026-10-31' });
    const b = receipts({ shipments: [shipArrived], from: '2026-10-01', to: '2026-10-31' });
    assert.deepEqual(a, b);
    assert.equal(a[0].qty, 1000);
});

test('onOrder is in-transit shipments only and never appears inside onHand', () => {
    const lv = computeLevels(world(), '2026-10-31');
    const bundled = lv.items.find(i => i.id === SHIPMENT_PRODUCT_ID);
    assert.equal(bundled.onOrder, 1500);
    assert.equal(bundled.onHand, 6000);
    assert.equal(pendingShipments(world().shipments)[0].eta, '2026-11-20');
    for (const it of lv.items) if (it.id !== SHIPMENT_PRODUCT_ID) assert.equal(it.onOrder, 0);
});

test('an item with no committed count reports unknown, never 0 or ok', () => {
    const lv = computeLevels(world(), '2026-10-31');
    const lbl = lv.items.find(i => i.id === 'label-courier');
    assert.equal(lbl.onHand, null);
    assert.equal(lbl.status, 'unknown');
    const empty = computeLevels(world({ counts: [] }), '2026-10-31');
    assert.ok(empty.items.every(i => i.status === 'unknown' && i.onHand === null));
});

test('per-item baselines: a later partial recount rebases only the items it contains', () => {
    const recount = { id: 'cnt_2', label: 'Boxes only', date: '2026-10-20', status: 'committed', committedAt: '2026-10-20T05:00:00Z',
        lines: [{ itemId: 'box-10kg', counted: true, countedQty: 350 }] };
    const w = world({ counts: [opening, recount] });
    const lv = computeLevels(w, '2026-10-31');
    assert.equal(lv.items.find(i => i.id === 'box-10kg').baselineDate, '2026-10-20');
    assert.equal(lv.items.find(i => i.id === 'box-10kg').onHand, 350);
    assert.equal(lv.items.find(i => i.id === 'prime-tie-loose').baselineDate, '2026-10-01');
});

test('before the stock epoch the engine says so instead of returning zeros', () => {
    const lv = computeLevels(world(), '2026-09-30');
    assert.equal(lv.beforeEpoch, true);
    assert.equal(lv.items, undefined);
});

// ── Status tiers (§5.4) ──────────────────────────────────────────────────
test('status tiers evaluate in order and auto reorder points use lead time + safety', () => {
    const base = { watchMultiplier: 1.25, mode: 'auto', leadTimeDays: 14 };
    assert.equal(statusFor({ ...base, onHand: null }), 'unknown');
    assert.equal(statusFor({ ...base, onHand: 0, avgDaily: 1, daysCover: 0, reorderPoint: 21 }), 'out');
    assert.equal(statusFor({ ...base, onHand: 10, avgDaily: 1, daysCover: 10, reorderPoint: 21 }), 'critical');
    assert.equal(statusFor({ ...base, onHand: 20, avgDaily: 1, daysCover: 20, reorderPoint: 21 }), 'low');
    assert.equal(statusFor({ ...base, onHand: 25, avgDaily: 1, daysCover: 25, reorderPoint: 21 }), 'watch');
    assert.equal(statusFor({ ...base, onHand: 100, avgDaily: 1, daysCover: 100, reorderPoint: 21 }), 'ok');
    assert.equal(statusFor({ ...base, onHand: 100, avgDaily: 0, daysCover: null, reorderPoint: 0 }), 'unknown', 'no usage signal → never ok');
    assert.equal(statusFor({ ...base, mode: 'manual', onHand: 100, avgDaily: 0, daysCover: null, reorderPoint: 150 }), 'low');
});

test('hero products carry no reorder point — status is only unknown / out / ok; consumables keep the tiers', () => {
    const heavy = { id: 'h', date: '2026-10-30', bundlesKg: 5000, looseKg: 0, ecoTiesKg: 0, xkg: { b10: 5000 } };
    const w = world({ sales: [heavy], items: items.map(i => i.id === SHIPMENT_PRODUCT_ID ? { ...i, reorder: { mode: 'manual', manualPoint: 9000 } } : i) });
    const lv = computeLevels(w, '2026-10-31');
    const b = lv.items.find(i => i.id === SHIPMENT_PRODUCT_ID);
    assert.equal(b.reorderPoint, null, 'a manual point on a product is ignored');
    assert.equal(b.reorderMode, 'none');
    assert.equal(b.status, 'ok');
    assert.equal(b.covered, false);
    // Sold out → out; no count → unknown.
    const gone = { id: 'g', date: '2026-10-30', bundlesKg: 6000, looseKg: 0, ecoTiesKg: 0, xkg: { b10: 6000 } };
    assert.equal(computeLevels(world({ sales: [gone] }), '2026-10-31').items.find(i => i.id === SHIPMENT_PRODUCT_ID).status, 'out');
    assert.equal(computeLevels(world({ counts: [] }), '2026-10-31').items.find(i => i.id === SHIPMENT_PRODUCT_ID).status, 'unknown');
    // Consumables still get a reorder point and the low/watch tiers.
    const box = lv.items.find(i => i.id === 'box-10kg');
    assert.equal(box.reorderMode, 'auto');
    assert.ok(box.reorderPoint != null);
});

// ── Counts: commit freezes variance (§9 #9) ──────────────────────────────
test('committing snapshots expected/variance/valuation; later sales edits do not move it', () => {
    const w = world();
    const draft = { id: 'cnt_nov', label: 'November', date: '2026-11-01', status: 'draft', lines: [
        { itemId: 'prime-tie-loose', counted: true, countedQty: 740 },
        { itemId: 'box-10kg',        counted: true, countedQty: 390 },
        { itemId: 'staple',          counted: false, countedQty: null },
    ] };
    assert.equal(expectedForCount(draft, w)['prime-tie-loose'], 750);
    const committed = commitCount(draft, w, { committedAt: '2026-11-01T05:00:00Z', committedBy: 'andrew' });
    const loose = committed.lines.find(l => l.itemId === 'prime-tie-loose');
    assert.equal(loose.expectedQty, 750);
    assert.equal(loose.varianceQty, -10);
    assert.equal(loose.variancePct, -1.33);
    assert.equal(loose.unitValue, 11);
    assert.equal(loose.accountCode, '1440');
    assert.equal(committed.lines.find(l => l.itemId === 'staple').counted, false);
    // "Edit" history afterwards: the stored variance is a fact, not a formula.
    const w2 = world({ sales: [] });
    assert.equal(expectedForCount(draft, w2)['prime-tie-loose'], 800);
    assert.equal(loose.expectedQty, 750);
    // And the committed count is now the baseline for those items, but only those.
    const lv = computeLevels({ ...w, counts: [opening, committed] }, '2026-11-15');
    assert.equal(lv.items.find(i => i.id === 'prime-tie-loose').baselineDate, '2026-11-01');
    assert.equal(lv.items.find(i => i.id === 'staple').baselineDate, '2026-10-01');
    assert.throws(() => commitCount(committed, w), /already committed/);
});

test('commit refuses a counted line with no quantity, naming it', () => {
    const draft = { id: 'c', label: 'x', date: '2026-11-01', status: 'draft', lines: [{ itemId: 'staple', counted: true, countedQty: null }] };
    assert.throws(() => commitCount(draft, world()), e => e.missing[0] === 'staple');
});

// ── Valuation (§7, §9 #12) ───────────────────────────────────────────────
test('valuation uses snapshotted values and excludes not-counted lines; the engine never reads $', () => {
    const committed = commitCount({ id: 'c', label: 'x', date: '2026-11-01', status: 'draft', lines: [
        { itemId: 'prime-tie-loose', counted: true, countedQty: 100 },
        { itemId: 'staple', counted: false, countedQty: null },
    ] }, world());
    const { rows, total } = valuationRows(committed, items.map(i => ({ ...i, unitValue: 999 })));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].unitValue, 11, 'snapshotted at commit, not today\'s price');
    assert.equal(rows[0].net, 1100);
    assert.equal(total, 1100);
    assert.equal(rows[0].description, 'Prime Tie Loose');
});

// ── FIFO cost lots (Prime Tie Bundled ↔ shipments) ───────────────────────
import { fifoFor } from '../functions/api/stock/_engine.js';

test('received shipments are FIFO lots at their $/kg; sales take the oldest lot first', () => {
    // Opening 5000 kg (no priced shipment before 1 Oct → item.unitValue 12.5),
    // ship-41 lands 10 Oct: 1000 kg @ $4.50. Sell 5200 kg on 15 Oct.
    const sale = { id: 'big', date: '2026-10-15', bundlesKg: 5200, looseKg: 0, ecoTiesKg: 0, xkg: { b10: 5200 } };
    const f = fifoFor(items[0], world({ sales: [sale] }), '2026-10-31');
    assert.equal(f.lots.length, 2);
    assert.equal(f.lots[0].id, 'opening');
    assert.equal(f.lots[0].remaining, 0);
    assert.equal(f.lots[1].id, 'ship-41');
    assert.equal(f.lots[1].remaining, 800);
    assert.equal(f.lots[1].unitCost, 4.5);
    assert.equal(f.value, 3600);
    assert.equal(f.onHand, 800);
    assert.equal(f.avgCost, 4.5);
    // Matches the plain on-hand arithmetic.
    assert.equal(onHandFor(items[0], world({ sales: [sale] }), '2026-10-31').onHand, 800);
});

test('a sale before any lot can cover it is a shortfall, taken from the next shipment to land', () => {
    const early = { id: 'e', date: '2026-10-05', bundlesKg: 5300, looseKg: 0, ecoTiesKg: 0, xkg: { b10: 5300 } };
    const f = fifoFor(items[0], world({ sales: [early] }), '2026-10-31');
    assert.equal(f.lots[0].remaining, 0);
    assert.equal(f.lots[1].remaining, 700, '300 kg shortfall came off ship-41 when it landed');
    assert.equal(f.shortfall, 0);
    assert.equal(f.onHand, 700);
    const f2 = fifoFor(items[0], world({ sales: [early] }), '2026-10-08'); // before ship-41 lands
    assert.equal(f2.shortfall, 300);
    assert.equal(f2.onHand, -300);
});

test('wastage depletes lots FIFO; positive adjustments become a lot at the latest cost', () => {
    const w = world({ sales: [], movements: { 'prime-tie-bundled': [
        { id: 'w1', itemId: 'prime-tie-bundled', date: '2026-10-12', qty: -100, type: 'wastage' },
        { id: 'a1', itemId: 'prime-tie-bundled', date: '2026-10-20', qty: 50, type: 'adjustment' },
    ] } });
    const f = fifoFor(items[0], w, '2026-10-31');
    assert.equal(f.lots[0].remaining, 4900);
    assert.equal(f.lots[2].unitCost, 4.5, 'adjustment lot takes the latest lot cost');
    assert.equal(f.onHand, 5950);
});

test('levels carry FIFO value for the shipment-fed product only; a count is valued at FIFO average cost', () => {
    const sale = { id: 'big', date: '2026-10-15', bundlesKg: 5200, looseKg: 0, ecoTiesKg: 0, xkg: { b10: 5200 } };
    const w = world({ sales: [sale] });
    const lv = computeLevels(w, '2026-10-31');
    const b = lv.items.find(i => i.id === SHIPMENT_PRODUCT_ID);
    assert.equal(b.value, 3600);
    assert.equal(b.avgCost, 4.5);
    assert.equal(lv.items.find(i => i.id === 'prime-tie-loose').value, null);
    const committed = commitCount({ id: 'c', label: 'Nov', date: '2026-11-01', status: 'draft', lines: [
        { itemId: 'prime-tie-bundled', counted: true, countedQty: 790 },
    ] }, w);
    assert.equal(committed.lines[0].unitValue, 4.5, 'FIFO average cost, not the item unitValue');
    assert.equal(committed.lines[0].expectedQty, 800);
});

// ── Landed cost per kg from shipment cost lines (import/_cost.js) ─────────
import { shipmentCost, shipmentKgIn } from '../functions/api/import/_cost.js';

test('a V3 shipment is costed at landed NZD ÷ yield kg; listed price is the fallback', () => {
    const forex = { EUR: 0.5, USD: 0.6, BDT: 70 }; // NZD base: 1 NZD = 0.5 EUR …
    const v3 = { id: 'ship-42', schema: 3, whiteRawKg: 6000, colourRawKg: 4000, wastePct: 10, fixedLines: {
        rawWhite:       { rate: 1.5, ccy: 'EUR' },   // 9,000 EUR → 18,000 NZD
        rawColour:      { rate: 0.75, ccy: 'EUR' },  // 3,000 EUR → 6,000 NZD
        freightBdNz:    { amount: 34000, ccy: 'NZD' },
        bundling:       { rate: 70, ccy: 'BDT' },    // 9,000 yield kg × 70 BDT = 630,000 BDT → 9,000 NZD
    } };
    assert.equal(shipmentKgIn(v3), 9000);
    const c = shipmentCost(v3, forex);
    assert.equal(c.basis, 'landed');
    assert.equal(c.total, 67000);
    assert.equal(c.unitCost, Math.round((67000 / 9000) * 10000) / 10000);
    // No cost lines → listed $/kg.
    assert.deepEqual(shipmentCost({ id: 'x', kg: 1000, pricePerKg: 4.5 }, forex), { unitCost: 4.5, basis: 'listed', total: null, kg: 1000 });
    assert.equal(shipmentCost({ id: 'y', kg: 1000 }, forex), null);
});

test('landed cost takes the actual NZD once a line is paid, never less than what a part-paid line has had', () => {
    const forex = { EUR: 0.5, USD: 0.6, BDT: 70 };
    const base = { id: 'ship-43', schema: 3, whiteRawKg: 6000, colourRawKg: 4000, wastePct: 10, fixedLines: {
        rawWhite:    { rate: 1.5, ccy: 'EUR' },     // 18,000 NZD estimate
        rawColour:   { rate: 0.75, ccy: 'EUR' },    //  6,000
        freightBdNz: { amount: 34000, ccy: 'NZD' },
        bundling:    { rate: 70, ccy: 'BDT' },      //  9,000
    } };
    const tot = s => shipmentCost(s, forex).total;
    assert.equal(tot(base), 67000, 'nothing paid: estimates');
    const fl = (k, v) => ({ ...base, fixedLines: { ...base.fixedLines, [k]: { ...base.fixedLines[k], ...v } } });
    assert.equal(tot(fl('freightBdNz', { actual: 31500, paid: true })), 64500, 'paid: the actual replaces the estimate');
    assert.equal(tot(fl('freightBdNz', { actual: 10000 })), 67000, 'part-paid, not ticked: still the estimate');
    assert.equal(tot(fl('freightBdNz', { actual: 36000 })), 69000, 'paid more than the estimate already: at least what was paid');
    assert.equal(tot(fl('freightBdNz', { paid: true })), 67000, 'ticked with no actual: the estimate');
    assert.equal(tot(fl('freightBdNz', { actual: 0, paid: true })), 67000, 'a cleared (0) actual is no actual');
    // Raw Product's section actual covers both raw lines once both are paid.
    const raw = { ...base, sectionActuals: { raw: 23000 }, fixedLines: { ...base.fixedLines, rawWhite: { ...base.fixedLines.rawWhite, paid: true }, rawColour: { ...base.fixedLines.rawColour, paid: true } } };
    assert.equal(tot(raw), 66000);
    assert.equal(tot({ ...raw, fixedLines: { ...raw.fixedLines, rawColour: base.fixedLines.rawColour } }), 67000, 'one raw line unpaid: the higher of 24,000 and 23,000');
    assert.equal(shipmentCost(fl('freightBdNz', { actual: 31500, paid: true }), forex).unitCost, Math.round((64500 / 9000) * 10000) / 10000);
});

test('the engine prefers the stamped landed unitCost over the listed price', () => {
    const stamped = { ...shipArrived, unitCost: 7.25, costBasis: 'landed', kgIn: 950 };
    const r = receipts({ shipments: [stamped], from: '2026-10-01', to: '2026-10-31' })[0];
    assert.equal(r.qty, 950);
    assert.equal(r.unitCost, 7.25);
    assert.equal(r.costBasis, 'landed');
    const f = fifoFor(items[0], world({ sales: [], shipments: [stamped, shipInTransit] }), '2026-10-31');
    assert.equal(f.lots[1].unitCost, 7.25);
    assert.equal(f.lots[1].basis, 'landed');
});

// ── Sub-count by shipment → opening FIFO lots ────────────────────────────
test('a sub-counted opening count becomes one lot per shipment at its own $/kg, oldest first', () => {
    const ship40 = { id: 'ship-40', ym: '2026-05', kg: 5000, note: 'Shipment 40', unitCost: 8.98, costBasis: 'landed', milestones: [
        { label: 'a', date: '2026-05-01', done: true }, { label: 'Arrived in New Zealand', date: '2026-06-01', done: true }] };
    const ship41 = { ...shipArrived, unitCost: 9.5, costBasis: 'landed', milestones: shipArrived.milestones.map(m => ({ ...m, done: true, date: m.date || '2026-09-20' })) };
    // Count on 1 Oct: 450 kg of #40 and 1500 kg of #41 on the shelf (entered newest first).
    const count = { id: 'cnt_sub', label: 'Opening', date: '2026-10-01', status: 'committed', committedAt: '2026-10-01T05:00:00Z', lines: [
        { itemId: 'prime-tie-bundled', counted: true, countedQty: 1950, lots: [
            { shipmentId: 'ship-41', label: 'Shipment #41', kg: 1500, unitCost: null },
            { shipmentId: 'ship-40', label: 'Shipment #40', kg: 450,  unitCost: 8.98 },
        ] },
    ] };
    const w = world({ counts: [count], shipments: [ship40, ship41, shipInTransit], sales: [] });
    const f = fifoFor(items[0], w, '2026-10-31');
    assert.deepEqual(f.lots.map(l => [l.id, l.qty, l.unitCost, l.basis]), [['ship-40', 450, 8.98, 'counted'], ['ship-41', 1500, 9.5, 'counted']]);
    assert.equal(f.onHand, 1950);
    assert.equal(f.value, 450 * 8.98 + 1500 * 9.5);
    // #41's "Arrived" milestone is after the count date yet it must NOT be received again.
    assert.equal(onHandFor(items[0], w, '2026-10-31').onHand, 1950);
    // Selling 600 kg takes all of #40 first, then 150 of #41.
    const sale = { id: 's', date: '2026-10-10', bundlesKg: 600, looseKg: 0, ecoTiesKg: 0, xkg: { b10: 600 } };
    const f2 = fifoFor(items[0], { ...w, sales: [sale] }, '2026-10-31');
    assert.equal(f2.lots[0].remaining, 0);
    assert.equal(f2.lots[1].remaining, 1350);
    assert.equal(f2.value, 1350 * 9.5);
});

test('committing a sub-counted line sums the lots, snapshots each $/kg and values at the weighted average', () => {
    const ship41 = { ...shipArrived, unitCost: 9.5, costBasis: 'landed' };
    const draft = { id: 'd', label: 'Opening', date: '2026-11-01', status: 'draft', lines: [
        { itemId: 'prime-tie-bundled', counted: true, countedQty: null, lots: [
            { shipmentId: 'ship-41', kg: 1500, unitCost: null }, { shipmentId: null, label: 'Shipment #40', kg: 500, unitCost: 8.98 },
        ] },
    ] };
    const c = commitCount(draft, world({ shipments: [ship41, shipInTransit], sales: [] }));
    const line = c.lines[0];
    assert.equal(line.countedQty, 2000);
    assert.equal(line.lots[0].unitCost, 9.5, 'snapshotted from the shipment');
    assert.equal(line.lots[0].label, 'Shipment #41');
    assert.equal(line.unitValue, Math.round(((1500 * 9.5 + 500 * 8.98) / 2000) * 10000) / 10000);
});

// ── One anchor for every stock view (§ addendum) ─────────────────────────
import { stockAnchor } from '../functions/api/stock/_engine.js';

test('stockAnchor hands the forecast the committed count, on hand now, and the shipments already inside the count', () => {
    assert.equal(stockAnchor(world({ counts: [] }), '2026-10-31'), null, 'no committed count → no anchor (manual fallback)');
    const ship41 = { ...shipArrived, unitCost: 9.5, costBasis: 'landed' };
    const count = { id: 'cnt_sub', label: 'Opening', date: '2026-10-01', status: 'committed', committedAt: '2026-10-01T05:00:00Z', lines: [
        { itemId: 'prime-tie-bundled', counted: true, countedQty: 1500, lots: [{ shipmentId: 'ship-41', label: 'Shipment #41', kg: 1500, unitCost: null }] },
    ] };
    const sale = { id: 's', date: '2026-10-10', bundlesKg: 100, looseKg: 0, ecoTiesKg: 0, xkg: { b10: 100 } };
    const a = stockAnchor(world({ counts: [count], shipments: [ship41, shipInTransit], sales: [sale] }), '2026-10-31');
    assert.equal(a.source, 'count');
    assert.equal(a.kg, 1500);
    assert.equal(a.date, '2026-10-01');
    assert.deepEqual(a.countedShipmentIds, ['ship-41']);
    assert.equal(a.receivedSince, 0, '#41 "arrived" on 10 Oct but was already in the 1 Oct count');
    assert.equal(a.soldSince, 100);
    assert.equal(a.onHandNow, 1400);
    assert.equal(a.avgCost, 9.5);
    assert.equal(a.value, 1400 * 9.5);
});

// ── Consumables forecast on the shared seasonal curve ────────────────────
import { consumablesForecast, salesMix } from '../functions/api/stock/_engine.js';

test('product mix comes from the type×size sales split; falls back to 10 kg bundled', () => {
    const m = salesMix([saleLoose5, saleEco2], '2026-09-30', '2026-10-31');
    assert.equal(Math.round(m.share['PT-l-10'] * 1000) / 1000, Math.round((50 / 70) * 1000) / 1000);
    assert.equal(Math.round(m.share['ET-b-10'] * 1000) / 1000, Math.round((20 / 70) * 1000) / 1000);
    assert.equal(m.orders, 2);
    assert.equal(m.source, 'sales-history');
    assert.deepEqual(salesMix([], null, null).share, { 'PT-b-10': 1 });
});

test('a consumable runs out when the forecast burns through on hand; order-by = run-out less lead + safety', () => {
    // Flat 1,000 kg/month. Mix: 5/7 loose 10 kg, 2/7 eco 10 kg; both use 1 box → 0.1 box per kg → 100 boxes/month.
    // box-10kg on hand at 31 Oct = 400 − 5 − 2 = 393.
    const cf = consumablesForecast(world(), { monthlyAvg: Array(12).fill(1000), today: '2026-10-31', months: 12 });
    const box = cf.items.find(i => i.id === 'box-10kg');
    assert.equal(box.onHand, 393);
    assert.equal(Math.round(box.usagePerKg * 1000) / 1000, 0.1);
    const a = box.scenarios.avg;
    assert.equal(a.months[0].ym, '2026-10');
    assert.equal(a.months[0].usage, Math.round(1000 * (1 / 31) * 0.1 * 100) / 100, 'current month pro-rated from today');
    assert.equal(a.months[1].usage, 100);
    // 393 − 3.23 − 100 − 100 − 100 = 89.8 left entering Feb → runs out ~26 Feb 2027.
    assert.ok(a.runOutDate.startsWith('2027-02'), a.runOutDate);
    assert.equal(a.reorderBy, addDays(a.runOutDate, -(14 + 7)), 'lead 14 + safety 7');
    assert.equal(a.orderNow, false);
    // Great (+20%) runs out earlier than Average.
    assert.ok(box.scenarios.great.runOutDate < a.runOutDate);
    assert.equal(box.scenarios.great.months[1].usage, 120);
    // Something with no count is unknown throughout.
    const lbl = cf.items.find(i => i.id === 'label-courier');
    assert.equal(lbl.onHand, null);
    assert.equal(lbl.scenarios.avg.runOutDate, null);
    assert.ok(lbl.scenarios.avg.months.every(m => m.closing === null));
});

test('order-now fires when the buffer has already passed', () => {
    const w = world({ items: items.map(i => i.id === 'box-10kg' ? { ...i, profile: { leadTimeDays: 120 } } : i) });
    const cf = consumablesForecast(w, { monthlyAvg: Array(12).fill(1000), today: '2026-10-31' });
    const box = cf.items.find(i => i.id === 'box-10kg');
    assert.equal(box.leadTimeDays, 120);
    assert.equal(box.scenarios.avg.orderNow, true);
    assert.ok(box.scenarios.avg.reorderBy <= '2026-10-31');
});

// ── Pieces vs units, courier rows, receipts ──────────────────────────────
test('matrix cells are pieces; Quantity per unit converts to stock units (2 staples from a 1,000 box = 0.002 boxes)', () => {
    const its = items.map(i => i.id === 'staple' ? { ...i, unitLabel: 'box', profile: { ...i.profile, packSize: 1000 } } : i);
    const b = { versions: [{ effectiveFrom: '2026-10-01', recipes: { 'PT-l-10': [{ consumableId: 'staple', qty: 2 }] } }] };
    // 5 × PT-l-10 → 10 staples → 0.01 boxes
    const c = consumption({ rows: [saleLoose5], items: its, bom: b, settings: { ...settings, perDespatch: [] }, from: null, to: '2026-10-31' }).byItem;
    assert.equal(c['staple'], 0.01);
    // Without a pack size a piece is a unit.
    const c2 = consumption({ rows: [saleLoose5], items, bom: b, settings: { ...settings, perDespatch: [] }, from: null, to: '2026-10-31' }).byItem;
    assert.equal(c2['staple'], 10);
});

test('courier label stock depletes by the labels invoiced on each order — opening count less labels sold', () => {
    // A book of labels is an ordinary consumable flagged courierLabel; no matrix cell.
    const its = [...items, { id: 'label-book', name: 'Aramex labels', class: 'consumable', unit: 'each', unitLabel: 'label', courierLabel: true, active: true, sortOrder: 150, profile: { leadTimeDays: 5 }, reorder: { mode: 'auto' } }];
    const st = { ...settings, perDespatch: [] };
    const row = { ...saleLoose5, labels: 4 }; // 4 courier labels invoiced on the order
    const c = consumption({ rows: [row], items: its, bom, settings: st, from: null, to: '2026-10-31' }).byItem;
    assert.equal(c['label-book'], 4, 'an order invoicing 4 labels uses 4');
    assert.equal(consumption({ rows: [saleLoose5], items: its, bom, settings: st, from: null, to: '2026-10-31' }).byItem['label-book'], undefined, 'no labels → nothing');
    // Opening 20 (a book) − 4 = 16 on hand.
    const w = world({ sales: [row], items: its, settings: st, counts: [{ ...opening, lines: [...opening.lines, { itemId: 'label-book', counted: true, countedQty: 20 }] }] });
    assert.equal(onHandFor(its[its.length - 1], w, '2026-10-31').onHand, 16);
    const lg = ledgerFor(its[its.length - 1], w, '2026-10-31');
    assert.deepEqual(lg.entries.map(e => [e.kind, e.qty]), [['count', 20], ['sale', -4]]);
    // Forecast: 1,000 kg/month × (4 labels / 50 kg) = 80 labels/month.
    assert.equal(salesMix([row], null, '2026-10-31').labelsPerKg, 4 / 50);
    const cf = consumablesForecast(w, { monthlyAvg: Array(12).fill(1000), today: '2026-10-31' });
    assert.equal(cf.items.find(i => i.id === 'label-book').scenarios.avg.months[1].usage, 80);
});

test('a label book tied to one courier SKU depletes only by that service; the four books split an order by service', () => {
    const books = ['FR-01', 'FR-02', 'FR-03', 'FR-04'].map((sku, i) => ({ id: 'labels-' + sku.toLowerCase(), name: 'Aramex ' + sku, class: 'consumable', unit: 'each', unitLabel: 'label', courierSku: sku, active: true, sortOrder: 900 + i, profile: { packSize: 1 }, reorder: { mode: 'auto' } }));
    const its = [...items, ...books];
    const st = { ...settings, perDespatch: [] };
    // One order: 3 Inner Island labels + 1 Inter Island label invoiced.
    const row = { ...saleLoose5, labels: 4, svc: { 'FR-02': 3, 'FR-04': 1 } };
    const c = consumption({ rows: [row], items: its, bom, settings: st, from: null, to: '2026-10-31' }).byItem;
    assert.equal(c['labels-fr-02'], 3);
    assert.equal(c['labels-fr-04'], 1);
    assert.equal(c['labels-fr-01'], undefined);
    assert.equal(c['labels-fr-03'], undefined);
    const m = salesMix([row], null, '2026-10-31');
    assert.equal(m.svcPerKg['FR-02'], 3 / 50);
    const w = world({ sales: [row], items: its, settings: st, counts: [{ ...opening, lines: [...opening.lines, ...books.map(b => ({ itemId: b.id, counted: true, countedQty: 20 }))] }] });
    assert.equal(onHandFor(books[1], w, '2026-10-31').onHand, 17);
    assert.equal(onHandFor(books[0], w, '2026-10-31').onHand, 20);
    const cf = consumablesForecast(w, { monthlyAvg: Array(12).fill(1000), today: '2026-10-31' });
    assert.equal(cf.items.find(i => i.id === 'labels-fr-02').scenarios.avg.months[1].usage, 60); // 1,000 kg × 3/50
    assert.equal(cf.items.find(i => i.id === 'labels-fr-01').scenarios.avg.months[1].usage, 0);
});

test('the item ledger lists every in and out and closes at the same figure as on hand', () => {
    const w = world({ movements: { 'box-10kg': [{ id: 'w1', itemId: 'box-10kg', date: '2026-10-12', qty: -10, type: 'wastage', reason: 'Crushed' }, { id: 'r1', itemId: 'box-10kg', date: '2026-10-20', qty: 500, type: 'receipt', reason: 'Delivery' }] } });
    const lg = ledgerFor(items[3], w, '2026-10-31');
    assert.deepEqual(lg.entries.map(e => [e.date, e.kind, e.qty]), [
        ['2026-10-01', 'count', 400], ['2026-10-03', 'sale', -5], ['2026-10-05', 'sale', -2], ['2026-10-12', 'wastage', -10], ['2026-10-20', 'receipt', 500],
    ]);
    assert.equal(lg.closing, 883);
    assert.equal(lg.closing, onHandFor(items[3], w, '2026-10-31').onHand);
    assert.equal(lg.entries[1].ref, 'PKS-0001');
    // Bundled: opening count then a landed shipment, less sales.
    const b = ledgerFor(items[0], world({ sales: [{ id: 'PKS-9', date: '2026-10-15', bundlesKg: 100, looseKg: 0, ecoTiesKg: 0, xkg: { b10: 100 } }] }), '2026-10-31');
    assert.deepEqual(b.entries.map(e => e.kind), ['count', 'receipt', 'sale']);
    assert.equal(b.closing, 5000 + 1000 - 100);
    assert.equal(ledgerFor(items[0], world({ counts: [] }), '2026-10-31').baseline, null);
});
import { ledgerFor } from '../functions/api/stock/_engine.js';

test('a consumables delivery is a positive receipt movement in units', () => {
    const w = world({ movements: { 'box-10kg': [{ id: 'r1', itemId: 'box-10kg', date: '2026-10-20', qty: 500, type: 'receipt' }] } });
    assert.equal(onHandFor(items[3], w, '2026-10-31').onHand, 400 - 5 - 2 + 500);
});

// ── 12-month projection on the shared curve ──────────────────────────────
import { projectionFor } from '../functions/api/stock/_engine.js';

test('a product projects month-end on hand from its share of the seasonal kg, with shipments landing in their ETA month', () => {
    // Mix: only bundled 10 kg sold → bundled share 1.0. Flat 1,000 kg/month.
    const sale = { id: 's', date: '2026-10-20', bundlesKg: 100, looseKg: 0, ecoTiesKg: 0, xkg: { b10: 100 } };
    const w = world({ sales: [sale] });
    const pj = projectionFor(items[0], w, { monthlyAvg: Array(12).fill(1000), today: '2026-10-31', months: 12 });
    assert.equal(pj.share, 1);
    const a = pj.scenarios.avg;
    assert.equal(a[0].ym, '2026-10');
    assert.equal(a[0].usage, Math.round(1000 * (1 / 31) * 100) / 100);
    const onHand = onHandFor(items[0], w, '2026-10-31').onHand; // 5000 + 1000 − 100
    assert.equal(a[0].closing, Math.round((onHand - a[0].usage) * 100) / 100);
    // ship-42 (1,500 kg) lands in November → November closing rises by it.
    assert.equal(a[1].incoming, 1500);
    assert.equal(a[1].closing, Math.round((a[0].closing - 1000 + 1500) * 100) / 100);
    assert.equal(pj.scenarios.great[1].usage, 1200);
    // Consumables reuse the consumables forecast.
    const pc = projectionFor(items[3], w, { monthlyAvg: Array(12).fill(1000), today: '2026-10-31', months: 3 });
    assert.equal(pc.scenarios.avg.length, 3);
    assert.equal(pc.scenarios.avg[1].usage, 100, '1,000 kg × 0.1 box per kg');
});

// ── Sales-history writer: catalogue-typed lines only ─────────────────────
import { rowFromOrder } from '../functions/api/sales-history/_writer.js';

test('a catalogue SKU with no product type (Hessian) is never filed as a product from its kg', () => {
    const itemsMap = new Map([
        ['HSN-01', { id: 'HSN-01', name: 'Hessian (KG)', kgPerUnit: 1, size: 'oneKg' }],           // no type
        ['PT-L-1B', { id: 'PT-l-1b', name: 'Prime Ties - Loose - 1kg Bag', kgPerUnit: 1, type: 'loose', size: 'oneKg' }],
        ['FR-07', { id: 'FR-07', name: 'Freight - Custom' }],
    ]);
    const hessian = { id: 'PKS-1044', createdAt: '2026-09-04T02:00:00Z', customer: { name: 'Ceracell' }, shipTo: {}, lines: [
        { sku: 'HSN-01', description: 'Hessian (KG)', quantity: 242, unitPrice: 3, kgPerUnit: 1 },
        { sku: 'FR-07', description: 'Freight - Custom', quantity: 1, unitPrice: 150 },
    ] };
    assert.equal(rowFromOrder(hessian, itemsMap), null, 'no countable product kg → no sales row, nothing for the stock engine to burn');
    // A real Loose 1kg line still classifies.
    const loose = { ...hessian, id: 'PKS-1045', lines: [{ sku: 'PT-l-1b', description: 'Prime Ties - Loose - 1kg Bag', quantity: 10, unitPrice: 12.9, kgPerUnit: 1 }] };
    const r = rowFromOrder(loose, itemsMap);
    assert.equal(r.looseKg, 10);
    assert.equal(r.xkg.l1, 10);
    assert.equal(r.date, '2026-09-04');
});

test('a void order is not a sale: no sales row, so it uses no stock; back to another status it counts again', () => {
    const itemsMap = new Map([['PT-B-10', { id: 'PT-b-10', name: 'Prime Ties - Bundled - 10kg Box', kgPerUnit: 10, type: 'bundles', size: 'tenKg' }]]);
    const order = { id: 'PKS-2001', createdAt: '2026-11-20T02:00:00Z', status: 'sent_to_xero', customer: { name: 'Farmlands' }, shipTo: {},
        lines: [{ sku: 'PT-b-10', description: 'Prime Ties - Bundled - 10kg Box', quantity: 3, unitPrice: 120, kgPerUnit: 10 }] };
    assert.equal(rowFromOrder(order, itemsMap).bundlesKg, 30);
    assert.equal(rowFromOrder({ ...order, status: 'void' }, itemsMap), null);
    assert.equal(rowFromOrder({ ...order, status: 'backorder' }, itemsMap).bundlesKg, 30);
});

// ── COGS ─────────────────────────────────────────────────────────────────
import { cogsFor } from '../functions/api/stock/_engine.js';

test('Bundled COGS is what the sales took from the FIFO lots at each lot\'s $/kg', () => {
    // Opening 5,000 @ 12.50 (item unitValue, no priced shipment before 1 Oct); ship-41 lands 10 Oct: 1,000 @ 4.50.
    const s1 = { id: 'PKS-1', date: '2026-10-05', bundlesKg: 4000, looseKg: 0, ecoTiesKg: 0, xkg: { b10: 4000 } };
    const s2 = { id: 'PKS-2', date: '2026-11-03', bundlesKg: 1200, looseKg: 0, ecoTiesKg: 0, xkg: { b10: 1200 } }; // 1,000 @ 12.5 + 200 @ 4.5
    const w = world({ sales: [s1, s2], movements: { 'prime-tie-bundled': [{ id: 'w', itemId: 'prime-tie-bundled', date: '2026-11-10', qty: -50, type: 'wastage' }] } });
    const all = cogsFor(items[0], w, { from: '2026-10-01', to: '2026-11-30' });
    assert.equal(all.basis, 'fifo');
    assert.equal(all.kg, 5200);
    assert.equal(all.cost, 4000 * 12.5 + 1000 * 12.5 + 200 * 4.5);
    assert.deepEqual(all.byMonth.map(m => [m.ym, m.kg, m.cost]), [['2026-10', 4000, 50000], ['2026-11', 1200, 13400]]);
    assert.equal(all.byMonth[1].avgCost, Math.round((13400 / 1200) * 100) / 100);
    assert.equal(all.wastageKg, 50);
    assert.equal(all.wastageCost, 50 * 4.5, 'wastage costed from the lot it came out of, reported separately');
    // Only November.
    const nov = cogsFor(items[0], w, { from: '2026-10-31', to: '2026-11-30' });
    assert.equal(nov.kg, 1200);
    assert.equal(nov.cost, 13400);
    // Levels carry this month / since count / by month; ledger sale lines carry cost.
    const lv = computeLevels(w, '2026-11-30');
    const b = lv.items.find(i => i.id === SHIPMENT_PRODUCT_ID);
    assert.equal(b.cogs.thisMonth.cost, 13400);
    assert.equal(b.cogs.sinceBaseline.cost, 63400);
    assert.equal(b.cogs.byMonth.length, 2);
    const lg = ledgerFor(items[0], w, '2026-11-30');
    assert.equal(lg.entries.find(e => e.ref === 'PKS-2').cost, 13400);
    assert.equal(lg.entries.find(e => e.ref === 'PKS-1').cost, 50000);
});

test('Loose / eco Ties COGS is kg sold × the item\'s own cost per kg', () => {
    const w = world({ sales: [saleLoose5] }); // 50 kg loose @ unitValue 11
    const c = cogsFor(items[1], w, { from: '2026-10-01', to: '2026-10-31' });
    assert.equal(c.basis, 'unit-cost');
    assert.equal(c.kg, 50);
    assert.equal(c.cost, 550);
    assert.equal(c.avgCost, 11);
    assert.equal(ledgerFor(items[1], w, '2026-10-31').entries.find(e => e.kind === 'sale').cost, 550);
    // A consumable never carries a cost on its sale lines.
    assert.equal(ledgerFor(items[3], w, '2026-10-31').entries.find(e => e.kind === 'sale').cost, undefined);
});

test('a count is the opening stock at 12:00am on its date — that day\'s sales, movements and landed shipments come off it', () => {
    // Count 2,000 on 1 Sep; 300 kg sold on 1 Sep, 590 kg on 5 Sep → 1,110 on hand.
    const st = { ...settings, stockEpoch: '2026-08-01' };
    const cnt = { id: 'c', label: 'Opening', date: '2026-09-01', status: 'committed', committedAt: '2026-09-01T00:00:00Z', lines: [{ itemId: 'prime-tie-bundled', counted: true, countedQty: 2000 }, { itemId: 'box-10kg', counted: true, countedQty: 100 }] };
    const sales = [
        { id: 'PKS-A', date: '2026-09-01', bundlesKg: 300, looseKg: 0, ecoTiesKg: 0, xkg: { b10: 300 } },
        { id: 'PKS-B', date: '2026-09-05', bundlesKg: 590, looseKg: 0, ecoTiesKg: 0, xkg: { b10: 590 } },
        { id: 'PKS-Z', date: '2026-08-31', bundlesKg: 999, looseKg: 0, ecoTiesKg: 0, xkg: { b10: 999 } }, // before the count — inside it
    ];
    const mov = { 'box-10kg': [{ id: 'm', itemId: 'box-10kg', date: '2026-09-01', qty: -10, type: 'wastage' }] };
    const w = world({ settings: st, counts: [cnt], sales, shipments: [], movements: mov });
    assert.equal(onHandFor(items[0], w, '2026-09-12').onHand, 1110);
    assert.equal(onHandFor(items[3], w, '2026-09-12').onHand, 100 - 30 - 59 - 10, 'wastage on the count date counts too');
    const a = stockAnchor(w, '2026-09-12');
    assert.equal(a.soldSince, 890);
    assert.equal(a.onHandNow, 1110);
    const lg = ledgerFor(items[0], w, '2026-09-12');
    assert.deepEqual(lg.entries.map(e => [e.date, e.kind, e.qty]), [['2026-09-01', 'count', 2000], ['2026-09-01', 'sale', -300], ['2026-09-05', 'sale', -590]]);
    assert.equal(lg.closing, 1110);
    // Expected for a new count dated 5 Sep = stock at 12:00am on 5 Sep = 1,700.
    assert.equal(expectedForCount({ date: '2026-09-05', lines: [{ itemId: 'prime-tie-bundled' }] }, w)['prime-tie-bundled'], 1700);
    // FIFO lots see the same thing.
    assert.equal(fifoFor(items[0], w, '2026-09-12').onHand, 1110);
});

test('renaming an item changes nothing about its stock', () => {
    const renamed = items.map(i => i.id === 'box-10kg' ? { ...i, name: 'Carton (10 kilo)' } : i);
    const a = computeLevels(world(), '2026-10-31').items.find(i => i.id === 'box-10kg');
    const b = computeLevels(world({ items: renamed }), '2026-10-31').items.find(i => i.id === 'box-10kg');
    assert.equal(a.onHand, b.onHand);
    assert.equal(a.status, b.status);
});

// ── Forecast actuals come from Sales History, Bundled only ───────────────
import { actualsByMonth } from '../functions/api/stock/_engine.js';

test('monthly actuals for the forecast count Bundled kg only, by NZ month', () => {
    const rows = [
        { id: 'a', date: '2026-09-02', bundlesKg: 800, looseKg: 300, ecoTiesKg: 0 },
        { id: 'b', date: '2026-09-20', bundlesKg: 90, looseKg: 0, ecoTiesKg: 100 },
        { id: 'c', date: '2026-10-01', bundlesKg: 10, looseKg: 0, ecoTiesKg: 0 },
        { id: 'd', date: '2026-10-05', bundlesKg: 0, looseKg: 50, ecoTiesKg: 0 }, // loose only → no Bundled actual
    ];
    assert.deepEqual(actualsByMonth(rows), { '2026-09': 890, '2026-10': 10 });
    assert.deepEqual(actualsByMonth(rows, 'loose'), { '2026-09': 300, '2026-10': 50 });
});

// ── Monthly audit (auditFor) ─────────────────────────────────────────────
import { auditFor } from '../functions/api/stock/_engine.js';

test('the monthly audit runs across counts: each count resets the balance and shows what it differed from the books by', () => {
    // Prime Tie Bundled as it happened: a 2,000 kg count on 1 Sep, 2,230 kg sold in
    // September, a back-dated −2,000 "Set on hand" on 30 Sep, then a 2,000 kg count on 1 Oct.
    const st = { ...settings, stockEpoch: '2026-09-01' };
    const sale = (id, date, kg) => ({ id, date, bundlesKg: kg, looseKg: 0, ecoTiesKg: 0, xkg: { b10: kg } });
    const cnt = (id, date, qty, label) => ({ id, label, date, status: 'committed', committedAt: date + 'T01:00:00Z', lines: [{ itemId: 'prime-tie-bundled', counted: true, countedQty: qty }] });
    const w = world({
        settings: st, shipments: [],
        counts: [cnt('c-sep', '2026-09-01', 2000, 'Testing Stock'), cnt('c-oct', '2026-10-01', 2000, 'Opening Stock')],
        sales: [sale('PKS-0115', '2026-09-01', 100), sale('PKS-1045', '2026-09-10', 500), sale('PKS-0136', '2026-09-23', 1630)],
        movements: { 'prime-tie-bundled': [{ id: 'mov-1', itemId: 'prime-tie-bundled', date: '2026-09-30', qty: -2000, type: 'adjustment', reason: 'Set on hand', createdAt: '2026-11-27T23:37:59Z', createdBy: 'andrew@primetie.co.nz' }] },
    });
    const a = auditFor(items[0], w, { to: '2026-11-28' });
    assert.equal(a.from, '2026-09-01');
    assert.deepEqual(a.months.map(m => [m.ym, m.opening, m.in, m.out, m.adjust, m.countVariance, m.closing]), [
        ['2026-09', null, 0, 2230, -2000, 0, -2230],
        ['2026-10', -2230, 0, 0, 0, 4230, 2000],
        ['2026-11', 2000, 0, 0, 0, 0, 2000],
    ]);
    assert.equal(a.months[0].unknownVariance, true, 'the first count has no books figure before it');
    const oct = a.months[1].entries[0];
    assert.deepEqual([oct.kind, oct.label, oct.counted, oct.books, oct.variance], ['count', 'Opening Stock', 2000, -2230, 4230]);
    const adj = a.months[0].entries.find(e => e.kind === 'adjustment');
    assert.deepEqual([adj.date, adj.qty, adj.postedAt, adj.by], ['2026-09-30', -2000, '2026-11-27T23:37:59Z', 'andrew@primetie.co.nz']);
    // The count on 1 Sep comes before that day's order (opening stock at 12:00am).
    assert.deepEqual(a.months[0].entries.slice(0, 2).map(e => [e.kind, e.balance]), [['count', 2000], ['sale', 1900]]);
    // Closes where on hand is, and every month adds up.
    assert.equal(a.closing, onHandFor(items[0], w, '2026-11-28').onHand);
    for (const m of a.months.filter(x => x.opening != null)) assert.equal(Math.round((m.opening + m.in - m.out + m.adjust + m.countVariance) * 100) / 100, m.closing, m.ym);
    // Reversed, the adjustment and its correction both drop out of the audit.
    const w2 = { ...w, movements: { 'prime-tie-bundled': [...w.movements['prime-tie-bundled'], { id: 'mov-2', itemId: 'prime-tie-bundled', date: '2026-09-30', qty: 2000, type: 'correction', correctsId: 'mov-1', reason: 'Reverses mov-1' }] } };
    const a2 = auditFor(items[0], w2, { to: '2026-11-28' });
    assert.equal(a2.months[0].entries.some(e => e.ref === 'mov-1' || e.ref === 'mov-2'), false);
    assert.equal(a2.months[0].entries.length, 4, 'the count and three orders');
    assert.deepEqual([a2.months[0].adjust, a2.months[0].closing, a2.months[1].countVariance], [0, -230, 2230]);
    assert.equal(a2.closing, onHandFor(items[0], w2, '2026-11-28').onHand);
    // A correction whose original isn't on file stays in as an ordinary movement.
    const w3 = { ...w, movements: { 'prime-tie-bundled': [{ id: 'mov-9', itemId: 'prime-tie-bundled', date: '2026-10-15', qty: 50, type: 'correction', correctsId: 'gone', reason: 'x' }] } };
    assert.equal(auditFor(items[0], w3, { to: '2026-11-28' }).months[1].adjust, 50);
});

test('the audit adds a landed shipment once — not when the count in force already holds it', () => {
    const a = auditFor(items[0], world(), { to: '2026-10-31' });   // opening count 1 Oct 5,000; ship-41 lands 10 Oct
    assert.deepEqual(a.months.map(m => [m.ym, m.in, m.closing]), [['2026-10', 1000, 6000]]);
    assert.equal(a.closing, onHandFor(items[0], world(), '2026-10-31').onHand);
    const held = { ...opening, lines: opening.lines.map(l => l.itemId === 'prime-tie-bundled' ? { ...l, lots: [{ shipmentId: 'ship-41', qty: 1000 }] } : l) };
    const b = auditFor(items[0], world({ counts: [held] }), { to: '2026-10-31' });
    assert.equal(b.months[0].entries.some(e => e.kind === 'shipment'), false);
    assert.equal(b.closing, onHandFor(items[0], world({ counts: [held] }), '2026-10-31').onHand);
});

// ── Day-by-day projection (Dashboard timeline) ───────────────────────────
import { dailyProjection } from '../functions/api/stock/_engine.js';

test('the daily projection takes a day of the month\'s seasonal kg off each day and lands a pending shipment on its ETA day', () => {
    // Bundled share 1.0, flat 1,000 kg/month → 1,000 ÷ 30 a day in November.
    const sale = { id: 's', date: '2026-10-20', bundlesKg: 100, looseKg: 0, ecoTiesKg: 0, xkg: { b10: 100 } };
    const w = world({ sales: [sale] });
    const dp = dailyProjection(items[0], w, { monthlyAvg: Array(12).fill(1000), today: '2026-11-10', days: 14, scenario: 'avg' });
    assert.equal(dp.points.length, 15);
    assert.deepEqual(dp.points[0], { date: '2026-11-10', onHand: onHandFor(items[0], w, '2026-11-10').onHand, incoming: 0 });
    const day = 1000 / 30;
    assert.equal(dp.points[1].onHand, Math.round((dp.points[0].onHand - day) * 100) / 100);
    // ship-42 (in transit, 1,500 kg) is due 20 Nov.
    const landing = dp.points.find(p => p.date === '2026-11-20');
    assert.equal(landing.incoming, 1500);
    const before = dp.points.find(p => p.date === '2026-11-19');
    assert.equal(landing.onHand, Math.round((before.onHand - day + 1500) * 100) / 100);
    // Great runs 20% hotter; no baseline → null.
    const great = dailyProjection(items[0], w, { monthlyAvg: Array(12).fill(1000), today: '2026-11-10', days: 1 });
    assert.equal(great.scenario, 'great');
    assert.equal(great.points[1].onHand, Math.round((great.points[0].onHand - 1200 / 30) * 100) / 100);
    assert.equal(dailyProjection(items[0], world({ counts: [] }), { today: '2026-11-10' }), null);
});

// ── Month figures set by hand (Imports → Monthly Forecast) ───────────────
import { monthForecastKg } from '../functions/api/stock/_engine.js';

test('a month set by hand replaces the seasonal figure as-is in every scenario; other months keep average × scenario', () => {
    const avg = Array(12).fill(1000);
    assert.equal(monthForecastKg('2026-12', avg, { '2026-12': 4000 }, 1.2), 4000);
    assert.equal(monthForecastKg('2027-01', avg, { '2026-12': 4000 }, 1.2), 1200);
    assert.equal(monthForecastKg('2027-01', avg, null, 1), 1000);
    assert.equal(monthForecastKg('2026-12', avg, { '2026-12': 0 }, 1.1), 0, 'zero is a real figure, not a gap');

    // It flows through the projections: November 2026 set to 3,000 kg.
    const sale = { id: 's', date: '2026-10-20', bundlesKg: 100, looseKg: 0, ecoTiesKg: 0, xkg: { b10: 100 } };
    const w = world({ sales: [sale] });
    const opts = { monthlyAvg: avg, today: '2026-10-31', months: 3 };
    const plain = projectionFor(items[0], w, opts), set = projectionFor(items[0], w, { ...opts, monthOverrides: { '2026-11': 3000 } });
    assert.equal(plain.scenarios.great[1].usage, 1200);
    assert.equal(set.scenarios.great[1].usage, 3000);
    assert.equal(set.scenarios.avg[2].usage, plain.scenarios.avg[2].usage, 'December is untouched');
    const d = dailyProjection(items[0], w, { monthlyAvg: avg, monthOverrides: { '2026-11': 3000 }, today: '2026-10-31', days: 2, scenario: 'avg' });
    assert.equal(d.points[1].onHand, Math.round((d.points[0].onHand - 3000 / 30) * 100) / 100);
    const cf = consumablesForecast(w, { monthlyAvg: avg, monthOverrides: { '2026-11': 3000 }, today: '2026-10-31', months: 2 });
    assert.equal(cf.items.find(i => i.id === 'box-10kg').scenarios.good.months[1].kg, 3000);
});

test('a reversed movement and its correction drop out of the trajectory events', async () => {
    const { liveMovements } = await import('../functions/api/stock/_engine.js');
    const moves = [
        { id: 'a', type: 'adjustment', qty: -2000, date: '2026-09-30' },
        { id: 'b', type: 'correction', qty: 2000, date: '2026-09-30', correctsId: 'a' },
        { id: 'c', type: 'adjustment', qty: 230, date: '2026-10-01' },
    ];
    assert.deepEqual(liveMovements(moves).map(m => m.id), ['c']);
    assert.deepEqual(liveMovements([]), []);
});
