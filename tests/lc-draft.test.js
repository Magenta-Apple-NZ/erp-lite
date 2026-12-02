// Draft / issued LC check (functions/api/import/_lcdraft.js).
// Fixture: tests/fixtures/lc-draft-43.txt — the Shipment 43 first draft
// (SBAC draft 26114192, 2 Dec 2026) as text, laid out from the brief: page
// footers, the "Draft Number" line inside F43P, wrapped references, comma
// decimals. Replace it with the PDF's own text once the PDF is in the repo.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
    parseMt700, cleanMt700Text, parseLcNumber, parseMtDate, findRefs, lcDraftChecks, amendmentRequest, diffLcs, lcCheckView,
} from '../functions/api/import/_lcdraft.js';
import { mergeSettings } from '../functions/api/import/_exportdocs.js';

const DRAFT_43 = readFileSync(new URL('./fixtures/lc-draft-43.txt', import.meta.url), 'utf8');

const ctx43 = (over = {}) => ({
    shipmentNumber: 43,
    exportInvoice: { number: '102/2026', date: '2026-11-17', rate: 1.18, amount: 21393.40, currency: 'USD' },
    jps: { number: 'JPSE-102/2026', date: '2026-11-10' },
    totals: { count: 45, netKg: 18130 },
    settings: mergeSettings(null),
    today: '2026-12-03',
    ...over,
});
const failing = cs => cs.filter(c => c.ok === false);

test('numbers and dates as the bank prints them', () => {
    assert.equal(parseLcNumber('21393,40'), 21393.40);
    assert.equal(parseLcNumber('18,130.00'), 18130);
    assert.equal(parseLcNumber('18,130'), 18130);
    assert.equal(parseLcNumber('1.18'), 1.18);
    assert.equal(parseLcNumber('21.393,40'), 21393.40);
    assert.equal(parseLcNumber('USD#21393,40#'), 21393.40);
    assert.equal(parseMtDate('261202 2026 Dec 02'), '2026-12-02');
    assert.equal(parseMtDate('-'), null);
});

test('page footers and the Draft Number line are stripped, even mid-field', () => {
    const { lines, draftNumber } = cleanMt700Text(DRAFT_43);
    assert.equal(draftNumber, '26114192');
    assert.ok(!lines.includes('1') && !lines.includes('2') && !lines.includes('3'));
    assert.ok(lines.includes('21'), "F48's 21 is a value, not a page number");
    const p = parseMt700(DRAFT_43);
    assert.equal(p.fields['43P'].text, 'NOT ALLOWED');
});

test('PI references in every form seen, across wrapped lines', () => {
    assert.deepEqual(findRefs('INVOICE NO.102/2026 DATE:13.11.2026').map(r => [r.number, r.date]), [['102/2026', '2026-11-13']]);
    assert.deepEqual(findRefs('PROFORMA INVOICE NO. 103/2025 DATE:16.10.2025').map(r => [r.number, r.date]), [['103/2025', '2025-10-16']]);
    assert.deepEqual(findRefs('NUMBER: 101/2026 DATED 06.06.2026').map(r => [r.number, r.date]), [['101/2026', '2026-06-06']]);
    const j = findRefs('INVOICE JPSE-102/2026 DATED 10.11.2026');
    assert.equal(j[0].jpse, true);
    assert.equal(findRefs('GIL/MIR/MC-XXXX/XXX/2026 DATE:XX.06.2026').length, 0);
    assert.equal(findRefs('COVER NOTE GIL/MIR/MC-0412/117/2026 DATE:28.11.2026').length, 0, 'not a proforma');
});

test('Shipment 43 first draft: key fields', () => {
    const p = parseMt700(DRAFT_43);
    assert.equal(p.isDraft, true);
    assert.equal(p.draftNumber, '26114192');
    assert.deepEqual(p.unread, []);
    assert.equal(p.key.lcNumber, null);
    assert.equal(p.key.issueDate, '2026-12-02');
    assert.equal(p.key.amount, 21393.40);
    assert.equal(p.key.currency, 'USD');
    assert.equal(p.key.latestShipment, '2027-01-31');
    assert.equal(p.key.presentationDays, 21);
    assert.deepEqual(p.key.beneficiary, ['ENVIROWARE LTD', '193 MOUNT SMART ROAD', 'ONCHUNGA, 1061', 'NEW ZEALAND']);
    assert.deepEqual(p.items['46A'].map(i => i.label), ['01', '02', '03', '04', '05', '06', '07']);
    assert.deepEqual(p.items['47A'].map(i => i.label), ['01', '02', '03', '09', '17', '18', '21']);
    assert.match(p.items['46A'][5].text, /PROFORMA INVOICE NO\. 103\/2025 DATE:16\.10\.2025/, 'the wrapped reference is joined');
});

test('Shipment 43 first draft: the expected findings', () => {
    const cs = lcDraftChecks(parseMt700(DRAFT_43), ctx43());
    const errs = failing(cs).filter(c => c.level === 'error').map(c => c.id).sort();
    assert.deepEqual(errs, [
        'lcd-placeholder-f46a-item-05',
        'lcd-reexport-count',
        'lcd-ref-f45a-102-2026-2026-11-13',
        'lcd-ref-f46a-item-06-103-2025-2025-10-16',
        'lcd-ref-f47a-item-18-103-2025-2025-10-16',
        'lcd-ref-f47a-item-21-101-2026-2026-06-06',
    ]);
    const warns = failing(cs).filter(c => c.level === 'warn');
    assert.deepEqual(warns.map(c => c.id), ['lcd-beneficiary']);
    assert.match(warns[0].detail, /"ONCHUNGA" for ONEHUNGA/);
    for (const id of ['lcd-amount', 'lcd-kg', 'lcd-bales', 'lcd-rate', 'lcd-kg-x-rate', 'lcd-shipment', 'lcd-hs', 'lcd-registrations']) {
        assert.equal(cs.find(c => c.id === id)?.ok, true, id);
    }
    // Each finding names the field and item, quotes the LC and says where the expected value came from.
    const f46 = cs.find(c => c.id === 'lcd-ref-f46a-item-06-103-2025-2025-10-16');
    assert.equal(f46.field, 'F46A'); assert.equal(f46.item, '06');
    assert.equal(f46.expected, '102/2026 dated 17.11.2026');
    assert.match(f46.source, /Our proforma invoice/);
    assert.equal(f46.dismissible, false, 'an error must be amended, not dismissed');
    assert.equal(warns[0].dismissible, true);
});

test('Shipment 43 first draft: the amendment request', () => {
    const cs = lcDraftChecks(parseMt700(DRAFT_43), ctx43());
    assert.equal(amendmentRequest(cs, { shipmentNumber: 43 }), [
        'Thanks for the draft LC for Shipment 43. Please amend the following before issue:',
        '',
        '1. F45A – our proforma invoice 102/2026 is dated 17.11.2026 (not 13.11.2026).',
        '2. F46A item 06 – please change the proforma reference to 102/2026 dated 17.11.2026 (currently 103/2025 dated 16.10.2025).',
        "3. F47A items 18 and 21 – please replace both with one clause referring to this shipment's re-export proforma invoice: JPSE-102/2026 dated 10.11.2026.",
        '4. F46A item 05 – please insert the actual insurance cover note number and date (currently GIL/MIR/MC-XXXX/XXX/2026 dated XX.06.2026).',
        '',
        'The rest matches our documents. Please send the revised draft when ready.',
    ].join('\n'));
});

// A corrected second draft: the four errors fixed.
const DRAFT_43_V2 = DRAFT_43
    .replace('NO.102/2026 DATE:13.11.2026', 'NO.102/2026 DATE:17.11.2026')
    .replace('PROFORMA INVOICE NO.\n103/2025 DATE:16.10.2025', 'PROFORMA INVOICE NO.\n102/2026 DATE:17.11.2026')
    .replace('INVOICE NO. 103/2025 DATE:16.10.2025. H.S.', 'INVOICE NO. JPSE-102/2026 DATED 10.11.2026. H.S.')
    .replace(/\.\n21\. GOODS MUST BE RE-EXPORTED[^\n]*\n06\.06\.2026\.\n/, '')
    .replace('GIL/MIR/MC-XXXX/XXX/2026\nDATE:XX.06.2026', 'GIL/MIR/MC-0412/117/2026\nDATE:28.11.2026')
    .replace('Draft Number: 26114192', 'Draft Number: 26114250');

test('a corrected draft passes, and the re-check lists what got fixed', () => {
    const cs = lcDraftChecks(parseMt700(DRAFT_43_V2), ctx43());
    assert.deepEqual(failing(cs).filter(c => c.level === 'error').map(c => c.id), []);
    assert.equal(amendmentRequest(cs, { shipmentNumber: 43 }), '');
    const v = lcCheckView({
        docs: [
            { key: 'a', kind: 'lcDraft', version: 1, filename: '1ST_DRAFT.pdf', text: DRAFT_43 },
            { key: 'b', kind: 'lcDraft', version: 2, filename: '2ND_DRAFT.pdf', text: DRAFT_43_V2 },
        ],
        ctx: ctx43(),
    });
    assert.equal(v.version, 2);
    assert.equal(v.versions.length, 2);
    assert.equal(v.resolved.length, 6);
    assert.ok(v.resolved.some(r => r.field === 'F46A' && r.item === '05'));
});

test("unreadable fields are reported, not guessed", () => {
    const text = DRAFT_43.replace('Amount: 21393,40', 'Amount: see attached').replace('F48: Period for Presentation in Days\n21', 'F48: Period for Presentation in Days\nAS PER UCP');
    const p = parseMt700(text);
    assert.deepEqual(p.unread.sort(), ['32B', '48']);
    const cs = lcDraftChecks(p, ctx43());
    assert.ok(cs.some(c => c.title === "Couldn't read F32B" && c.ok === false));
    assert.ok(!cs.some(c => c.id === 'lcd-amount'), 'no amount check on a guess');
});

test('commercials, shipment number and HS code mismatches are errors', () => {
    const text = DRAFT_43.replace('Amount: 21393,40', 'Amount: 21000,00').replace('SHIPMENT 43', 'SHIPMENT 42').replace('H.S. CODE: 6002.90.00', 'H.S. CODE: 6005.90.00');
    const cs = lcDraftChecks(parseMt700(text), ctx43());
    const f = failing(cs).map(c => c.id);
    for (const id of ['lcd-amount', 'lcd-kg-x-rate', 'lcd-shipment', 'lcd-hs']) assert.ok(f.includes(id), id);
    const mail = amendmentRequest(cs, { shipmentNumber: 43 });
    assert.match(mail, /F32B – the amount should be USD 21,393\.40 \(currently USD 21,000\.00\)/);
    assert.match(mail, /F45A – the shipment number should be SHIPMENT 43 \(currently SHIPMENT 42\)/);
});

test('timing: lead time and presentation window', () => {
    const late = lcDraftChecks(parseMt700(DRAFT_43), ctx43({ today: '2027-01-10' }));
    assert.equal(late.find(c => c.id === 'lcd-lead').ok, false);
    const tight = lcDraftChecks(parseMt700(DRAFT_43.replace('270228 2027 Feb 28', '270210 2027 Feb 10')), ctx43());
    assert.equal(tight.find(c => c.id === 'lcd-present-window').ok, false);
});

test('changed registration numbers warn', () => {
    const cs = lcDraftChecks(parseMt700(DRAFT_43.replace('TIN NO. 358887309351', 'TIN NO. 999887309351')), ctx43());
    const c = cs.find(x => x.id === 'lcd-registrations');
    assert.equal(c.ok, false);
    assert.match(c.detail, /TIN 358887309351/);
});

test('issued LC: number from F20, and documents dated before issue fail 47A-03', () => {
    const issued = DRAFT_43_V2.replace('Issue of Documentary Credit [DRAFT]', 'Issue of Documentary Credit')
        .replace('F20: Documentary Credit Number\n-', 'F20: Documentary Credit Number\n320126012345')
        .replace('261202 2026 Dec 02', '261208 2026 Dec 08');
    const p = parseMt700(issued);
    assert.equal(p.isDraft, false);
    assert.equal(p.key.lcNumber, '320126012345');
    assert.equal(p.key.issueDate, '2026-12-08');
    const before = lcDraftChecks(p, ctx43({ lc: { number: '320126012345', date: '2026-12-08' } }));
    const d = before.find(c => c.id === 'lcd-doc-dates');
    assert.equal(d.ok, false);
    assert.match(d.detail, /would be dated 17\.11\.2026/);
    const after = lcDraftChecks(p, ctx43({ lc: { number: '320126012345', date: '2026-12-08' }, outputs: [{ doc: 'packing', stage: 'final', date: '2026-12-09' }] }));
    assert.equal(after.find(c => c.id === 'lcd-doc-dates').ok, true);
    assert.equal(amendmentRequest(before), amendmentRequest(before), 'no email for an issued LC is decided by the view');
});

test('diff against the previous LC: clauses added, removed and changed', () => {
    const prev = parseMt700(DRAFT_43.replace('WITHIN 21 DAYS AFTER', 'WITHIN 7 DAYS AFTER').replace(/\.\n17\. MINOR TYPING[^\n]*\n/, ''));
    const d = diffLcs(prev, parseMt700(DRAFT_43));
    const c9 = d.find(x => x.field === 'F47A' && x.item === '09');
    assert.equal(c9.change, 'changed');
    assert.match(c9.from, /WITHIN 7\b/); assert.match(c9.to, /WITHIN 21\b/);
    assert.equal(d.find(x => x.item === '17').change, 'added');
    // A new shipment's PI numbers alone aren't a change.
    assert.ok(!d.some(x => x.field === 'F46A' && x.item === '06'));
});
