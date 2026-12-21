// Customer rules for chain customers whose POs name a branch, not the
// company we invoice. A PO that matches a rule is always the rule's Xero
// contact, with the branch as printed on the PO (never a new Xero contact
// made from a branch name). Add another chain by adding a rule.
// Used at PO intake (inbound-pdf), at Send to Xero (push.js) and by the
// one-off tidy (customer-rules.js). Tests: tests/customer-rules.test.js.

export const CUSTOMER_OVERRIDES = [
    {
        key: 'pgg-wrightson',
        customer: { name: 'PGG Wrightson', xeroContactId: '9277d75a-95c0-4d2e-9b64-0842e728004c' },
        senderDomains: ['pggwrightson.co.nz'],
        issuers: [/\bpgg\s*wrightson\s+limited\b/i],
    },
];

const emailIn = s => (String(s || '').match(/[A-Z0-9._%+-]+@([A-Z0-9.-]+\.[A-Z]{2,})/i) || [])[1]?.toLowerCase() || null;

// The rule for a PO from this sender (an address, or text holding one, such
// as an order's source "Email · centralorders@pggwrightson.co.nz · x.pdf")
// or issued by this company. Null when none matches.
export function overrideFor({ from, issuer } = {}) {
    const domain = emailIn(from);
    return CUSTOMER_OVERRIDES.find(r =>
        (domain && r.senderDomains.some(d => domain === d || domain.endsWith('.' + d)))
        || (issuer && r.issuers.some(re => re.test(issuer)))) || null;
}

// The rule for an order already saved: by its source's sender, or because
// its customer is already the rule's customer by name.
export function overrideForOrder(order) {
    if (!order) return null;
    const byName = CUSTOMER_OVERRIDES.find(r => String(order.customer?.name || '').trim().toLowerCase() === r.customer.name.toLowerCase());
    return byName || overrideFor({ from: order.source });
}

// An order brought into line with its rule: { order, changes } with the
// customer set to the rule's and, where the branch was saved as
// "<branch> - <town>" with the branch as the customer, the branch as
// printed. Null when no rule applies or nothing needs changing.
export function applyCustomerRule(order) {
    const rule = overrideForOrder(order);
    if (!rule) return null;
    const changes = [];
    const next = structuredClone(order);
    const wasName = String(order.customer?.name || '').trim();
    if (wasName !== rule.customer.name) changes.push(`Customer: ${wasName || '—'} → ${rule.customer.name}`);
    if ((order.customer?.xeroContactId || '') !== rule.customer.xeroContactId) changes.push(`Xero contact: ${order.customer?.xeroContactId || '—'} → ${rule.customer.name}`);
    next.customer = { ...(order.customer || {}), name: rule.customer.name, xeroContactId: rule.customer.xeroContactId };
    const branch = String(order.shipTo?.branch || '');
    if (wasName && wasName !== rule.customer.name && branch.startsWith(wasName + ' - ')) {
        next.shipTo = { ...(order.shipTo || {}), branch: wasName };
        changes.push(`Branch: ${branch} → ${wasName}`);
    }
    return changes.length ? { order: next, changes } : null;
}

// YYYY-MM-DD → "Deliver by 24/12/2026".
export const deliverByNote = ymd => /^\d{4}-\d{2}-\d{2}$/.test(String(ymd || ''))
    ? `Deliver by ${ymd.slice(8, 10)}/${ymd.slice(5, 7)}/${ymd.slice(0, 4)}` : '';
