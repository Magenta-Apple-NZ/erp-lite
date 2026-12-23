// Match an order's ship-to to a row in Catalogue → Stores. Pure.
//
// Customers print their branch their own way: a PGG Wrightson PO says
// "Fruitfed Horticulture Kerikeri" (or "Fruitfed Supplies Kerikeri") for the
// store listed as Fruitfed / Kerikeri, and some store rows carry typos
// ("Blenhiem", "Martinborouh"). So the match works on words: filler words
// drop out, the store's branch or city must appear (a typo or two allowed
// in a long word), and the customer's name, street and postcode decide
// between candidates. Two stores scoring equal → no match, never a guess.

const FILLER = new Set(['supplies', 'supply', 'horticulture', 'horticultural', 'retail', 'limited', 'ltd',
    'branch', 'store', 'the', 'nz', 'co', 'and']);

export const words = s => String(s || '').toLowerCase().replace(/&/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(w => w && !FILLER.has(w));

// Edit distance with adjacent swaps counted once (Blenhiem → Blenheim = 1).
function distance(a, b) {
    if (a === b) return 0;
    const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
    for (let j = 1; j <= b.length; j++) d[0][j] = j;
    for (let i = 1; i <= a.length; i++) {
        for (let j = 1; j <= b.length; j++) {
            const cost = a[i - 1] === b[j - 1] ? 0 : 1;
            d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
            if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
        }
    }
    return d[a.length][b.length];
}
const allowed = w => w.length >= 8 ? 2 : w.length >= 5 ? 1 : 0;

// 2 = every word of `phrase` is in `text` exactly, 1 = with small typos, 0 = not.
function phraseIn(phrase, text) {
    const p = words(phrase);
    if (!p.length || !text.length) return 0;
    let fuzzy = false;
    for (const w of p) {
        if (text.includes(w)) continue;
        if (!/^\d+$/.test(w) && text.some(t => !/^\d+$/.test(t) && distance(w, t) <= Math.min(allowed(w), allowed(t)))) { fuzzy = true; continue; }
        return 0;
    }
    return fuzzy ? 1 : 2;
}

const pc4 = v => { const s = String(v || '').trim(); return /^\d{3,4}$/.test(s) ? s.padStart(4, '0') : ''; };

// shipTo-like { branch, address, city, postcode } plus the order's customer name.
// Returns the store row, or null when nothing (or more than one) fits.
export function matchStore({ branch, address, city, postcode, customer } = {}, stores) {
    const bw = words(branch);
    if (!bw.length) return null;
    const cw = words(customer);
    const aw = words(address);
    const pc = pc4(postcode) || (String(address || '').match(/\b(\d{4})\s*$/) || [])[1] || '';
    let best = null, bestScore = 0, tie = false;
    for (const s of stores || []) {
        if (!s || s.archived) continue;
        const onBranch = phraseIn(s.branch, bw);
        const onCity   = phraseIn(s.city, bw) || (city && phraseIn(s.city, words(city)));
        const onStreet = s.address && words(s.address).length >= 2 && phraseIn(s.address, aw) === 2;
        if (!onBranch && !onCity && !onStreet) continue;
        let score = onBranch ? 3 + onBranch : onCity ? 1 + onCity : 0;
        if (onStreet) score += 4;
        if (phraseIn(s.customer, bw) === 2) score += 3;
        else if (phraseIn(s.customer, cw) === 2) score += 1;
        if (pc && pc4(s.postcode) === pc) score += 1;
        if (score > bestScore) { best = s; bestScore = score; tie = false; }
        else if (score === bestScore) tie = true;
    }
    return best && !tie ? best : null;
}

// The ship-to with the store linked: storeId always; city, postcode, phone
// and zones only where the order has none, and the branch and address as
// the customer printed them. The PO's own postcode beats the store's.
export function stampStore(shipTo, store) {
    const st = { ...(shipTo || {}) };
    st.storeId = store.id;
    const fromAddr = (String(st.address || '').match(/\b(\d{4})\s*$/) || [])[1];
    const fill = (k, v) => { if (!st[k] && v) st[k] = v; };
    if (!st.address && store.address) st.address = [store.address, store.city, pc4(store.postcode)].filter(Boolean).join(', ');
    fill('city', store.city);
    fill('postcode', fromAddr || pc4(store.postcode));
    fill('phone', store.phone);
    fill('zoneCourier', store.zoneCourier);
    fill('zoneFreight', store.zoneFreight);
    return st;
}

export const storeLabel = s => [s.customer, s.branch].filter(Boolean).join(' — ');
