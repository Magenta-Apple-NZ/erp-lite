// Ship-to → Catalogue store matching (functions/api/catalog/_storematch.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchStore, stampStore } from '../functions/api/catalog/_storematch.js';

const S = (id, customer, branch, city, address, postcode, extra = {}) =>
    ({ id, customer, branch, city, address, postcode, phone: '', zoneCourier: 'Outer Island', zoneFreight: 'Northland', ...extra });
const STORES = [
    S('store-0012', 'Farmlands', 'Kerikeri', 'Kerikeri', '30 Klinac Lane', '230'),
    S('store-0030', 'Farmlands', 'Waipapa', 'Kerikeri', '30 Klinac Lane', '230'),
    S('store-0044', 'Fruitfed', 'Kerikeri', 'Kerikeri', '2 Pataka Lane', '230', { phone: '(09) 407 4837' }),
    S('store-0003', 'Farmlands', 'Blenheim', 'Blenheim', '15 Westwood Ave', '7201'),
    S('store-0038', 'Fruitfed', 'Blenhiem', 'Blenheim', '20 Westwood Ave', '7201'),
    S('store-0028', 'Farmlands', 'Te Puke', 'Te Puke', '4 Boucher Ave', '3119'),
    S('store-0051', 'Fruitfed', 'Te Puke', 'Te Puke', '7 Jocelyn Street', '3118'),
    S('store-0064', 'PGG Wrightson', 'Martinborouh', 'Martinborouh', '43-45 Jellicoe Street', '5711'),
    S('store-0063', 'PGG Wrightson', 'Fielding', 'Fielding', '18 Manchester Street', '4702'),
    S('store-0062', 'PGG Wrightson', 'Christchurc', 'Christchurch', '411 Blenheim Road', '8041'),
    S('store-0099', 'Fruitfed', 'Gisborne', 'Gisborne', '21 Solander St', '4010', { archived: true }),
];
const id = (shipTo, customer = 'PGG Wrightson') => matchStore({ ...shipTo, customer }, STORES)?.id || null;

test('PGG Wrightson PO branches find their Fruitfed / PGG store', () => {
    assert.equal(id({ branch: 'Fruitfed Horticulture Kerikeri', address: '2 Pataka Lane, Kerikeri, 0245' }), 'store-0044');
    assert.equal(id({ branch: 'Fruitfed Supplies Kerikeri' }), 'store-0044');
    assert.equal(id({ branch: 'Fruitfed Horticulture Te Puke' }), 'store-0051');
    assert.equal(id({ branch: 'Fruitfed Supplies Blenheim' }), 'store-0038');   // store row spelt "Blenhiem"
    assert.equal(id({ branch: 'Fruitfed - Blenhiem' }), 'store-0038');
    assert.equal(id({ branch: 'PGG Wrightson Martinborough' }), 'store-0064');  // "Martinborouh"
    assert.equal(id({ branch: 'PGG Wrightson Feilding' }), 'store-0063');       // "Fielding"
    assert.equal(id({ branch: 'PGG Wrightson Christchurch' }), 'store-0062');
});

test('other customers keep their own store in the same town', () => {
    assert.equal(id({ branch: 'Farmlands Retail - Kerikeri' }, 'Farmlands'), 'store-0012');
    assert.equal(id({ branch: 'Farmlands - Waipapa' }, 'Farmlands'), 'store-0030');
    assert.equal(id({ branch: 'Farmlands Blenheim' }, 'Farmlands'), 'store-0003');
    assert.equal(id({ branch: 'Te Puke', address: '4 Boucher Ave, Te Puke 3119' }, 'Farmlands'), 'store-0028');
});

test('no store, an archived store, or two equal fits → no match', () => {
    assert.equal(id({ branch: 'Fruitfed Supplies Gisborne' }), null);
    assert.equal(id({ branch: 'Kerikeri' }, ''), null);        // Farmlands and Fruitfed both fit
    assert.equal(id({ branch: 'Fruitfed Supplies Hamilton' }), null);
    assert.equal(id({ branch: '' }), null);
});

test('linking keeps the printed branch and address and fills the rest', () => {
    const st = stampStore({ branch: 'Fruitfed Horticulture Kerikeri', address: '2 Pataka Lane, Kerikeri, 0245' }, STORES[2]);
    assert.deepEqual(st, {
        branch: 'Fruitfed Horticulture Kerikeri', address: '2 Pataka Lane, Kerikeri, 0245',
        storeId: 'store-0044', city: 'Kerikeri', postcode: '0245', phone: '(09) 407 4837',
        zoneCourier: 'Outer Island', zoneFreight: 'Northland',
    });
    assert.equal(stampStore({ branch: 'x' }, STORES[2]).address, '2 Pataka Lane, Kerikeri, 0230');
});
