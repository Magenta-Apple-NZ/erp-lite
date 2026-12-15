// Reading every order. The list comes from the stored orders themselves
// (KV list on 'order:'), not only from orders_index: the index is a single
// record rewritten on every create and delete, so two at once can drop an id
// from it — the order then exists, counts in sales history and stock, and
// shows nowhere. The index still adds ids written seconds ago that a KV list
// may not show yet. HST- ids are legacy seed placeholders (wiped).

export async function listOrderIds(env) {
    const ids = new Set();
    let cursor;
    do {
        const page = await env.ORDERS_KV.list({ prefix: 'order:', ...(cursor ? { cursor } : {}) });
        for (const k of page.keys || []) ids.add(k.name.slice('order:'.length));
        cursor = page.list_complete ? null : page.cursor;
    } while (cursor);
    for (const id of JSON.parse(await env.ORDERS_KV.get('orders_index') || '[]')) ids.add(id);
    return [...ids].filter(id => id && !String(id).startsWith('HST-'));
}

// Every order, newest first.
export async function loadOrders(env) {
    const ids = await listOrderIds(env);
    const orders = await Promise.all(ids.map(id => env.ORDERS_KV.get('order:' + id, { type: 'json' })));
    return orders.filter(o => o && o.id)
        .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
}
