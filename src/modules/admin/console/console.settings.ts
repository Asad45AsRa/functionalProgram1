import type { Prisma } from '@prisma/client';
import { getSetting, saveSetting } from '../../settings/settings.service';
import { changedOnly, logAction, must, needReason, singleton, saveSingleton, store, type Actor, type Row } from './console.core';
import { ApiError } from '../../../utils/api-error';

// =====================================================================
// Platform settings page (frontend pages/PlatformSettings.tsx).
//  * The sections (risk, trading, payouts, compliance, plisio, demo, leaderboard, reserve, flags) are saved as one versioned document.
//  * Kill switches are the REAL ones the trading engine, checkout and payouts already read (settings.service "killSwitches").
//  * Two payout values are also copied into the engine setting "payout": minPayout -> minPayoutUsd and profitSplit -> profitSplitPct.
// =====================================================================

export type Sections = Record<string, Record<string, string | number>>;

export const SECTION_DEFAULTS: Sections = {
  risk: { dailyLossMethod: 'equity-based', dailyResetTime: '00:00', timezone: 'UTC', drawdownType: 'static', highWaterMark: 'equity', maxExposurePct: 300, maxOpenPositions: 20, lockOnBreach: 'yes' },
  trading: { takerFeePct: 0.05, makerFeePct: 0.02, fundingMode: 'mirror Hyperliquid', spreadBps: 2, slippageBps: 1, fillModel: 'bid/ask plus slippage', staleSeconds: 5 },
  payouts: { minPayout: 100, schedule: 'on demand', profitSplit: 80, networks: 'USDT (TRC20), USDT (ERC20)', walletWhitelist: 'required', dualApprovalAbove: 500, holdHours: 24 },
  compliance: { kycRequired: 'no', restrictedCountries: 'KP, IR, SY, CU', refundDays: 7, refundPolicy: 'Refund if no trade was placed' },
  plisio: { coins: 'USDT, BTC, ETH', networks: 'TRC20, ERC20, BTC', invoiceExpiryMin: 60 },
  demo: { enabled: 'on', balance: 100000, profitTarget: 10, restartLimit: 0, maxActiveDemos: 1 },
  leaderboard: { periodMode: 'rolling', periodStart: '', periodEnd: '', rankBy: 'Total PnL', minTrades: 3, excludeFlagged: 'yes' },
  reserve: { walletAddress: '', network: 'USDC · Arbitrum One', proofUrl: '', publicStatsSource: 'live on-chain', manualReserveAmount: 0 },
  flags: { publicPayoutFeed: 'on', affiliateProgram: 'on', competitions: 'off', newSignups: 'on' },
};

const DOC = 'sections';

export async function loadSections(): Promise<Sections> {
  const stored = (await singleton('settings', DOC, {} as Prisma.InputJsonObject)) as Record<string, Record<string, string | number>>;
  const out: Sections = {};
  for (const key of Object.keys(SECTION_DEFAULTS)) out[key] = { ...SECTION_DEFAULTS[key], ...(stored[key] ?? {}) };
  return out;
}

async function versionOf(): Promise<number> {
  return Number((await singleton('settings-meta', 'main', { version: 1 })).version);
}
async function bumpVersion(): Promise<number> {
  const next = (await versionOf()) + 1;
  await saveSingleton('settings-meta', 'main', { version: next });
  return next;
}

export async function getSettingsView() {
  const [version, sections, killSwitches, history] = await Promise.all([versionOf(), loadSections(), getSetting('killSwitches'), store.list('settings-history', 30)]);
  return { version, sections, killSwitches, history };
}

// Same checks as the console form (a value that would break the platform is refused before it is saved)
function check(section: string, v: Record<string, string | number>) {
  if (section === 'demo') {
    must(Number(v.balance) > 0, 'The demo balance must be above zero.', 400);
    must(Number(v.profitTarget) > 0 && Number(v.profitTarget) <= 100, 'The demo profit target must be between 1 and 100%.', 400);
    must(Number(v.maxActiveDemos) >= 1, 'Allow at least one active demo account per trader.', 400);
  }
  if (section === 'leaderboard' && v.periodMode === 'custom') {
    const ok = /^\d{4}-\d{2}-\d{2}$/;
    must(ok.test(String(v.periodStart)) && ok.test(String(v.periodEnd)), 'Enter the period dates as yyyy-mm-dd.', 400);
    must(String(v.periodStart) <= String(v.periodEnd), 'The period cannot end before it starts.', 400);
  }
  if (section === 'reserve') {
    must(String(v.proofUrl) === '' || /^https:\/\//.test(String(v.proofUrl)), 'The proof link must start with https://', 400);
    must(v.publicStatsSource !== 'manual' || Number(v.manualReserveAmount) > 0, 'Enter the manual reserve amount.', 400);
  }
  if (section === 'payouts') must(Number(v.profitSplit) <= 100, 'Profit split cannot be above 100%.', 400);
}

export async function saveSection(actor: Actor, section: string, body: Row) {
  const sections = await loadSections();
  const current = sections[section];
  if (!current) throw ApiError.notFound('Unknown settings section.');
  const reason = needReason(body);
  if (Number(body.ifVersion) !== (await versionOf())) throw new ApiError(409, 'VERSION_CONFLICT', 'Settings were changed by someone else. Reload and try again.');
  const values = (body.values ?? {}) as Record<string, string | number>;
  Object.entries(values).forEach(([k, v]) => {
    must(k in current, `Unknown setting: ${k}.`, 400);
    if (typeof current[k] === 'number') must(Number.isFinite(Number(v)) && Number(v) >= 0, `${k} must be a number of zero or more.`, 400);
  });
  check(section, { ...current, ...values });

  const next: Record<string, string | number> = { ...current };
  Object.entries(values).forEach(([k, v]) => { next[k] = typeof current[k] === 'number' ? Number(v) : String(v); });
  const [b, a] = changedOnly(current, next);

  // Payout values that the engine really uses are copied into the engine setting
  if (section === 'payouts' && (a.minPayout !== undefined || a.profitSplit !== undefined)) {
    const engine = await getSetting('payout');
    await saveSetting('payout', { ...engine, ...(a.minPayout !== undefined ? { minPayoutUsd: String(a.minPayout) } : {}), ...(a.profitSplit !== undefined ? { profitSplitPct: String(a.profitSplit) } : {}) } as Prisma.InputJsonValue);
  }

  await saveSingleton('settings', DOC, { ...sections, [section]: next } as unknown as Prisma.InputJsonObject);
  const version = await bumpVersion();
  await store.create('settings-history', 'SC', { version, section, changedBy: actor.email, at: new Date().toISOString(), reason, before: b, after: a });
  await logAction(actor, `Changed setting ${section}`, 'settings', { reason, before: b, after: a, entity: 'PlatformSetting' });
}

export async function setKillSwitch(actor: Actor, body: Row) {
  const reason = needReason(body);
  const key = String(body.key);
  const current = await getSetting('killSwitches');
  must(key in current, 'Unknown kill switch.', 400);
  await saveSetting('killSwitches', { ...current, [key]: !!body.on });
  const version = await bumpVersion();
  await store.create('settings-history', 'SC', { version, section: 'kill switch', changedBy: actor.email, at: new Date().toISOString(), reason, before: { [key]: (current as Record<string, boolean>)[key] }, after: { [key]: !!body.on } });
  await logAction(actor, `Kill switch ${key} ${body.on ? 'ON' : 'OFF'}`, 'settings', { reason, entity: 'PlatformSetting' });
}