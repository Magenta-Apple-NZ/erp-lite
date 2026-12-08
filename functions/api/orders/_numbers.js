// Order and invoice numbers. The order number becomes the Xero invoice
// number (PKS-0148 → INV-0148), and its first digit says where it came from:
//   0xxx  given by the Hub automatically (the order counter)
//   1xxx  typed by hand in the Hub — new ones from 1050 up
//   2xxx  made in Xero (Xero's own numbering), linked to the order here
// Pure helpers are tested in tests/order-numbers.test.js.

export const SERIES = {
    auto:   { from: 1,    to: 999 },
    manual: { from: 1000, to: 1999, start: 1050 },
    xero:   { from: 2000, to: 2999 },
};

const pad4 = n => String(n).padStart(4, '0');

// null when n is allowed for an order of this kind, else the reason.
export function checkOrderNumber(n, xeroSourced) {
    if (!Number.isInteger(n) || n < 1) return 'Order number must be a whole number';
    const s = xeroSourced ? SERIES.xero : SERIES.manual;
    if (n < s.from || n > s.to) {
        return xeroSourced
            ? `An invoice made in Xero is numbered ${s.from}–${s.to} (got ${pad4(n)})`
            : `A hand-typed number is in the 1-series, ${s.from}–${s.to} (got ${pad4(n)}); 0-series numbers are the Hub's automatic ones`;
    }
    return null;
}

// The next free hand-typed number: one past the highest 1-series order,
// never below 1050.
export function nextManual(ids) {
    let max = SERIES.manual.start - 1;
    for (const id of ids || []) {
        const m = String(id).match(/^(?:PKS|ORD)-(\d+)$/);
        const n = m ? Number(m[1]) : NaN;
        if (n >= SERIES.manual.from && n <= SERIES.manual.to && n > max) max = n;
    }
    return max + 1;
}

// The number nextAutoId would give, without taking it.
export async function peekAutoId(env) {
    let n = parseInt(await env.ORDERS_KV.get('order_counter') || '0', 10) + 1;
    while (n <= SERIES.auto.to && await env.ORDERS_KV.get('order:PKS-' + pad4(n))) n += 1;
    return 'PKS-' + pad4(n);
}

// Takes the next automatic number (0-series) off the counter, stepping past
// any number an order already holds.
export async function nextAutoId(env) {
    let counter = parseInt(await env.ORDERS_KV.get('order_counter') || '0', 10);
    do {
        counter += 1;
        if (counter > SERIES.auto.to) throw new Error(`Automatic order numbers have reached ${pad4(SERIES.auto.to)} — the 0-series is full`);
    } while (await env.ORDERS_KV.get('order:PKS-' + pad4(counter)));
    await env.ORDERS_KV.put('order_counter', String(counter));
    return 'PKS-' + pad4(counter);
}
