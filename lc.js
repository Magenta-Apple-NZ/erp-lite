// LC Checker — Letters of Credit compliance tracker
const LC = (() => {
    const esc = s => String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');

    async function apiFetch(path, opts = {}) {
        const r = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...opts });
        if (!r.ok) {
            const err = await r.json().catch(() => ({ error: r.statusText }));
            throw new Error(err.error || r.statusText);
        }
        return r.json();
    }

    // Full-screen "Reading…" overlay while an LC PDF goes through the AI.
    function showExtractOverlay(msg) {
        let ov = document.getElementById('lc-extract-overlay');
        if (!ov) {
            ov = document.createElement('div');
            ov.id = 'lc-extract-overlay';
            ov.className = 'lc-extract-overlay';
            ov.innerHTML = '<div class="lc-extract-overlay-box">'
                + '<div class="lc-extract-overlay-spinner"></div>'
                + '<div class="lc-extract-overlay-msg" id="lc-extract-overlay-msg"></div>'
                + '</div>';
            document.body.appendChild(ov);
        }
        document.getElementById('lc-extract-overlay-msg').textContent = msg;
        ov.classList.add('lc-extract-overlay--visible');
    }
    function hideExtractOverlay() {
        document.getElementById('lc-extract-overlay')?.classList.remove('lc-extract-overlay--visible');
    }
    const fileBase64 = file => new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result.split(',')[1]);
        reader.onerror = () => reject(new Error('Failed to read file'));
        reader.readAsDataURL(file);
    });

    // ── Date helpers ──────────────────────────────────────────────────────────

    function fmtDate(iso) {
        if (!iso) return '—';
        const [y, m, d] = iso.split('-').map(Number);
        return new Date(y, m - 1, d).toLocaleDateString('en-NZ', { day: '2-digit', month: 'short', year: 'numeric' });
    }

    function daysUntil(iso) {
        if (!iso) return null;
        const today = new Date(); today.setHours(0, 0, 0, 0);
        const [y, m, d] = iso.split('-').map(Number);
        return Math.round((new Date(y, m - 1, d) - today) / 86400000);
    }

    function deltaHtml(days) {
        if (days === null) return '';
        const cls = days < 0 ? 'crit' : days <= 21 ? 'warn' : 'ok';
        const label = days < 0
            ? `${Math.abs(days)}d overdue`
            : days === 0 ? 'Today' : days === 1 ? 'Tomorrow' : `${days} days`;
        return `<span class="lc-delta lc-delta--${cls}">${label}</span>`;
    }

    function fmtAmt(currency, amount) {
        return `${currency || 'USD'} ${Number(amount || 0).toLocaleString('en-NZ', {
            minimumFractionDigits: 2, maximumFractionDigits: 2
        })}`;
    }

    function addDays(isoDate, days) {
        if (!isoDate) return null;
        const [y, m, d] = isoDate.split('-').map(Number);
        const dt = new Date(y, m - 1, d);
        dt.setDate(dt.getDate() + (days || 0));
        return dt.toISOString().slice(0, 10);
    }

    // ── Checklist generation (the 5% substituted into fixed structure) ────────

    // Requirement strictness for the grouped Requirements view. Anything not
    // listed (and not an f47a-* general condition) is treated as "Must State".
    // Soft = wording/format/consistency tolerant (the "flag" tier).
    const SOFT_CHECK_IDS = new Set([
        'ci-incoterms', 'ci-portloading', 'ci-goods', 'ci-importer',
        'bl-notify', 'bl-banknotify', 'bl-loading', 'bl-discharge', 'bl-container', 'bl-weights', 'bl-freetime', 'bl-banktax',
        'co-desc', 'co-qty', 'co-shipper',
        'ins-note', 'ins-21days', 'ins-covernote', 'ins-addressed', 'ins-copy',
        'bc-quantity', 'bc-origin', 'bc-packingclause',
        'pi-container', 'pi-qty', 'pi-signed',
        'apemail-21days', 'apemail-fullset', 'apemail-address', 'apemail-copy',
    ]);
    function checkTier(c) {
        if (/^f47a-/.test(c.id)) return 'general';
        return SOFT_CHECK_IDS.has(c.id) ? 'soft' : 'must';
    }
    // Third-party / external documents whose issuance we don't control — these
    // get a "Manual accept" override that supersedes the AI check.
    const MANUAL_ACCEPT_DOCS = new Set(['billOfLading', 'certificateOfOrigin', 'insuranceNotification', 'applicantEmail']);

    function generateDocuments(lc) {
        const g  = lc.goods        || {};
        const p  = lc.ports        || {};
        const ab = lc.applicantBank|| {};
        const ap = lc.applicant    || {};
        const amt = fmtAmt(lc.currency, lc.amount);
        const fd  = fmtDate;

        const f47aChecks = (docId) => (lc.f47aConditions || [])
            .map((c, gi) => ({ c, gi }))
            .filter(({ c }) => !c.docId || c.docId === 'general' || c.docId === docId)
            .map(({ c, gi }, i) => ({ id: `f47a-${docId}-${i}`, text: c.text, cite: `lc-f47a-${gi}` }));

        const _docs = [
            {
                id: 'draft', title: 'Draft at Sight', copies: '2 originals', group: 'admin',
                desc: `Bill of exchange drawn on ${ab.name || '—'}`,
                checks: [
                    { id: 'draft-bank',   cite: 'lc-f-41d', text: `Drawn at sight on ${ab.name || '—'}${ab.city ? ', ' + ab.city : ''}` },
                    { id: 'draft-drawee', cite: 'lc-f-41d', text: `Drawee is exactly ${ab.name || '—'} as per LC F 42A — full bank name, not abbreviated` },
                    { id: 'draft-drawer', cite: 'lc-f-46a-draft', text: 'Drawer name (Enviroware Ltd) explicitly stated on draft' },
                    { id: 'draft-amount', cite: 'lc-f-32b', text: `Amount: 100% of invoice value (${amt})` },
                    { id: 'draft-lcref',  cite: 'lc-f-20',  text: `LC number and issue date stated (#${lc.lcNumber} · ${fd(lc.issuedDate)})` },
                    { id: 'draft-date',   cite: 'lc-f-31c', text: `Dated on or after LC opening date (not before ${fd(lc.issuedDate)})` },
                    { id: 'draft-signed', cite: 'lc-f-46a-draft', text: '2 originals signed by Enviroware Ltd' },
                    ...f47aChecks('draft'),
                ]
            },
            {
                id: 'commercialInvoice', title: 'Commercial Invoice', copies: '8 originals', group: 'enviro',
                desc: 'FOB value + freight shown separately',
                checks: [
                    { id: 'ci-invoicedate', cite: 'lc-f-31d',
                      text: `Invoice date within LC validity`,
                      detail: `Invoice date: extract the stated date. Must be on or after LC opening date ${fd(lc.issuedDate)} and on or before expiry ${fd(lc.expiryDate)}. State the date found.` },
                    { id: 'ci-total', cite: 'lc-f-32b',
                      text: `Total, FOB, and freight amounts correct`,
                      detail: `Invoice amounts: (1) Extract the final invoice total and confirm it equals exactly ${amt} to the cent. (2) Extract the FOB line-item — must appear separately. (3) Extract the freight line-item — must appear separately. (4) Confirm FOB + Freight arithmetically equals the invoice total. Any rounding or discrepancy on any figure is a fail.` },
                    { id: 'ci-unitprice', cite: 'lc-f-45a',
                      text: `Unit price exactly ${lc.currency || 'USD'} ${g.unitPrice || '—'}/${g.quantityUnit || 'kg'}`,
                      detail: `Unit price: extract the price per ${g.quantityUnit || 'kg'} and confirm it exactly matches ${lc.currency || 'USD'} ${g.unitPrice || '—'}. A difference of even one cent is a fail.` },
                    { id: 'ci-wtinternal', cite: 'lc-f-45a',
                      text: `Net weight consistent throughout document`,
                      detail: `Net weight internal consistency: scan the ENTIRE document and find every mention of net weight, total weight, or quantity — goods line items, weight summary table, packing details section, footer, certification clause, anywhere. List every figure found and confirm all instances equal exactly ${(g.quantity || 0).toLocaleString()} ${g.quantityUnit || 'kg'}. If any section shows a different figure — even if the price calculations appear correct — that is a fail.` },
                    { id: 'ci-goods', cite: 'lc-f-45a',
                      text: `Goods: ${(g.quantity || 0).toLocaleString()} ${g.quantityUnit || 'kg'} · ${g.packageCount || '?'} ${g.packageType || 'bales'} · ${g.origin || '?'} origin`,
                      detail: `Goods description and quantity: extract the goods description wording and confirm it is consistent with the LC. Confirm package count is ${g.packageCount || '?'} ${g.packageType || 'bales'} and origin is ${g.origin || '?'}.` },
                    { id: 'ci-incoterms', cite: 'lc-f-44d',
                      text: `Incoterms exactly as per LC`,
                      detail: `Incoterms: extract the exact wording and confirm it matches "${g.incoterms || '—'}". Flag any abbreviation (C&F, C&I, CFR without "Incoterms 2020"). Quote what the document actually says.` },
                    { id: 'ci-portloading', cite: 'lc-f-44a',
                      text: `Port of loading: ${p.loading || '—'}`,
                      detail: `Port of loading: extract the exact wording and confirm it matches "${p.loading || '—'}". Flag any abbreviation, alternative spelling, or vague wording such as "any port of Italy".` },
                    { id: 'ci-proforma', cite: 'lc-f-47a',
                      text: `Proforma ref No. ${lc.proformaRef || '—'}${lc.proformaDate ? ' · ' + fd(lc.proformaDate) : ''}`,
                      detail: `Proforma reference: extract the stated reference number and date. Must exactly match No. ${lc.proformaRef || '—'}${lc.proformaDate ? ' dated ' + fd(lc.proformaDate) : ''}. A wrong digit or wrong date is a common rejection reason.` },
                    { id: 'ci-importer', cite: 'lc-f-50',
                      text: `Importer name and address exact`,
                      detail: `Importer: extract the full name and address and confirm exact match to "${ap.name || '—'}${ap.address ? ', ' + ap.address : ''}". Different punctuation, abbreviation, or word order is a discrepancy.` },
                    { id: 'ci-regs', cite: 'lc-f-47a',
                      text: `BIN, TIN, IRC, HS code ${g.hsCode || '—'} present`,
                      detail: `Regulatory numbers: confirm BIN, TIN, IRC for ${ap.name || 'importer'} and TIN/VAT for ${ab.name || 'applicant bank'} all appear. Extract the HS code and confirm it matches ${g.hsCode || '—'} in full.` },
                    ...f47aChecks('commercialInvoice'),
                ]
            },
            {
                id: 'packingList', title: 'Packing List', copies: '1 original', group: 'enviro',
                desc: 'Required only by F47A cond. 05 — quantity, gross & net weight',
                checks: [
                    { id: 'pl-quantity',    cite: 'lc-f-45a',
                      text: `Quantity: ${(g.quantity || 0).toLocaleString()} ${g.quantityUnit || 'kg'}`,
                      detail: `Quantity: extract the net quantity and confirm it matches ${(g.quantity || 0).toLocaleString()} ${g.quantityUnit || 'kg'} and agrees with the commercial invoice and B/L.` },
                    { id: 'pl-grossnet',    cite: 'lc-f-47a',
                      text: `Gross AND net weight both stated`,
                      detail: `F47A condition 05: the packing list must indicate the QUANTITY, GROSS WEIGHT and NET WEIGHT of merchandise. Extract all three. Net weight must equal ${(g.quantity || 0).toLocaleString()} ${g.quantityUnit || 'kg'}; gross weight must be stated separately (a missing gross or net weight is a fail).` },
                    { id: 'pl-packages',    cite: 'lc-f-45a',
                      text: `Packages: ${g.packageCount || '?'} ${g.packageType || 'bales'}`,
                      detail: `Packing breakdown: confirm the package count is ${g.packageCount || '?'} ${g.packageType || 'bales'} and packing is export standard seaworthy.` },
                    { id: 'pl-blconsistent', cite: 'lc-f-47a',
                      text: `Weights & quantity consistent with the B/L`,
                      detail: `F47A condition 05 requires BOTH the packing list and the bill of lading to indicate quantity, gross and net weight — the figures must agree between the two documents.` },
                    ...f47aChecks('packingList'),
                ]
            },
            {
                id: 'billOfLading', title: 'Clean Shipped-on-Board Ocean B/L', copies: 'Full set (3/3 originals)', group: '3rdparty',
                desc: `To order of ${ab.name || '—'}`,
                checks: [
                    { id: 'bl-sob',        cite: 'lc-f-46a-billOfLading', text: `Shipped on board: extract the notation and confirm it includes the actual on-board date — "received for shipment" or no date is a fail` },
                    { id: 'bl-shipdate',   cite: 'lc-f-44c', text: `On-board date: extract the date and confirm it is on or before latest shipment date ${fd(lc.latestShipDate)} and not before LC opening date ${fd(lc.issuedDate)}` },
                    { id: 'bl-consignee',  cite: 'lc-f-46a-billOfLading', text: `Consignee: extract exact wording and confirm it matches the LC instruction — "to order of ${ab.name || '—'}" — any variation (direct consignment, wrong bank name) is a fail` },
                    { id: 'bl-notify',     cite: 'lc-f-46a-billOfLading', text: `Notify party 1: extract the name and address and confirm exact match to "${ap.name || '—'}${ap.address ? ', ' + ap.address : ''}" — any abbreviation or address variation is a flag` },
                    { id: 'bl-banknotify', cite: 'lc-f-46a-billOfLading', text: `Notify party 2: extract name and address and confirm it matches issuing bank "${ab.name || '—'}, ${ab.city || '—'}" as per LC F 46A` },
                    { id: 'bl-loading',    cite: 'lc-f-44a', text: `Port of loading: extract exact wording and confirm it matches "${p.loading || '—'}" — abbreviated or alternate port name is a discrepancy` },
                    { id: 'bl-discharge',  cite: 'lc-f-44b', text: `Port of discharge: extract exact wording and confirm it matches "${p.discharge || '—'}${p.finalDestination ? ' / ' + p.finalDestination : ''}" — not abbreviated` },
                    { id: 'bl-freight',    cite: 'lc-f-46a-billOfLading', text: `Freight: extract the freight notation — confirm it reads "Freight Prepaid" — "Freight Collect" or blank is a fail` },
                    { id: 'bl-container',  cite: 'lc-f-45a', text: `Container number: extract the container number and confirm it matches ${g.container || '—'} as per the shipping documents` },
                    { id: 'bl-weights',    cite: 'lc-f-46a-billOfLading', text: `Weights and quantity: extract gross weight, net weight, and package count — confirm ${g.packageCount || '?'} ${g.packageType || 'packages'} and ${(g.quantity || 0).toLocaleString()} ${g.quantityUnit || 'kg'} net` },
                    { id: 'bl-freetime',   cite: 'lc-f-47a', text: `Free time: confirm 14 days free time at discharge port is stated or evidenced on the B/L or attached certificate` },
                    { id: 'bl-banktax',    cite: 'lc-f-47a', text: `Bank tax numbers: confirm ${ab.name || 'applicant bank'} TIN No. and VAT Reg. No. appear on the B/L` },
                    { id: 'bl-clean',      cite: 'lc-f-46a-billOfLading', text: `Clean B/L: confirm there are no clauses noting damaged, inadequate, or suspect packaging — any such notation is a fail` },
                    ...f47aChecks('billOfLading'),
                ]
            },
            {
                id: 'certificateOfOrigin', title: 'Certificate of Origin', copies: '3 originals', group: '3rdparty',
                desc: `${g.origin || '—'} — issued by authorised certifying body`,
                checks: [
                    { id: 'co-origin',  cite: 'lc-f-46a-certificateOfOrigin', text: `Country of origin: extract the stated country and confirm it matches "${g.origin || '—'}" exactly` },
                    { id: 'co-body',    cite: 'lc-f-46a-certificateOfOrigin', text: `Issuing body: extract the certifying organisation name — must be an authorised chamber of commerce or government authority, not self-certified` },
                    { id: 'co-desc',    cite: 'lc-f-46a-certificateOfOrigin', text: `Goods description: extract the wording and confirm it is consistent with the commercial invoice description — any material difference is a flag` },
                    { id: 'co-hs',      cite: 'lc-f-47a', text: `HS code: extract the full code and confirm it matches ${g.hsCode || '—'} in full including all sub-headings — abbreviated code (e.g. 6002 instead of 6002.90.00) is a fail` },
                    { id: 'co-shipper', cite: 'lc-f-46a-certificateOfOrigin', text: `Shipper/exporter: extract name and address and confirm it matches the beneficiary (Enviroware Ltd) and is consistent with the B/L` },
                    { id: 'co-qty',     cite: 'lc-f-45a', text: `Quantity on COO: extract the stated quantity and confirm it matches the commercial invoice and B/L — any discrepancy in kg or package count is a flag` },
                    ...f47aChecks('certificateOfOrigin'),
                ]
            },
            {
                id: 'insuranceNotification', title: 'Insurance Notification', copies: '1 copy', group: 'email',
                desc: 'Applicant opens insurance — beneficiary to advise within 21 days',
                checks: [
                    { id: 'ins-note',       cite: 'lc-f-46a-insuranceNotification', text: "Insurance is applicant's responsibility — Enviroware advises only" },
                    { id: 'ins-21days',     cite: 'lc-f-46a-insuranceNotification', text: 'Notification sent within 21 days of shipment',
                      detail: `Timeliness: extract the date the insurance advice/notification was sent. Compare it to the Forward/Advise Deadline in the LC ground truth (shipment ${fd(lc.shipmentDate) || '(not recorded)'} + ${lc.presentationDays || 21} days). Pass if on or before that deadline. The advice does NOT need to restate the shipment date — the Hub already has it.` },
                    { id: 'ins-covernote',  cite: 'lc-f-46a-insuranceNotification', text: 'Cover note number stated on shipping/insurance advice' },
                    { id: 'ins-addressed',  cite: 'lc-f-46a-insuranceNotification', text: `Addressed to both applicant (${ap.name || '—'}) and the insurance company` },
                    { id: 'ins-copy',       cite: 'lc-f-46a-insuranceNotification', text: 'Copy of notification included with presentation documents' },
                    ...f47aChecks('insuranceNotification'),
                ]
            },
            {
                id: 'beneficiaryCertificate', title: "Beneficiary's Certificate of Conformity", copies: '1 original', group: 'enviro',
                desc: `References Proforma Invoice ${lc.proformaRef || '—'}`,
                checks: [
                    { id: 'bc-ref',      cite: 'lc-f-46a-beneficiaryCertificate', text: `Proforma reference: extract the stated ref/date and confirm it matches No. ${lc.proformaRef || '—'}${lc.proformaDate ? ' dated ' + fd(lc.proformaDate) : ''} — wrong ref or date is a discrepancy` },
                    { id: 'bc-quantity', cite: 'lc-f-45a', text: `Quantity: extract the certified quantity and confirm it matches ${(g.quantity || 0).toLocaleString()} ${g.quantityUnit || 'kg'} — any variance is a flag` },
                    { id: 'bc-freight',  cite: 'lc-f-44d', text: `Trade terms: extract the stated Incoterms/freight term and confirm it matches "${g.incoterms || '—'}" exactly — substitution (e.g. CPT vs CFR) is a fail` },
                    { id: 'bc-origin',   cite: 'lc-f-47a', text: `Origin marking: confirm that country of origin (${g.origin || '—'}) on packages is certified — extract exact wording` },
                    { id: 'bc-packingclause', cite: 'lc-f-47a', text: `Packing: extract the packing description and confirm it states exactly "export standard seaworthy packaging" — any paraphrase is a flag` },
                    ...f47aChecks('beneficiaryCertificate'),
                ]
            },
            {
                id: 'inspectionCertificate', title: 'Pre-Shipment Inspection Certificate', copies: '1 original', group: 'enviro',
                desc: 'Issued by Enviroware Ltd (self-certification)',
                checks: [
                    { id: 'pi-date',      cite: 'lc-f-44c', text: `Issue date: extract the certificate date and confirm it is before or on the shipment/B/L date and not before LC opening ${fd(lc.issuedDate)}` },
                    { id: 'pi-container', cite: 'lc-f-45a', text: `Container: extract the stated container number and confirm it matches ${g.container || '—'}` },
                    { id: 'pi-qty',       cite: 'lc-f-45a', text: `Quantity: extract certified quantity and confirm it matches ${(g.quantity || 0).toLocaleString()} ${g.quantityUnit || 'kg'} · ${g.packageCount || '?'} ${g.packageType || 'packages'}` },
                    { id: 'pi-lcref',     cite: 'lc-f-20',  text: `LC reference: confirm LC number #${lc.lcNumber} appears on the certificate` },
                    { id: 'pi-signed',    cite: 'lc-f-46a-inspectionCertificate', text: `Signatory: extract the name/title and confirm signed by an authorised representative of Enviroware Ltd` },
                    ...f47aChecks('inspectionCertificate'),
                ]
            },
            {
                id: 'applicantEmail', title: 'Applicant Documents Email', copies: '1 email + copy', group: 'email',
                desc: 'Full set of non-negotiable docs emailed to applicant within 21 days of shipment',
                checks: [
                    { id: 'apemail-21days',  cite: 'lc-f-47a', text: 'Email sent within 21 days of shipment',
                      detail: `Timeliness: extract the date the email was sent. Compare it to the Forward/Advise Deadline in the LC ground truth (shipment ${fd(lc.shipmentDate) || '(not recorded)'} + ${lc.presentationDays || 21} days). Pass if the email date is on or before that deadline. The email does NOT need to state the shipment date — the Hub already has it.` },
                    { id: 'apemail-fullset', cite: 'lc-f-46a-applicantEmail', text: 'Full set of non-negotiable documents attached (invoice, packing list, B/L, COO, certs)' },
                    { id: 'apemail-address', cite: 'lc-f-50', text: `Addressed to applicant: ${ap.name || '—'}` },
                    { id: 'apemail-copy',    cite: 'lc-f-47a', text: 'Copy of email printed and included with original presentation documents' },
                    ...f47aChecks('applicantEmail'),
                ]
            },
        ];
        _docs.forEach(d => d.checks.forEach(c => { c.tier = checkTier(c); }));
        return _docs;
    }

    const STANDARD_CONDITIONS = [
        { id: 'cond-01', text: 'LC number and date on all documents' },
        { id: 'cond-02', text: 'Importer details on all shipping docs (name, HS code, BIN, TIN, IRC, bank TIN/VAT)' },
        { id: 'cond-03', text: 'No documents dated before LC opening date' },
        { id: 'cond-04', text: 'Third-party documents acceptable — except commercial invoice and bill of exchange' },
        { id: 'cond-05', text: 'Packing list and B/L show quantity, gross weight, and net weight' },
        { id: 'cond-06', text: 'Discrepancy fee noted (USD 58 + SWIFT/mail USD 35)' },
        { id: 'cond-07', text: 'Country of origin on all packages — confirmed by beneficiary certificate' },
        { id: 'cond-08', text: 'Export standard seaworthy packing used — packing list must state exact wording: "export standard seaworthy packaging" (not "standard export seaworth" or similar)' },
        { id: 'cond-09', text: 'Non-negotiable copy docs emailed to applicant within 21 days of shipment' },
        { id: 'cond-10', text: 'Name, address, TIN, BIN, country of origin on ≥ 2% of packages' },
        { id: 'cond-11', text: 'B/L or certificate evidences 14 days free time at discharge port' },
        { id: 'cond-12', text: 'All documents in English' },
        { id: 'cond-13', text: 'No Israeli-flag vessel or UN-sanctioned country routing' },
        { id: 'cond-14', text: 'Transaction not under any active sanctions regime' },
        { id: 'cond-15', text: 'Full set of original docs couriered (DHL) to issuing bank' },
        { id: 'cond-16', text: 'Beneficiary certifies goods shipped per proforma invoice' },
        { id: 'cond-17', text: 'Minor typos acceptable — not in price, amount, qty, ports, or dates' },
        { id: 'cond-18', text: 'Goods are re-exported as stated in proforma invoice' },
        { id: 'cond-19', text: 'Shipment in stated FCL container configuration confirmed' },
        { id: 'cond-20', text: 'Temporary Import Policy conditions complied with (as applicable)' },
        { id: 'cond-21', text: 'Packing list gross weight consistent with bill of lading — weight discrepancies between docs are a common rejection reason' },
        { id: 'cond-22', text: 'All documents show importer name and address — omitting from any single document is a discrepancy' },
    ];


    // Section + short name per check id, for the grouped results pop-over.
    // F47A condition checks (f47a-*) are derived, not listed here.
    const RESULT_SECTIONS = ['References & dates', 'Parties & banks', 'Amounts & goods', 'Shipment details', 'Compliance & wording', 'LC special conditions'];
    const CHECK_META = {
        'draft-bank':       ['Parties & banks',      'Drawee bank'],
        'draft-drawee':     ['Parties & banks',      'Drawee name'],
        'draft-drawer':     ['Parties & banks',      'Drawer'],
        'draft-amount':     ['Amounts & goods',      'Amount'],
        'draft-lcref':      ['References & dates',   'LC number & date'],
        'draft-date':       ['References & dates',   'Draft date'],
        'draft-signed':     ['Compliance & wording', 'Signatures (2 originals)'],
        'ci-invoicedate':   ['References & dates',   'Invoice date'],
        'ci-total':         ['Amounts & goods',      'Total / FOB / freight'],
        'ci-unitprice':     ['Amounts & goods',      'Unit price'],
        'ci-wtinternal':    ['Amounts & goods',      'Net weight consistency'],
        'ci-goods':         ['Amounts & goods',      'Goods & packages'],
        'ci-incoterms':     ['Shipment details',     'Incoterms'],
        'ci-portloading':   ['Shipment details',     'Port of loading'],
        'ci-proforma':      ['References & dates',   'Proforma reference'],
        'ci-importer':      ['Parties & banks',      'Importer name & address'],
        'ci-regs':          ['Compliance & wording', 'BIN / TIN / IRC / HS code'],
        'pl-quantity':      ['Amounts & goods',      'Quantity'],
        'pl-grossnet':      ['Amounts & goods',      'Gross & net weight'],
        'pl-packages':      ['Amounts & goods',      'Packages'],
        'pl-blconsistent':  ['Amounts & goods',      'Consistent with B/L'],
        'bl-sob':           ['Shipment details',     'Shipped-on-board notation'],
        'bl-shipdate':      ['References & dates',   'On-board date'],
        'bl-consignee':     ['Parties & banks',      'Consignee'],
        'bl-notify':        ['Parties & banks',      'Notify party 1 (applicant)'],
        'bl-banknotify':    ['Parties & banks',      'Notify party 2 (bank)'],
        'bl-loading':       ['Shipment details',     'Port of loading'],
        'bl-discharge':     ['Shipment details',     'Port of discharge'],
        'bl-freight':       ['Shipment details',     'Freight prepaid'],
        'bl-container':     ['Amounts & goods',      'Container number'],
        'bl-weights':       ['Amounts & goods',      'Weights & packages'],
        'bl-freetime':      ['Shipment details',     'Free time (14 days)'],
        'bl-banktax':       ['Compliance & wording', 'Bank TIN / VAT'],
        'bl-clean':         ['Compliance & wording', 'Clean B/L'],
        'co-origin':        ['Amounts & goods',      'Country of origin'],
        'co-body':          ['Parties & banks',      'Issuing body'],
        'co-desc':          ['Amounts & goods',      'Goods description'],
        'co-hs':            ['Compliance & wording', 'HS code'],
        'co-shipper':       ['Parties & banks',      'Shipper / exporter'],
        'co-qty':           ['Amounts & goods',      'Quantity'],
        'ins-note':         ['Compliance & wording', 'Applicant-covered insurance'],
        'ins-21days':       ['References & dates',   '21-day notification'],
        'ins-covernote':    ['References & dates',   'Cover note number'],
        'ins-addressed':    ['Parties & banks',      'Addressees'],
        'ins-copy':         ['Compliance & wording', 'Copy with documents'],
        'bc-ref':           ['References & dates',   'Proforma reference'],
        'bc-quantity':      ['Amounts & goods',      'Quantity'],
        'bc-freight':       ['Shipment details',     'Trade terms'],
        'bc-origin':        ['Compliance & wording', 'Origin marking'],
        'bc-packingclause': ['Compliance & wording', 'Packing clause'],
        'pi-date':          ['References & dates',   'Issue date'],
        'pi-container':     ['Amounts & goods',      'Container number'],
        'pi-qty':           ['Amounts & goods',      'Quantity'],
        'pi-lcref':         ['References & dates',   'LC reference'],
        'pi-signed':        ['Parties & banks',      'Signatory'],
        'apemail-21days':   ['References & dates',   '21-day deadline'],
        'apemail-fullset':  ['Compliance & wording', 'Full document set'],
        'apemail-address':  ['Parties & banks',      'Addressed to applicant'],
        'apemail-copy':     ['Compliance & wording', 'Copy with documents'],
    };
    function checkMeta(c) {
        if (CHECK_META[c.id]) return { section: CHECK_META[c.id][0], name: CHECK_META[c.id][1] };
        if (c.id.startsWith('f47a-')) {
            const m = (c.cite || '').match(/lc-f47a-(\d+)/);
            return { section: 'LC special conditions', name: 'Condition ' + (m ? String(Number(m[1]) + 1).padStart(2, '0') : '—') };
        }
        return { section: 'Compliance & wording', name: (c.text || '').split(':')[0].slice(0, 40) };
    }

    // ── List view ─────────────────────────────────────────────────────────────

    async function renderList(container) {
        container.innerHTML = '<p class="lc-loading">Loading…</p>';
        let lcs;
        try {
            ({ lcs } = await apiFetch('/api/lc'));
        } catch (e) {
            container.innerHTML = `<p class="lc-error">Could not load LCs: ${esc(e.message)}</p>`;
            return;
        }

        const rows = lcs.map(lc => {
            const readyCount = Object.values(lc.docStatus || {}).filter(s => s === 'ready').length;
            const days = daysUntil(lc.expiryDate);
            const expCls = days === null ? '' : days < 0 ? 'lc-exp--crit' : days <= 21 ? 'lc-exp--warn' : '';
            return `
            <tr class="lc-list-row" data-id="${esc(lc.id)}" tabindex="0" role="button" aria-label="Open LC ${esc(lc.lcNumber)}">
                <td class="lc-list-ref"><span class="lc-mono">#${esc(lc.lcNumber)}</span></td>
                <td class="lc-list-party">${esc((lc.applicant || {}).name || '—')}</td>
                <td class="lc-list-amt lc-mono">${esc(fmtAmt(lc.currency, lc.amount))}</td>
                <td class="lc-list-exp ${expCls}">${esc(fmtDate(lc.expiryDate))}</td>
                <td class="lc-list-docs">
                    <span class="lc-docs-badge${readyCount === 8 ? ' lc-docs-badge--done' : ''}">${readyCount}/8 ready</span>
                </td>
                <td class="lc-list-ship lc-list-ship--sub">${lc.shipmentRef ? esc(lc.shipmentRef) : '<span class="lc-none">—</span>'}</td>
            </tr>`;
        }).join('');

        container.innerHTML = `
        <div class="orders-view-inner">
            <div class="lc-list-hd">
                <div>
                    <h1 class="lc-page-title">Letters of Credit</h1>
                    <p class="lc-page-sub">LC compliance tracker &amp; document checklist</p>
                </div>
                <a class="lc-btn-primary" href="#lc/new">+ New LC</a>
            </div>
            ${lcs.length === 0 ? '<p class="lc-empty">No LCs yet. <a href="#lc/new">Add one →</a></p>' : `
            <div class="lc-table-wrap">
                <table class="lc-list-table">
                    <thead><tr>
                        <th>LC Number</th>
                        <th>Applicant</th>
                        <th>Amount</th>
                        <th>Expiry</th>
                        <th>Documents</th>
                        <th>Shipment</th>
                    </tr></thead>
                    <tbody>${rows}</tbody>
                </table>
            </div>`}
        </div>`;

        container.querySelectorAll('.lc-list-row').forEach(row => {
            const open = () => { location.hash = 'lc/' + row.dataset.id; };
            row.addEventListener('click', open);
            row.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } });
        });
    }

    // ── Create view ───────────────────────────────────────────────────────────

    function fillFormFromFields(form, fields) {
        const MAP = {
            lcNumber: 'f-lcNumber', currency: 'f-currency', amount: 'f-amount',
            issuedDate: 'f-issuedDate', latestShipDate: 'f-latestShipDate', estimatedShipDate: 'f-estimatedShipDate',
            expiryDate: 'f-expiryDate', presentationDays: 'f-presentationDays',
            governedBy: 'f-governedBy', applicantName: 'f-applicantName',
            applicantAddress: 'f-applicantAddress', applicantBankName: 'f-applicantBankName',
            applicantBankCity: 'f-applicantBankCity', applicantBankSwift: 'f-applicantBankSwift',
            advisingBankName: 'f-advisingBankName', advisingBankCity: 'f-advisingBankCity',
            goodsDescription: 'f-goodsDescription', hsCode: 'f-hsCode', origin: 'f-origin',
            packageCount: 'f-packageCount', packageType: 'f-packageType',
            quantity: 'f-quantity', quantityUnit: 'f-quantityUnit', unitPrice: 'f-unitPrice',
            container: 'f-container', incoterms: 'f-incoterms',
            portLoading: 'f-portLoading', portDischarge: 'f-portDischarge', portFinal: 'f-portFinal',
            proformaRef: 'f-proformaRef', proformaDate: 'f-proformaDate',
            insuranceContactName: 'f-insuranceContactName',
            insuranceEmail: 'f-insuranceEmail',
            insuranceCoverNote: 'f-insuranceCoverNote',
            insuranceClauseText: 'f-insuranceClauseText',
            applicantEmail: 'f-applicantEmail',
        };
        for (const [key, id] of Object.entries(MAP)) {
            const val = fields[key];
            if (val === null || val === undefined) continue;
            const el = form.querySelector('#' + id);
            if (el) el.value = String(val);
        }
    }

    async function renderCreate(container) {
        const shipRef = _pendingShipRef || '';
        const shipId  = _pendingShipId  || '';
        _pendingShipRef = null;
        _pendingShipId  = null;

        const UPLOAD_SVG = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>`;

        container.innerHTML = `
        <div class="orders-view-inner">
            <div class="lc-detail-hd">
                <a class="lc-back" href="#lc">← Letters of Credit</a>
                <span class="lc-save-status">New Letter of Credit</span>
            </div>

            <div class="lc-upload-strip" id="lc-upload-zone" role="button" tabindex="0"
                 aria-label="Upload MT700 PDF to auto-fill form">
                <input type="file" id="lc-file-input" accept=".pdf,application/pdf" hidden>
                <span class="lc-upload-strip-icon">${UPLOAD_SVG}</span>
                <div class="lc-upload-strip-body">
                    <span class="lc-upload-prompt">Upload MT700 PDF to auto-fill</span>
                    <span class="lc-upload-hint">Drop here, or click to browse</span>
                </div>
                <div class="lc-extract-status" id="lc-extract-status" hidden></div>
            </div>

            <form id="lc-create-form" class="lc-create-body" autocomplete="off">

                <div class="lc-checker-main">

                    <div class="lc-scard">
                        <div class="lc-scard-title">LC Identity</div>
                        <div class="lc-form-grid">
                            <div class="lc-field" style="grid-column:1/-1">
                                <label class="lc-label" for="f-lcNumber">LC Number <span class="lc-req">*</span></label>
                                <input class="lc-input lc-mono" id="f-lcNumber" name="lcNumber" required placeholder="e.g. 320126011494">
                            </div>
                            <div class="lc-field">
                                <label class="lc-label" for="f-currency">Currency</label>
                                <select class="lc-input" id="f-currency" name="currency">
                                    <option value="USD" selected>USD</option>
                                    <option value="EUR">EUR</option>
                                    <option value="GBP">GBP</option>
                                    <option value="NZD">NZD</option>
                                </select>
                            </div>
                            <div class="lc-field">
                                <label class="lc-label" for="f-amount">Amount <span class="lc-req">*</span></label>
                                <input class="lc-input lc-mono" id="f-amount" name="amount" type="number" step="0.01" min="0" required placeholder="0.00">
                            </div>
                            <div class="lc-field">
                                <label class="lc-label" for="f-issuedDate">Issued Date</label>
                                <input class="lc-input" id="f-issuedDate" name="issuedDate" type="date">
                            </div>
                            <div class="lc-field">
                                <label class="lc-label" for="f-latestShipDate">Latest Ship Date</label>
                                <input class="lc-input" id="f-latestShipDate" name="latestShipDate" type="date">
                            </div>
                            <div class="lc-field">
                                <label class="lc-label" for="f-estimatedShipDate">Est. Ship Date</label>
                                <input class="lc-input" id="f-estimatedShipDate" name="estimatedShipDate" type="date">
                            </div>
                            <div class="lc-field">
                                <label class="lc-label" for="f-expiryDate">Expiry Date</label>
                                <input class="lc-input" id="f-expiryDate" name="expiryDate" type="date">
                            </div>
                            <div class="lc-field">
                                <label class="lc-label" for="f-presentationDays">Presentation Days</label>
                                <input class="lc-input lc-mono" id="f-presentationDays" name="presentationDays" type="number" min="1" value="21">
                            </div>
                            <div class="lc-field">
                                <label class="lc-label" for="f-governedBy">Governed By</label>
                                <input class="lc-input" id="f-governedBy" name="governedBy" value="UCP 600">
                            </div>
                        </div>
                    </div>

                    <div class="lc-scard">
                        <div class="lc-scard-title">Goods</div>
                        <div class="lc-form-grid">
                            <div class="lc-field" style="grid-column:1/-1">
                                <label class="lc-label" for="f-goodsDescription">Description</label>
                                <textarea class="lc-input lc-textarea" id="f-goodsDescription" name="goodsDescription" rows="2" placeholder="e.g. Knitted nylon stocking material (toeclip)"></textarea>
                            </div>
                            <div class="lc-field">
                                <label class="lc-label" for="f-hsCode">HS Code</label>
                                <input class="lc-input lc-mono" id="f-hsCode" name="hsCode" placeholder="0000.00.00">
                            </div>
                            <div class="lc-field">
                                <label class="lc-label" for="f-origin">Origin Country</label>
                                <input class="lc-input" id="f-origin" name="origin" placeholder="e.g. Italy">
                            </div>
                            <div class="lc-field">
                                <label class="lc-label" for="f-packageCount">Package Count</label>
                                <input class="lc-input lc-mono" id="f-packageCount" name="packageCount" type="number" min="0" placeholder="40">
                            </div>
                            <div class="lc-field">
                                <label class="lc-label" for="f-packageType">Package Type</label>
                                <input class="lc-input" id="f-packageType" name="packageType" value="bales" placeholder="bales / cartons / pallets">
                            </div>
                            <div class="lc-field">
                                <label class="lc-label" for="f-quantity">Quantity</label>
                                <input class="lc-input lc-mono" id="f-quantity" name="quantity" type="number" step="0.01" min="0" placeholder="18754.00">
                            </div>
                            <div class="lc-field">
                                <label class="lc-label" for="f-quantityUnit">Unit</label>
                                <select class="lc-input" id="f-quantityUnit" name="quantityUnit">
                                    <option value="kg" selected>kg</option>
                                    <option value="mt">mt</option>
                                    <option value="units">units</option>
                                    <option value="pcs">pcs</option>
                                </select>
                            </div>
                            <div class="lc-field">
                                <label class="lc-label" for="f-unitPrice">Unit Price</label>
                                <input class="lc-input lc-mono" id="f-unitPrice" name="unitPrice" type="number" step="0.0001" min="0" placeholder="1.18">
                            </div>
                            <div class="lc-field">
                                <label class="lc-label" for="f-container">Container</label>
                                <input class="lc-input" id="f-container" name="container" placeholder="e.g. 1×40 FCL">
                            </div>
                            <div class="lc-field" style="grid-column:1/-1">
                                <label class="lc-label" for="f-incoterms">Incoterms</label>
                                <input class="lc-input" id="f-incoterms" name="incoterms" placeholder="e.g. CPT ICD Kamlapur, Dhaka via Chattogram (Incoterms 2020)">
                            </div>
                        </div>
                    </div>

                </div>

                <div class="lc-create-sidebar">

                    <div class="lc-scard">
                        <div class="lc-scard-title">Parties</div>
                        <div class="lc-form-grid lc-form-grid--col1">
                            <div class="lc-field">
                                <label class="lc-label" for="f-applicantName">Applicant <span class="lc-req">*</span></label>
                                <input class="lc-input" id="f-applicantName" name="applicantName" required placeholder="e.g. J.P.S. Enterprise">
                            </div>
                            <div class="lc-field">
                                <label class="lc-label" for="f-applicantAddress">Applicant Address</label>
                                <input class="lc-input" id="f-applicantAddress" name="applicantAddress" placeholder="City, Country">
                            </div>
                            <div class="lc-field">
                                <label class="lc-label" for="f-applicantEmail">Applicant Email</label>
                                <input class="lc-input" id="f-applicantEmail" name="applicantEmail" type="email" placeholder="e.g. BADIULALAM082@GMAIL.COM">
                            </div>
                            <div class="lc-field">
                                <label class="lc-label" for="f-applicantBankName">Issuing Bank</label>
                                <input class="lc-input" id="f-applicantBankName" name="applicantBankName" placeholder="e.g. SBAC Bank PLC">
                            </div>
                            <div class="lc-field">
                                <label class="lc-label" for="f-applicantBankCity">Bank City</label>
                                <input class="lc-input" id="f-applicantBankCity" name="applicantBankCity" placeholder="e.g. Dhaka, BD">
                            </div>
                            <div class="lc-field">
                                <label class="lc-label" for="f-applicantBankSwift">Bank SWIFT</label>
                                <input class="lc-input lc-mono" id="f-applicantBankSwift" name="applicantBankSwift" placeholder="XXXXBDDH">
                            </div>
                            <div class="lc-field">
                                <label class="lc-label" for="f-advisingBankName">Advising Bank</label>
                                <input class="lc-input" id="f-advisingBankName" name="advisingBankName" value="ANZ Bank NZ">
                            </div>
                            <div class="lc-field">
                                <label class="lc-label" for="f-advisingBankCity">Advising Bank City</label>
                                <input class="lc-input" id="f-advisingBankCity" name="advisingBankCity" value="Wellington">
                            </div>
                        </div>
                    </div>

                    <div class="lc-scard">
                        <div class="lc-scard-title">Routing &amp; References</div>
                        <div class="lc-form-grid lc-form-grid--col1">
                            <div class="lc-field">
                                <label class="lc-label" for="f-portLoading">Port of Loading</label>
                                <input class="lc-input" id="f-portLoading" name="portLoading" placeholder="e.g. Any port of Italy">
                            </div>
                            <div class="lc-field">
                                <label class="lc-label" for="f-portDischarge">Port of Discharge</label>
                                <input class="lc-input" id="f-portDischarge" name="portDischarge" placeholder="e.g. Chattogram Sea Port">
                            </div>
                            <div class="lc-field">
                                <label class="lc-label" for="f-portFinal">Final Destination</label>
                                <input class="lc-input" id="f-portFinal" name="portFinal" placeholder="e.g. ICD Kamlapur, Dhaka">
                            </div>
                            <div class="lc-field">
                                <label class="lc-label" for="f-proformaRef">Proforma Ref</label>
                                <input class="lc-input lc-mono" id="f-proformaRef" name="proformaRef" placeholder="e.g. 101/2026">
                            </div>
                            <div class="lc-field">
                                <label class="lc-label" for="f-proformaDate">Proforma Date</label>
                                <input class="lc-input" id="f-proformaDate" name="proformaDate" type="date">
                            </div>
                            <div class="lc-field">
                                <label class="lc-label" for="f-shipmentRef">Linked Shipment</label>
                                <input class="lc-input" id="f-shipmentRef" name="shipmentRef" placeholder="e.g. Shipment #40" value="${esc(shipRef)}">
                                <input type="hidden" name="linkedShipmentId" value="${esc(shipId)}">
                            </div>
                        </div>
                    </div>

                    <div class="lc-scard">
                        <div class="lc-scard-title">Insurance Contact</div>
                        <div class="lc-form-grid lc-form-grid--col1">
                            <div class="lc-field">
                                <label class="lc-label" for="f-insuranceContactName">Contact Name</label>
                                <input class="lc-input" id="f-insuranceContactName" name="insuranceContactName" placeholder="e.g. Paul">
                            </div>
                            <div class="lc-field">
                                <label class="lc-label" for="f-insuranceEmail">Insurance Email</label>
                                <input class="lc-input" id="f-insuranceEmail" name="insuranceEmail" type="email" placeholder="e.g. badiulalam082@gmail.com">
                            </div>
                            <div class="lc-field">
                                <label class="lc-label" for="f-insuranceCoverNote">Cover Note No.</label>
                                <input class="lc-input lc-mono" id="f-insuranceCoverNote" name="insuranceCoverNote" placeholder="e.g. GIL/MIR/MC-00555/10/2025">
                            </div>
                            <div class="lc-field">
                                <label class="lc-label" for="f-insuranceClauseText">LC Insurance Clause</label>
                                <textarea class="lc-input lc-textarea" id="f-insuranceClauseText" name="insuranceClauseText" rows="4" placeholder="Paste the insurance clause from the LC (Field 47A)…"></textarea>
                            </div>
                        </div>
                    </div>

                    <div class="lc-create-actions">
                        <button type="submit" class="lc-btn-primary" id="lc-submit-btn">Create LC</button>
                        <a class="lc-btn-ghost" href="#lc">Cancel</a>
                    </div>
                    <p class="lc-form-error" id="lc-form-error" hidden></p>

                </div>

            </form>
        </div>`;

        const form    = container.querySelector('#lc-create-form');
        const zone    = container.querySelector('#lc-upload-zone');
        const fileIn  = container.querySelector('#lc-file-input');
        const statusEl = container.querySelector('#lc-extract-status');

        function showExtractStatus(type, msg) {
            statusEl.hidden = false;
            statusEl.className = 'lc-extract-status lc-extract-status--' + type;
            const icon = type === 'loading' ? '' : type === 'ok' ? '✓ ' : '✗ ';
            statusEl.textContent = (type === 'loading'
                ? '⏳ ' : icon) + msg;
        }

        async function handleUpload(file) {
            if (!file.name.endsWith('.pdf') && !file.type.includes('pdf')) {
                showExtractStatus('error', 'Please upload a PDF file');
                return;
            }
            showExtractStatus('loading', 'Reading document…');
            zone.classList.add('lc-upload-strip--busy');

            try {
                // Encode PDF to base64 in the browser — Workers have strict CPU limits
                const base64 = await new Promise((resolve, reject) => {
                    const reader = new FileReader();
                    reader.onload = () => resolve(reader.result.split(',')[1]);
                    reader.onerror = () => reject(new Error('Failed to read file'));
                    reader.readAsDataURL(file);
                });

                showExtractStatus('loading', 'Extracting fields with AI…');
                const res = await fetch('/api/lc-extract', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ data: base64, mediaType: 'application/pdf' }),
                });
                const ct = res.headers.get('content-type') || '';
                if (!ct.includes('json')) {
                    const preview = (await res.text()).slice(0, 200).replace(/\s+/g, ' ');
                    throw new Error(`HTTP ${res.status} — ${preview}`);
                }
                const json = await res.json();
                if (!json.ok) throw new Error(json.error || 'Extraction failed');
                if (!json.fields) throw new Error('No fields returned by extraction service');
                fillFormFromFields(form, json.fields);
                const num = json.fields.lcNumber || 'document';
                showExtractStatus('ok', `Fields populated from LC #${num}`);
                zone.classList.remove('lc-upload-strip--busy');
                form.scrollIntoView({ behavior: 'smooth', block: 'start' });
            } catch (err) {
                showExtractStatus('error', err.message || 'Failed to extract fields');
                zone.classList.remove('lc-upload-strip--busy');
            }
        }

        zone.addEventListener('click', () => fileIn.click());
        zone.addEventListener('keydown', e => {
            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileIn.click(); }
        });
        zone.addEventListener('dragover', e => {
            e.preventDefault();
            zone.classList.add('lc-upload-strip--drag');
        });
        zone.addEventListener('dragleave', e => {
            if (!zone.contains(e.relatedTarget)) zone.classList.remove('lc-upload-strip--drag');
        });
        zone.addEventListener('drop', e => {
            e.preventDefault();
            zone.classList.remove('lc-upload-strip--drag');
            const file = e.dataTransfer.files[0];
            if (file) handleUpload(file);
        });
        fileIn.addEventListener('change', () => {
            if (fileIn.files[0]) handleUpload(fileIn.files[0]);
        });

        form.addEventListener('submit', async e => {
            e.preventDefault();
            const btn = container.querySelector('#lc-submit-btn');
            btn.disabled = true;
            btn.textContent = 'Creating…';
            const errEl = container.querySelector('#lc-form-error');
            errEl.hidden = true;

            const data = Object.fromEntries(new FormData(e.target).entries());
            try {
                const created = await apiFetch('/api/lc', {
                    method: 'POST',
                    body: JSON.stringify(data),
                });
                location.hash = 'lc/' + created.id;
            } catch (err) {
                errEl.textContent = err.message;
                errEl.hidden = false;
                btn.disabled = false;
                btn.textContent = 'Create LC';
            }
        });
    }

    // ── Pending context (set by callers before navigating to #lc/new) ────────
    let _pendingShipRef = null;   // e.g. "Shipment #40" (display label)
    let _pendingShipId  = null;   // e.g. "moqkexin47pa" (import shipment KV id)

    // ── Detail / checker view ─────────────────────────────────────────────────

    let _saveTimer      = null;
    let _pending        = {};
    let _activeLcId     = null;
    let _driveFolderUrl = '';       // current LC's linked Drive folder URL
    const _checkBase64  = new Map(); // docId → base64 from most recent check

    // Drive foldering + filename convention. Files go into a per-shipment folder
    // inside the linked Drive folder, named e.g. "Shipment 42", with structured
    // filenames like "42_CertificateOfOrigin_310726.pdf".
    function lcShipmentFolder(lc) {
        const ref = (lc.shipmentRef || '').trim();
        if (ref) return ref;                                  // "Shipment 42"
        return lc.lcNumber ? 'LC ' + lc.lcNumber : 'LC ' + lc.id;
    }
    function lcShipNum(lc) {
        const m = (lc.shipmentRef || '').match(/(\d+)/);
        return m ? m[1] : (lc.lcNumber || lc.id);
    }
    function lcStructuredFilename(lc, docId, origName) {
        const doc = String(docId || 'Document');
        const pascal = doc.charAt(0).toUpperCase() + doc.slice(1);
        const d = new Date();
        const ddmmyy = String(d.getDate()).padStart(2, '0')
            + String(d.getMonth() + 1).padStart(2, '0')
            + String(d.getFullYear()).slice(-2);
        const extM = String(origName || '').match(/\.[A-Za-z0-9]+$/);
        return `${lcShipNum(lc)}_${pascal}_${ddmmyy}${extM ? extM[0] : '.pdf'}`;
    }

    // ── Detail: the LC as steps 6–10 of its shipment ──────────────────────
    // Carries on from the Export documents tab (steps 1–5): our proforma
    // invoice becomes the commercial invoice, the draft packing list the
    // final one, and both go to ANZ with the bill of lading, the certificate
    // of origin and the notices. Same layout as that tab: one row per step
    // (status, checks, buttons), details open on click, explanations in
    // tooltips; the first unfinished step glows orange, finished ones green.
    // Opened from a shipment it sits in the shipment's Letter of Credit tab
    // (renderShipmentTab); #lc/<id> shows it alone for an LC with no shipment.
    const LC_STEPS = { 6: 'The letter of credit', 7: 'Our documents', 8: 'Shipping documents', 9: 'Within 21 days of shipment', 10: 'Present to ANZ' };
    const LC_STEP_SHORT = { 6: 'The LC', 7: 'Our documents', 8: 'Shipping documents', 9: 'Notices', 10: 'Present to ANZ' };
    const LC_STEP_KEYS = ['6', '7', '8', '9', '10'];
    const LC_STEP_DOCS = {
        7: ['commercialInvoice', 'packingList', 'beneficiaryCertificate', 'inspectionCertificate', 'draft'],
        8: ['billOfLading', 'certificateOfOrigin'],
        9: ['insuranceNotification', 'applicantEmail'],
    };
    const LC_DOC_NAMES = {
        commercialInvoice: 'Commercial invoice', packingList: 'Final packing list', beneficiaryCertificate: "Beneficiary's certificate",
        inspectionCertificate: 'Pre-shipment inspection certificate', draft: 'Draft at sight', billOfLading: 'Bill of lading',
        certificateOfOrigin: 'Certificate of origin', insuranceNotification: 'Insurance notice', applicantEmail: 'Copy documents to the applicant',
    };
    const STAT_ICON = { done: '✓', attention: '!', open: '○', waiting: '…' };
    const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const escA = s => esc(s).replace(/"/g, '&quot;');
    const tipA = t => (t ? ` data-tip="${escA(t)}"` : '');
    const infoI = t => (t ? `<span class="sd-info" tabindex="0"${tipA(t)} aria-label="${escA(t)}">i</span>` : '');
    const dayLabel = ymd => { const m = String(ymd || '').match(/^(\d{4})-(\d{2})-(\d{2})/); return m ? `${Number(m[3])} ${MON[Number(m[2]) - 1]} ${m[1]}` : ''; };
    const nzDay = iso => new Date(iso).toLocaleDateString('en-CA', { timeZone: 'Pacific/Auckland' });
    const nzToday = () => nzDay(Date.now());
    const daysFrom = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000);
    const addDaysUtc = (ymd, n) => { const d = new Date(ymd + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
    const lcIsRead = lc => !!(lc.issuedDate && lc.expiryDate && Number(lc.amount) > 0);
    const presentBy = lc => (lc.shipmentDate ? addDaysUtc(lc.shipmentDate, Number(lc.presentationDays) || 21) : '');

    // Open sections per LC, kept across redraws.
    const _lcOpen = new Map();
    // The LC on screen. Lookups go through it: a page left behind (the
    // standalone LC page, hidden) can still hold elements with the same ids.
    let _lcRoot = null;
    const lcEl = id => (_lcRoot && _lcRoot.isConnected ? _lcRoot.querySelector('#' + CSS.escape(id)) : null);

    // Header control for the ANZ presentation ("claim") form — a per-LC link,
    // completed for each LC. Just a link; we don't rebuild the form.
    function claimFormControl(lc) {
        if (lc.claimFormUrl) {
            return `<a href="${escA(lc.claimFormUrl)}" target="_blank" rel="noopener" class="btn-secondary btn-sm">ANZ claim form ↗</a>`
                + `<button class="btn-link" id="lc-claimform-change" type="button">Change</button>`;
        }
        return `<button class="btn-secondary btn-sm" id="lc-claimform-add" type="button"${tipA("Link the completed ANZ Export Documentary Credit Presentation Form for this LC")}>+ ANZ claim form</button>`;
    }

    function driveFolderControl(url) {
        return url
            ? `<a href="${escA(url)}" target="_blank" rel="noopener" class="btn-link">Drive folder ↗</a> <button class="btn-link lc2-muted-link" id="lc-drive-change-btn" type="button">Change</button>`
            : `<button class="btn-link" id="lc-drive-add-btn" type="button"${tipA('Uploaded documents are copied into this Drive folder')}>Link Drive folder</button>`;
    }

    // Scroll the LC reference to a clause anchor WITHOUT changing the URL hash
    // (a hash change would trigger the SPA router and navigate away). Tolerates
    // cite/anchor id variants, e.g. lc-f-46a-<doc> → lcref-46a-<doc> → lc-f-46a.
    // The LC text sits in a collapsed section: open it first.
    function scrollToClause(cite) {
        const tries = [];
        if (cite) {
            tries.push(cite);
            const m46 = cite.match(/^lc-f-46a-(.+)$/);
            if (m46) tries.push('lcref-46a-' + m46[1], 'lc-f-46a');
            tries.push(cite.replace(/-[a-z0-9]+$/i, '')); // strip trailing -suffix to the base field
        }
        tries.push('lc-raw-section');
        let el = null;
        for (const t of tries) { if (t) { el = lcEl(t); if (el) break; } }
        if (!el) return;
        const body = el.closest('.sd-sec-body');
        if (body && body.hidden) {
            body.hidden = false;
            const key = body.dataset.lcSec;
            const caret = _lcRoot && _lcRoot.querySelector(`[data-lc-toggle="${key}"] .sd-caret`);
            if (caret) caret.textContent = '▾';
            if (_activeLcId && _lcOpen.get(_activeLcId)) _lcOpen.get(_activeLcId).add(key);
        }
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        el.classList.add('lc-clause-flash');
        setTimeout(() => el.classList.remove('lc-clause-flash'), 2200);
    }

    function scheduleChecksave(id) {
        clearTimeout(_saveTimer);
        _saveTimer = setTimeout(async () => {
            if (!Object.keys(_pending).length) return;
            const payload = { ..._pending };
            _pending = {};
            const statusEl = lcEl('lc-save-status');
            if (statusEl) statusEl.textContent = 'Saving…';
            try {
                await apiFetch('/api/lc/' + id, { method: 'PATCH', body: JSON.stringify(payload) });
                if (statusEl) { statusEl.textContent = 'Saved'; setTimeout(() => { if (statusEl) statusEl.textContent = ''; }, 1500); }
            } catch (_) {
                if (statusEl) statusEl.textContent = 'Save failed';
            }
        }, 700);
    }

    function docLinkIcon(url) {
        if (!url) return '';
        if (url.includes('docs.google.com/spreadsheets'))
            return `<svg width="12" height="12" viewBox="0 0 16 16"><rect width="16" height="16" rx="2" fill="#34a853"/><line x1="3" y1="5" x2="13" y2="5" stroke="white" stroke-width="1.5"/><line x1="3" y1="8" x2="13" y2="8" stroke="white" stroke-width="1.5"/><line x1="3" y1="11" x2="9" y2="11" stroke="white" stroke-width="1.5"/></svg>`;
        if (url.includes('docs.google.com/document'))
            return `<svg width="12" height="12" viewBox="0 0 16 16"><rect width="16" height="16" rx="2" fill="#4285f4"/><line x1="3" y1="5" x2="13" y2="5" stroke="white" stroke-width="1.5"/><line x1="3" y1="8" x2="13" y2="8" stroke="white" stroke-width="1.5"/><line x1="3" y1="11" x2="9" y2="11" stroke="white" stroke-width="1.5"/></svg>`;
        if (url.includes('drive.google.com') || url.includes('docs.google.com'))
            return `<svg width="12" height="12" viewBox="0 0 16 16"><rect width="16" height="16" rx="2" fill="#fbbc04"/><line x1="3" y1="5" x2="13" y2="5" stroke="white" stroke-width="1.5"/><line x1="3" y1="8" x2="13" y2="8" stroke="white" stroke-width="1.5"/><line x1="3" y1="11" x2="9" y2="11" stroke="white" stroke-width="1.5"/></svg>`;
        return `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 13v6a2 2 0 01-2 2H5a2 2 0 01-2-2V8a2 2 0 012-2h6"/><polyline points="15,3 21,3 21,9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>`;
    }

    // One document's check state: accepted by hand, or its last AI check.
    function lcDocState(lc, docDef) {
        if ((lc.manualAccepts || {})[docDef.id]) return { kind: 'accepted', done: true };
        const saved = (lc.aiChecks || {})[docDef.id];
        const res = saved && Array.isArray(saved.results) ? saved.results : [];
        if (!res.length) return { kind: 'none', done: false };
        const fail = res.filter(r => r.result === 'fail'), flag = res.filter(r => r.result === 'flag');
        const pass = res.length - fail.length - flag.length;
        const kind = fail.length ? 'fail' : flag.length ? 'flag' : saved.draft ? 'draft' : 'pass';
        return { kind, done: kind === 'pass', fail, flag, pass, saved };
    }

    // ✗ 1 · ! 1 · ✓ 7 — click opens the document (results, requirements, files).
    function lcCheckChip(docDef, st) {
        if (st.kind === 'accepted') return `<button type="button" class="sd-cc" data-open-doc="${docDef.id}"${tipA('Accepted by hand. Click for details')}><span class="sd-cc-ok">✓ Accepted</span></button>`;
        if (st.kind === 'none') return '<span class="sd-muted">Not checked yet</span>';
        const nameOf = r => { const c = docDef.checks.find(x => x.id === r.checkId); return c ? checkMeta(c).name : (r.checkId || 'check'); };
        const issues = [...st.fail.map(r => '✗ ' + nameOf(r)), ...st.flag.map(r => '! ' + nameOf(r))];
        const parts = [st.fail.length && `<span class="sd-cc-fail">✗ ${st.fail.length}</span>`, st.flag.length && `<span class="sd-cc-warn">! ${st.flag.length}</span>`, st.pass && `<span class="sd-cc-ok">✓ ${st.pass}</span>`].filter(Boolean).join('');
        const s = st.saved;
        const checked = s.checkedAt ? ', checked ' + dayLabel(nzDay(s.checkedAt)) : '';
        const tip = (issues.length ? issues.join(' · ') : `All ${st.pass} checks passed`) + ` (${s.draft ? 'draft' : 'final'}${s.filename ? ' ' + s.filename : ''}${checked}). Click for details`;
        return `<button type="button" class="sd-cc" data-open-doc="${docDef.id}"${tipA(tip)}>${parts}</button>`
            + (s.draft ? `<span class="sd-wait"${tipA('Checked on a draft. Upload the final to finish')}>Draft copy</span>` : '');
    }

    function lcConditions(lc) {
        const general = (lc.f47aConditions || [])
            .filter(c => !c.docId || c.docId === 'general')
            .map((c, i) => ({ id: `f47a-general-${i}`, text: c.text }));
        return [...STANDARD_CONDITIONS, ...general];
    }

    // The shipment's "LC presented" / "Shipped" stages (Overview), when ticked.
    function presentedFrom(ship) {
        const m = ((ship && ship.milestones) || []).find(x => /lc.*present|presented/i.test(x.label || ''));
        return m && m.done ? { date: m.date || '' } : null;
    }
    function shippedFrom(ship) {
        const m = ((ship && ship.milestones) || []).find(x => /shipped|left italy/i.test(x.label || ''));
        return m && m.done && /^\d{4}-\d{2}-\d{2}$/.test(m.date || '') ? { date: m.date } : null;
    }

    // Status of steps 6–10: { kind: done | attention | open | waiting, text, tip }.
    function lcStatus(ctx) {
        const { lc, docs, xd } = ctx;
        const today = nzToday();
        const read = lcIsRead(lc);
        const byId = Object.fromEntries(docs.map(d => [d.id, d]));
        const s = {};
        const cross = ((xd && xd.lcChecks) || []).filter(c => c.ok === false && !c.dismissed);
        s[6] = !read ? { kind: 'open', text: 'Upload the LC PDF', tip: "JPS's bank sends the LC. Reading its PDF fills in the dates and what every document must say." }
            : cross.length ? { kind: 'attention', text: 'Differs from our documents', tip: cross.map(c => `${c.title}: ${c.detail}`).join(' · ') }
            : { kind: 'done', text: 'Issued ' + dayLabel(lc.issuedDate) };
        for (const k of [7, 8, 9]) {
            const ids = LC_STEP_DOCS[k].filter(id => byId[id]);
            const states = ids.map(id => [id, lcDocState(lc, byId[id])]);
            const done = states.filter(([, x]) => x.done).length;
            const bad = states.filter(([, x]) => x.kind === 'fail' || x.kind === 'flag');
            if (!read) s[k] = { kind: 'waiting', text: 'Waiting for the LC', tip: 'Upload the LC PDF in step 6 first. It sets what each document must say.' };
            else if (done === ids.length) s[k] = { kind: 'done', text: `All ${ids.length} checked` };
            else if (bad.length) s[k] = { kind: 'attention', text: `${bad.length} to fix`, tip: bad.map(([id]) => LC_DOC_NAMES[id]).join(' · ') };
            else s[k] = { kind: 'open', text: `${done} of ${ids.length} checked` };
        }
        // The notices run on the clock from the shipment date.
        if (read && s[9].kind !== 'done') {
            const due = presentBy(lc);
            if (!due) s[9] = { kind: 'waiting', text: 'After shipment', tip: 'Due within 21 days of the shipment date. Enter it in step 6.' };
            else if (s[9].kind === 'open') s[9] = today > due
                ? { kind: 'attention', text: 'Was due ' + dayLabel(due), tip: `${s[9].text}. Both were due 21 days after shipment.` }
                : { kind: 'open', text: 'Due ' + dayLabel(due), tip: `${s[9].text}. Due 21 days after shipment.` };
        }
        const conds = lcConditions(lc);
        const condDone = conds.filter(c => (lc.condChecks || {})[c.id]).length;
        const docsDone = [7, 8, 9].every(k => s[k].kind === 'done');
        if (!read) s[10] = { kind: 'waiting', text: 'Waiting for the LC' };
        else if (ctx.presented) s[10] = { kind: 'done', text: 'Presented' + (ctx.presented.date ? ' ' + dayLabel(ctx.presented.date) : ''), tip: "From the shipment's LC presented stage on the Overview." };
        else if (lc.expiryDate && today > lc.expiryDate) s[10] = { kind: 'attention', text: 'LC expired ' + dayLabel(lc.expiryDate), tip: ctx.embedded ? "If it was presented in time, mark it presented below with the date it went to ANZ." : '' };
        else if (docsDone && condDone === conds.length) s[10] = { kind: 'open', text: 'Ready to present', tip: ctx.embedded ? 'Mark it presented below once ANZ has the documents.' : '' };
        else s[10] = { kind: 'open', text: `${condDone} of ${conds.length} conditions confirmed`, tip: docsDone ? '' : 'Steps 7–9 also need every document checked.' };
        return s;
    }

    // ── Section parts: { n, title, info, stat, meta, actions, always, body } ──
    function lcKv(rows) {
        return `<dl class="lc2-kv">${rows.filter(Boolean).map(([k, v, mono]) => `<div><dt>${esc(k)}</dt><dd${mono ? ' class="lc-mono"' : ''}>${esc(v || '—')}</dd></div>`).join('')}</dl>`;
    }

    // Issued · Shipped (editable) · Latest shipment · Present by · Expires.
    function lcDatesHtml(ctx) {
        const { lc } = ctx;
        const today = nzToday();
        const ship = lc.shipmentDate || '';
        const by = presentBy(lc);
        const pres = ctx.presented;
        const countdown = d => { const n = daysFrom(today, d); return n === 0 ? 'today' : n > 0 ? `in ${n} day${n === 1 ? '' : 's'}` : `${-n} day${n === -1 ? '' : 's'} ago`; };
        const soon = d => d && d >= today && daysFrom(today, d) <= 21;
        const cell = (label, date, state, note, tip) => `<div class="lc2-date lc2-date--${state}"${tipA(tip)}>
            <span class="lc2-date-l">${label}</span><span class="lc2-date-v">${date ? dayLabel(date) : '—'}</span><span class="lc2-date-n">${esc(note)}</span></div>`;
        const latest = lc.latestShipDate;
        const latestState = !latest ? 'plain' : ship ? (ship <= latest ? 'met' : 'late') : today > latest ? 'late' : soon(latest) ? 'due' : 'plain';
        const latestNote = !latest ? '' : ship ? (ship <= latest ? 'met' : 'shipped late') : today > latest ? 'passed, not shipped' : countdown(latest);
        const byState = !by ? 'plain' : pres ? (pres.date && pres.date > by ? 'late' : 'met') : today > by ? 'late' : soon(by) ? 'due' : 'plain';
        const byNote = !by ? 'shipment + 21 days' : pres ? 'presented' + (pres.date ? ' ' + dayLabel(pres.date) : '') : countdown(by);
        const exp = lc.expiryDate;
        const expState = !exp ? 'plain' : pres ? 'plain' : today > exp ? 'late' : soon(exp) ? 'due' : 'plain';
        const expNote = !exp ? '' : pres ? '' : today > exp ? 'expired' : countdown(exp);
        return `<div class="lc2-dates">
            ${cell('Issued', lc.issuedDate, 'met', '', 'Date of issue (LC field 31C). No document may be dated before it.')}
            <label class="lc2-date lc2-date--${ship ? 'met' : 'plain'}"${tipA(ctx.shipFromStage
                ? "From the Shipped stage ticked on the Overview. Enter the bill of lading's on-board date here if it differs. The 21-day deadlines run from it."
                : "The bill of lading's on-board date. The 21-day deadlines run from it.")}>
                <span class="lc2-date-l">Shipped</span>
                <input type="date" class="lc2-date-in" id="lc-shipdate" value="${escA(ship)}">
                <span class="lc2-date-n">${ctx.shipFromStage ? 'from the Overview'
                    : ship && ctx.stageAction && !ctx.shipped ? '<button type="button" class="btn-link lc2-stage-btn" data-lc-stage="shipped">Tick Shipped on the Overview</button>'
                    : ship ? '' : ctx.shipPlanned ? 'expected ' + esc(dayLabel(ctx.shipPlanned)) + ' (Overview)' : lc.estimatedShipDate ? 'expected ' + esc(dayLabel(lc.estimatedShipDate)) : 'on-board date'}</span>
            </label>
            ${cell('Latest shipment', latest, latestState, latestNote, 'Latest date of shipment (LC field 44C).')}
            ${cell('Present by', by, byState, byNote, `Documents to ANZ, and the notices in step 9, within ${Number(lc.presentationDays) || 21} days of shipment.`)}
            ${cell('Expires', exp, expState, expNote, 'Expiry (LC field 31D). Presentation must also be before this.')}
        </div>`;
    }

    function lcStep6(ctx, s) {
        const { lc, xd } = ctx;
        const g = lc.goods || {}, p = lc.ports || {}, ap = lc.applicant || {}, ab = lc.applicantBank || {}, adv = lc.advisingBank || {};
        const read = lcIsRead(lc);
        const cross = (xd && xd.lcChecks) || [];
        const crossFail = cross.filter(c => c.ok === false && !c.dismissed);
        const crossOk = cross.filter(c => c.ok === true).length;
        // The step's one checks chip: opens the step (differences listed there)
        // and pops the passed and dismissed checks over the chip.
        const crossRow = c => {
            const cls = c.dismissed ? 'dismissed' : c.ok === true ? 'ok' : c.ok === false ? 'warn' : 'na';
            return `<li class="sd-check sd-check--${cls}"><span class="sd-check-i">${c.dismissed ? '–' : c.ok === true ? '✓' : c.ok === false ? '!' : '–'}</span><span class="sd-check-body"><strong>${esc(c.title)}</strong>${c.dismissed ? ' <span class="sd-muted">(dismissed in step 5)</span>' : ''}<br><span class="sd-check-d">${esc(c.detail)}</span></span></li>`;
        };
        const crossRest = cross.filter(c => c.ok !== false || c.dismissed);
        const crossBtn = `<button type="button" class="sd-cc" data-lc-open="6" aria-expanded="false"${tipA((crossFail.length ? crossFail.map(c => '! ' + c.title).join(' · ') : `The LC matches our documents on all ${crossOk} checks`) + '. Click for details')}>${crossFail.length ? `<span class="sd-cc-warn">! ${crossFail.length}</span>` : ''}${crossOk ? `<span class="sd-cc-ok">✓ ${crossOk}</span>` : ''}</button>`;
        const crossChip = !cross.length ? '' : crossRest.length
            ? `<span class="sd-passed sd-cc-pop">${crossBtn}<div class="sd-passed-pop" hidden><ul class="sd-checks sd-checks--compact">${crossRest.map(crossRow).join('')}</ul></div></span>` : crossBtn;
        // Only the differences are listed here; the rest open from the chip.
        const crossRows = crossFail.length ? `<h4 class="sd-sub">Against our documents (steps 1–5)</h4>
            <ul class="sd-checks sd-checks--compact">${crossFail.map(crossRow).join('')}</ul>` : '';
        const link = ctx.embedded
            ? `<p class="sd-muted">Linked to ${esc(lc.shipmentRef || 'this shipment')} · <button class="btn-link" id="lc-ship-unlink-btn" type="button">Unlink</button></p>`
            : lc.linkedShipmentId
                ? `<p class="sd-muted">Linked to <a href="#imports/ship/${encodeURIComponent(lc.linkedShipmentId)}/lc">${esc(lc.shipmentRef || 'its shipment')}</a> · <button class="btn-link" id="lc-ship-unlink-btn" type="button">Unlink</button></p>`
                : `<p class="sd-muted">Not linked to a shipment · <button class="btn-link" id="lc-ship-link-btn" type="button">Link to a shipment</button></p>
                   <div class="lc-ship-link-form" id="lc-ship-link-form" hidden>
                       <select class="lc-input" id="lc-ship-link-select"><option value="">Loading shipments…</option></select>
                       <button id="lc-ship-link-save" type="button" class="btn-primary btn-sm">Link</button>
                       <button id="lc-ship-link-cancel" type="button" class="btn-link">Cancel</button>
                   </div>`;
        return {
            n: 6, title: LC_STEPS[6], stat: s[6],
            info: "JPS's bank opens the LC against our proforma invoice (step 2). Its PDF, read by AI, sets the dates and what every document must say, and is checked against our proforma and bales.",
            meta: crossChip,
            actions: `<button class="btn-${read ? 'secondary' : 'primary'} btn-sm" id="lc-extract-btn" type="button"${tipA(read ? 'Read an amended or clearer copy of the LC PDF' : "Read the LC PDF from JPS's bank with AI")}>${read ? 'Read the PDF again' : 'Upload LC PDF'}</button>
                <input type="file" id="lc-extract-file-input" accept=".pdf,application/pdf" hidden>`,
            always: read ? lcDatesHtml(ctx) : '',
            body: `${crossRows}
                <h4 class="sd-sub">Key details</h4>
                ${lcKv([
                    ['LC number', lc.lcNumber, true], ['Amount', fmtAmt(lc.currency, lc.amount), true],
                    ['Quantity', `${(g.quantity || 0).toLocaleString('en-NZ')} ${g.quantityUnit || 'kg'}`, true], ['Unit price', `${lc.currency || 'USD'} ${g.unitPrice || '—'}/${g.quantityUnit || 'kg'}`, true],
                    ['Incoterms', g.incoterms], ['Proforma', [lc.proformaRef, dayLabel(lc.proformaDate)].filter(Boolean).join(' · '), true],
                    ['Expiry place', lc.expiryPlace], ['Governed by', lc.governedBy],
                ])}
                <h4 class="sd-sub">Parties and shipping</h4>
                ${lcKv([
                    ['Beneficiary', lc.beneficiary || 'Enviroware Ltd'], ['Applicant', [ap.name, ap.address].filter(Boolean).join(', ')],
                    ['Issuing bank', [ab.name, ab.city].filter(Boolean).join(', ')], ['Advising bank', [adv.name, adv.city].filter(Boolean).join(', ')],
                    ['HS code', g.hsCode, true], ['Origin', g.origin], ['Container', g.container], ['Packages', `${g.packageCount || '?'} ${g.packageType || 'packages'}`, true],
                    ['Port of loading', p.loading], ['Port of discharge', p.discharge], p.finalDestination ? ['Final destination', p.finalDestination] : null,
                ])}
                ${link}`,
        };
    }

    function lcDocRow(ctx, d) {
        const { lc, xd } = ctx;
        const st = lcDocState(lc, d);
        let sub = esc(d.copies), extra = '', act = '';
        if (d.id === 'commercialInvoice') {
            // Our proforma's number once it's confirmed in step 2; else the one the LC cites.
            const ei = xd && xd.record && xd.record.exportInvoice;
            const ours = (ei && ei.numberConfirmed && ei.number) || lc.proformaRef;
            if (ours) sub = `From our proforma invoice ${esc(ours)} · ${sub}`;
            const mism = ((xd && xd.lcChecks) || []).find(c => /^Proforma number/.test(c.title) && c.ok === false && !c.dismissed);
            if (mism) extra = `<span class="sd-issue"${tipA(mism.detail)}>! The LC cites ${esc(lc.proformaRef)}</span>`;
        }
        if (d.id === 'packingList' && xd) {
            const out = (xd.record.outputs || []).find(o => o.doc === 'packing' && o.stage === 'final');
            const b = '/api/import/export-docs/' + encodeURIComponent(xd.shipment.id);
            sub = out ? `Generated ${esc(dayLabel(nzDay(out.at)))} in step 5 · ${sub}` : `From our draft packing list, in step 5 · ${sub}`;
            act = out
                ? `<a class="btn-secondary btn-sm" href="${b}/render?out=${encodeURIComponent(out.key)}&download=1" target="_blank" rel="noopener"${tipA(out.filename || '')}>Download PDF</a>`
                : `<button class="btn-secondary btn-sm" type="button" data-lc-act="to-docs"${tipA('Generate it on the Export documents tab, step 5')}>Go to step 5</button>`;
        }
        if (d.id === 'draft') sub = `On ${esc((lc.applicantBank || {}).name || 'the issuing bank')} · ${sub}`;
        if (d.id === 'insuranceNotification') act = `<button class="btn-secondary btn-sm" data-compose-insurance type="button"${tipA('Drafts the notice to the insurer with the cover note and the LC clause')}>Email</button>`;
        if (d.id === 'applicantEmail') act = `<button class="btn-secondary btn-sm" data-compose-applicant type="button"${tipA('Drafts the email to the applicant listing the final documents')}>Email</button>`;
        return `<div class="sd-docrow lc2-row" id="lcdoc-${d.id}">
            <div class="sd-docrow-name">
                <button type="button" class="lc2-name" data-open-doc="${d.id}"${tipA(d.desc + '. Click for requirements, check results and files')}>${esc(LC_DOC_NAMES[d.id] || d.title)}</button>
                <span class="sd-muted">${sub}</span>${lcCheckChip(d, st)}${extra}
            </div>
            <div class="sd-docrow-act">${act}<button class="btn-secondary btn-sm" type="button" data-upload-doc="${d.id}"${tipA('Upload the PDF to check it against the LC')}>Upload PDF</button></div>
            <div class="lc-card-check-results lc2-progress" id="lccheck-${d.id}" hidden></div>
        </div>`;
    }
    const lcDocRows = (ctx, k) => `<div class="sd-docs">${LC_STEP_DOCS[k].map(id => ctx.docs.find(d => d.id === id)).filter(Boolean).map(d => lcDocRow(ctx, d)).join('')}</div>`;

    function lcStep7(ctx, s) {
        return { n: 7, title: LC_STEPS[7], stat: s[7], always: lcDocRows(ctx, 7),
            info: 'What Enviroware issues for the bank: the commercial invoice (our proforma invoice, final), the final packing list (step 5), our two certificates and the draft at sight. Upload each PDF to check it against the LC.' };
    }
    function lcStep8(ctx, s) {
        return { n: 8, title: LC_STEPS[8], stat: s[8], always: lcDocRows(ctx, 8),
            info: "From the shipping line and the chamber of commerce. Upload each to check it against the LC; if the check can't confirm one, accept it by hand from its details." };
    }
    function lcStep9(ctx, s) {
        const ins = ctx.lc.insurance || {};
        return { n: 9, title: LC_STEPS[9], stat: s[9], always: lcDocRows(ctx, 9),
            info: 'Both are due within 21 days of shipment: tell the insurer, and email a copy set of the documents to the applicant. Email drafts each message; upload what was sent to check it.',
            body: (ins.contactName || ins.email || ins.coverNote) ? `<h4 class="sd-sub">Insurance contact</h4>${lcKv([['Contact', ins.contactName], ['Email', ins.email], ['Cover note', ins.coverNote, true]])}` : '' };
    }
    function lcStep10(ctx, s) {
        const { lc } = ctx;
        const conds = lcConditions(lc);
        const checks = lc.condChecks || {};
        const done = conds.filter(c => checks[c.id]).length;
        const canMark = ctx.stageAction && lcIsRead(lc) && !ctx.presented;
        return { n: 10, title: LC_STEPS[10], stat: s[10],
            info: "Confirm the LC's general conditions, print the checklist and covering letter, and take the originals to ANZ with its claim form." + (ctx.embedded ? " Mark it presented once ANZ has them: that ticks LC presented on the Overview." : ''),
            always: canMark ? `<div class="lc2-present">
                <span class="sd-muted">Presented to ANZ on</span>
                <input type="date" class="sd-input lc2-present-date" id="lc-presented-date" value="${escA(nzToday())}">
                <button type="button" class="btn-secondary btn-sm" id="lc-presented-btn"${tipA('Ticks LC presented on the Overview on this date (and any earlier stages not yet ticked)')}>Mark presented</button>
            </div>` : '',
            meta: `<span class="sd-muted" id="lc-cond-count">${done} of ${conds.length} conditions</span>`,
            actions: `<span class="lc-claimform-wrap" id="lc-claimform-wrap">${claimFormControl(lc)}</span>
                <button class="btn-secondary btn-sm" id="lc-print-checklist-btn" type="button"${tipA('Copy counts per document, and the covering letter to ANZ')}>Print checklist</button>`,
            body: `<div class="lc-cond-grid" id="lc-cond-grid">${conds.map((c, i) => {
                const on = !!checks[c.id];
                return `<div class="lc-cond-item${on ? ' lc-cond-item--done' : ''}">
                    <span class="lc-cond-num">${String(i + 1).padStart(2, '0')}</span>
                    <input type="checkbox" id="cond-${c.id}" data-cond="${c.id}" ${on ? 'checked' : ''}>
                    <label for="cond-${c.id}">${esc(c.text)}</label>
                </div>`; }).join('')}</div>` };
    }
    function lcStepText(ctx) {
        return { title: 'LC text', info: 'The LC as issued (MT700). The § links on each requirement jump here.',
            meta: `<span class="sd-muted">${ctx.lc.rawMt700 ? 'As printed on the LC' : 'Rebuilt from the details'}</span>`,
            body: mt700Html(ctx.lc, ctx.docs) };
    }
    function lcStepIssues() {
        return { title: 'Recurring issues', info: 'Patterns flagged (⚑) on past check results. Every check looks out for them.',
            body: `<div class="lc-known-issues-card" id="lc-known-issues-card"><div id="lc-known-issues-list"><span class="lc-known-issues-empty">Loading…</span></div></div>` };
    }
    const LC_PARTS = { 6: lcStep6, 7: lcStep7, 8: lcStep8, 9: lcStep9, 10: lcStep10, text: lcStepText, issues: lcStepIssues };
    const LC_ORDER = ['6', '7', '8', '9', '10', 'text', 'issues'];

    function lcHdHtml(key, p, open) {
        const title = `${p.n ? p.n + ' · ' : ''}${esc(p.title)}`;
        return `<div class="sd-sec-hd" id="lchd-${key}">
            ${p.body ? `<button type="button" class="sd-sec-toggle" data-lc-toggle="${key}" aria-expanded="${open}" title="${open ? 'Hide' : 'Show'} the details"><span class="sd-caret">${open ? '▾' : '▸'}</span><span class="sd-sec-title">${title}</span></button>`
                : `<span class="sd-sec-toggle sd-sec-toggle--static"><span class="sd-caret"></span><span class="sd-sec-title">${title}</span></span>`}
            ${infoI(p.info)}
            <span class="sd-sec-meta">${p.stat ? `<span class="sd-sstat sd-sstat--${p.stat.kind}"${tipA(p.stat.tip)}>${STAT_ICON[p.stat.kind]} ${esc(p.stat.text)}</span>` : ''}${p.meta || ''}</span>
            <span class="sd-sec-actions">${p.actions || ''}</span>
        </div>`;
    }

    // ✓ done · current (orange) · to come. Embedded, it starts with a step
    // back to the Export documents tab (steps 1–5).
    function lcStepsHtml(ctx, s) {
        const current = LC_STEP_KEYS.find(k => s[k].kind !== 'done');
        const prev = ctx.embedded
            ? `<button type="button" class="sd-step sd-step--link" data-lc-act="to-docs"${tipA('Steps 1–5 are on the Export documents tab')}><span class="sd-step-n sd-step-n--wide">1–5</span>Export documents</button><span class="sd-step-sep"></span>`
            : '';
        return `<div class="sd-steps">${prev}${LC_STEP_KEYS.map(k => {
            const done = s[k].kind === 'done';
            return `<span class="sd-step${done ? ' sd-step--done' : k === current ? ' sd-step--current' : ''}"><span class="sd-step-n">${done ? '✓' : k}</span>${esc(LC_STEP_SHORT[k])}</span>`;
        }).join('<span class="sd-step-sep"></span>')}</div>`;
    }

    function lcGlow(root, s) {
        const current = LC_STEP_KEYS.find(k => s[k].kind !== 'done');
        for (const k of LC_STEP_KEYS) {
            const el = root.querySelector('#lcsec-' + k);
            if (!el) continue;
            el.classList.toggle('sd-sec--done', s[k].kind === 'done');
            el.classList.toggle('sd-sec--current', k === current);
        }
    }

    function lcDetailHtml(ctx, open) {
        const { lc } = ctx;
        const s = lcStatus(ctx);
        const secs = LC_ORDER.map(key => {
            const p = LC_PARTS[key](ctx, s);
            const isOpen = open.has(key);
            const body = p.body ? `<div class="sd-sec-body" id="lcbody-${key}" data-lc-sec="${key}" ${isOpen ? '' : 'hidden'}>${p.body}</div>` : '';
            return `<section class="ship-det-section sd-sec" id="lcsec-${key}">${lcHdHtml(key, p, isOpen)}${p.always || ''}${body}</section>`;
        });
        // Steps 7–9 share one wrapper: the document rows' clicks are handled there.
        const html = `
            <div class="sd-top">
                ${lcStepsHtml(ctx, s)}
                <div class="sd-top-right">
                    <span class="lc-save-status" id="lc-save-status"></span>
                    <button class="lc2-lcno lc-mono" data-copy="${escA(lc.lcNumber)}" type="button" title="Copy the LC number">LC ${esc(lc.lcNumber)} <span aria-hidden="true">⧉</span></button>
                    <span class="lc-drive-folder-wrap" id="lc-drive-folder-wrap">${driveFolderControl(lc.driveFolderUrl)}</span>
                </div>
            </div>
            <div class="lc-drive-folder-form" id="lc-drive-folder-form" hidden>
                <input type="url" id="lc-drive-folder-input" class="lc-input" placeholder="Paste the Google Drive folder URL (the shipment folder under 2. Importation)" value="${escA(lc.driveFolderUrl || '')}">
                <button id="lc-drive-save-btn" type="button" class="btn-primary btn-sm">Save</button>
                <button id="lc-drive-cancel-btn" type="button" class="btn-link">Cancel</button>
                ${lc.driveFolderUrl ? '<button id="lc-drive-remove-btn" type="button" class="btn-link">Remove</button>' : ''}
            </div>
            ${secs[0]}
            <div id="lc-doc-list">${secs[1]}${secs[2]}${secs[3]}</div>
            ${secs.slice(4).join('')}
            <input type="file" id="lc-card-file-input" accept=".pdf,application/pdf" hidden>`;
        return { html, s };
    }

    // ctx: { lc, docs, xd (the shipment's export documents view), ship,
    // presented, embedded, openTab(tab), reload(), onUnlinked(), redraw(), refresh() }
    function drawDetail(container, id, ctx) {
        const { lc } = ctx;
        _activeLcId = id;
        _driveFolderUrl = lc.driveFolderUrl || '';
        ctx.docs = generateDocuments(lc);
        if (!_lcOpen.has(id)) {
            const first = LC_STEP_KEYS.find(k => lcStatus(ctx)[k].kind !== 'done');
            _lcOpen.set(id, new Set(first && first !== '7' && first !== '8' ? [first] : []));
        }
        const open = _lcOpen.get(id);
        const { html, s } = lcDetailHtml(ctx, open);
        const root = document.createElement('div');
        root.className = 'sd lc2';
        root.innerHTML = ctx.embedded ? html : `
            <div class="lc-detail-hd"><a class="lc-back" href="#lc">← Letters of Credit</a></div>
            <div class="ship-detail-hdr" style="margin-bottom:0.75rem">
                <h1 class="ship-detail-title">LC ${esc(lc.lcNumber)}</h1>
                <p class="ship-detail-meta">${esc(((lc.applicant || {}).name) || 'Letter of credit')}${lc.amount ? ' · ' + esc(fmtAmt(lc.currency, lc.amount)) : ''}</p>
            </div>${html}`;
        const wrap = ctx.embedded ? root : Object.assign(document.createElement('div'), { className: 'orders-view-inner' });
        if (!ctx.embedded) wrap.appendChild(root);
        document.querySelectorAll('.lc2').forEach(r => { if (!container.contains(r)) r.remove(); });
        container.replaceChildren(wrap);
        _lcRoot = root;
        lcGlow(root, s);
        ctx.redraw = () => drawDetail(container, id, ctx);
        // Status, strip and glow only — for edits that don't change the rows.
        ctx.refresh = () => {
            const st = lcStatus(ctx);
            const strip = root.querySelector('.sd-steps');
            if (strip) strip.outerHTML = lcStepsHtml(ctx, st);
            for (const key of LC_ORDER) {
                const hd = root.querySelector('#lchd-' + key);
                if (hd) hd.outerHTML = lcHdHtml(key, LC_PARTS[key](ctx, st), open.has(key));
            }
            lcGlow(root, st);
        };
        bindDetailEvents(root, id, ctx.docs, lc, ctx);
    }

    async function renderDetail(container, id, opts = {}) {
        _activeLcId = id;
        container.innerHTML = '<p class="lc-loading">Loading…</p>';
        let lc;
        try {
            lc = await apiFetch('/api/lc/' + id);
        } catch (e) {
            container.innerHTML = `<p class="lc-error">Could not load LC: ${esc(e.message)}</p>`;
            return;
        }
        // An LC belongs with its shipment: show it in the shipment's tab.
        if (!opts.embedded && lc.linkedShipmentId) {
            const fc = await apiFetch('/api/import/forecast').catch(() => null);
            if (fc && (fc.shipments || []).some(s => s.id === lc.linkedShipmentId)) {
                location.replace('#imports/ship/' + encodeURIComponent(lc.linkedShipmentId) + '/lc');
                return;
            }
        }
        // Normalise F47A conditions — older records may hold plain strings
        lc.f47aConditions = (lc.f47aConditions || []).map(c =>
            typeof c === 'string' ? { text: c, docId: null } : c
        ).filter(c => c && c.text);
        const xd = opts.embedded && opts.ship
            ? await apiFetch('/api/import/export-docs/' + encodeURIComponent(opts.ship.id)).catch(() => null)
            : null;
        // Shipped: the LC's own date (the B/L on-board date entered in step 6),
        // else the Shipped stage ticked on the Overview — read through, never
        // saved to the LC unless it is entered here.
        const shipped = opts.embedded ? shippedFrom(opts.ship) : null;
        const shipStage = opts.embedded ? ((opts.ship && opts.ship.milestones) || []).find(x => /shipped|left italy/i.test(x.label || '')) : null;
        const shipFromStage = !lc.shipmentDate && !!shipped;
        if (shipFromStage) lc.shipmentDate = shipped.date;
        const ctx = {
            lc, xd, ship: opts.ship || null, presented: opts.embedded ? presentedFrom(opts.ship) : null,
            shipped, shipFromStage, stageAction: (opts.embedded && opts.stageAction) || null,
            // The Overview's projected Shipped date, while it isn't ticked.
            shipPlanned: shipStage && !shipStage.done && /^\d{4}-\d{2}-\d{2}$/.test(shipStage.date || '') ? shipStage.date : '',
            embedded: !!opts.embedded, openTab: opts.openTab || null,
            onUnlinked: opts.onUnlinked || null,
            reload: () => renderDetail(container, id, opts),
        };
        drawDetail(container, id, ctx);
    }

    // The shipment's Letter of Credit tab: its LC as steps 6–10, or — before
    // JPS has opened one — step 6 waiting, to add the LC or link one.
    // opts.openTab(tab) switches the shipment's tab.
    async function renderShipmentTab(panel, ship, opts = {}) {
        const shipRef = 'Shipment #' + (ship.seq || ship.id);
        const reload = () => renderShipmentTab(panel, ship, opts);
        panel.innerHTML = '<div class="ship-lc-loading">Loading…</div>';
        let lcs;
        try {
            ({ lcs } = await apiFetch('/api/lc'));
        } catch (e) {
            panel.innerHTML = `<p class="ship-lc-err">Could not load the LC: ${esc(e.message)}</p>`;
            return;
        }
        const linked = (lcs || []).find(l => l.linkedShipmentId === ship.id);
        if (linked) {
            return renderDetail(panel, linked.id, { embedded: true, ship, openTab: opts.openTab, stageAction: opts.stageAction, onUnlinked: reload });
        }
        const unlinked = (lcs || []).filter(l => !l.linkedShipmentId && !l.linkedOrderId);
        const waiting = { kind: 'waiting', text: 'Waiting for JPS to open the LC' };
        const s = { 6: waiting, 7: waiting, 8: waiting, 9: waiting, 10: waiting };
        panel.innerHTML = `<div class="sd lc2">
            <div class="sd-top">${lcStepsHtml({ embedded: true }, s)}</div>
            <section class="ship-det-section sd-sec sd-sec--current">
                ${lcHdHtml('6', { n: 6, title: LC_STEPS[6], stat: waiting,
                    info: "JPS's bank opens the LC against our proforma invoice. Upload its PDF and the Hub reads the LC number and details, or add it by number and upload the PDF later; steps 7–10 follow from it." }, false)}
                <div class="lc2-new">
                    <button class="btn-primary btn-sm" id="lc2-upload-btn" type="button">Upload LC PDF</button>
                    <input type="file" id="lc2-upload-input" accept=".pdf,application/pdf" hidden>
                    <span class="sd-muted">or</span>
                    <form class="lc2-new" id="lc2-new-form">
                        <input class="lc-input lc-mono" id="lc2-new-number" type="text" placeholder="LC number, e.g. 320126011494" autocomplete="off">
                        <button class="btn-secondary btn-sm" type="submit">Add by number</button>
                    </form>
                    <span class="sd-muted" id="lc2-new-msg"></span>
                </div>
                ${unlinked.length ? `<h4 class="sd-sub">Or link one already in the Hub</h4><div class="sd-docs">${unlinked.map(l => `
                    <div class="sd-docrow">
                        <div class="sd-docrow-name"><strong class="lc-mono">${esc(l.lcNumber)}</strong><span class="sd-muted">${esc([(l.applicant || {}).name, l.amount ? fmtAmt(l.currency, l.amount) : '', l.issuedDate ? 'issued ' + dayLabel(l.issuedDate) : ''].filter(Boolean).join(' · '))}</span></div>
                        <div class="sd-docrow-act"><button class="btn-secondary btn-sm" data-lc2-link="${escA(l.id)}" type="button">Link</button><button class="btn-link" data-lc2-del="${escA(l.id)}" type="button" title="Delete this LC">Delete</button></div>
                    </div>`).join('')}</div>` : ''}
            </section>
        </div>`;
        const link = async lcId => {
            await apiFetch('/api/lc/' + lcId, { method: 'PATCH', body: JSON.stringify({ linkedShipmentId: ship.id, shipmentRef: shipRef }) });
            reload();
        };
        const root = panel.firstElementChild;   // listeners on the root, so a reload leaves none behind
        document.querySelectorAll('.lc2').forEach(r => { if (r !== root) r.remove(); });
        _lcRoot = root;
        root.querySelector('#lc2-new-form').addEventListener('submit', async e => {
            e.preventDefault();
            const lcNumber = root.querySelector('#lc2-new-number').value.trim();
            const msg = root.querySelector('#lc2-new-msg');
            if (!lcNumber) return;
            const btn = e.target.querySelector('button[type=submit]');
            btn.disabled = true;
            try {
                const res = await fetch('/api/lc', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ lcNumber, linkedShipmentId: ship.id, shipmentRef: shipRef }) });
                const created = await res.json().catch(() => ({}));
                if (res.status === 409) {
                    msg.innerHTML = `That LC is already in the Hub. <button class="btn-link" data-lc2-link="${escA(created.id || 'lc-' + lcNumber.replace(/[^a-zA-Z0-9]/g, ''))}" type="button">Link it to this shipment</button>`;
                    btn.disabled = false;
                    return;
                }
                if (!res.ok) throw new Error(created.error || 'Could not add the LC');
                reload();
            } catch (err) {
                msg.textContent = '✗ ' + err.message;
                btn.disabled = false;
            }
        });
        // Upload the LC PDF: read it with AI, add the LC under the number it
        // gives (or link the one already in the Hub), archive the PDF, then
        // open the review so its details can be saved.
        const upBtn = root.querySelector('#lc2-upload-btn'), upIn = root.querySelector('#lc2-upload-input');
        upBtn.addEventListener('click', () => upIn.click());
        upIn.addEventListener('change', async () => {
            const file = upIn.files[0];
            upIn.value = '';
            if (!file) return;
            const msg = root.querySelector('#lc2-new-msg');
            msg.textContent = '';
            if (!/pdf/i.test(file.type) && !/\.pdf$/i.test(file.name)) { msg.textContent = '✗ Choose a PDF'; return; }
            upBtn.disabled = true;
            try {
                showExtractOverlay('Reading the LC…');
                const base64 = await fileBase64(file);
                const json = await apiFetch('/api/lc-extract', { method: 'POST', body: JSON.stringify({ data: base64, mediaType: 'application/pdf' }) });
                const lcNumber = String((json.fields || {}).lcNumber || '').trim();
                if (!lcNumber) throw new Error("Couldn't find the LC number in the PDF — type it in instead");
                showExtractOverlay('Adding the LC…');
                const res = await fetch('/api/lc', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ lcNumber, linkedShipmentId: ship.id, shipmentRef: shipRef }) });
                const created = await res.json().catch(() => ({}));
                let id = created.id;
                if (res.status === 409) {
                    const existing = await apiFetch('/api/lc/' + id);
                    if (existing.linkedShipmentId && existing.linkedShipmentId !== ship.id) throw new Error(`LC ${lcNumber} is already linked to ${existing.shipmentRef || 'another shipment'}`);
                    await apiFetch('/api/lc/' + id, { method: 'PATCH', body: JSON.stringify({ linkedShipmentId: ship.id, shipmentRef: shipRef }) });
                } else if (!res.ok) throw new Error(created.error || 'Could not add the LC');
                const lc = await apiFetch('/api/lc/' + id);
                fetch('/api/lc-docs', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        lcId: id, docType: 'letterOfCredit', docTitle: 'Letter of Credit',
                        filename: lcStructuredFilename(lc, 'letterOfCredit', 'lc.pdf'),
                        data: base64, driveFolderUrl: lc.driveFolderUrl || '',
                        subfolder: lcShipmentFolder(lc), draft: false,
                    }),
                }).catch(err => console.error('[LC] source PDF archive failed', err));
                hideExtractOverlay();
                await reload();
                showExtractReviewModal(json.fields, lc, id, reload);
            } catch (err) {
                hideExtractOverlay();
                msg.textContent = '✗ ' + err.message;
                upBtn.disabled = false;
            }
        });
        root.addEventListener('click', async e => {
            const toDocs = e.target.closest('[data-lc-act="to-docs"]');
            if (toDocs && opts.openTab) { opts.openTab('docs'); return; }
            const l = e.target.closest('[data-lc2-link]');
            if (l) { await link(l.dataset.lc2Link).catch(err => alert(err.message)); return; }
            const d = e.target.closest('[data-lc2-del]');
            if (d && confirm('Delete this LC? This cannot be undone.')) {
                await fetch('/api/lc/' + d.dataset.lc2Del, { method: 'DELETE' });
                reload();
            }
        });
    }

    function mt700Html(lc, docs) {
        const g = lc.goods || {}, p = lc.ports || {}, ab = lc.applicantBank || {}, ap = lc.applicant || {}, ins = lc.insurance || {};
        function rawLines(val) {
            return esc(val || '—').replace(/\n/g, '<br>');
        }
        function rawField(num, label, val) {
            const anchorId = 'lc-f-' + num.toLowerCase().replace(/\s/g, '');
            return '<div class="lc-raw-field" id="' + anchorId + '">'
                + '<div class="lc-raw-field-hd">'
                + '<span class="lc-raw-field-num">F' + num + '</span>'
                + '<span class="lc-raw-field-label">' + esc(label) + '</span>'
                + '</div>'
                + '<div class="lc-raw-field-val">' + rawLines(val) + '</div>'
                + '</div>';
        }

        // TAG → anchor id map for verbatim raw rendering
        const TAG_ANCHORS = {
            '20': 'lc-f-20', '31C': 'lc-f-31c', '31D': 'lc-f-31d',
            '32B': 'lc-f-32b', '40A': 'lc-f-40a', '41A': 'lc-f-41a', '41D': 'lc-f-41d',
            '42C': 'lc-f-42c', '42A': 'lc-f-42a', '43P': 'lc-f-43p', '43T': 'lc-f-43t',
            '44A': 'lc-f-44a', '44B': 'lc-f-44b', '44C': 'lc-f-44c', '44D': 'lc-f-44d',
            '44E': 'lc-f-44e', '44F': 'lc-f-44f',
            '45A': 'lc-f-45a', '46A': 'lc-f-46a', '47A': 'lc-f-47a',
            '48': 'lc-f-48', '49': 'lc-f-49', '50': 'lc-f-50', '59': 'lc-f-59',
            '71B': 'lc-f-71b', '72': 'lc-f-72', '78': 'lc-f-78',
        };

        let lcRawHtml = '<section class="lc-raw-section" id="lc-raw-section">'
            + '<div class="lc-raw-section-hd">'
            + '<span class="lc-section-label">LC Reference — MT700</span>'
            + (lc.rawMt700 ? '' : '<span class="lc-raw-verbatim-hint">Upload the LC PDF in step 6 to show it as printed</span>')
            + '</div>';

        if (lc.rawMt700) {
            // Verbatim raw text — split on :TAG: markers and inject anchors.
            // cleanRawSeg strips SWIFT printout noise (indentation, separator
            // dot-lines, #dupe# amount markers, page footers) without touching wording.
            function cleanRawSeg(t) {
                let lines = t.replace(/\r/g, '').split('\n').map(l => l.replace(/\s+$/, ''));
                const indents = lines.filter(l => l.trim()).map(l => (l.match(/^ */) || [''])[0].length);
                const minInd  = indents.length ? Math.min.apply(null, indents) : 0;
                const out = [];
                lines.forEach(function(l) {
                    l = l.slice(minInd);
                    const bare = l.trim();
                    if (/^\.+$/.test(bare)) { out.push(''); return; }                 // SWIFT "." separator lines
                    if (/^page\s+\d+\s+of\s+\d+$/i.test(bare)) return;                // report page footers
                    l = l.replace(/\s*#[0-9.,]+#/g, '');                              // duplicate #amount# markers
                    l = l.replace(/[ \t]{2,}/g, '  ');                                // collapse runaway space runs
                    out.push(l);
                });
                return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
            }

            const raw    = lc.rawMt700;
            const parts  = raw.split(/\n(?=:[0-9A-Z]{2,3}:)/);
            const f47aAll = lc.f47aConditions || [];

            lcRawHtml += '<div class="lc-raw-verbatim">';
            parts.forEach(function(part) {
                const tagMatch = part.match(/^:([0-9A-Z]{2,3}):/);
                const tag      = tagMatch ? tagMatch[1].toUpperCase() : null;
                const anchorId = tag ? (TAG_ANCHORS[tag] || ('lc-f-' + tag.toLowerCase())) : null;
                const content  = cleanRawSeg(part.replace(/^:[0-9A-Z]{2,3}:\n?/, ''));

                if (tag === '47A') {
                    // For F47A, also emit per-condition anchors so §47A.N links work
                    lcRawHtml += '<div class="lc-raw-verbatim-field" id="' + anchorId + '">'
                        + '<span class="lc-raw-verbatim-tag">:' + tag + ':</span>';

                    // Split numbered conditions (lines starting with a number + dot/bracket)
                    const condParts = content.split(/\n(?=\d+[.)]\s)/);
                    condParts.forEach(function(cp, ci) {
                        const condAnchor = f47aAll[ci] ? 'lc-f47a-' + ci : '';
                        const condText = cleanRawSeg(cp);
                        if (!condText) return;
                        lcRawHtml += '<span class="lc-raw-verbatim-cond"'
                            + (condAnchor ? ' id="' + condAnchor + '"' : '') + '>'
                            + esc(condText)
                            + '</span>';
                    });
                    lcRawHtml += '</div>';
                } else if (tag === '46A') {
                    // For F46A, inject doc-specific anchors by matching doc titles
                    lcRawHtml += '<div class="lc-raw-verbatim-field" id="' + anchorId + '">'
                        + '<span class="lc-raw-verbatim-tag">:' + tag + ':</span>';

                    docs.forEach(function(d) {
                        lcRawHtml += '<span class="lc-raw-verbatim-doc-anchor" id="lcref-46a-' + esc(d.id) + '"></span>';
                    });
                    lcRawHtml += '<span class="lc-raw-verbatim-body">' + esc(content) + '</span>'
                        + '</div>';
                } else if (tag) {
                    lcRawHtml += '<div class="lc-raw-verbatim-field" id="' + anchorId + '">'
                        + '<span class="lc-raw-verbatim-tag">:' + tag + ':</span>'
                        + '<span class="lc-raw-verbatim-body">' + esc(content) + '</span>'
                        + '</div>';
                } else if (cleanRawSeg(part)) {
                    lcRawHtml += '<div class="lc-raw-verbatim-field">'
                        + '<span class="lc-raw-verbatim-body">' + esc(cleanRawSeg(part)) + '</span>'
                        + '</div>';
                }
            });
            lcRawHtml += '</div>';
        } else {
            // Fallback: reconstructed grid from stored fields
            lcRawHtml += '<div class="lc-raw-body">';
            lcRawHtml += rawField('20',  'Documentary Credit Number', lc.lcNumber);
            lcRawHtml += rawField('31C', 'Date of Issue',             lc.issuedDate);
            lcRawHtml += rawField('31D', 'Date and Place of Expiry',  (lc.expiryDate || '') + (lc.expiryPlace ? '\n' + lc.expiryPlace : ''));
            lcRawHtml += rawField('50',  'Applicant',                 (ap.name || '') + (ap.address ? '\n' + ap.address : ''));
            lcRawHtml += rawField('59',  'Beneficiary',               lc.beneficiary || 'Enviroware Ltd');
            lcRawHtml += rawField('32B', 'Currency / Amount',         fmtAmt(lc.currency, lc.amount));
            lcRawHtml += rawField('41D', 'Available With / By',       (ab.name || '—') + '\nBY SIGHT PAYMENT');
            lcRawHtml += rawField('44A', 'Port of Loading',           p.loading);
            lcRawHtml += rawField('44B', 'For Transportation to',     (p.discharge || '') + (p.finalDestination ? '\n' + p.finalDestination : ''));
            lcRawHtml += rawField('44C', 'Latest Date of Shipment',   lc.latestShipDate);
            lcRawHtml += rawField('44D', 'Shipment Period / Incoterms', g.incoterms);
            lcRawHtml += rawField('45A', 'Description of Goods',      g.description || lc.goodsDescription || '');

            lcRawHtml += '<div class="lc-raw-field" id="lc-f-46a">'
                + '<div class="lc-raw-field-hd"><span class="lc-raw-field-num">F46A</span>'
                + '<span class="lc-raw-field-label">Documents Required</span></div>';
            docs.forEach(function(d) {
                lcRawHtml += '<div class="lc-raw-doc-item" id="lcref-46a-' + esc(d.id) + '">'
                    + '<div class="lc-raw-doc-title">' + esc(d.title) + '</div>'
                    + '<div class="lc-raw-doc-copies">' + esc(d.copies) + '</div>'
                    + '<div class="lc-raw-doc-desc">' + esc(d.desc) + '</div>'
                    + '</div>';
            });
            lcRawHtml += '</div>';

            const f47aAll = lc.f47aConditions || [];
            lcRawHtml += '<div class="lc-raw-field" id="lc-f-47a">'
                + '<div class="lc-raw-field-hd"><span class="lc-raw-field-num">F47A</span>'
                + '<span class="lc-raw-field-label">Additional Conditions</span></div>';
            if (f47aAll.length > 0) {
                f47aAll.forEach(function(c, i) {
                    lcRawHtml += '<div class="lc-raw-cond-item" id="lc-f47a-' + i + '">'
                        + '<span class="lc-raw-cond-num">' + (i + 1) + '.</span>'
                        + '<span class="lc-raw-cond-text">' + rawLines(c.text) + '</span>'
                        + '</div>';
                });
            } else {
                lcRawHtml += '<div class="lc-raw-cond-item lc-raw-cond-item--empty">No additional conditions recorded. Upload the LC PDF in step 6 to fill these in.</div>';
            }
            lcRawHtml += '</div>';

            if (ins.clauseText) {
                lcRawHtml += '<div class="lc-raw-field" id="lc-f-ins">'
                    + '<div class="lc-raw-field-hd"><span class="lc-raw-field-num">INS</span>'
                    + '<span class="lc-raw-field-label">Insurance Clause</span></div>'
                    + '<div class="lc-raw-field-val">' + rawLines(ins.clauseText) + '</div>'
                    + '</div>';
            }
            lcRawHtml += '</div>';
        }

        lcRawHtml += '</section>';
        return lcRawHtml;
    }

    function showExtractReviewModal(fields, lc, lcId, onSaved) {
        document.querySelector('.lc-extract-modal')?.remove();

        // Map extracted field names → current LC values for comparison
        const g  = lc.goods || {};
        const p  = lc.ports || {};
        const ap = lc.applicant || {};
        const ab = lc.applicantBank || {};

        const FIELD_MAP = [
            { key: 'lcNumber',        label: 'LC Number',            cur: lc.lcNumber,          ext: fields.lcNumber },
            { key: 'issuedDate',      label: 'Date of Issue',        cur: lc.issuedDate,        ext: fields.issuedDate },
            { key: 'expiryDate',      label: 'Expiry Date',          cur: lc.expiryDate,        ext: fields.expiryDate },
            { key: 'latestShipDate',  label: 'Latest Ship Date',     cur: lc.latestShipDate,    ext: fields.latestShipDate },
            { key: 'currency',        label: 'Currency',             cur: lc.currency,          ext: fields.currency },
            { key: 'amount',          label: 'Amount',               cur: String(lc.amount || ''), ext: fields.amount != null ? String(fields.amount) : null },
            { key: 'presentationDays',label: 'Presentation Days',    cur: String(lc.presentationDays || ''), ext: fields.presentationDays != null ? String(fields.presentationDays) : null },
            { key: 'governedBy',      label: 'Governed By',          cur: lc.governedBy,        ext: fields.governedBy },
            { key: 'applicantName',   label: 'Applicant Name',       cur: ap.name,              ext: fields.applicantName },
            { key: 'applicantAddress',label: 'Applicant Address',    cur: ap.address,           ext: fields.applicantAddress },
            { key: 'applicantBankName',  label: 'Issuing Bank',      cur: ab.name,              ext: fields.applicantBankName },
            { key: 'applicantBankCity',  label: 'Issuing Bank City', cur: ab.city,              ext: fields.applicantBankCity },
            { key: 'applicantBankSwift', label: 'Issuing Bank SWIFT',cur: ab.swift,             ext: fields.applicantBankSwift },
            { key: 'portLoading',     label: 'Port of Loading',      cur: p.loading,            ext: fields.portLoading },
            { key: 'portDischarge',   label: 'Port of Discharge',    cur: p.discharge,          ext: fields.portDischarge },
            { key: 'portFinal',       label: 'Final Destination',    cur: p.finalDestination,   ext: fields.portFinal },
            { key: 'incoterms',       label: 'Incoterms',            cur: g.incoterms,          ext: fields.incoterms },
            { key: 'goodsDescription',label: 'Goods Description',    cur: g.description,        ext: fields.goodsDescription },
            { key: 'quantity',        label: 'Quantity',             cur: String(g.quantity || ''), ext: fields.quantity != null ? String(fields.quantity) : null },
            { key: 'quantityUnit',    label: 'Quantity Unit',        cur: g.quantityUnit,       ext: fields.quantityUnit },
            { key: 'packageCount',    label: 'Package Count',        cur: String(g.packageCount || ''), ext: fields.packageCount != null ? String(fields.packageCount) : null },
            { key: 'packageType',     label: 'Package Type',         cur: g.packageType,        ext: fields.packageType },
            { key: 'unitPrice',       label: 'Unit Price',           cur: String(g.unitPrice || ''), ext: fields.unitPrice != null ? String(fields.unitPrice) : null },
            { key: 'hsCode',          label: 'HS Code',              cur: g.hsCode,             ext: fields.hsCode },
            { key: 'origin',          label: 'Origin',               cur: g.origin,             ext: fields.origin },
            { key: 'container',       label: 'Container',            cur: g.container,          ext: fields.container },
            { key: 'proformaRef',     label: 'Proforma Ref',         cur: lc.proformaRef,       ext: fields.proformaRef },
            { key: 'proformaDate',    label: 'Proforma Date',        cur: lc.proformaDate,      ext: fields.proformaDate },
        ];

        const changed = FIELD_MAP.filter(f => {
            const e = (f.ext || '').toString().trim();
            const c = (f.cur || '').toString().trim();
            return e && e !== c;
        });

        const extractedConds = Array.isArray(fields.f47aConditions) ? fields.f47aConditions : [];
        const currentConds   = lc.f47aConditions || [];

        const fieldRows = changed.length
            ? changed.map((f, i) => {
                const isNew = !f.cur;
                return '<div class="lc-er-row' + (isNew ? ' lc-er-row--new' : '') + '">'
                    + '<label class="lc-er-check-wrap">'
                    + '<input type="checkbox" class="lc-er-cb" data-er-idx="' + i + '" checked>'
                    + '<span class="lc-er-label">' + esc(f.label) + '</span>'
                    + '</label>'
                    + '<div class="lc-er-vals">'
                    + (f.cur ? '<span class="lc-er-cur">' + esc(f.cur) + '</span>' : '<span class="lc-er-empty">not set</span>')
                    + '<span class="lc-er-arrow">→</span>'
                    + '<span class="lc-er-new">' + esc(f.ext) + '</span>'
                    + '</div>'
                    + '</div>';
            }).join('')
            : '<p class="lc-er-none">All stored field values match the document.</p>';

        const condRows = extractedConds.map((c, i) => {
            const alreadyHave = currentConds.some(x => x.text.trim() === c.text.trim());
            const label = c.num ? ('Cond. ' + c.num) : (c.docId && c.docId !== 'general' ? c.docId : 'General');
            return '<div class="lc-er-row lc-er-row--cond' + (alreadyHave ? ' lc-er-row--dupe' : '') + '">'
                + '<label class="lc-er-check-wrap">'
                + '<input type="checkbox" class="lc-er-cond-cb" data-cond-idx="' + i + '"' + (alreadyHave ? '' : ' checked') + '>'
                + '<span class="lc-er-label">' + esc(label) + '</span>'
                + '</label>'
                + '<span class="lc-er-cond-text">' + esc(c.text) + (alreadyHave ? ' <em>(already stored)</em>' : '') + '</span>'
                + '</div>';
        }).join('') || '<p class="lc-er-none">No F47A conditions extracted.</p>';

        const modal = document.createElement('div');
        modal.className = 'lc-extract-modal';
        modal.innerHTML = '<div class="lc-extract-modal-box">'
            + '<div class="lc-extract-modal-hd">'
            + '<span class="lc-extract-modal-title">Review Extracted Fields</span>'
            + '<span class="lc-extract-modal-sub">Check changes to accept · uncheck to keep current value</span>'
            + '<button class="lc-email-modal-close" id="lc-er-close" type="button">✕</button>'
            + '</div>'
            + '<div class="lc-extract-modal-body">'
            + (changed.length ? '<div class="lc-er-section-hd">Field Changes (' + changed.length + ')</div>' + fieldRows : fieldRows)
            + '<div class="lc-er-section-hd lc-er-section-hd--cond">F47A Conditions from document</div>'
            + condRows
            + '</div>'
            + '<div class="lc-extract-modal-ft">'
            + '<button class="lc-er-save" id="lc-er-save" type="button">Apply selected changes</button>'
            + '<button class="lc-er-cancel" id="lc-er-cancel" type="button">Cancel</button>'
            + '</div>'
            + '</div>';

        document.body.appendChild(modal);

        modal.querySelector('#lc-er-close').addEventListener('click', () => modal.remove());
        modal.querySelector('#lc-er-cancel').addEventListener('click', () => modal.remove());
        modal.addEventListener('click', e => { if (e.target === modal) modal.remove(); });

        modal.querySelector('#lc-er-save').addEventListener('click', async () => {
            const saveBtn = modal.querySelector('#lc-er-save');
            saveBtn.disabled = true;
            saveBtn.textContent = 'Saving…';

            // Build patch from checked field rows
            const patch = {};
            modal.querySelectorAll('.lc-er-cb:checked').forEach(cb => {
                const f = changed[Number(cb.dataset.erIdx)];
                if (f) patch[f.key] = f.ext;
            });

            // Collect checked new conditions
            const newConds = [...currentConds];
            modal.querySelectorAll('.lc-er-cond-cb:checked').forEach(cb => {
                const c = extractedConds[Number(cb.dataset.condIdx)];
                if (c && !newConds.some(x => x.text.trim() === c.text.trim())) {
                    newConds.push({ text: c.text, docId: c.docId && c.docId !== 'general' ? c.docId : null });
                }
            });
            if (modal.querySelectorAll('.lc-er-cond-cb:checked').length) {
                patch.f47aConditions = newConds;
            }

            if (fields.rawText) patch.rawMt700 = fields.rawText;
            if (!Object.keys(patch).length) { modal.remove(); return; }

            try {
                await apiFetch('/api/lc/' + lcId, {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(patch),
                });
                modal.remove();
                onSaved();
            } catch (err) {
                saveBtn.disabled = false;
                saveBtn.textContent = 'Apply selected changes';
                alert('Could not save: ' + err.message);
            }
        });
    }

    function showEmailPanel(toEmail, subject, body) {
        document.querySelector('.lc-email-modal')?.remove();

        const modal = document.createElement('div');
        modal.className = 'lc-email-modal';
        modal.innerHTML = '<div class="lc-email-modal-box">'
            + '<div class="lc-email-modal-hd">'
            + '<span class="lc-email-modal-title">Email Content</span>'
            + '<button class="lc-email-modal-close" type="button" aria-label="Close">✕</button>'
            + '</div>'
            + '<div class="lc-email-modal-field">'
            + '<label class="lc-email-modal-label">To</label>'
            + '<div class="lc-email-modal-row">'
            + '<input class="lc-email-modal-input" id="lc-em-to" readonly value="' + esc(toEmail) + '">'
            + '<button class="lc-email-modal-copy" data-copy-target="lc-em-to" type="button">Copy</button>'
            + '</div>'
            + '</div>'
            + '<div class="lc-email-modal-field">'
            + '<label class="lc-email-modal-label">Subject</label>'
            + '<div class="lc-email-modal-row">'
            + '<input class="lc-email-modal-input" id="lc-em-sub" readonly value="' + esc(subject) + '">'
            + '<button class="lc-email-modal-copy" data-copy-target="lc-em-sub" type="button">Copy</button>'
            + '</div>'
            + '</div>'
            + '<div class="lc-email-modal-field lc-email-modal-field--body">'
            + '<label class="lc-email-modal-label">Body</label>'
            + '<textarea class="lc-email-modal-textarea" id="lc-em-body" readonly>' + esc(body) + '</textarea>'
            + '<button class="lc-email-modal-copy lc-email-modal-copy--body" data-copy-target="lc-em-body" type="button">Copy body</button>'
            + '</div>'
            + '</div>';

        document.body.appendChild(modal);

        modal.querySelector('.lc-email-modal-close').addEventListener('click', () => modal.remove());
        modal.addEventListener('click', e => { if (e.target === modal) modal.remove(); });

        modal.querySelectorAll('.lc-email-modal-copy').forEach(btn => {
            btn.addEventListener('click', async () => {
                const el = modal.querySelector('#' + btn.dataset.copyTarget);
                if (!el) return;
                try {
                    await navigator.clipboard.writeText(el.value);
                    const orig = btn.textContent;
                    btn.textContent = 'Copied!';
                    setTimeout(() => { btn.textContent = orig; }, 1500);
                } catch {}
            });
        });
    }

    function bindDetailEvents(container, id, docs, lc, ctx) {
        // Sections: ▸ opens the details; a checks chip opens its section.
        container.addEventListener('click', e => {
            const t = e.target.closest('[data-lc-toggle], [data-lc-open]');
            if (t) {
                const key = t.dataset.lcToggle || t.dataset.lcOpen;
                const open = _lcOpen.get(id);
                const body = container.querySelector('#lcbody-' + key);
                if (!body || !open) return;
                const show = t.dataset.lcOpen ? true : body.hidden;
                body.hidden = !show;
                show ? open.add(key) : open.delete(key);
                const btn = container.querySelector(`[data-lc-toggle="${key}"]`);
                if (btn) { btn.setAttribute('aria-expanded', String(show)); btn.querySelector('.sd-caret').textContent = show ? '▾' : '▸'; }
                // A checks chip also pops its passed / dismissed checks over it
                // (closed by a click elsewhere or Escape — shipdocs.js).
                const pop = t.dataset.lcOpen && t.nextElementSibling;
                if (pop && pop.classList.contains('sd-passed-pop')) {
                    const showPop = pop.hidden;
                    pop.hidden = !showPop;
                    t.setAttribute('aria-expanded', String(showPop));
                }
                return;
            }
            if (e.target.closest('[data-lc-act="to-docs"]') && ctx.openTab) ctx.openTab('docs');
        });

        // Document name or checks chip → document pop-over (Results · Requirements · Files)
        container.querySelector('#lc-doc-list').addEventListener('click', e => {
            const trigger = e.target.closest('[data-open-doc]');
            if (!trigger) return;
            if (e.target.closest('[data-upload-doc]') || e.target.closest('.lc-doc-extlink') ||
                e.target.closest('[data-compose-insurance]') || e.target.closest('[data-compose-applicant]')) return;
            showDocModal(trigger.dataset.openDoc, trigger.classList.contains('lc-doc-files-line') ? 'files' : null);
        });
        container.querySelector('#lc-doc-list').addEventListener('keydown', e => {
            if (e.key !== 'Enter' && e.key !== ' ') return;
            const hd = e.target.closest('.lc-doc-hd[data-open-doc]');
            if (!hd) return;
            e.preventDefault();
            showDocModal(hd.dataset.openDoc, null);
        });

        // Flag issue as recurring pattern (bound on doc list + results modal)
        container.querySelector('#lc-doc-list').addEventListener('click', handleFlagClick);
        async function handleFlagClick(e) {
            const btn = e.target.closest('.lc-flag-issue-btn');
            if (!btn) return;
            if (btn.classList.contains('lc-flag-issue-btn--saving')) return;

            const checkId   = btn.dataset.flagCheck;
            const checkText = btn.dataset.flagText;
            const aiNote    = btn.dataset.aiNote || '';
            const docId     = btn.dataset.flagDoc;
            const docDef    = docs.find(d => d.id === docId);
            const docTitle  = docDef ? docDef.title : docId;

            // Show inline form just below the button
            const existingForm = btn.parentElement.querySelector('.lc-flag-form');
            if (existingForm) { existingForm.remove(); return; }

            const form = document.createElement('div');
            form.className = 'lc-flag-form';
            form.innerHTML = '<textarea class="lc-flag-pattern" rows="2" placeholder="Describe the pattern to watch for in future checks…">' + esc(aiNote) + '</textarea>'
                + '<div class="lc-flag-form-btns">'
                + '<button class="lc-flag-save" type="button">Save pattern</button>'
                + '<button class="lc-flag-cancel" type="button">Cancel</button>'
                + '</div>';
            btn.parentElement.appendChild(form);
            form.querySelector('.lc-flag-pattern').focus();

            form.querySelector('.lc-flag-cancel').addEventListener('click', () => form.remove());
            form.querySelector('.lc-flag-save').addEventListener('click', async () => {
                const pattern = form.querySelector('.lc-flag-pattern').value.trim();
                if (!pattern) return;
                btn.classList.add('lc-flag-issue-btn--saving');
                try {
                    await apiFetch('/api/lc-known-issues', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ docType: docId, docTitle, checkId, checkText, pattern }),
                    });
                    btn.classList.add('lc-flag-issue-btn--saved');
                    btn.title = 'Saved as recurring issue';
                    form.remove();
                } catch (err) {
                    alert('Could not save: ' + err.message);
                    btn.classList.remove('lc-flag-issue-btn--saving');
                }
            });
        }

        // Condition checkboxes
        container.querySelector('#lc-cond-grid').addEventListener('change', e => {
            const cb = e.target.closest('[data-cond]');
            if (!cb) return;
            cb.closest('.lc-cond-item')?.classList.toggle('lc-cond-item--done', cb.checked);

            lc.condChecks = { ...(lc.condChecks || {}), [cb.dataset.cond]: cb.checked };
            ctx.refresh();

            if (!_pending.condChecks) _pending.condChecks = {};
            _pending.condChecks[cb.dataset.cond] = cb.checked;
            scheduleChecksave(id);
        });

        // Delete known issue
        container.querySelector('#lc-known-issues-card')?.addEventListener('click', async e => {
            const btn = e.target.closest('[data-del-ki]');
            if (!btn) return;
            const kiId = btn.dataset.delKi;
            btn.disabled = true;
            try {
                await apiFetch('/api/lc-known-issues?id=' + encodeURIComponent(kiId), { method: 'DELETE' });
                btn.closest('.lc-ki-row').remove();
                const listEl = container.querySelector('#lc-known-issues-list');
                if (listEl && !listEl.querySelector('.lc-ki-row')) {
                    listEl.innerHTML = '<span class="lc-known-issues-empty">No recurring issues flagged yet.</span>';
                }
            } catch (err) {
                btn.disabled = false;
                alert('Could not delete: ' + err.message);
            }
        });

        // Shipment date (the B/L on-board date): the 21-day deadlines run from it.
        // Cleared, it falls back to the Shipped stage on the Overview.
        container.querySelector('#lc-shipdate')?.addEventListener('change', async e => {
            const val = e.target.value || '';
            await apiFetch('/api/lc/' + id, { method: 'PATCH', body: JSON.stringify({ shipmentDate: val }) }).catch(() => {});
            ctx.shipFromStage = !val && !!ctx.shipped;
            lc.shipmentDate = val || (ctx.shipped ? ctx.shipped.date : '');
            ctx.redraw();
        });

        // Tick the Overview's Shipped / LC presented stage from here.
        container.addEventListener('click', async e => {
            const shipBtn = e.target.closest('[data-lc-stage="shipped"]');
            const presBtn = e.target.closest('#lc-presented-btn');
            if (!ctx.stageAction || (!shipBtn && !presBtn)) return;
            e.preventDefault();
            const btn = shipBtn || presBtn;
            const date = shipBtn ? lc.shipmentDate : (container.querySelector('#lc-presented-date')?.value || nzToday());
            btn.disabled = true;
            try { await ctx.stageAction(shipBtn ? 'shipped' : 'presented', date); }
            catch (err) { btn.disabled = false; alert('Could not tick the stage: ' + err.message); }
        });

        // Per-card document upload — shows draft/final confirm before archiving + checking
        const cardFileInput = container.querySelector('#lc-card-file-input');
        let _activeUploadDocId = null;

        container.querySelector('#lc-doc-list').addEventListener('click', e => {
            const btn = e.target.closest('[data-upload-doc]');
            if (!btn) return;
            e.stopPropagation();
            _activeUploadDocId = btn.dataset.uploadDoc;
            cardFileInput.value = '';
            cardFileInput.click();
        });

        cardFileInput.addEventListener('change', () => {
            if (cardFileInput.files[0] && _activeUploadDocId) {
                showUploadConfirm(cardFileInput.files[0], _activeUploadDocId);
            }
        });

        function showUploadConfirm(file, docId) {
            const resultsEl = container.querySelector('#lccheck-' + docId);
            if (!resultsEl) return;
            const card = container.querySelector('#lcdoc-' + docId);
            if (card) card.classList.add('lc-doc-card--open');
            resultsEl.hidden = false;
            resultsEl.innerHTML = `
                <div class="lc-upload-confirm">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14,2 14,8 20,8"/></svg>
                    <span class="lc-upload-confirm-fname">${esc(file.name)}</span>
                    <label class="lc-upload-confirm-draft-label">
                        <input type="checkbox" class="lc-upload-draft-chk"> Draft
                    </label>
                    <button class="lc-upload-confirm-btn" type="button">Upload &amp; Check</button>
                    <button class="lc-upload-cancel-btn" type="button">Cancel</button>
                </div>`;
            resultsEl.querySelector('.lc-upload-confirm-btn').addEventListener('click', () => {
                const isDraft = resultsEl.querySelector('.lc-upload-draft-chk').checked;
                handleDocCheck(file, docId, isDraft);
            });
            resultsEl.querySelector('.lc-upload-cancel-btn').addEventListener('click', () => {
                resultsEl.hidden = true;
                resultsEl.innerHTML = '';
            });
        }

        // Drive folder: show form on add/change
        container.addEventListener('click', e => {
            if (!e.target.closest('#lc-drive-add-btn') && !e.target.closest('#lc-drive-change-btn')) return;
            container.querySelector('#lc-drive-folder-form').hidden = false;
            container.querySelector('#lc-drive-folder-input')?.focus();
        });

        // ANZ claim-form link: add/change (delegated so it survives re-render)
        container.addEventListener('click', e => {
            if (!e.target.closest('#lc-claimform-add') && !e.target.closest('#lc-claimform-change')) return;
            const url = prompt('Link to the completed ANZ Export Documentary Credit Presentation Form for this LC (Drive/PDF URL):', lc.claimFormUrl || '');
            if (url === null) return;
            lc.claimFormUrl = url.trim();
            apiFetch('/api/lc/' + id, { method: 'PATCH', body: JSON.stringify({ claimFormUrl: lc.claimFormUrl }) }).catch(() => {});
            const wrap = container.querySelector('#lc-claimform-wrap');
            if (wrap) wrap.innerHTML = claimFormControl(lc);
        });

        // Drive folder: save, then backfill-sync any archived files not yet on Drive
        container.querySelector('#lc-drive-save-btn')?.addEventListener('click', async () => {
            const url = container.querySelector('#lc-drive-folder-input').value.trim();
            container.querySelector('#lc-drive-folder-form').hidden = true;
            _driveFolderUrl = url;
            updateDriveFolderDisplay(container, url);
            await apiFetch('/api/lc/' + id, { method: 'PATCH', body: JSON.stringify({ driveFolderUrl: url }) }).catch(() => {});
            if (!url) return;
            const statusEl = lcEl('lc-save-status');
            if (statusEl) statusEl.textContent = 'Syncing files to Drive…';
            try {
                const res = await apiFetch('/api/lc-docs', {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ lcId: id, driveFolderUrl: url, subfolder: lcShipmentFolder(lc) }),
                });
                if (statusEl) {
                    statusEl.textContent = res.failed
                        ? `Drive sync: ${res.synced} uploaded, ${res.failed} failed`
                        : (res.synced ? `${res.synced} file${res.synced === 1 ? '' : 's'} synced to Drive` : '');
                    setTimeout(() => { if (statusEl) statusEl.textContent = ''; }, 4000);
                }
            } catch (e) {
                if (statusEl) statusEl.textContent = 'Drive sync failed: ' + e.message;
            }
            loadArchivedDocs(container, id);
        });

        // Drive folder: cancel
        container.querySelector('#lc-drive-cancel-btn')?.addEventListener('click', () => {
            container.querySelector('#lc-drive-folder-form').hidden = true;
        });

        // Drive folder: remove
        container.querySelector('#lc-drive-remove-btn')?.addEventListener('click', async () => {
            container.querySelector('#lc-drive-folder-form').hidden = true;
            _driveFolderUrl = '';
            updateDriveFolderDisplay(container, '');
            await apiFetch('/api/lc/' + id, { method: 'PATCH', body: JSON.stringify({ driveFolderUrl: '' }) }).catch(() => {});
        });

        function updateDriveFolderDisplay(container, url) {
            const wrap = container.querySelector('#lc-drive-folder-wrap');
            if (!wrap) return;
            wrap.innerHTML = driveFolderControl(url);
            const input = container.querySelector('#lc-drive-folder-input');
            if (input) input.value = url;
        }

        // Link to Shipment — picker populated from import forecast shipments
        container.querySelector('#lc-ship-link-btn')?.addEventListener('click', async () => {
            const form = container.querySelector('#lc-ship-link-form');
            const sel  = container.querySelector('#lc-ship-link-select');
            form.hidden = false;
            try {
                const fc = await apiFetch('/api/import/forecast');
                const ships = (fc.shipments || []).slice().reverse();
                const label = s => s.seq ? 'Shipment #' + s.seq : (s.note || s.id);
                sel.innerHTML = '<option value="">Select a shipment…</option>'
                    + ships.map(s => '<option value="' + escA(s.id) + '" data-ref="' + escA(label(s)) + '">'
                        + esc(label(s)) + (s.ym ? ' · ' + esc(s.ym) : '') + '</option>').join('');
            } catch {
                sel.innerHTML = '<option value="">Could not load shipments</option>';
            }
        });
        container.querySelector('#lc-ship-link-cancel')?.addEventListener('click', () => {
            container.querySelector('#lc-ship-link-form').hidden = true;
        });
        container.querySelector('#lc-ship-link-save')?.addEventListener('click', async () => {
            const sel = container.querySelector('#lc-ship-link-select');
            const opt = sel.options[sel.selectedIndex];
            if (!sel.value) return;
            await apiFetch('/api/lc/' + id, {
                method: 'PATCH',
                body: JSON.stringify({ linkedShipmentId: sel.value, shipmentRef: opt.dataset.ref || sel.value }),
            }).catch(() => {});
            ctx.reload();
        });

        // Delete an archived file (rows live in the doc pop-over's Files tab)
        async function handleArchiveDelete(e, afterDelete) {
            const btn = e.target.closest('[data-del-key]');
            if (!btn) return;
            e.stopPropagation();
            if (!confirm('Remove this archived document?')) return;
            try {
                await fetch(`/api/lc-docs?key=${encodeURIComponent(btn.dataset.delKey)}&lcId=${encodeURIComponent(id)}`, { method: 'DELETE' });
                await loadArchivedDocs(container, id);
                if (afterDelete) afterDelete();
            } catch (err) {
                alert('Could not delete: ' + err.message);
            }
        }

        // Insurance notification — send email (preview strip then open mail client)
        container.querySelector('#lc-doc-list').addEventListener('click', async e => {
            const btn = e.target.closest('[data-compose-insurance]');
            if (!btn) return;
            e.stopPropagation();

            const ins         = lc.insurance || {};
            const toEmail     = ins.email || '';
            const contactName = ins.contactName || 'Sir/Madam';
            const lcRef       = lc.lcNumber || '—';
            const issued      = fmtDate(lc.issuedDate) || '—';

            let finalDocs = [];
            try {
                const res = await apiFetch('/api/lc-docs?lcId=' + encodeURIComponent(id));
                finalDocs = (res.docs || []).filter(d => !d.draft && !d.superseded);
            } catch {}

            const docLines = finalDocs.length
                ? finalDocs.map(d => 'Final ' + (d.docTitle || d.docType)).join('\n')
                : '[No final documents archived yet]';
            const coverNoteRef = ins.coverNote ? 'Referring Cover Note No. ' + ins.coverNote + '.' : '';
            // Quote the specific LC clause(s) this notification fulfils.
            const insClauses = [ins.clauseText]
                .concat((lc.f47aConditions || []).map(c => c.text).filter(t => /insuranc|advis|cover note/i.test(t)))
                .filter(Boolean);
            const clausePara = insClauses.length
                ? '\nLC requirement this fulfils:\n' + insClauses.map(t => '“' + t.trim() + '”').join('\n\n')
                : '';

            const subject = 'Insurance Notification — LC #' + lcRef;
            const body = [
                'Hi ' + contactName + ',',
                '',
                'Please find the attached Final shipping documents for LC: ' + lcRef,
                'Issued ' + issued + '.',
                '',
                docLines,
                coverNoteRef,
                clausePara,
                '',
                'Thanks',
            ].join('\n');

            showEmailPanel(toEmail, subject, body);
        });

        // Applicant documents email — show copyable text panel
        container.querySelector('#lc-doc-list').addEventListener('click', async e => {
            const btn = e.target.closest('[data-compose-applicant]');
            if (!btn) return;
            e.stopPropagation();

            const ap    = lc.applicant || {};
            const lcRef = lc.lcNumber || '—';

            let finalDocs = [];
            try {
                const res = await apiFetch('/api/lc-docs?lcId=' + encodeURIComponent(id));
                finalDocs = (res.docs || []).filter(d => !d.draft && !d.superseded);
            } catch {}

            const docLines = finalDocs.length
                ? finalDocs.map(d => '- ' + (d.docTitle || d.docType)).join('\n')
                : '[No final documents archived yet]';

            // Quote the specific LC clause(s) this email fulfils.
            const apClauses = (lc.f47aConditions || []).map(c => c.text)
                .filter(t => /non-negotiable|forward|to the applicant|within 21|21 ?\(/i.test(t));
            const clausePara = apClauses.length
                ? '\nLC requirement this fulfils:\n' + apClauses.map(t => '“' + t.trim() + '”').join('\n\n') + '\n'
                : '';

            const subject = 'Shipping Documents — LC #' + lcRef;
            const body = [
                'Dear ' + (ap.name || 'Sir/Madam') + ',',
                '',
                'Please find attached one full set of non-negotiable shipping documents for LC #' + lcRef + ':',
                '',
                docLines,
                clausePara,
                'As required under the LC, this email and its attachments constitute the forwarding of documents within 21 days of shipment.',
                'Please retain a copy of this email to present with the original shipping documents.',
                '',
                'Regards,',
                'Enviroware Ltd',
            ].join('\n');

            showEmailPanel(ap.email || '', subject, body);
        });

        // Copy LC number to clipboard
        container.querySelector('[data-copy]')?.addEventListener('click', async function() {
            const text = this.dataset.copy;
            try {
                await navigator.clipboard.writeText(text);
                this.classList.add('lc-copy-btn--ok');
                setTimeout(() => this.classList.remove('lc-copy-btn--ok'), 1500);
            } catch {}
        });

        // Upload LC PDF to re-extract fields
        const extractBtn   = container.querySelector('#lc-extract-btn');
        const extractInput = container.querySelector('#lc-extract-file-input');
        if (extractBtn && extractInput) {
            extractBtn.addEventListener('click', () => extractInput.click());
            extractInput.addEventListener('change', async () => {
                const file = extractInput.files[0];
                if (!file) return;
                extractInput.value = '';
                const label = extractBtn.textContent;
                extractBtn.disabled = true;
                extractBtn.textContent = 'Reading…';
                showExtractOverlay('Reading document…');
                try {
                    const base64 = await fileBase64(file);
                    extractBtn.textContent = 'Extracting…';
                    showExtractOverlay('Extracting fields with AI…');
                    const json = await apiFetch('/api/lc-extract', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ data: base64, mediaType: 'application/pdf' }),
                    });
                    // Also archive the source LC PDF to KV + the shipment Drive
                    // folder (e.g. 42_LetterOfCredit_050826.pdf). Non-blocking.
                    fetch('/api/lc-docs', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            lcId: id, docType: 'letterOfCredit', docTitle: 'Letter of Credit',
                            filename: lcStructuredFilename(lc, 'letterOfCredit', 'lc.pdf'),
                            data: base64, driveFolderUrl: _driveFolderUrl,
                            subfolder: lcShipmentFolder(lc), draft: false,
                        }),
                    }).catch(e => console.error('[LC] source PDF archive failed', e));
                    hideExtractOverlay();
                    showExtractReviewModal(json.fields, lc, id, () => ctx.reload());
                } catch (err) {
                    hideExtractOverlay();
                    alert('Extraction failed: ' + err.message);
                } finally {
                    extractBtn.disabled = false;
                    extractBtn.textContent = label;
                }
            });
        }

        // Print presentation checklist — copy counts + status per document
        container.querySelector('#lc-print-checklist-btn')?.addEventListener('click', () => printChecklist());

        function printChecklist() {
            const shipLabel = lc.shipmentRef || ('LC ' + (lc.lcNumber || ''));
            // Presentation groupings (differ from the page's — Bill of Exchange
            // sits under Third Party here).
            const CHECKLIST_GROUPS = [
                { label: 'Enviroware Documents', ids: ['commercialInvoice', 'packingList', 'beneficiaryCertificate', 'inspectionCertificate'] },
                { label: 'Third Party',          ids: ['draft', 'billOfLading', 'certificateOfOrigin'] },
                { label: 'Emails',               ids: ['insuranceNotification', 'applicantEmail'] },
            ];
            const byId = {};
            docs.forEach(d => { byId[d.id] = d; });
            const docRow = d => {
                const all    = _archivedByType[d.id] || [];
                const latest = all.find(x => !x.draft && !x.superseded) || all[0] || null;
                const saved  = (lc.aiChecks || {})[d.id];
                const ma     = (lc.manualAccepts || {})[d.id];
                let status = '—';
                if (ma) status = 'Accepted';
                else if (saved && Array.isArray(saved.results)) {
                    const f  = saved.results.filter(r => r.result === 'fail').length;
                    const fl = saved.results.filter(r => r.result === 'flag').length;
                    status = f ? (f + ' fail') : fl ? (fl + ' flag') : 'Pass';
                }
                return `<tr>
                    <td class="chk">☐</td>
                    <td class="doc">${esc(d.title)}</td>
                    <td class="copies">${esc(d.copies)}</td>
                    <td class="file">${latest ? esc(latest.filename) : '<span class="muted">not registered</span>'}</td>
                    <td class="status status--${status.toLowerCase().replace(/[^a-z]/g,'')}">${esc(status)}</td>
                </tr>`;
            };
            const seen = new Set();
            let rows = CHECKLIST_GROUPS.map(gp => {
                const groupDocs = gp.ids.map(cid => byId[cid]).filter(Boolean);
                groupDocs.forEach(d => seen.add(d.id));
                if (!groupDocs.length) return '';
                return `<tr class="grp"><td colspan="5">${esc(gp.label)}</td></tr>`
                    + groupDocs.map(docRow).join('');
            }).join('');
            // Any doc not covered above (safety net) under "Other".
            const others = docs.filter(d => !seen.has(d.id));
            if (others.length) rows += '<tr class="grp"><td colspan="5">Other</td></tr>' + others.map(docRow).join('');

            // Covering letter (page 2) — beneficiary → ANZ (advising/nominated bank).
            const adv = lc.advisingBank || {};
            const ab  = lc.applicantBank || {};
            const orderedDocs = [];
            CHECKLIST_GROUPS.forEach(gp => gp.ids.forEach(cid => { if (byId[cid]) orderedDocs.push(byId[cid]); }));
            docs.forEach(d => { if (!orderedDocs.includes(d)) orderedDocs.push(d); });
            const letterList = orderedDocs.map(d => `<li>${esc(d.title)} — <strong>${esc(d.copies)}</strong></li>`).join('');
            const today = fmtDate(new Date().toISOString().slice(0, 10));
            const logoUrl = location.origin + '/enviroware_logo_clean.png'; // absolute — print window has no base URL

            const win = window.open('', '_blank', 'width=940,height=860');
            if (!win) return;
            win.document.write(`<!DOCTYPE html><html><head><meta charset="utf-8">
                <title>Presentation Checklist — LC ${esc(lc.lcNumber || '')}</title>
                <style>
                    * { box-sizing: border-box; }
                    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; color: #1e293b; margin: 32px; }
                    h1 { font-size: 20px; margin: 0 0 4px; }
                    .meta { color: #475569; font-size: 13px; margin-bottom: 20px; }
                    .meta strong { color: #1e293b; }
                    table { width: 100%; border-collapse: collapse; font-size: 13px; }
                    th { text-align: left; font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; color: #94a3b8; border-bottom: 2px solid #e2e8f0; padding: 6px 8px; }
                    td { padding: 9px 8px; border-bottom: 1px solid #f1f5f9; vertical-align: top; }
                    td.chk { font-size: 16px; width: 28px; }
                    td.copies { font-weight: 700; white-space: nowrap; }
                    td.doc { font-weight: 600; }
                    tr.grp td { background: #f8fafc; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.06em; color: #475569; padding-top: 12px; border-bottom: 1px solid #e2e8f0; }
                    .muted { color: #cbd5e1; }
                    .status--pass, .status--accepted { color: #15803d; }
                    .status--fail { color: #b91c1c; font-weight: 700; }
                    .foot { margin-top: 22px; font-size: 11px; color: #94a3b8; }
                    .page-break { page-break-before: always; }
                    .letter { font-size: 13px; line-height: 1.6; max-width: 640px; margin-top: 28px; }
                    .letter p { margin: 12px 0; }
                    .letter-logo { height: 48px; width: auto; display: block; margin-bottom: 24px; }
                    .letter-date { color: #475569; margin-bottom: 26px; }
                    .letter-to { font-weight: 600; margin-bottom: 20px; }
                    .letter-re { margin: 18px 0; }
                    .letter-docs { margin: 10px 0 14px 18px; }
                    .letter-docs li { margin: 4px 0; }
                    .letter-sign { margin-top: 30px; }
                    @page { size: A4; margin: 16mm; }
                    @media print { body { margin: 0; padding: 0; } .letter { margin-top: 0; } }
                </style></head><body>
                <h1>Presentation Checklist</h1>
                <div class="meta"><strong>LC #${esc(lc.lcNumber || '—')}</strong> · ${esc(shipLabel)} · ${esc(lc.beneficiary || 'Enviroware Ltd')} → ${esc((lc.applicant || {}).name || '—')}<br>
                    Amount ${esc(fmtAmt(lc.currency, lc.amount))} · Latest ship ${esc(fmtDate(lc.latestShipDate) || '—')} · Present by ${esc(fmtDate(lc.expiryDate) || '—')}</div>
                <table>
                    <thead><tr><th></th><th>Document</th><th>Copies to present</th><th>Registered file</th><th>Check</th></tr></thead>
                    <tbody>${rows}</tbody>
                </table>
                <div class="foot">Generated ${esc(today)} — tick each document as it's printed and assembled. "Copies to present" is the LC-required count.</div>

                <div class="page-break"></div>
                <div class="letter">
                    <img class="letter-logo" src="${esc(logoUrl)}" alt="Enviroware" onerror="this.style.display='none'">
                    <div class="letter-date">${esc(today)}</div>
                    <div class="letter-to">${esc(adv.name || 'ANZ Bank New Zealand Limited')}<br>Trade &amp; Supply Chain<br>Level 24, ANZ Centre, 23-29 Albert Street<br>Auckland, New Zealand</div>
                    <p>Dear Trade Services Team,</p>
                    <p class="letter-re"><strong>Re: Documentary Credit No. ${esc(lc.lcNumber || '—')}${ab.name ? ' (issued by ' + esc(ab.name) + ')' : ''}</strong></p>
                    <p>Please find the documents listed below, presented for negotiation under the above documentary credit${lc.amount != null ? ' (' + esc(fmtAmt(lc.currency, lc.amount)) + ')' : ''} for ${esc(shipLabel)}. We confirm they are presented in line with the terms of the credit.</p>
                    <ol class="letter-docs">${letterList}</ol>
                    <p>We look forward to hearing your review of these documents. If you need anything further, just let us know.</p>
                    <p class="letter-sign">Cheers,<br><br><br>${esc(lc.beneficiary || 'Enviroware Ltd')}</p>
                </div>
                </body></html>`);
            win.document.close();
            win.focus();
        }

        // Shipment link — populate dropdown from active orders
        // Unlink shipment
        container.querySelector('#lc-ship-unlink-btn')?.addEventListener('click', async () => {
            if (!confirm('Unlink this LC from ' + (lc.shipmentRef || 'its shipment') + '?')) return;
            await apiFetch('/api/lc/' + id, { method: 'PATCH', body: JSON.stringify({ linkedShipmentId: '' }) }).catch(() => {});
            if (ctx.onUnlinked) ctx.onUnlinked(); else ctx.reload();
        });

        loadArchivedDocs(container, id);
        loadKnownIssues(container);

        // Document pop-over — tabs: Results · Requirements · Files
        function showDocModal(docId, tab) {
            const docDef = docs.find(d => d.id === docId);
            if (!docDef) return;
            const saved   = (lc.aiChecks || {})[docId];
            const hasRes  = saved && Array.isArray(saved.results) && saved.results.length;
            const active  = tab || (hasRes ? 'results' : 'reqs');

            document.querySelector('.lc-results-modal')?.remove();
            const modal = document.createElement('div');
            modal.className = 'lc-extract-modal lc-results-modal';
            modal.innerHTML = '<div class="lc-extract-modal-box">'
                + '<div class="lc-extract-modal-hd">'
                + '<span class="lc-extract-modal-title">' + esc(docDef.title)
                + ' <span class="lc-copies-badge" title="Copies to present">' + esc(docDef.copies) + '</span></span>'
                + '<span class="lc-extract-modal-sub">' + esc(docDef.desc) + '</span>'
                + '<div class="lc-doc-tabs">'
                + '<button class="lc-doc-tab' + (active === 'results' ? ' lc-doc-tab--on' : '') + '" data-doc-tab="results" type="button">Check results</button>'
                + '<button class="lc-doc-tab' + (active === 'reqs' ? ' lc-doc-tab--on' : '') + '" data-doc-tab="reqs" type="button">Requirements (' + docDef.checks.length + ')</button>'
                + '<button class="lc-doc-tab' + (active === 'files' ? ' lc-doc-tab--on' : '') + '" data-doc-tab="files" type="button">Files</button>'
                + '<a class="lc-doc-tab-cite" data-cite="lcref-46a-' + esc(docDef.id) + '" role="button" tabindex="0" title="Jump to LC reference">§ LC clause</a>'
                + '</div>'
                + '<button class="lc-email-modal-close" data-res-close type="button">✕</button>'
                + '</div>'
                + manualAcceptBanner(docId)
                + '<div class="lc-extract-modal-body" id="lc-doc-modal-body"></div>'
                + '</div>';
            document.body.appendChild(modal);

            const bodyEl = modal.querySelector('#lc-doc-modal-body');

            function renderTab(which) {
                modal.querySelectorAll('.lc-doc-tab').forEach(b =>
                    b.classList.toggle('lc-doc-tab--on', b.dataset.docTab === which));
                bodyEl.innerHTML = which === 'results' ? resultsTabHtml()
                                 : which === 'reqs'    ? reqsTabHtml()
                                 : filesTabHtml();
            }

            function reqsTabHtml() {
                const rowHtml = (c, i) =>
                    '<div class="lc-reqs-row">'
                    + '<span class="lc-reqs-num">' + String(i + 1).padStart(2, '0') + '</span>'
                    + '<span class="lc-reqs-text">' + esc(c.text)
                    + ' <a class="lc-cite-link" style="opacity:0.55" data-cite="' + (c.cite || 'lc-raw-section') + '" role="button" tabindex="0" title="View in LC reference">§</a></span>'
                    + '</div>';
                // Grouped by strictness: Must State (exact) · Soft Match (wording
                // tolerated) · General Requirements (universal F47A, collapsed).
                // All tiers are still checked — this is display grouping only.
                const byTier = t => docDef.checks.filter(c => (c.tier || 'must') === t);
                let html = '';
                [['must', 'Must State', 'specific phrasing & values this document must show'],
                 ['soft', 'Soft Match', 'should match — minor wording / format differences tolerated']].forEach(([tier, label, hint]) => {
                    const rows = byTier(tier);
                    if (!rows.length) return;
                    html += '<div class="lc-reqs-grouphd">' + label + ' <span class="lc-reqs-grouphint">' + hint + '</span></div>'
                        + rows.map(rowHtml).join('');
                });
                const general = byTier('general');
                if (general.length) {
                    html += '<details class="lc-reqs-general">'
                        + '<summary>General Requirements — ' + general.length + ' conditions apply to all documents <span class="lc-reqs-general-hint">(still checked)</span></summary>'
                        + general.map(rowHtml).join('')
                        + '</details>';
                }
                return html;
            }

            function filesTabHtml() {
                const link = (lc.docLinks || {})[docId] || '';
                let html = '<div class="lc-res-sec-hd"><span>Template</span></div>'
                    + '<div class="lc-files-template">'
                    + (link
                        ? '<a href="' + esc(link) + '" target="_blank" rel="noopener" class="lc-doc-extlink">' + docLinkIcon(link) + ' Open template →</a>'
                        : '<span class="lc-archive-empty" style="padding:0">No template linked.</span>')
                    + '<button class="lc-doc-reqs-btn" data-edit-link="' + esc(docId) + '" type="button">'
                    + (link ? 'Change link' : '+ Add link') + '</button>'
                    + '</div>'
                    + '<div class="lc-res-sec-hd"><span>Upload history</span></div>';
                const rows = (_archivedByType[docId] || []);
                html += rows.length
                    ? rows.map(archiveRowHtml).join('')
                    : '<span class="lc-archive-empty">No files uploaded yet.</span>';
                return html;
            }

            function resultsTabHtml() {
                if (!hasRes) return '<span class="lc-archive-empty">No check run yet — upload a PDF to check this document against the LC.</span>';
                return resultsBodyHtml(docDef, saved);
            }

            renderTab(active);

            modal.addEventListener('click', ev => {
                const tabBtn = ev.target.closest('[data-doc-tab]');
                if (tabBtn) { renderTab(tabBtn.dataset.docTab); return; }

                const filterBtn = ev.target.closest('[data-res-filter]');
                if (filterBtn) { applyResFilter(modal, filterBtn.dataset.resFilter); return; }

                const editLink = ev.target.closest('[data-edit-link]');
                if (editLink) {
                    const cur = (lc.docLinks || {})[docId] || '';
                    const url = prompt('Template link (Google Drive, Docs, or Sheets URL):', cur);
                    if (url === null) return;
                    lc.docLinks = { ...(lc.docLinks || {}), [docId]: url.trim() };
                    apiFetch('/api/lc/' + id, {
                        method: 'PATCH',
                        body: JSON.stringify({ docLinks: { [docId]: url.trim() } }),
                    }).catch(e => alert('Could not save link: ' + e.message));
                    renderTab('files');
                    return;
                }

                if (ev.target.closest('[data-manual-accept]')) { toggleManualAccept(docId, modal); return; }
                if (ev.target.closest('[data-del-key]')) { handleArchiveDelete(ev, () => renderTab('files')); return; }
                if (ev.target === modal || ev.target.closest('[data-res-close]')) { modal.remove(); return; }
                const citeEl = ev.target.closest('.lc-cite-link') || ev.target.closest('.lc-doc-tab-cite');
                if (citeEl) { ev.preventDefault(); modal.remove(); scrollToClause(citeEl.dataset.cite); return; }
                handleFlagClick(ev);
            });
        }

        // Manual-accept override — banner in the pop-over for external documents.
        function manualAcceptBanner(docId) {
            if (!MANUAL_ACCEPT_DOCS.has(docId)) return '';
            const ma = (lc.manualAccepts || {})[docId];
            const on = !!ma;
            const when = on && ma.at ? ' · ' + fmtDate(ma.at.slice(0, 10)) : '';
            return '<div class="lc-manual-accept' + (on ? ' lc-manual-accept--on' : '') + '">'
                + '<span class="lc-manual-accept-txt">' + (on ? '✓ Manually accepted' + esc(when) : 'Third-party document — accept manually if the AI check can’t confirm it') + '</span>'
                + '<button class="lc-manual-accept-btn" data-manual-accept type="button">' + (on ? 'Undo' : 'Manual accept') + '</button>'
                + '</div>';
        }

        async function toggleManualAccept(docId, modal) {
            const on = !!(lc.manualAccepts || {})[docId];
            const next = on ? null : { at: new Date().toISOString() };
            lc.manualAccepts = { ...(lc.manualAccepts || {}), [docId]: next };
            // Refresh the banner in place, and the page behind it
            const banner = modal.querySelector('.lc-manual-accept');
            if (banner) banner.outerHTML = manualAcceptBanner(docId);
            ctx.redraw();
            apiFetch('/api/lc/' + id, {
                method: 'PATCH',
                body: JSON.stringify({ manualAccepts: { [docId]: next } }),
            }).catch(e => console.error('manual accept save failed', e));
        }

        // Grouped results body (sections → named checks) + filter pills
        function resultsBodyHtml(docDef, saved) {
            const docId   = docDef.id;
            const results = saved.results;

            const byId = {};
            results.forEach(r => { byId[r.checkId] = r; });

            // Group checks (that have a result) by section, in fixed order
            const groups = {};
            docDef.checks.forEach(c => {
                const r = byId[c.id];
                if (!r) return;
                const meta = checkMeta(c);
                (groups[meta.section] = groups[meta.section] || []).push({ c, r, name: meta.name });
            });

            let bodyHtml = '';
            RESULT_SECTIONS.filter(s => groups[s]).forEach(section => {
                const rows = groups[section];
                const secFail = rows.filter(x => x.r.result === 'fail').length;
                const secFlag = rows.filter(x => x.r.result === 'flag').length;
                const secTally = (rows.length - secFail - secFlag) + ' ✓'
                    + (secFlag ? ' · ' + secFlag + ' ⚠' : '')
                    + (secFail ? ' · ' + secFail + ' ✗' : '');

                bodyHtml += '<div class="lc-res-sec-hd"><span>' + esc(section) + '</span><span class="lc-res-sec-tally">' + secTally + '</span></div>';
                // Issues first within each section, passes after
                rows.sort((a, b) => (a.r.result === 'pass') - (b.r.result === 'pass'));
                rows.forEach(({ c, r, name }) => {
                    const cls  = r.result === 'pass' ? 'pass' : r.result === 'flag' ? 'flag' : 'fail';
                    const icon = r.result === 'pass' ? '✓' : r.result === 'flag' ? '⚠' : '✗';
                    const citeLink = '<a class="lc-cite-link" style="opacity:0.55" data-cite="' + (c.cite || 'lc-raw-section') + '" role="button" tabindex="0" title="View in LC reference">§</a>';
                    const noteAttr = r.note ? ' data-ai-note="' + esc(r.note) + '"' : '';
                    bodyHtml += '<div class="lc-res-row lc-res-row--' + cls + '">'
                        + '<span class="lc-check-ai-badge lc-check-ai-badge--' + cls + '">' + icon + '</span>'
                        + '<div class="lc-res-row-body">'
                        + '<span class="lc-res-name">' + esc(name) + citeLink + '</span>'
                        + (r.result !== 'pass' && r.note ? '<span class="lc-res-note">' + esc(r.note) + '</span>' : '')
                        + '</div>'
                        + (r.result !== 'pass'
                            ? '<button class="lc-flag-issue-btn" type="button" title="Flag as recurring issue"'
                              + ' data-flag-doc="' + esc(docId) + '" data-flag-check="' + esc(c.id) + '" data-flag-text="' + esc(c.text) + '"' + noteAttr + '>⚑</button>'
                            : '')
                        + '</div>';
                });
            });

            const when = saved.checkedAt ? fmtDate(saved.checkedAt.slice(0, 10)) : '';
            const meta = [saved.filename, saved.draft ? 'Draft' : 'Final', when ? 'checked ' + when : '']
                .filter(Boolean).join(' · ');

            const nPass = results.filter(r => r.result === 'pass').length;
            const nFlag = results.filter(r => r.result === 'flag').length;
            const nFail = results.filter(r => r.result === 'fail').length;

            return '<div class="lc-res-meta">' + esc(meta) + '</div>'
                + '<div class="lc-res-filters">'
                + '<button class="lc-res-filter lc-res-filter--on" data-res-filter="all" type="button">All (' + results.length + ')</button>'
                + '<button class="lc-res-filter lc-res-filter--green" data-res-filter="pass" type="button">✓ ' + nPass + '</button>'
                + '<button class="lc-res-filter lc-res-filter--amber" data-res-filter="flag" type="button">⚠ ' + nFlag + '</button>'
                + '<button class="lc-res-filter lc-res-filter--red" data-res-filter="fail" type="button">✗ ' + nFail + '</button>'
                + '</div>'
                + bodyHtml;
        }

        function applyResFilter(modal, f) {
            modal.querySelectorAll('.lc-res-row').forEach(row => {
                row.hidden = f !== 'all' && !row.classList.contains('lc-res-row--' + f);
            });
            modal.querySelectorAll('.lc-res-sec-hd').forEach(hd => {
                let el = hd.nextElementSibling, any = false;
                while (el && !el.classList.contains('lc-res-sec-hd')) {
                    if (el.classList.contains('lc-res-row') && !el.hidden) any = true;
                    el = el.nextElementSibling;
                }
                hd.hidden = !any;
            });
            modal.querySelectorAll('.lc-res-filter').forEach(b =>
                b.classList.toggle('lc-res-filter--on', b.dataset.resFilter === f));
        }

        async function handleDocCheck(file, docId, isDraft = false) {
            const docDef = docs.find(d => d.id === docId);
            if (!docDef) return;

            const resultsEl = container.querySelector('#lccheck-' + docId);
            if (!resultsEl) return;

            const card = container.querySelector('#lcdoc-' + docId);
            if (card) card.classList.add('lc-doc-card--open');

            resultsEl.hidden = false;
            resultsEl.innerHTML = '<div class="lc-card-check-loading">⏳ Reading document…</div>';

            let archiveLabel = '';
            let archiveErrDetail = '';
            try {
                const base64 = await new Promise((resolve, reject) => {
                    const reader = new FileReader();
                    reader.onload  = () => resolve(reader.result.split(',')[1]);
                    reader.onerror = () => reject(new Error('Failed to read file'));
                    reader.readAsDataURL(file);
                });
                _checkBase64.set(docId, base64);

                // Step 1 — Archive immediately
                const loadEl = () => resultsEl.querySelector('.lc-card-check-loading');
                if (loadEl()) loadEl().textContent = _driveFolderUrl ? '⏳ Saving to KV + Drive…' : '⏳ Saving document…';
                try {
                    const ar = await fetch('/api/lc-docs', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            lcId: id, docType: docId, docTitle: docDef.title,
                            filename: lcStructuredFilename(lc, docId, file.name),
                            data: base64, driveFolderUrl: _driveFolderUrl,
                            subfolder: lcShipmentFolder(lc), draft: isDraft,
                        }),
                    });
                    const aj = await ar.json();
                    if (aj.ok) {
                        const driveOk  = aj.meta?.driveViewLink;
                        const driveErr = aj.meta?.driveError;
                        if (driveErr) {
                            archiveErrDetail = driveErr;
                            console.error('[LC Drive] upload failed for', file.name, '—', driveErr);
                        }
                        archiveLabel = isDraft
                            ? (driveErr ? 'Draft saved · Drive error' : 'Draft saved')
                            : driveErr  ? `Final saved · Drive error`
                            : driveOk   ? 'Final saved + Drive ↗'
                            : 'Final saved';
                        loadArchivedDocs(container, id);
                    }
                } catch (e) { archiveLabel = 'Save failed'; archiveErrDetail = e.message; console.error('[LC Drive] archive request failed:', e); }

                // Step 2 — Check against LC requirements
                if (loadEl()) loadEl().textContent = '⏳ Checking against LC requirements…';
                const lcContext = {
                    lcNumber:         lc.lcNumber,
                    issuedDate:       lc.issuedDate,
                    expiryDate:       lc.expiryDate,
                    latestShipDate:   lc.latestShipDate,
                    shipmentDate:     lc.shipmentDate,       // actual shipment date, known to the Hub
                    estimatedShipDate: lc.estimatedShipDate,
                    currency:         lc.currency,
                    amount:           lc.amount,
                    presentationDays: lc.presentationDays,
                    beneficiary:      lc.beneficiary,
                    applicant:        lc.applicant,
                    applicantBank:    lc.applicantBank,
                    advisingBank:     lc.advisingBank,
                    goods:            lc.goods,
                    ports:            lc.ports,
                    proformaRef:      lc.proformaRef,
                    proformaDate:     lc.proformaDate,
                    insurance:        lc.insurance,
                    governedBy:       lc.governedBy,
                    f47aConditions:   lc.f47aConditions,
                };
                const res  = await fetch('/api/lc-check', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ docType: docId, docTitle: docDef.title, checks: docDef.checks, data: base64, mediaType: 'application/pdf', lcContext }),
                });
                const json = await res.json();
                if (!json.ok) throw new Error(json.error || 'Check failed');

                const results = json.results;

                // Persist so the evaluation survives navigation
                const stored = { results, checkedAt: new Date().toISOString(), filename: file.name, draft: isDraft };
                lc.aiChecks = { ...(lc.aiChecks || {}), [docId]: stored };
                apiFetch('/api/lc/' + id, {
                    method: 'PATCH',
                    body: JSON.stringify({ aiChecks: { [docId]: stored } }),
                }).catch(e => console.error('[LC check] failed to persist results:', e));
                ctx.redraw();
                const statusEl = lcEl('lc-save-status');
                if (statusEl && archiveLabel) {
                    statusEl.textContent = archiveLabel + (archiveErrDetail ? ': ' + archiveErrDetail : '');
                    setTimeout(() => { if (statusEl.isConnected) statusEl.textContent = ''; }, 6000);
                }

            } catch (err) {
                resultsEl.innerHTML = '<div class="lc-check-matrix-bar lc-check-matrix-bar--fail lc-check-ai-bar">'
                    + '<span class="lc-check-matrix-tally">✗ ' + esc(err.message) + '</span>'
                    + (archiveLabel ? '<span class="lc-doc-version-badge lc-doc-version-badge--' + (isDraft ? 'draft' : 'final') + '"'
                        + (archiveErrDetail ? ' title="' + esc(archiveErrDetail) + '" style="cursor:help"' : '') + '>' + esc(archiveLabel) + '</span>' : '')
                    + '</div>';
                resultsEl.hidden = false;
            }
        }
    }

    // Archived documents for the open LC, grouped by docType — read by the doc pop-over
    let _archivedByType = {};

    function archiveRowHtml(d) {
        const versionCls   = d.superseded ? 'superseded' : d.draft ? 'draft' : 'final';
        const versionLabel = d.superseded ? 'Superseded' : d.draft ? 'Draft' : 'Final';
        return `
            <div class="lc-archive-row${d.superseded ? ' lc-archive-row--superseded' : ''}">
                <span class="lc-doc-version-badge lc-doc-version-badge--${versionCls}">${versionLabel}</span>
                <span class="lc-archive-name">${esc(d.filename)}</span>
                <span class="lc-archive-date">${esc(fmtDate((d.uploadedAt || '').slice(0, 10)))}</span>
                <a class="lc-archive-view" href="/api/lc-doc-file?key=${encodeURIComponent(d.key)}&filename=${encodeURIComponent(d.filename)}" target="_blank">View PDF</a>
                ${d.driveViewLink
                    ? `<a class="lc-archive-drive-link" href="${esc(d.driveViewLink)}" target="_blank" title="View in Google Drive">
                           <svg width="12" height="12" viewBox="0 0 24 24" fill="none"><polygon points="7.5,3 16.5,3 22,13 13,13" fill="#fbbc04"/><polygon points="2,13 7.5,3 11.5,13 6,23" fill="#34a853"/><polygon points="12,13 6,23 18,23 24,13" fill="#4285f4"/></svg>
                           Drive
                       </a>`
                    : d.driveError
                        ? `<span class="lc-archive-drive-err" title="${esc(d.driveError)}">Drive ✗</span>`
                        : ''
                }
                <button class="lc-archive-del" data-del-key="${esc(d.key)}" type="button" title="Delete">✕</button>
            </div>`;
    }

    async function loadArchivedDocs(container, lcId) {
        try {
            const json = await apiFetch('/api/lc-docs?lcId=' + lcId);
            const byType = {};
            (json.docs || []).forEach(d => {
                (byType[d.docType] = byType[d.docType] || []).push(d);
            });
            _archivedByType = byType; // consumed by the doc pop-over Files tab + print checklist
        } catch { /* ignore — pop-over shows the empty state */ }
    }

    async function loadKnownIssues(container) {
        const listEl = container.querySelector('#lc-known-issues-list');
        if (!listEl) return;
        try {
            const json   = await apiFetch('/api/lc-known-issues');
            const issues = json.issues || [];
            if (!issues.length) {
                listEl.innerHTML = '<span class="lc-known-issues-empty">No recurring issues flagged yet. Use the ⚑ button on a check result to add one.</span>';
                return;
            }
            listEl.innerHTML = issues.map(i => {
                return '<div class="lc-ki-row" data-ki-id="' + esc(i.id) + '">'
                    + '<div class="lc-ki-body">'
                    + (i.docTitle ? '<span class="lc-ki-doc">' + esc(i.docTitle) + '</span>' : '')
                    + '<span class="lc-ki-pattern">' + esc(i.pattern) + '</span>'
                    + '</div>'
                    + '<button class="lc-ki-del" data-del-ki="' + esc(i.id) + '" type="button" title="Remove">✕</button>'
                    + '</div>';
            }).join('');
        } catch {
            listEl.innerHTML = '<span class="lc-known-issues-empty">Could not load.</span>';
        }
    }

    // ── Public router ─────────────────────────────────────────────────────────

    async function render(container, subpath) {
        _pending    = {};
        _activeLcId = null;
        clearTimeout(_saveTimer);

        if (!subpath || subpath === '') return renderList(container);
        if (subpath === 'new')          return renderCreate(container);
        return renderDetail(container, subpath);
    }

    return {
        render,
        renderShipmentTab,
        setPendingShip:   ref           => { _pendingShipRef = ref; },
        setPendingShipId: (shipId, seq) => { _pendingShipId = shipId; _pendingShipRef = 'Shipment #' + seq; },
    };
})();
