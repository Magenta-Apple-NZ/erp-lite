// Reading a customer's purchase-order PDF with Claude, shared by the New
// Order form's PO import (extract-pdf.js) and hands-free intake from Make
// (inbound-pdf.js). Pure parts — catalogue matching and the inbound order
// body — are tested in tests/po-extract.test.js.

export const EXTRACT_PROMPT = `You are extracting a purchase order (PO) that a CUSTOMER has sent to Enviroware / Prime Ties, a New Zealand supplier of "Prime Ties" plant ties (products: Prime Ties Bundled, Prime Ties Loose, eco Ties — in 1kg or 10kg).

Return ONLY a valid JSON object with these exact fields (use null for anything not clearly present — do not guess):

{
  "poNumber": "the customer's PO / order number, e.g. PO323765",
  "orderDate": "YYYY-MM-DD order date",
  "customerName": "the company BUYING from Enviroware (the buyer / ship-to company). NEVER 'Enviroware' or 'Enviroware Ltd' — that is the vendor (us).",
  "branch": "the specific branch / store / town this order ships to or is for (e.g. 'Tauranga'), or null",
  "shipToAddress": "ship-to street address, first line only",
  "shipToCity": "ship-to city / town",
  "shipToPostcode": "ship-to postcode",
  "fulfilment": "pickup or courier — 'pickup' if the document says the customer will pick up / collect, otherwise 'courier'",
  "notes": "any short delivery or handling note, e.g. 'we will pick up Wednesday', else null",
  "lines": [
    { "description": "the product description exactly as written", "customerSku": "the customer's own item code if shown, else null", "quantity": <number>, "unitPrice": <number: per-unit price ex-GST, no $ or commas> }
  ]
}

Rules:
- customerName is the entity ordering FROM Enviroware — never Enviroware/Enviroware Ltd (that is the vendor).
- Convert any date to YYYY-MM-DD.
- Strip $, commas and units from numeric fields. unitPrice is the per-unit price excluding GST.
- lines: only real product lines. Skip freight, GST, subtotal and total rows.
- fulfilment: "pickup" if the PO mentions pick up / collect / "we will collect"; otherwise "courier".
- Return ONLY the JSON object, no other text.`;

// One Claude call with the PDF as a document block. Returns the fields
// object (EXTRACT_PROMPT's schema) or throws with the reason.
export async function extractPo(env, base64, mediaType = 'application/pdf') {
    const apiKey = env.ANTHROPIC_API_KEY;
    if (!apiKey) throw new Error('ANTHROPIC_API_KEY not configured');
    const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'x-api-key': apiKey,
            'anthropic-version': '2023-06-01',
            'anthropic-beta': 'pdfs-2024-09-25',
        },
        body: JSON.stringify({
            model: 'claude-sonnet-5',
            max_tokens: 8000,
            messages: [{
                role: 'user',
                content: [
                    { type: 'document', source: { type: 'base64', media_type: mediaType, data: base64 } },
                    { type: 'text', text: EXTRACT_PROMPT },
                ],
            }],
        }),
    });
    if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error('Anthropic ' + res.status + ': ' + (err.error?.message || res.statusText));
    }
    const result = await res.json();
    const text = ((result.content || []).find(b => b.type === 'text')?.text || '').trim();
    const json = text.match(/\{[\s\S]*\}/);
    if (!json) throw new Error('Model did not return JSON: ' + text.slice(0, 200));
    return JSON.parse(json[0]);
}

// A PO line's description → a catalogue item: an exact name match, else the
// product type and size read from the words (same rule as the New Order
// form's import). items: the catalogue as an array.
export function matchCatalogItem(desc, items) {
    const d = String(desc || '').toLowerCase();
    if (!d || !Array.isArray(items)) return null;
    let m = items.find(i => (i.name || '').toLowerCase() === d);
    if (m) return m;
    const type = /eco/.test(d) ? 'ecoTies' : /bundl/.test(d) ? 'bundles' : /loose/.test(d) ? 'loose' : null;
    const size = /\b10\s*kg\b/.test(d) ? 'tenKg' : /\b1\s*kg\b/.test(d) ? 'oneKg' : null;
    if (type && size) m = items.find(i => i.type === type && i.size === size);
    return m || null;
}

// Extracted fields → the body /api/orders/inbound takes. Lines that match the
// catalogue carry its SKU, name and kg; others keep the PO's own words so
// the order shows what needs sorting. A missing price takes the list price.
export function poToInbound(f, items, source) {
    const lines = (Array.isArray(f.lines) ? f.lines : []).map(l => {
        const item = matchCatalogItem(l.description, items);
        const price = l.unitPrice != null && l.unitPrice !== '' ? Number(l.unitPrice) : (item && item.defaultPrice != null ? Number(item.defaultPrice) : 0);
        return {
            sku: item ? item.id : '',
            description: item ? item.name : String(l.description || ''),
            quantity: Number(l.quantity) || 0,
            unitPrice: Number.isFinite(price) ? price : 0,
            ...(item && item.kgPerUnit != null ? { kgPerUnit: Number(item.kgPerUnit) } : {}),
        };
    }).filter(l => l.description && l.quantity);
    const branch = [f.customerName, f.branch].filter(Boolean).join(' - ');
    return {
        customer: { name: f.customerName || '' },
        poNumber: f.poNumber || '',
        shipTo: { branch, address: f.shipToAddress || '', city: f.shipToCity || '', postcode: f.shipToPostcode || '' },
        fulfilmentMethod: f.fulfilment === 'pickup' ? 'pickup' : 'courier',
        lines,
        packingNotes: f.notes || '',
        source,
    };
}
