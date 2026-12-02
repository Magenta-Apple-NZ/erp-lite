// POST /api/import/export-docs/:shipmentId/lc-doc
// Body: { filename, data: <base64 PDF>, text: <the PDF's text, extracted in the browser> }
// A draft LC (MT700 printout, "[DRAFT]", F20 "-") or the issued LC. The text is
// parsed deterministically (../../_lcdraft.js) and checked on every read of
// the view; nothing here calls AI. Every version is kept on record.lcDocs.
// The issued LC fills the LC number (F20) and date of issue (F31C) when they
// are blank; it never overwrites different ones (the view's checks say so).

import { jsonResponse, errResponse } from '../../../_xero.js';
import { K, buildView, loadRecord, saveRecord, loadShipments, whoami, viewError } from '../_store.js';
import { parseMt700 } from '../../_lcdraft.js';
import { longDate } from '../../_exportdocs.js';

const MAX_B64 = 20 * 1024 * 1024;
const MAX_TEXT = 200 * 1024;

export async function onRequestPost({ env, params, request }) {
    try {
        if (!(await loadShipments(env)).some(s => s.id === params.id)) return errResponse('Shipment not found', 404);
        const body = await request.json();
        const data = String(body.data || '').replace(/^data:[^;]+;base64,/, '').replace(/\s/g, '');
        const text = String(body.text || '');
        if (!data) return errResponse('No file data', 400);
        if (data.length > MAX_B64) return errResponse('File too large (max ~15 MB)', 413);
        if (!text.trim()) return errResponse("No text could be read from the PDF — is it a scan? The LC check needs the bank's text PDF", 422);
        if (text.length > MAX_TEXT) return errResponse('That PDF has far more text than an LC', 413);
        const parsed = parseMt700(text);
        if (!parsed.fields['45A'] && !parsed.fields['46A'] && !parsed.fields['47A']) {
            return errResponse("This doesn't look like an MT700 LC: no F45A, F46A or F47A fields found", 422);
        }
        const kind = parsed.isDraft ? 'lcDraft' : 'lcFinal';
        const filename = String(body.filename || `${kind}.pdf`).replace(/[\r\n"]/g, '').slice(0, 160);
        const who = whoami(request);
        const now = new Date().toISOString();

        const key = `${params.id}:${kind}:${Date.now().toString(36)}`;
        await env.ORDERS_KV.put(K.file(key), data);
        const rec = await loadRecord(env, params.id);
        const docs = rec.lcDocs || [];
        const version = docs.filter(d => d.kind === kind).length + 1;
        const meta = { key, kind, filename, size: Math.round(data.length * 3 / 4), uploadedAt: now, by: who };
        rec.lcDocs = [...docs, { ...meta, version, draftNumber: parsed.draftNumber || null, text }];
        rec.fileHistory = [meta, ...(rec.fileHistory || [])].slice(0, 50);

        const actions = [kind === 'lcDraft'
            ? `Uploaded draft LC version ${version}${parsed.draftNumber ? ` (bank draft no. ${parsed.draftNumber})` : ''}: ${filename}`
            : `Uploaded the issued LC${parsed.key.lcNumber ? ' ' + parsed.key.lcNumber : ''}: ${filename}`];
        if (kind === 'lcFinal') {
            const lc = { ...(rec.lc || {}) };
            const k = parsed.key;
            const norm = s => String(s || '').replace(/[^a-z0-9]/gi, '').toLowerCase();
            if (k.lcNumber && !lc.number) { lc.number = k.lcNumber; actions.push(`LC number ${k.lcNumber} from F20`); }
            else if (k.lcNumber && norm(lc.number) !== norm(k.lcNumber)) actions.push(`LC number left as ${lc.number} — the issued LC says ${k.lcNumber}`);
            if (k.issueDate && !lc.date) { lc.date = k.issueDate; actions.push(`LC date of issue ${longDate(k.issueDate)} from F31C`); }
            else if (k.issueDate && lc.date !== k.issueDate) actions.push(`LC date left as ${longDate(lc.date)} — the issued LC says ${longDate(k.issueDate)}`);
            rec.lc = lc;
        }
        await saveRecord(env, rec, who, actions.join('; '));
        return jsonResponse(await buildView(env, params.id));
    } catch (e) {
        return viewError(e);
    }
}
