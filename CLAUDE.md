# CLAUDE.md

Guidance for Claude Code when working in this repository.

## What this is

The Business Hub is the mini-ERP for Prime Ties / Enviroware: orders enter once and flow to packing slips, courier labels, Xero invoices, the dispatch log, sales history, stock and forecasts. Two users behind Cloudflare Access. Read `Business-Hub.md` for the north star, what's shipped and the backlog; `Stock-Rebuild.md` for the stock engine; `README.md` for setup.

## Architecture in one breath

Single-page app with no framework or bundler (`index.html`, `styles.css`, `app.js`, one IIFE module per view sharing the global scope) + Cloudflare Pages Functions under `functions/api/` + Cloudflare KV (`ORDERS_KV`, `XERO_KV`). Catalogue items and stores are published Google Sheets read live. Cloudflare Pages deploys `main` to hub.primetie.co.nz; every other branch gets a preview build.

## Conventions (follow these)

- **Dates.** Every business date is a Pacific/Auckland `YYYY-MM-DD` string. Use `functions/api/_dates.js` (`nzYmd`, `nzToday`, `addDays`, `daysBetween`) — never `new Date().toISOString().slice(0,10)`. UTC ISO timestamps are audit metadata only.
- **Classification.** Order lines become product kg only through `functions/api/sales-history/_writer.js` (`rowFromOrder`, catalogue Type/Size first). Do not write another classifier.
- **Stock.** A count is the opening stock at 12:00am on its date. Stock is derived on read; never store a running balance. Engine logic goes in `functions/api/stock/_engine.js` (pure) with a test in `tests/stock-engine.test.js`.
- **Sales history sync.** Any endpoint that writes an order must call `syncSalesHistory(env, order)` afterwards.
- **Shared helpers** live in underscore-prefixed files (`_xero.js`, `_freight.js`, `_courier.js`, `_dates.js`, `import/_cost.js`); Pages ignores them as routes.
- **Shipment export documents** (Pistoni PDFs → Enviroware packing lists / proforma, and our signed rewrite of JPS's sales proforma): checks and their dismissals, defaults and the templates are pure in `functions/api/import/_exportdocs.js` with tests in `tests/export-docs.test.js`; a check that guards data the documents need is created with `{ dismissible: false }`; documents print from the confirmed bales only, never the review copy, and supplier EUR figures never reach an output. The JPS invoice split, Xero payloads and the cost-breakdown plan are pure in `functions/api/import/_shipxero.js` (`tests/shipxero.test.js`). Shipment weights and cost lines change only through the Imports view's own save (`applyShipPatch` in warehouse.js); Xero invoices are created only on a click.
- **Anthropic calls** go through raw `fetch` (pattern in `functions/api/lc-extract.js` / `orders/extract-pdf.js`), model `claude-sonnet-5`.
- **Frontend style.** Plain template literals with `escHtml`; modals use `.modal-overlay` / `.modal-box`; toasts via `showToast`; the Hub is light-only (do not add `prefers-color-scheme` rules). `data-tip` is the Hub's global CSS tooltip (plain text): a view with its own HTML tooltip uses its own attribute (the dashboard uses `data-dbx-tip`). Prefix a new view's classes and check the prefix isn't already taken.
- **Tests.** `npm test` runs under both `TZ=UTC` and `TZ=Pacific/Auckland`; run it before committing engine changes. `node --check` every edited file.
- **Commits and deploys.** One change per commit with a descriptive message. Commit and deploy only when Andrew says "commit & deploy"; until then leave the work uncommitted and say what's ready. Deploy = the change reaching `main` (in a browser session: push the branch, open the PR, and merge only when he says so). Before testing on a branch preview, confirm preview deployments aren't bound to the production KV.

## Things not to do

- Don't touch the raw historical sales seed (`source: 'historical'` rows) except through the Sales Data tools.
- Don't add per-product reorder points; products are replenished by shipments.
- Don't reintroduce description parsing anywhere in the stock path.
- Don't make Loose / eco Ties active; they are parked by decision.

## Notes

- **Xero uses granular scopes only.** The Hub's Xero app was created after 2 March 2026, so the old broad scopes (`accounting.transactions`, `accounting.reports.read`…) fail with `invalid_scope` at consent. The working list, in `functions/api/xero/auth.js`: `openid accounting.invoices accounting.contacts accounting.reports.profitandloss.read accounting.payments accounting.settings.read offline_access`. `accounting.invoices` creates and reads invoices and credit notes (add `accounting.invoices.read` if invoice reads ever 403); `accounting.contacts` creates and reads contacts; `accounting.reports.profitandloss.read` feeds the dashboard P&L; `accounting.payments` covers batch payments and overpayments (remittance apply); `accounting.settings.read` reads the chart of accounts — if reconnecting gives `invalid_scope`, suspect this one first. For a new feature pick the granular scope from the app's list on developer.xero.com. Changing scopes means Andrew reconnects Xero.
- **Depot label printer.** A Honeywell label printer at the depot (Tetley Shed) is meant to be the courier label Print target. It has no PrintNode ID yet. When it has one, add `{ "id": <printnode-id>, "label": "Depot Honeywell", "documents": ["label"] }` to `config.json` → `printers` (IDs from `/api/print/printers`); no code change — Print routes to the first printer whose `documents` includes `"label"`. Until then the label popup falls back to the slip printer, so a 100×150 label prints on A4.
- **Not in this repo:** the Prime Ties Chrome extension (intake from customer PO pages; `background.js` proxies its calls to `/api/orders/inbound`) and the old Render packing-slip generator live beside this folder on Andrew's Mac, not on GitHub. Changes there are made on that machine.

## UI and writing (Andrew's rules)

- **Show it before building it big.** For a new page or a redesign, mock the options side by side first. Screenshot at desktop and 390px before calling it done; no sideways page scroll on a phone.
- **No explainer text.** No sub-lines under titles, eyebrows, "Click a row to…", method notes or footnotes. Definitions and caveats go in a tooltip. Say a shared label once at the top, not on every element.
- **Numbers lead.** Tiles: label, value, delta, sparkline. Deltas as an arrow plus unsigned % ("▲ 4%"), never arrow and minus together; coloured by meaning (more sales or profit green, more cost red). Compare with the same days last year and show the exact dates on hover. Figures in a table carry no unit when the title names it.
- **Controls.** No native `<select>`, date inputs or browser `title` tooltips in new work — use custom dropdowns, segmented buttons and the styled tooltip. Symbols or status dots over word pills.
- **Layout.** Text runs the full width of its column (no 65ch / 70% boxes). One frame per section with grey rules inside, no boxes in boxes. Equal-size cards in a row. Colour means something (green / amber / red status, a data series) or it's ink and grey.
- **No layout shift.** Loading, empty and error states hold the filled footprint; skeletons, not spinners.
- **Check the neighbours.** After a change, look at the components that share its styles.
- **Replies to Andrew.** Lead with the answer. Number options and questions (he answers by number). Say exactly where — file, menu, button. Label comparison periods with dates. No praise openers, no restating the request, no closing menu of offers; one numbered question if a decision is needed.
