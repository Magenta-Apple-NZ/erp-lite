// Shared Xero OAuth helper — imported by all Xero API functions.
// Handles token storage in KV and transparent refresh.

const TOKEN_KEY = 'tokens';
const STATE_TTL = 600; // 10 min OAuth state window

// What the Hub asks Xero for (auth.js) and why (Settings → Integrations shows
// which of these the current connection actually has). This Xero app was
// created after 2 Mar 2026, so it only has the NEW granular scopes — the broad
// scopes (accounting.transactions / accounting.reports.read) are NOT available
// to it and cause invalid_scope. Use the granular equivalents.
export const XERO_SCOPES = [
    { scope: 'openid',                                purpose: 'Sign-in' },
    { scope: 'accounting.invoices',                   purpose: 'Invoices, bills and credit notes (orders, shipments, remittances)' },
    { scope: 'accounting.contacts',                   purpose: 'Customers and suppliers (creates missing ones)' },
    { scope: 'accounting.reports.profitandloss.read', purpose: 'P&L widget on the dashboard' },
    { scope: 'accounting.payments',                   purpose: 'Batch payments (remittances)' },
    { scope: 'accounting.settings.read',              purpose: 'Chart of accounts (remittance bank and rebate accounts)' },
    { scope: 'offline_access',                        purpose: 'Stay connected between visits' },
];

// Every request to Xero names the Hub. Without a User-Agent, the bot filter
// in front of identity.xero.com can refuse calls from Cloudflare's servers
// with an "Access Denied" HTML page.
export const XERO_UA = 'EnvirowareBusinessHub/1.0 (+https://hub.primetie.co.nz)';

// POST to Xero's token endpoint (code exchange or refresh).
export function xeroTokenRequest(params) {
    return fetch('https://identity.xero.com/connect/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Accept': 'application/json', 'User-Agent': XERO_UA },
        body: new URLSearchParams(params),
    });
}

// A Xero error body in one readable line: the edge's "Access Denied" HTML
// page becomes a sentence with its reference; JSON and text pass through.
export function xeroErrorText(body) {
    const s = String(body || '');
    if (/<html|<body/i.test(s)) {
        const ref = (s.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).match(/Reference\s*#?\s*([\w.]+)/i) || [])[1];
        return /access denied/i.test(s)
            ? `Xero's network refused the request (Access Denied${ref ? ', reference ' + ref : ''})`
            : 'Xero returned an error page';
    }
    // A Xero ValidationException echoes the whole invoice back and puts the
    // reasons last, under each element's ValidationErrors: lift those out.
    try {
        const j = JSON.parse(s);
        const msgs = [];
        for (const el of j.Elements || []) {
            for (const v of el.ValidationErrors || []) msgs.push(v.Message);
            for (const li of el.LineItems || []) for (const v of li.ValidationErrors || []) msgs.push(v.Message);
        }
        const uniq = [...new Set(msgs.filter(Boolean))];
        if (uniq.length) return uniq.join('; ');
        if (j.Message || j.Detail) return String(j.Detail || j.Message);
    } catch { /* not JSON */ }
    return s.slice(0, 300);
}

export async function getValidToken(env) {
    const stored = await env.XERO_KV.get(TOKEN_KEY, { type: 'json' });
    if (!stored) {
        throw new XeroAuthError('Xero not connected');
    }

    if (Date.now() < stored.expiresAt - 60_000) {
        return stored;
    }

    // Access token expired — refresh it
    const resp = await xeroTokenRequest({
        grant_type: 'refresh_token',
        refresh_token: stored.refreshToken,
        client_id: env.XERO_CLIENT_ID,
        client_secret: env.XERO_CLIENT_SECRET,
    });

    if (!resp.ok) {
        const body = await resp.text();
        // Xero rotates the refresh token on every use. If two requests refresh
        // at once, the loser's token is already "consumed" — but the winner has
        // just saved a fresh one. Re-read KV and use it rather than failing.
        const latest = await env.XERO_KV.get(TOKEN_KEY, { type: 'json' });
        if (latest && latest.refreshToken && latest.refreshToken !== stored.refreshToken) {
            if (Date.now() < latest.expiresAt - 60_000) return latest;
            return getValidToken(env); // fresh token still expired — refresh that one
        }
        throw new XeroAuthError(
            /invalid_grant|consumed|expired/i.test(body)
                ? 'Xero session expired — reconnect Xero at /api/xero/auth'
                : 'Token refresh failed: ' + xeroErrorText(body)
        );
    }

    const data = await resp.json();
    const refreshed = {
        accessToken: data.access_token,
        refreshToken: data.refresh_token,
        expiresAt: Date.now() + data.expires_in * 1000,
        tenantId: stored.tenantId,
    };
    await env.XERO_KV.put(TOKEN_KEY, JSON.stringify(refreshed));
    return refreshed;
}

export async function saveTokens(env, tokenData, tenantId) {
    const tokens = {
        accessToken: tokenData.access_token,
        refreshToken: tokenData.refresh_token,
        expiresAt: Date.now() + tokenData.expires_in * 1000,
        tenantId,
    };
    await env.XERO_KV.put(TOKEN_KEY, JSON.stringify(tokens));
    return tokens;
}

// The state's value is where to land afterwards ('1' = the Orders list,
// 'integrations' = Settings → Integrations).
export async function saveOAuthState(env, state, value = '1') {
    await env.XERO_KV.put('oauth_state:' + state, String(value), { expirationTtl: STATE_TTL });
}

// → the stored value (truthy) once, or null when unknown / expired.
export async function validateOAuthState(env, state) {
    const val = await env.XERO_KV.get('oauth_state:' + state);
    if (!val) return null;
    await env.XERO_KV.delete('oauth_state:' + state);
    return val;
}

export function xeroHeaders(token) {
    return {
        'Authorization': 'Bearer ' + token.accessToken,
        'Xero-tenant-id': token.tenantId,
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': XERO_UA,
    };
}

export class XeroAuthError extends Error {
    constructor(msg) { super(msg); this.name = 'XeroAuthError'; }
}

export function jsonResponse(data, status = 200) {
    return new Response(JSON.stringify(data), {
        status,
        headers: { 'Content-Type': 'application/json' },
    });
}

export function errResponse(msg, status = 500) {
    return jsonResponse({ error: msg }, status);
}
