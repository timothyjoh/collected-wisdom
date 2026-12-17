import path from 'node:path';
import { readJson, writeJson, iso } from './storage.mjs';

// Daily model spend, from the `total_cost_usd` figure the Claude CLI returns for each call.
// Days are local calendar days, so the cap resets at local midnight. Only one updater runs at a time
// (the root lock), so the ledger has a single writer.
const pad = n => String(n).padStart(2, '0');
export const localDay = (now = iso()) => { const d = new Date(now); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const ledgerFile = settings => path.join(settings.runtimeDir, 'spend.json');
const KEEP_DAYS = 90;

export function recordSpend(settings, usd, now = iso()) {
  if (!settings.runtimeDir || !Number.isFinite(usd) || usd <= 0) return;
  const file = ledgerFile(settings), ledger = readJson(file, { days: {} }), day = localDay(now);
  const entry = ledger.days[day] ||= { usd: 0, calls: 0 };
  entry.usd = Math.round((entry.usd + usd) * 1e6) / 1e6;
  entry.calls++;
  for (const old of Object.keys(ledger.days).sort().slice(0, -KEEP_DAYS)) delete ledger.days[old];
  writeJson(file, ledger);
}
export const spentOn = (settings, now = iso()) => settings.runtimeDir ? readJson(ledgerFile(settings), { days: {} }).days[localDay(now)]?.usd || 0 : 0;
