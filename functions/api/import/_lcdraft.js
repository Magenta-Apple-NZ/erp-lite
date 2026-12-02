// Draft and issued LCs (SWIFT MT700) checked against the shipment's export
// documents, before JPS's bank issues the credit.
//
// Pure: no KV, no fetch. The PDF's text is extracted in the browser (pdf.js)
// and parsed here deterministically: no AI reads an LC. A field the parser
// can't read is reported as "Couldn't read F__", never guessed.
//
//   parseMt700(text)            → { isDraft, draftNumber, fields, items, key, unread }
//   lcDraftChecks(parsed, ctx)  → checks (level error / warn / info) with
//                                 field, item, lcText, expected and source
//   amendmentRequest(...)       → the email text asking JPS to amend
//   diffLcs(prev, next)         → F46A / F47A clauses added, removed, changed
//
// Record (shipdocs:<id>).lcDocs = [{ key, kind: 'lcDraft' | 'lcFinal', version,
//   filename, uploadedAt, by, text }] oldest first — every version is kept so a
// re-check shows what got fixed. Tests: tests/lc-draft.test.js.

import { check, cents, fmtKg, fmtMoney, fmtRate, applyDismissals } from './_exportdocs.js';
import { daysBetween, isYmd } from '../_dates.js';

// ── Text clean-up ────────────────────────────────────────────────────────
// Page footers (a lone 1, 2, 3 … in page order), "Page n of m" and the
// "Draft Number: …" line repeated on every page interrupt fields mid-value.
export function cleanMt700Text(text) {
    const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n').map(l => l.replace(/\s+$/, ''));
    let page = 1;
    let draftNumber = null;
    const out = [];
    for (const raw of lines) {
        const l = raw.trim();
        if (!l) continue;
        if (l === String(page)) { page++; continue; }
        if (/^page\s+\d+\s*(of\s+\d+)?$/i.test(l)) continue;
        const dn = l.match(/^draft\s*number\s*:?\s*(\d+)\s*$/i);
        if (dn) { draftNumber = draftNumber || dn[1]; continue; }
        out.push(l);
    }
    return { lines: out, draftNumber };
}

// ── Field parsing ────────────────────────────────────────────────────────
const FIELD_RE = /^(?:F|:)(\d{2}[A-Z]?)\s*:\s*(.*)$/;
// The MT700 field names, so a value printed on the header line can be told
// apart from the name.
const TITLES = {
    '20': 'Documentary Credit Number', '31C': 'Date of Issue', '31D': 'Date and Place of Expiry',
    '32B': 'Currency Code, Amount', '44C': 'Latest Date of Shipment', '45A': 'Description of Goods and/or Services',
    '46A': 'Documents Required', '47A': 'Additional Conditions', '48': 'Period for Presentation in Days',
    '59': 'Beneficiary', '50': 'Applicant',
};

export function parseMt700(text) {
    const { lines, draftNumber: dnLine } = cleanMt700Text(text);
    const fields = {};
    const header = [];
    let cur = null;
    for (const l of lines) {
        const m = l.match(FIELD_RE);
        if (m) {
            const tag = m[1];
            let title = m[2].trim();
            const lines_ = [];
            const known = TITLES[tag];
            // "F20: Documentary Credit Number -" → title + value on one line
            if (known && title.toLowerCase().startsWith(known.toLowerCase()) && title.length > known.length) {
                // A value has no lowercase; "- Name & Address" is more of the name.
                const rest = title.slice(known.length).trim();
                if (rest && !/[a-z]/.test(rest)) lines_.push(rest);
                title = known;
            }
            cur = fields[tag] = { tag, title, lines: lines_ };
            continue;
        }
        if (cur) cur.lines.push(l); else header.push(l);
    }
    for (const f of Object.values(fields)) {
        // Lone "." lines separate F46A / F47A items.
        f.lines = f.lines.filter(l => l !== '.');
        f.text = collapse(f.lines.join(' '));
    }
    const headText = header.join(' ');
    const fnameDraft = /\[\s*DRAFT\s*\]/i.test(headText);
    const f20 = fields['20'] ? fields['20'].text : null;
    const lcNumber = f20 && f20 !== '-' && /[A-Z0-9]{4,}/i.test(f20) ? f20.replace(/\s/g, '') : null;
    const parsed = {
        isDraft: fnameDraft || !lcNumber,
        draftNumber: dnLine || (headText.match(/draft\s*number\s*:?\s*(\d+)/i) || [])[1] || null,
        fields,
        items: { '46A': splitItems(fields['46A']), '47A': splitItems(fields['47A']) },
        unread: [],
    };
    parsed.key = keyFields(parsed, lcNumber);
    return parsed;
}

export const collapse = s => String(s || '').replace(/\s+/g, ' ').trim();

// F46A / F47A: "01) …" or "01. …" items; a wrapped line never starts a new
// item unless its number follows on from the last one.
export function splitItems(field) {
    if (!field) return [];
    const items = [];
    let cur = null;
    for (const l of field.lines) {
        const m = l.match(/^(\d{1,2})\s*[).]\s*(.*)$/);
        const n = m ? Number(m[1]) : null;
        const prev = cur ? cur.n : 0;
        if (m && n > prev && n <= prev + 20 && !/^\d{1,2}\.\d/.test(l)) {
            cur = { n, label: m[1].padStart(2, '0'), lines: [m[2]] };
            items.push(cur);
        } else if (cur) cur.lines.push(l);
        else { cur = { n: 0, label: '', lines: [l] }; items.push(cur); }
    }
    return items.map(i => ({ n: i.n, label: i.label, text: collapse(i.lines.join(' ')) }));
}

// YYMMDD (followed by a readable "2026 Dec 02") → 2026-12-02.
export function parseMtDate(s) {
    const m = String(s || '').match(/\b(\d{2})(\d{2})(\d{2})\b/);
    if (!m) return null;
    const y = 2000 + Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
    if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
    return `${y}-${m[2]}-${m[3]}`;
}

// "21393,40" (F32B), "18,130.00", "18130", "1.18".
export function parseLcNumber(raw) {
    let s = String(raw ?? '').replace(/[\s#]/g, '').replace(/^\D+/, '').replace(/[^\d.,]+$/, '');
    if (!s || !/\d/.test(s)) return null;
    const lastC = s.lastIndexOf(','), lastD = s.lastIndexOf('.');
    if (lastC >= 0 && lastD >= 0) {
        s = lastC > lastD ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
    } else if (lastC >= 0) {
        // One comma followed by exactly three digits is thousands; otherwise decimal.
        s = /^\d{1,3}(,\d{3})+$/.test(s) ? s.replace(/,/g, '') : s.replace(/,(?=[^,]*$)/, '.').replace(/,/g, '');
    } else if ((s.match(/\./g) || []).length > 1) {
        s = s.replace(/\./g, '');
    }
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
}

function keyFields(p, lcNumber) {
    const f = p.fields;
    const unread = p.unread;
    const need = (tag, v) => { if (v == null) unread.push(tag); return v; };
    const t = tag => (f[tag] ? f[tag].text : '');
    const amt = (() => {
        const x = t('32B');
        if (!x) return null;
        const a = x.match(/amount\s*:?\s*([\d.,\s]+\d)/i) || x.match(/[A-Z]{3}\s*([\d.,]+\d)/);
        return a ? parseLcNumber(a[1]) : null;
    })();
    const ccy = (t('32B').match(/currency\s*:?\s*([A-Z]{3})/i) || t('32B').match(/\b(USD|EUR|NZD)\b/) || [])[1] || null;
    const days = (() => { const m = t('48').match(/(\d{1,3})/); return m ? Number(m[1]) : null; })();
    const beneficiary = f['59'] ? f['59'].lines.filter(l => !/^\/\S+$/.test(l)) : null;
    return {
        lcNumber: p.isDraft ? null : lcNumber,
        issueDate: need('31C', parseMtDate(t('31C'))),
        expiryDate: need('31D', parseMtDate(t('31D'))),
        expiryPlace: collapse(t('31D').replace(/\b\d{6}\b(\s+\d{4}\s+[A-Z][a-z]{2}\s+\d{2})?/, '')) || null,
        currency: ccy,
        amount: need('32B', amt),
        latestShipment: need('44C', parseMtDate(t('44C'))),
        presentationDays: need('48', days),
        beneficiary: need('59', beneficiary && beneficiary.length ? beneficiary : null),
    };
}

// ── References and patterns ──────────────────────────────────────────────
// PROFORMA INVOICE NO.102/2026 DATE:13.11.2026 · NO. 103/2025 DATE:16.10.2025
// · NUMBER: 101/2026 DATED 06.06.2026 · JPSE-102/2026 DATED 10.11.2026
const REF_RE = /(JPSE\s*-\s*)?(\d{2,4}\s*\/\s*\d{4})\s*,?\s*(?:DATE|DATED)\s*:?\s*(\d{2})[./-](\d{2})[./-](\d{4})/gi;
export function findRefs(text) {
    const out = [];
    const t = String(text || '');
    for (const m of t.matchAll(REF_RE)) {
        // Part of a longer reference (an insurance cover note GIL/MIR/MC-0412/117/2026)?
        if (!m[1] && /[\w/-]/.test(t.charAt(m.index - 1))) continue;
        out.push({ jpse: !!m[1], number: m[2].replace(/\s/g, ''), date: `${m[5]}-${m[4]}-${m[3]}`, text: m[0] });
    }
    return out;
}
const isReexport = t => /RE\s*-?\s*EXPORT/i.test(t) && /PROFORMA/i.test(t);
const PLACEHOLDER_RE = /(?<![A-Z])X{2,}(?![A-Z])|\bTBA\b|\[\s*\]|\bXX\./gi;
const piNumber = s => (String(s || '').match(/\d{2,4}\/\d{4}/) || [])[0] || null;
const dmyDot = ymd => (isYmd(ymd) ? `${ymd.slice(8, 10)}.${ymd.slice(5, 7)}.${ymd.slice(0, 4)}` : '—');
const digits = v => String(v || '').replace(/\D/g, '');

// The pieces of LC text the checks look at, labelled the way the email cites them.
function places(parsed) {
    const out = [];
    const f45 = parsed.fields['45A'];
    if (f45) out.push({ field: 'F45A', item: null, text: f45.text });
    for (const tag of ['46A', '47A']) for (const it of parsed.items[tag]) out.push({ field: 'F' + tag, item: it.label || null, text: it.text });
    return out;
}
const where = p => p.item ? `${p.field} item ${p.item}` : p.field;
const slugOf = s => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

// ── Checks ───────────────────────────────────────────────────────────────
// ctx: { shipmentNumber, exportInvoice: { number, date, rate, amount, currency },
//        jps: { number, date } | null, totals: { count, netKg }, settings, today,
//        lc: record.lc, outputs: record.outputs }
// Errors (must be amended before issue) aren't dismissible; warnings are.
export function lcDraftChecks(parsed, ctx = {}) {
    const out = [];
    const s = ctx.settings || {};
    const ei = ctx.exportInvoice || {};
    const jps = ctx.jps || null;
    const t = ctx.totals || {};
    const ours = { number: piNumber(ei.number), date: ei.date || null, label: `our proforma invoice ${ei.number || '—'}`, source: 'Our proforma invoice (step 2)' };
    const theirs = jps ? { number: piNumber(jps.number), date: jps.date || null, label: `JPS's re-export proforma invoice JPSE-${piNumber(jps.number) || jps.number}`, source: "JPS's proforma invoice (step 3)" } : null;
    const add = (id, level, title, ok, detail, extra = {}) => {
        const c = check('lcd-' + id, level, title, ok, detail, { dismissible: level !== 'error' || !!extra.dismissible });
        delete extra.dismissible;
        out.push({ ...c, ...extra });
    };
    const unread = tag => add('unread-' + slugOf(tag), 'warn', `Couldn't read F${tag}`, false, `F${tag} wasn't found or couldn't be read — check it on the PDF`, { field: 'F' + tag });
    for (const tag of parsed.unread) unread(tag);
    for (const tag of ['45A', '46A', '47A']) if (!parsed.fields[tag]) unread(tag);
    const ps = places(parsed);

    // 1 · PI references in F45A, F46A, F47A
    const refPlaces = ps.map(p => ({ p, refs: findRefs(p.text) }));
    let refsSeen = 0;
    for (const { p, refs } of refPlaces) {
        for (const r of refs) {
            refsSeen++;
            const reexport = p.field === 'F47A' && isReexport(p.text);
            const matches = [ours, theirs].filter(x => x && x.number === r.number && x.date === r.date);
            const id = `ref-${slugOf(where(p))}-${slugOf(r.number)}-${r.date}`;
            const lcText = r.text;
            if (matches.length) {
                add(id, 'error', `${where(p)} cites ${r.number} dated ${dmyDot(r.date)}`, true, `Matches ${matches[0].label}`, { field: p.field, item: p.item, lcText, expected: `${matches[0].number} dated ${dmyDot(matches[0].date)}`, source: matches[0].source });
                continue;
            }
            const byNumber = [ours, theirs].filter(x => x && x.number === r.number);
            // Which document this clause should cite: JPS's for a re-export clause or a JPSE- number, ours otherwise.
            const want = (r.jpse || reexport) && theirs ? theirs : byNumber.length === 1 ? byNumber[0] : ours;
            if (byNumber.length) {
                add(id, 'error', `${where(p)}: proforma ${r.number} has the wrong date`, false,
                    `LC says ${r.number} dated ${dmyDot(r.date)}; ${want.label} is dated ${dmyDot(want.date)}`,
                    { field: p.field, item: p.item, lcText, expected: `${want.number} dated ${dmyDot(want.date)}`, source: want.source, kind: 'ref-date', reexport, current: `${r.number} dated ${dmyDot(r.date)}` });
            } else {
                add(id, 'error', `${where(p)}: stale proforma reference from an earlier LC`, false,
                    `LC cites ${r.number} dated ${dmyDot(r.date)} — not this shipment's; should be ${want === theirs ? 'JPSE-' : ''}${want.number || '—'} dated ${dmyDot(want.date)} (${want.label})`,
                    { field: p.field, item: p.item, lcText, expected: `${want === theirs ? 'JPSE-' : ''}${want.number || '—'} dated ${dmyDot(want.date)}`, source: want.source, kind: 'ref-stale', reexport, current: `${r.number} dated ${dmyDot(r.date)}` });
            }
        }
    }
    if (parsed.fields['45A'] && !refsSeen) add('refs-none', 'warn', "No proforma reference found", false, "Couldn't read a proforma number and date in F45A, F46A or F47A — check them on the PDF", { field: 'F45A' });

    // 2 · Exactly one re-export clause, citing JPS's proforma
    if (parsed.fields['47A']) {
        const rx = ps.filter(p => p.field === 'F47A' && isReexport(p.text));
        const items = rx.map(p => p.item).join(' and ');
        const jpsRef = theirs ? `JPSE-${theirs.number} dated ${dmyDot(theirs.date)}` : "JPS's re-export proforma";
        if (rx.length > 1) {
            add('reexport-count', 'error', `F47A has ${rx.length} re-export clauses`, false, `Items ${items} each require a re-export proforma; there should be one, citing ${jpsRef}`,
                { field: 'F47A', item: items, lcText: rx.map(p => `${p.item}) ${p.text}`).join(' / '), expected: `One clause citing ${jpsRef}`, source: theirs ? theirs.source : null, kind: 'reexport', items: rx.map(p => p.item) });
        } else if (!rx.length) {
            add('reexport-count', 'error', 'F47A has no re-export clause', false, `Expected one clause citing ${jpsRef}`, { field: 'F47A', lcText: '', expected: `One clause citing ${jpsRef}`, source: theirs ? theirs.source : null, kind: 'reexport', items: [] });
        } else {
            const p = rx[0];
            const ok = !!theirs && findRefs(p.text).some(r => r.number === theirs.number && r.date === theirs.date);
            add('reexport-count', 'error', 'F47A: one re-export clause, citing JPS\'s proforma', ok,
                ok ? `Item ${p.item} cites ${jpsRef}` : theirs ? `Item ${p.item} doesn't cite ${jpsRef}` : "No JPS proforma invoice yet (step 3) to check it against",
                { field: 'F47A', item: p.item, lcText: p.text, expected: `One clause citing ${jpsRef}`, source: theirs ? theirs.source : null, kind: 'reexport', items: [p.item] });
        }
    }

    // 3 · Commercials
    const k = parsed.key;
    const ccy = ei.currency || 'USD';
    if (k.amount != null && ei.amount != null) {
        add('amount', 'error', 'F32B amount matches our proforma', cents(k.amount) === cents(ei.amount),
            `LC ${k.currency || ''} ${fmtMoney(k.amount)}; our proforma ${ccy} ${fmtMoney(ei.amount)}`,
            { field: 'F32B', lcText: parsed.fields['32B']?.text || '', expected: `${ccy} ${fmtMoney(ei.amount)}`, source: 'Our proforma invoice: net kg × rate', kind: 'value', what: 'amount', current: `${k.currency || ''} ${fmtMoney(k.amount)}` });
    }
    const g = parsed.fields['45A']?.text || '';
    if (g) {
        const kgM = g.match(/(\d[\d.,]*)\s*(?:KGS?|KILOGRAMS?)\b/i);
        const balesM = g.match(/(\d[\d,]*)\s*(?:\([^)]*\)\s*)?BALES?\b/i);
        const rateM = g.match(/(?:USD|US\$|\$)\s*([\d.,]+)\s*(?:PER|\/)\s*(?:KGS?|KILOGRAMS?)\b/i) || g.match(/@\s*(?:USD|US\$|\$)?\s*([\d.,]+)/i);
        const lcKg = kgM ? parseLcNumber(kgM[1]) : null, lcBales = balesM ? parseLcNumber(balesM[1]) : null, lcRate = rateM ? parseLcNumber(rateM[1]) : null;
        const value = (id, title, lcv, ours_, fmt, unit, src, lcText) => {
            if (lcv == null) return add(id, 'warn', `Couldn't read the ${unit} in F45A`, false, `No ${unit} found in F45A — check it on the PDF`, { field: 'F45A' });
            if (ours_ == null) return;
            add(id, 'error', title, Math.abs(lcv - ours_) < 0.0005, `LC ${fmt(lcv)}; ours ${fmt(ours_)}`, { field: 'F45A', lcText, expected: fmt(ours_), source: src, kind: 'value', what: unit, current: fmt(lcv) });
        };
        value('kg', 'F45A quantity matches the bales', lcKg, t.netKg ?? null, n => `${fmtKg(n)} kg`, 'quantity', 'Confirmed bales (step 1): net weight', kgM?.[0]);
        value('bales', 'F45A bale count matches', lcBales, t.count ?? null, n => `${n} bales`, 'bale count', 'Confirmed bales (step 1)', balesM?.[0]);
        value('rate', 'F45A unit price matches our rate', lcRate, ei.rate != null ? Number(ei.rate) : null, n => `${ccy} ${fmtRate(n)}/kg`, 'unit price', 'Our proforma invoice (step 2): rate', rateM?.[0]);
        if (lcKg != null && lcRate != null && k.amount != null) {
            const calc = Math.round(lcKg * Math.round(lcRate * 10000) / 100) / 100;
            add('kg-x-rate', 'error', 'F45A kg × rate = the LC amount', cents(calc) === cents(k.amount), `${fmtKg(lcKg)} kg × ${fmtRate(lcRate)} = ${fmtMoney(calc)}; F32B ${fmtMoney(k.amount)}`,
                { field: 'F45A', lcText: `${kgM[0]} … ${rateM[0]}`, expected: fmtMoney(k.amount), source: 'F32B', kind: 'value', what: 'kg × rate', current: fmtMoney(calc) });
        }
        // 4 · Shipment number
        const sh = g.match(/SHIPMENT\s*(?:NO\.?|NUMBER|#)?\s*:?\s*(\d{1,4})\b/i);
        if (!sh) add('shipment', 'warn', "Couldn't read the shipment number in F45A", false, 'No "SHIPMENT NN" in F45A — check it on the PDF', { field: 'F45A' });
        else if (ctx.shipmentNumber != null) add('shipment', 'error', 'F45A shipment number is this shipment', Number(sh[1]) === Number(ctx.shipmentNumber),
            `LC says ${sh[0]}; this is Shipment ${ctx.shipmentNumber}`, { field: 'F45A', lcText: sh[0], expected: `SHIPMENT ${ctx.shipmentNumber}`, source: 'This shipment', kind: 'value', what: 'shipment number', current: sh[0] });
    }
    // 5 · HS codes
    if (s.hsCode) {
        const want = digits(s.hsCode);
        const found = [];
        for (const p of ps.filter(p => p.field !== 'F46A')) {
            for (const m of p.text.matchAll(/H\.?\s*S\.?\s*CODE\s*(?:NO\.?|NUMBER)?\s*:?\s*([\d.\s]{4,14}\d)/gi)) found.push({ p, code: m[1].trim(), text: m[0] });
        }
        const bad = found.filter(f => digits(f.code) !== want);
        if (!found.length) add('hs', 'warn', 'No HS code found in F45A or F47A', false, `Expected ${s.hsCode}`, { field: 'F45A' });
        else add('hs', 'error', `HS code is ${s.hsCode}`, !bad.length,
            bad.length ? bad.map(b => `${where(b.p)}: ${b.code}`).join('; ') + ` — should be ${s.hsCode}` : `${found.length} HS code${found.length === 1 ? '' : 's'}, all ${s.hsCode}`,
            { field: bad[0]?.p.field || 'F45A', item: bad[0]?.p.item || null, lcText: bad.map(b => b.text).join(' / '), expected: s.hsCode, source: 'Document settings → HS code', kind: 'value', what: 'HS code', current: bad.map(b => b.code).join(', ') });
    }
    // 6 · Placeholders never filled in
    for (const p of ps) {
        const hits = [...p.text.matchAll(PLACEHOLDER_RE)];
        if (!hits.length) continue;
        const i = hits[0].index;
        // The token holding the placeholder, plus a "DATE:…" right after it.
        const start = p.text.lastIndexOf(' ', i) + 1;
        const m = p.text.slice(start).match(/^\S+(?:\s+(?:DATE|DATED)\s*:?\s*\S+)?/i);
        const snippet = m ? m[0].replace(/[,;]$/, '') : hits[0][0];
        add(`placeholder-${slugOf(where(p))}`, 'error', `${where(p)} has a placeholder never filled in`, false, 'Still the template wording from an earlier LC — ask for the real value',
            { field: p.field, item: p.item, lcText: snippet, expected: 'The real value', source: null, kind: 'placeholder', insurance: /INSURANCE|COVER\s*NOTE/i.test(p.text) });
    }

    // 7 · Beneficiary (F59), fuzzy
    if (k.beneficiary && s.seller) {
        const words = arr => collapse(arr.join(' ')).toUpperCase().split(/[^A-Z0-9]+/).filter(w => w.length >= 3);
        const lcW = words(k.beneficiary);
        const ourW = [...new Set(words([s.seller.name || '', ...(s.seller.addressLines || [])]))];
        const typos = [], missing = [];
        for (const w of ourW) {
            if (lcW.includes(w)) continue;
            const near = w.length >= 4 && lcW.find(x => Math.abs(x.length - w.length) <= 2 && lev(x, w) <= 2);
            if (near) typos.push(`"${near}" for ${w}`); else missing.push(w);
        }
        const ok = !typos.length && !missing.length;
        add('beneficiary', 'warn', 'F59 beneficiary matches our name and address', ok,
            ok ? collapse(k.beneficiary.join(', ')) : [typos.length && `LC has ${typos.join(', ')}`, missing.length && `not found: ${missing.join(', ')}`].filter(Boolean).join('; ') + '. Usually harmless if the LC has a typo clause.',
            { field: 'F59', lcText: collapse(k.beneficiary.join(', ')), expected: [s.seller.name, ...(s.seller.addressLines || [])].join(' ').replace(/,\s*/g, ', '), source: 'Document settings → Enviroware' });
    }
    // 8 · Bangladesh registration numbers in F47A
    const idn = s.identifiers || {};
    const regItem = parsed.items['47A'].find(i => /\bIRC\b/i.test(i.text)) || null;
    const regText = regItem ? regItem.text : (parsed.fields['47A']?.text || '');
    if (regText) {
        const runs = (regText.match(/\d[\d\s.\-/:]*\d/g) || []).map(digits);
        const ids = [['IRC', idn.irc], ['TIN', idn.applicantTin], ['BIN', idn.applicantBin], ["applicant bank's TIN", idn.bankTin], ['VAT reg no.', idn.bankVatReg]].filter(([, v]) => digits(v).length >= 6);
        const missing = ids.filter(([, v]) => !runs.some(r => r.includes(digits(v))));
        if (ids.length) add('registrations', 'warn', 'Registration numbers unchanged', !missing.length,
            missing.length ? `${missing.map(([l, v]) => `${l} ${v}`).join(', ')} not in ${regItem ? 'F47A item ' + regItem.label : 'F47A'} — JPS may have new numbers; check Document settings → JPS Enterprise` : `IRC, TIN, BIN, bank TIN and VAT reg no. as stored`,
            { field: 'F47A', item: regItem?.label || null, lcText: regText.slice(0, 300), expected: ids.map(([l, v]) => `${l} ${v}`).join(', '), source: 'Document settings → JPS Enterprise' });
    }
    // 9 · Timing
    const lead = Number(s.lcMinLeadDays) || 30;
    if (k.latestShipment && isYmd(ctx.today) && parsed.isDraft) {
        const d = daysBetween(ctx.today, k.latestShipment);
        add('lead', 'warn', `Latest shipment date at least ${lead} days away`, d >= lead, `F44C ${dmyDot(k.latestShipment)} is ${d} day${Math.abs(d) === 1 ? '' : 's'} from today`, { field: 'F44C', lcText: dmyDot(k.latestShipment), expected: `${lead}+ days`, source: 'Document settings → LC lead time' });
    }
    if (k.latestShipment && k.expiryDate && k.presentationDays != null) {
        const gap = daysBetween(k.latestShipment, k.expiryDate);
        add('present-window', 'warn', 'Expiry leaves the full presentation period', gap >= k.presentationDays,
            `F31D ${dmyDot(k.expiryDate)} is ${gap} days after F44C ${dmyDot(k.latestShipment)}; F48 allows ${k.presentationDays}`, { field: 'F31D', lcText: dmyDot(k.expiryDate), expected: `${k.presentationDays}+ days after the latest shipment`, source: 'F44C + F48' });
    }
    // 47A: no document dated before the LC's issue date (issued LC only).
    const noEarlier = parsed.items['47A'].find(i => /DATED?\s+(?:EARLIER|PRIOR|BEFORE)\s+(?:THAN|TO)?\s*(?:THE\s+)?(?:L\/?C|CREDIT)\s+(?:ISSU|DATE|OPEN)/i.test(i.text));
    const lcDate = ctx.lc?.date || k.issueDate;
    if (!parsed.isDraft && noEarlier && isYmd(lcDate)) {
        const early = [];
        const fin = (ctx.outputs || []).find(o => o.doc === 'packing' && o.stage === 'final');
        if (fin && isYmd(fin.date) && fin.date < lcDate) early.push(`the final packing list is dated ${dmyDot(fin.date)}`);
        else if (!fin && isYmd(ei.date) && ei.date < lcDate) early.push(`the final packing list would be dated ${dmyDot(ei.date)} (our proforma's date)`);
        add('doc-dates', 'error', `No document dated before the LC (F47A item ${noEarlier.label})`, !early.length,
            early.length ? `LC issued ${dmyDot(lcDate)}; ${early.join('; ')}` : `Final documents are dated on or after ${dmyDot(lcDate)}`,
            { field: 'F47A', item: noEarlier.label, lcText: noEarlier.text, expected: `On or after ${dmyDot(lcDate)}`, source: 'Generated final documents', dismissible: true });
    }
    return out;
}

// Levenshtein distance (short words only).
function lev(a, b) {
    const m = a.length, n = b.length;
    let prev = Array.from({ length: n + 1 }, (_, j) => j);
    for (let i = 1; i <= m; i++) {
        const cur = [i];
        for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        prev = cur;
    }
    return prev[n];
}

// ── Amendment request ────────────────────────────────────────────────────
// The failing error-level checks as a numbered email to JPS. Copied, never sent.
export function amendmentRequest(checks, { shipmentNumber = null } = {}) {
    const errs = (checks || []).filter(c => c.level === 'error' && c.ok === false && !c.dismissed);
    if (!errs.length) return '';
    const rx = errs.find(c => c.kind === 'reexport');
    const rxItems = new Set(rx ? rx.items || [] : []);
    const items = [];
    const refs = errs.filter(c => c.kind === 'ref-date' || c.kind === 'ref-stale');
    for (const c of refs) {
        if (c.reexport && rx && (rxItems.has(c.item) || rxItems.size !== 1)) continue;   // folded into the re-export line
        const at = c.item ? `${c.field} item ${c.item}` : c.field;
        if (c.kind === 'ref-date' && !c.reexport) {
            const [num, date] = c.expected.split(' dated ');
            items.push(`${at} – our proforma invoice ${num} is dated ${date} (not ${c.current.split(' dated ')[1]}).`);
        } else {
            items.push(`${at} – please change the ${c.reexport ? 're-export ' : ''}proforma reference to ${c.expected} (currently ${c.current}).`);
        }
    }
    if (rx) {
        const list = rx.items || [];
        const want = rx.expected.replace(/^One clause citing /, '');
        if (list.length > 1) items.push(`${rx.field} items ${joinAnd(list)} – please replace ${list.length === 2 ? 'both' : 'all of them'} with one clause referring to this shipment's re-export proforma invoice: ${want}.`);
        else if (list.length === 1) items.push(`${rx.field} item ${list[0]} – please change the re-export proforma reference to ${want}${staleOf(refs, list[0])}.`);
        else items.push(`${rx.field} – please add a clause referring to this shipment's re-export proforma invoice: ${want}.`);
    }
    for (const c of errs.filter(c => c.kind === 'value')) {
        const at = c.item ? `${c.field} item ${c.item}` : c.field;
        items.push(`${at} – the ${c.what} should be ${c.expected} (currently ${c.current}).`);
    }
    for (const c of errs.filter(c => c.kind === 'placeholder')) {
        const at = c.item ? `${c.field} item ${c.item}` : c.field;
        const cur = c.lcText.replace(/\s*\b(?:DATE|DATED)\s*:?\s*/i, ' dated ');
        items.push(c.insurance
            ? `${at} – please insert the actual insurance cover note number and date (currently ${cur}).`
            : `${at} – please replace the placeholder with the actual value (currently ${cur}).`);
    }
    for (const c of errs.filter(c => !['ref-date', 'ref-stale', 'reexport', 'value', 'placeholder'].includes(c.kind))) {
        items.push(`${c.item ? `${c.field} item ${c.item}` : c.field || 'LC'} – ${c.title}: ${c.detail}.`);
    }
    const ship = shipmentNumber != null ? ` for Shipment ${shipmentNumber}` : '';
    return [
        `Thanks for the draft LC${ship}. Please amend the following before issue:`,
        '',
        ...items.map((t, i) => `${i + 1}. ${t}`),
        '',
        'The rest matches our documents. Please send the revised draft when ready.',
    ].join('\n');
}
const joinAnd = a => (a.length <= 1 ? a.join('') : a.slice(0, -1).join(', ') + ' and ' + a[a.length - 1]);
function staleOf(refs, item) {
    const r = refs.find(c => c.reexport && c.item === item);
    return r ? ` (currently ${r.current})` : '';
}

// ── Diff against an earlier LC ───────────────────────────────────────────
// Clauses by number; PI references and dates are masked so a new shipment's
// numbers don't show every clause as changed.
const mask = t => collapse(t).toUpperCase()
    .replace(REF_RE, 'PI-REF')
    .replace(/\b\d{2}[./-]\d{2}[./-]\d{4}\b/g, 'DATE');
export function diffLcs(prev, next) {
    if (!prev || !next) return [];
    const out = [];
    for (const tag of ['46A', '47A']) {
        const a = new Map(prev.items[tag].filter(i => i.label).map(i => [i.label, i.text]));
        const b = new Map(next.items[tag].filter(i => i.label).map(i => [i.label, i.text]));
        for (const [n, t] of b) {
            if (!a.has(n)) out.push({ field: 'F' + tag, item: n, change: 'added', text: t });
            else if (mask(a.get(n)) !== mask(t)) out.push({ field: 'F' + tag, item: n, change: 'changed', ...wordDiff(a.get(n), t) });
        }
        for (const [n, t] of a) if (!b.has(n)) out.push({ field: 'F' + tag, item: n, change: 'removed', text: t });
    }
    const order = x => (x.field === 'F46A' ? 0 : 1) * 1000 + Number(x.item);
    return out.sort((x, y) => order(x) - order(y));
}
function wordDiff(a, b) {
    const A = collapse(a).split(' '), B = collapse(b).split(' ');
    let i = 0; while (i < A.length && i < B.length && A[i] === B[i]) i++;
    let j = 0; while (j < A.length - i && j < B.length - i && A[A.length - 1 - j] === B[B.length - 1 - j]) j++;
    const ctx = 3;
    const pre = i > ctx ? '… ' : '';
    const from = A.slice(Math.max(0, i - ctx), A.length - j).join(' ');
    const to = B.slice(Math.max(0, i - ctx), B.length - j).join(' ');
    const post = j > 0 ? ' …' : '';
    return { from: pre + from + post, to: pre + to + post };
}

// ── The shipment's LC check, as the view and MCP show it ─────────────────
// docs: record.lcDocs (oldest first). prevLc: the previous shipment's latest
// parsed LC (issued preferred) with its shipment number, or null.
export function lcCheckView({ docs, ctx, prevLc = null, dismissed = {} }) {
    const list = (docs || []).filter(d => d && d.text);
    if (!list.length) return null;
    const latest = list[list.length - 1];
    const parsed = parseMt700(latest.text);
    const checks = applyDismissals(lcDraftChecks(parsed, ctx), dismissed);
    // What got fixed since the version before (same kind of document or a draft).
    let resolved = [];
    if (list.length > 1) {
        const before = lcDraftChecks(parseMt700(list[list.length - 2].text), ctx).filter(c => c.ok === false);
        const now = new Set(checks.filter(c => c.ok === false).map(c => c.id));
        resolved = before.filter(c => !now.has(c.id)).map(c => ({ title: c.title, detail: c.detail, field: c.field, item: c.item || null }));
    }
    const diff = prevLc ? diffLcs(prevLc.parsed, parsed) : [];
    return {
        kind: latest.kind, version: latest.version, filename: latest.filename, uploadedAt: latest.uploadedAt, by: latest.by || null,
        isDraft: parsed.isDraft, draftNumber: parsed.draftNumber,
        key: parsed.key,
        checks,
        resolved,
        diff, diffAgainst: prevLc ? { shipment: prevLc.shipmentNumber, kind: prevLc.kind } : null,
        amendment: parsed.isDraft ? amendmentRequest(checks, { shipmentNumber: ctx.shipmentNumber }) : '',
        versions: list.map(d => ({ key: d.key, kind: d.kind, version: d.version, filename: d.filename, uploadedAt: d.uploadedAt, by: d.by || null })),
    };
}
