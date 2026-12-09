import { iso } from './storage.mjs';

export function registerDiscovery(state, items, config, now = iso()) {
  const first = !state.initializedAt;
  state.items ||= {};
  state.discoveryGap ||= !first && items.length >= config.discoveryWindow && !items.some(v => state.items[v.id]);
  let selected = 0;
  for (const v of items) {
    if (state.items[v.id]) continue;
    const status = v.live ? 'excluded' : first && selected >= config.bootstrapItems ? 'outside-bootstrap' : 'pending';
    if (status === 'pending') selected++;
    state.items[v.id] = { ...v, status, discoveredAt: now, ...(v.live ? { reason: 'Live or upcoming at discovery; excluded from this pilot.' } : {}) };
  }
  state.initializedAt ||= now;
  state.lastDiscoveryAt = now;
  return state;
}
// Queues the next `count` unprocessed uploads in catalog order (newest first), reaching further back than the bootstrap sample.
export function queueBackfill(state, items, count, now = iso()) {
  state.items ||= {};
  const queued = [];
  for (const v of items) {
    if (queued.length >= count) break;
    const known = state.items[v.id];
    if (known && known.status !== 'outside-bootstrap') continue;
    if (v.live) { state.items[v.id] ||= { ...v, status: 'excluded', discoveredAt: now, reason: 'Live or upcoming at discovery; excluded from this pilot.' }; continue; }
    state.items[v.id] = { ...(known || { ...v, discoveredAt: now }), status: 'pending', backfilledAt: now };
    queued.push(state.items[v.id]);
  }
  return queued;
}
export function pendingItems(state, knowledge, now = iso()) {
  return Object.values(state.items || {}).filter(v => !knowledge.episodes[v.id] && ['pending', 'failed', 'no-captions'].includes(v.status) && (!v.retryAt || v.retryAt <= now)).reverse();
}
