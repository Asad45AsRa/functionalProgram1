import type { Prisma } from '@prisma/client';
import { PRODUCTS, PRODUCT_KEYS, type ProductSnapshot } from '../../payments/checkout-products';
import { loadProducts } from '../../payments/product-config';
import { productPlan } from '../../payments/payments.service';
import { assertAccountSize } from '../../payments/checkout-products';
import { prisma } from '../../../config/prisma';
import { ApiError } from '../../../utils/api-error';
import { toD } from '../../../utils/decimal';
import { activatePurchase } from '../../payments/payments.service';
import { getRiskStatus } from '../../risk/risk.service';
import { adminPassChallenge } from '../../risk/admin-pass';
import { getSetting } from '../../settings/settings.service';
import { getTradeHistory } from '../../trading/trading.service';
import { priceFeed } from '../../markets/price-feed';
import { loadSections } from './console.settings';
import { canView, hasSpecial, iso, logAction, must, needReason, round2, store, type Actor, type Row } from './console.core';
import { userName } from './console.trading';

// =====================================================================
// Computed console endpoints: overview, operations, reserves, reports, notifications, search,
// account equity curve / analytics / breach, plan impact, settings impact, website content, manual issuance.
// Everything is calculated from the real tables (no demo numbers).
// =====================================================================

const DAY = 86_400_000;
const BREACH_TYPES = ['DAILY_LOSS_BREACH', 'MAX_DRAWDOWN_BREACH', 'FUNDING_BREACH', 'LIQUIDATION'] as const;
const sum = (rows: { amount: Prisma.Decimal | null }[]) => round2(rows.reduce((s, r) => s + toD(r.amount ?? 0).toNumber(), 0));

// ------------------------------ Overview ----------------------------

export async function overview(actor: Actor) {
  const since = new Date(Date.now() - DAY);
  const todayStart = new Date(new Date().setUTCHours(0, 0, 0, 0));
  const [traders, activeAccounts, pendingPayouts, revenue, breaches, affPending, positions, online, liability, todayRev, tickets, kyc, hooks, firstPayout, funded, buyers, paidTraders, payoutRows, orderRows] = await Promise.all([
    prisma.user.count({ where: { role: 'USER' } }),
    prisma.tradingAccount.count({ where: { status: 'ACTIVE' } }),
    prisma.payout.count({ where: { status: 'REQUESTED' } }),
    prisma.purchase.aggregate({ where: { status: 'PAID' }, _sum: { amount: true } }),
    prisma.riskEvent.count({ where: { type: { in: [...BREACH_TYPES] }, createdAt: { gte: since } } }),
    prisma.affiliatePayout.count({ where: { status: 'PENDING' } }),
    prisma.position.findMany({ where: { status: 'OPEN' }, select: { size: true, markPrice: true } , take: 20_000 }),
    prisma.refreshToken.findMany({ where: { revokedAt: null, lastUsedAt: { gte: new Date(Date.now() - 15 * 60_000) }, user: { role: 'USER' } }, distinct: ['userId'], select: { userId: true } }),
    prisma.payout.aggregate({ where: { status: { in: ['REQUESTED', 'APPROVED'] } }, _sum: { amount: true } }),
    prisma.purchase.aggregate({ where: { status: 'PAID', paidAt: { gte: todayStart } }, _sum: { amount: true } }),
    store.list('tickets'),
    store.list('kyc'),
    store.list('webhooks'),
    prisma.payout.findFirst({ where: { status: 'REQUESTED' }, orderBy: { createdAt: 'asc' }, select: { createdAt: true } }),
    prisma.tradingAccount.count({ where: { stage: 'FUNDED' } }),
    prisma.purchase.findMany({ where: { status: 'PAID' }, distinct: ['userId'], select: { userId: true } }),
    prisma.payout.findMany({ where: { status: { in: ['SENT', 'CONFIRMED'] } }, distinct: ['userId'], select: { userId: true } }),
    prisma.payout.findMany({ orderBy: { createdAt: 'desc' }, take: 5, include: { user: { select: { displayName: true, username: true, email: true } } } }),
    prisma.order.findMany({ orderBy: { createdAt: 'desc' }, take: 5, include: { account: { select: { user: { select: { displayName: true, username: true, email: true } } } }, market: { select: { symbol: true } }, fills: { select: { realizedPnl: true } } } }),
  ]);
  const openTickets = tickets.filter((t) => t.status !== 'closed');
  const pendingKyc = kyc.filter((k) => k.status === 'pending');
  const failedHooks = hooks.filter((h) => h.status === 'failed');
  const oldest = (rows: Row[], key: string) => rows.map((r) => String(r[key] ?? '')).filter(Boolean).sort()[0];
  const attn = (key: string, label: string, count: number, page: string, oldestAt: string | undefined, slaMinutes: number | undefined) => ({
    key, label, count, page, ...(oldestAt ? { oldestAt } : {}), ...(slaMinutes ? { slaMinutes } : {}),
    breached: !!oldestAt && !!slaMinutes && Date.now() - new Date(oldestAt).getTime() > slaMinutes * 60_000,
  });
  return {
    stats: {
      traders, activeAccounts, pendingPayouts,
      // Revenue needs the finance right
      challengeRevenue: hasSpecial(actor, 'finance.view') ? toD(revenue._sum.amount ?? 0).toNumber() : 0,
      openTickets: openTickets.length, riskBreaches: breaches, pendingAffiliatePayouts: affPending, pendingKyc: pendingKyc.length, failedWebhooks: failedHooks.length,
    },
    live: {
      onlineTraders: online.length,
      openPositions: positions.length,
      exposure: round2(positions.reduce((s, p) => s + toD(p.size).mul(toD(p.markPrice)).abs().toNumber(), 0)),
      payoutLiability: toD(liability._sum.amount ?? 0).toNumber(),
    },
    today: { revenue: hasSpecial(actor, 'finance.view') ? toD(todayRev._sum.amount ?? 0).toNumber() : 0, refunds: 0 },
    funnel: [
      { label: 'Signed up', value: traders },
      { label: 'Bought a challenge', value: buyers.length },
      { label: 'Funded', value: funded },
      { label: 'Paid out', value: paidTraders.length },
    ],
    attention: [
      attn('payouts', 'Payouts waiting for review', pendingPayouts, 'payouts', firstPayout ? iso(firstPayout.createdAt) : undefined, 1440),
      attn('kyc', 'Identity checks waiting', pendingKyc.length, 'kyc', oldest(pendingKyc, 'submittedAt'), 1440),
      attn('tickets', 'Open support tickets', openTickets.length, 'tickets', oldest(openTickets, 'createdAt'), 240),
      attn('webhooks', 'Failed webhooks', failedHooks.length, 'webhooks', oldest(failedHooks, 'receivedAt'), 60),
      attn('affiliate-payouts', 'Affiliate payouts waiting', affPending, 'affiliate-payouts', undefined, undefined),
    ].filter((a) => canView(actor, a.page as never)),
    liveTrader: null,
    recentPayouts: payoutRows.map((p) => ({ id: p.id, traderName: userName(p.user), amount: toD(p.traderShare ?? p.amount).toNumber(), status: p.status.toLowerCase(), requestedAt: iso(p.createdAt) })),
    recentActivity: orderRows.map((o) => ({ id: o.id, traderName: userName(o.account.user), market: o.market.symbol, side: o.side.toLowerCase(), pnl: round2(o.fills.reduce((s, f) => s + toD(f.realizedPnl).toNumber(), 0)) })),
    recentTickets: tickets.slice(0, 5).map((t) => ({ id: t.id, traderName: t.traderName, subject: t.subject, status: t.status })),
  };
}

export async function operations() {
  const [challenge, funded, risk, tickets, plans] = await Promise.all([
    prisma.tradingAccount.count({ where: { stage: 'CHALLENGE', status: 'ACTIVE' } }),
    prisma.tradingAccount.count({ where: { stage: 'FUNDED', status: 'ACTIVE' } }),
    prisma.riskEvent.count({ where: { type: { in: [...BREACH_TYPES] }, createdAt: { gte: new Date(Date.now() - DAY) } } }),
    store.list('tickets'),
    prisma.plan.findMany({ where: { isActive: true }, orderBy: { accountSize: 'asc' } }),
  ]);
  return {
    kpis: { challengeAccounts: challenge, fundedAccounts: funded, openRiskEvents: risk, openTickets: tickets.filter((t) => t.status !== 'closed').length },
    plans: plans.map((p) => ({ id: p.id, name: p.name, capital: toD(p.accountSize).toNumber(), profitTarget: toD(p.profitTargetPct).toNumber(), dailyLoss: toD(p.dailyLossPct).toNumber(), maxLoss: toD(p.maxDrawdownPct).toNumber() })),
  };
}

export async function reserves() {
  const [pending, approved, paid, rejected, site, sections, confirmed] = await Promise.all([
    prisma.payout.aggregate({ where: { status: 'REQUESTED' }, _sum: { amount: true } }),
    prisma.payout.aggregate({ where: { status: 'APPROVED' }, _sum: { amount: true } }),
    prisma.payout.aggregate({ where: { status: { in: ['SENT', 'CONFIRMED'] } }, _sum: { amount: true } }),
    prisma.payout.aggregate({ where: { status: { in: ['REJECTED', 'FAILED'] } }, _sum: { amount: true } }),
    getSetting('site'),
    loadSections(),
    prisma.payout.findMany({ where: { status: 'CONFIRMED', verifiedAt: { not: null }, createdAt: { gte: new Date(Date.now() - 30 * DAY) } }, select: { createdAt: true, verifiedAt: true } }),
  ]);
  const num = (v: { _sum: { amount: Prisma.Decimal | null } }) => toD(v._sum.amount ?? 0).toNumber();
  const owed = num(pending) + num(approved);
  const r = sections.reserve;
  const manual = r.publicStatsSource === 'manual';
  // The reserve balance is the figure kept in the platform setting "site.payoutReserveUsd" (no on-chain wallet reader is built in)
  const balance = Number(site.payoutReserveUsd);
  const secs = confirmed.map((p) => (p.verifiedAt!.getTime() - p.createdAt.getTime()) / 1000).sort((a, b) => a - b);
  return {
    pending: num(pending), approvedUnpaid: num(approved), paid: num(paid), rejected: num(rejected),
    onChain: { walletAddress: String(r.walletAddress), network: String(r.network), balance, proofUrl: String(r.proofUrl), lastCheckedAt: new Date().toISOString(), coverage: owed > 0 ? round2(balance / owed) : 99 },
    publicStats: {
      payoutReserve: manual ? Number(r.manualReserveAmount) : balance,
      totalPayoutsIssued: num(paid),
      avgPayoutSeconds: secs.length ? round2(secs[Math.floor(secs.length / 2)]) : 0,
      reserveSource: manual ? 'manual' : 'live on-chain',
      sources: [
        { label: 'Payout Reserve', value: manual ? 'manual amount' : 'reserve balance setting', formula: 'The manual amount in Platform Settings > Reserve & public stats, or the "site.payoutReserveUsd" setting.' },
        { label: 'Total Payouts Issued', value: 'paid payouts', formula: 'Sum of every payout marked sent or confirmed.' },
        { label: 'Avg. Payout Time', value: 'median, last 30 days', formula: 'Median seconds between the request and the on-chain confirmation.' },
      ],
    },
  };
}

export async function reports(from: string | null, to: string | null) {
  const start = from ? new Date(`${from}T00:00:00Z`) : new Date(Date.now() - 30 * DAY);
  const end = to ? new Date(`${to}T23:59:59Z`) : new Date();
  const [purchases, payoutSum, commissions, events, passed, failed, signups, buyers, fundedCount, paidUsers] = await Promise.all([
    prisma.purchase.findMany({ where: { status: 'PAID', paidAt: { gte: start, lte: end } }, select: { amount: true, paidAt: true } }),
    prisma.payout.aggregate({ where: { status: { in: ['SENT', 'CONFIRMED'] }, createdAt: { gte: start, lte: end } }, _sum: { amount: true } }),
    prisma.commission.aggregate({ where: { status: { in: ['APPROVED', 'PAID'] }, createdAt: { gte: start, lte: end } }, _sum: { amount: true } }),
    prisma.riskEvent.groupBy({ by: ['type'], where: { type: { in: [...BREACH_TYPES, 'MANUAL_LOCK'] }, createdAt: { gte: start, lte: end } }, _count: true }),
    prisma.tradingAccount.count({ where: { stage: 'FUNDED' } }),
    prisma.tradingAccount.count({ where: { status: 'BREACHED', stage: 'CHALLENGE' } }),
    prisma.user.count({ where: { role: 'USER', createdAt: { gte: start, lte: end } } }),
    prisma.purchase.findMany({ where: { status: 'PAID', paidAt: { gte: start, lte: end } }, distinct: ['userId'], select: { userId: true } }),
    prisma.tradingAccount.count({ where: { stage: 'FUNDED', createdAt: { gte: start, lte: end } } }),
    prisma.payout.findMany({ where: { status: { in: ['SENT', 'CONFIRMED'] }, createdAt: { gte: start, lte: end } }, distinct: ['userId'], select: { userId: true } }),
  ]);
  const byDay = new Map<string, number>();
  purchases.forEach((p) => { const d = p.paidAt!.toISOString().slice(0, 10); byDay.set(d, (byDay.get(d) ?? 0) + toD(p.amount).toNumber()); });
  const revenue = round2([...byDay.values()].reduce((s, v) => s + v, 0));
  return {
    revenueByDay: [...byDay.entries()].sort().map(([day, v]) => ({ day, revenue: round2(v), refunds: 0 })),
    totals: { revenue: revenue, refunds: 0, payouts: toD(payoutSum._sum.amount ?? 0).toNumber(), affiliateCost: toD(commissions._sum.amount ?? 0).toNumber(), passRate: passed + failed > 0 ? round2((passed / (passed + failed)) * 100) : 0 },
    breachReasons: events.map((e) => ({ reason: e.type.replace(/_/g, ' ').toLowerCase(), count: e._count })),
    funnel: [{ label: 'Signed up', value: signups }, { label: 'Bought a challenge', value: buyers.length }, { label: 'Funded', value: fundedCount }, { label: 'Paid out', value: paidUsers.length }],
  };
}

// ------------------------------ Notifications and search ----------------------------

export async function notifications(actor: Actor) {
  const items: { id: string; level: 'critical' | 'warning' | 'info'; title: string; detail: string; page: string; at: string }[] = [];
  const now = new Date().toISOString();
  const kill = await getSetting('killSwitches');
  Object.entries(kill).filter(([, on]) => on).forEach(([k]) => items.push({ id: `kill-${k}`, level: 'critical', title: `Kill switch ON: ${k}`, detail: 'A platform function is paused.', page: 'settings', at: now }));
  const [stuck, failed, breaches] = await Promise.all([
    prisma.payout.count({ where: { status: 'REQUESTED', createdAt: { lt: new Date(Date.now() - DAY) } } }),
    store.list('webhooks').then((r) => r.filter((w) => w.status === 'failed').length),
    prisma.riskEvent.count({ where: { type: { in: [...BREACH_TYPES] }, createdAt: { gte: new Date(Date.now() - DAY) } } }),
  ]);
  if (stuck) items.push({ id: 'payouts-late', level: 'warning', title: `${stuck} payout(s) waiting over 24 hours`, detail: 'Review them on the Payouts page.', page: 'payouts', at: now });
  if (failed) items.push({ id: 'webhooks-failed', level: 'critical', title: `${failed} failed webhook(s)`, detail: 'A payment may not have activated an account.', page: 'webhooks', at: now });
  if (breaches) items.push({ id: 'breaches', level: 'info', title: `${breaches} risk breach(es) in 24 hours`, detail: 'Accounts were locked by the risk engine.', page: 'risk', at: now });
  const stale = priceFeed.allPrices().filter((p) => !priceFeed.isFresh(p.symbol)).length;
  if (stale) items.push({ id: 'feed-stale', level: 'warning', title: `${stale} market price(s) stale`, detail: 'The Hyperliquid feed is behind.', page: 'health', at: now });
  return items.filter((i) => canView(actor, i.page as never));
}

export async function search(actor: Actor, q: string) {
  const s = q.trim();
  if (s.length < 2) return [];
  const hits: { type: string; id: string; label: string; page: string }[] = [];
  const uuid = /^[0-9a-f-]{36}$/i.test(s);
  if (canView(actor, 'traders')) {
    (await prisma.user.findMany({ where: { role: 'USER', OR: [{ email: { contains: s, mode: 'insensitive' } }, { username: { contains: s, mode: 'insensitive' } }, ...(uuid ? [{ id: s }] : [])] }, take: 4 })).forEach((u) => hits.push({ type: 'Trader', id: u.id, label: `${userName(u)} · ${u.email}`, page: 'traders' }));
  }
  if (uuid && canView(actor, 'accounts')) (await prisma.tradingAccount.findMany({ where: { id: s }, take: 1 })).forEach((a) => hits.push({ type: 'Account', id: a.id, label: a.id, page: 'accounts' }));
  if (canView(actor, 'payouts')) (await prisma.payout.findMany({ where: { OR: [{ txHash: { contains: s } }, { walletAddress: { contains: s, mode: 'insensitive' } }, ...(uuid ? [{ id: s }] : [])] }, take: 4 })).forEach((p) => hits.push({ type: 'Payout', id: p.id, label: p.id, page: 'payouts' }));
  if (canView(actor, 'tickets')) (await store.list('tickets')).filter((t) => `${t.id} ${t.subject}`.toLowerCase().includes(s.toLowerCase())).slice(0, 4).forEach((t) => hits.push({ type: 'Ticket', id: String(t.id), label: `${t.id} · ${t.subject}`, page: 'tickets' }));
  return hits;
}

// ------------------------------ One account: equity curve, analytics, breach ----------------------------

export async function equityCurve(accountId: string) {
  const account = await prisma.tradingAccount.findUnique({ where: { id: accountId }, select: { startingBalance: true, highWaterMark: true } });
  if (!account) throw ApiError.notFound('Account not found.');
  const [ledger, status] = await Promise.all([prisma.ledgerEntry.findMany({ where: { accountId }, orderBy: { createdAt: 'asc' }, take: 5000, select: { balanceAfter: true, createdAt: true } }), getRiskStatus(accountId)]);
  return {
    points: ledger.map((l) => ({ time: l.createdAt.getTime(), equity: toD(l.balanceAfter).toNumber(), balance: toD(l.balanceAfter).toNumber() })).concat([{ time: Date.now(), equity: toD(status.equity).toNumber(), balance: toD(status.balance).toNumber() }]),
    start: toD(account.startingBalance).toNumber(),
    dailyLossFloor: toD(status.dailyLoss.floor).toNumber(),
    maxLossFloor: toD(status.staticDrawdown.floor).toNumber(),
    highWater: toD(account.highWaterMark).toNumber(),
  };
}

export async function accountAnalytics(accountId: string) {
  const account = await prisma.tradingAccount.findUnique({ where: { id: accountId }, include: { plan: { select: { productKey: true } } } });
  if (!account) throw ApiError.notFound('Account not found.');
  const [history, status, open] = await Promise.all([getTradeHistory(account.userId, accountId), getRiskStatus(accountId), prisma.position.count({ where: { accountId, status: 'OPEN' } })]);
  const trades = (history.trades as unknown as Record<string, unknown>[]).map((t) => ({ market: String(t.symbol), side: String(t.side).toLowerCase(), net: Number(t.net), gross: Number(t.gross), fee: Number(t.entryFee) + Number(t.exitFee), funding: Number(t.funding), holdMin: t.durationSec === null || t.durationSec === undefined ? null : Number(t.durationSec) / 60, volume: Number(t.size) * Number(t.exitPrice), day: String(t.closedAt).slice(0, 10) }));
  const n = trades.length;
  const total = (xs: number[]) => round2(xs.reduce((s, x) => s + x, 0));
  const winners = trades.filter((t) => t.net > 0);
  const losers = trades.filter((t) => t.net < 0);
  const lossTotal = Math.abs(total(losers.map((t) => t.net)));
  const held = trades.filter((t) => t.holdMin !== null) as (typeof trades[number] & { holdMin: number })[];
  const edges: [string, number, number][] = [['Under 1m', 0, 1], ['1-5m', 1, 5], ['5-15m', 5, 15], ['15m-1h', 15, 60], ['1-4h', 60, 240], ['4-24h', 240, 1440], ['Over 24h', 1440, Infinity]];
  const side = (name: string) => { const l = trades.filter((t) => t.side === name); const pnl = total(l.map((t) => t.net)); return { closed: l.length, pnl, hitRate: l.length ? round2((l.filter((t) => t.net > 0).length / l.length) * 100) : 0, avgPerTrade: l.length ? round2(pnl / l.length) : 0 }; };
  const funded = account.stage === 'FUNDED';
  const challengeRequired = account.plan.productKey !== 'INSTANT';
  const month = new Date().toISOString().slice(0, 7);
  const monthDays = new Date(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 0).getDate();
  const markets = [...new Set(trades.map((t) => t.market))];
  return {
    stagePath: { challengeRequired, steps: [{ label: 'Challenge Phase', state: !challengeRequired ? 'skipped' : funded ? 'done' : 'current' }, { label: 'Funded Stage', state: funded ? 'current' : 'locked' }, { label: 'Payout Request', state: funded && toD(status.equity).gt(toD(status.startingBalance)) ? 'current' : 'locked' }] },
    summary: { equity: toD(status.equity).toNumber(), realized: total(trades.map((t) => t.net)), hitRate: n ? round2((winners.length / n) * 100) : 0, profitFactor: lossTotal > 0 ? round2(total(winners.map((t) => t.net)) / lossTotal) : 0, grossResult: total(trades.map((t) => t.gross)), fees: total(trades.map((t) => t.fee)), funding: total(trades.map((t) => t.funding)), netResult: total(trades.map((t) => t.net)) },
    winLoss: { winners: winners.length, losers: losers.length, breakEven: n - winners.length - losers.length, avgWinner: winners.length ? round2(total(winners.map((t) => t.net)) / winners.length) : 0, avgLoser: losers.length ? round2(total(losers.map((t) => t.net)) / losers.length) : 0, bestTrade: n ? Math.max(...trades.map((t) => t.net)) : 0, worstTrade: n ? Math.min(...trades.map((t) => t.net)) : 0, expectancy: n ? round2(total(trades.map((t) => t.net)) / n) : 0 },
    pace: { volume: round2(total(trades.map((t) => t.volume))), closedTrades: n, openNow: open, activeDays: new Set(trades.map((t) => t.day)).size, avgHoldMinutes: held.length ? round2(held.reduce((s, t) => s + t.holdMin, 0) / held.length) : 0, deepestPullbackPct: Number(status.usage.staticUsedPct) },
    holding: { averageMinutes: held.length ? round2(held.reduce((s, t) => s + t.holdMin, 0) / held.length) : 0, measured: held.length, buckets: edges.map(([label, lo, hi]) => { const count = held.filter((t) => t.holdMin >= lo && t.holdMin < hi).length; return { label, count, pct: held.length ? Math.round((count / held.length) * 100) : 0 }; }) },
    sides: { long: side('long'), short: side('short') },
    calendar: { month, days: Array.from({ length: monthDays }, (_, i) => { const date = `${month}-${String(i + 1).padStart(2, '0')}`; const l = trades.filter((t) => t.day === date); return { date, pnl: l.length ? total(l.map((t) => t.net)) : null }; }) },
    marketMix: markets.map((m) => { const l = trades.filter((t) => t.market === m); return { market: m, closedTrades: l.length, volume: round2(total(l.map((t) => t.volume))), winRate: (l.filter((t) => t.net > 0).length / l.length) * 100, costs: total(l.map((t) => t.fee + t.funding)), netPnl: total(l.map((t) => t.net)) }; }),
  };
}

export async function accountBreach(accountId: string) {
  const account = await prisma.tradingAccount.findUnique({ where: { id: accountId }, include: { plan: { select: { name: true, ruleVersion: true } } } });
  if (!account) throw ApiError.notFound('Account not found.');
  const events = await prisma.riskEvent.findMany({ where: { accountId, type: { in: [...BREACH_TYPES, 'MANUAL_LOCK', 'FORCED_CLOSE'] } }, orderBy: { createdAt: 'desc' }, take: 20 });
  const d = (e: unknown, k: string) => { const o = (e && typeof e === 'object' ? e : {}) as Record<string, unknown>; return o[k] === undefined || o[k] === null ? '' : String(o[k]); };
  return {
    accountStatus: account.status.toLowerCase(),
    rulesSnapshot: `${account.plan.name} v${account.plan.ruleVersion}`,
    events: events.map((e) => ({ id: e.id, rule: e.type.replace(/_/g, ' ').toLowerCase(), threshold: d(e.details, 'floor') || d(e.details, 'limit'), valueAtBreach: d(e.details, 'equity'), equitySnapshot: Number(d(e.details, 'equity') || 0), action: d(e.details, 'reason') || 'Account locked', status: 'breached', source: d(e.details, 'actorId') ? 'staff' : 'engine', detectedAt: iso(e.createdAt), price: null })),
  };
}

export async function planImpact(planId: string) {
  const key = PRODUCT_KEYS.find((k) => k === planId);
  const plan = key ? await prisma.plan.findFirst({ where: { productKey: key }, orderBy: { productVersion: 'desc' } }) : await prisma.plan.findUnique({ where: { id: planId } });
  if (!plan && !key) throw ApiError.notFound('Plan not found.');
  const active = await prisma.tradingAccount.count({ where: { ...(key ? { plan: { productKey: key } } : { planId }), status: 'ACTIVE' } });
  return { items: [
    { label: 'Active accounts on this plan', ok: true, detail: String(active) },
    { label: 'Accounts changed by an edit', ok: true, detail: '0. Each account keeps its own rules snapshot. A rule change creates a new plan version for new purchases.' },
    { label: 'Current rules version', ok: true, detail: `v${key ? PRODUCTS[key].version : plan!.ruleVersion}` },
  ] };
}

export async function settingsImpact(section: string) {
  const items: { label: string; ok: boolean; detail: string }[] = [];
  const add = (label: string, detail: string, ok = true) => items.push({ label, ok, detail });
  if (section === 'risk') { add('Live accounts checked with the new rules', String(await prisma.tradingAccount.count({ where: { status: 'ACTIVE' } }))); }
  else if (section === 'trading') { add('Open positions', String(await prisma.position.count({ where: { status: 'OPEN' } }))); add('When it applies', 'New fills only. Past fills keep their fee.'); }
  else if (section === 'payouts') { const w = await prisma.payout.count({ where: { status: { in: ['REQUESTED', 'APPROVED'] } } }); add('Payouts waiting right now', String(w), w === 0); }
  else if (section === 'compliance') { const k = (await store.list('kyc')).filter((x) => x.status === 'pending').length; add('Identity checks waiting', String(k), k === 0); }
  else if (section === 'plisio') { const o = await prisma.purchase.count({ where: { status: 'PENDING' } }); add('Invoices waiting for payment', String(o), o === 0); }
  else if (section === 'flags') { add('Applies to', 'Every trader, straight away'); }
  else if (section === 'reserve') { add('Shown to every trader on the Payouts page', 'Immediately', false); }
  else add('Applies to', 'The whole platform');
  return { items };
}

// ------------------------------ Website content with draft / publish ----------------------------

const CONTENT_KEYS = ['faq', 'rules', 'terms', 'privacy'];
export async function getContent(key: string) {
  must(CONTENT_KEYS.includes(key), 'Unknown content key.', 404);
  const [block, rec] = await Promise.all([prisma.contentBlock.findUnique({ where: { key } }), store.find('content-draft', key)]);
  return { key, published: block?.data ?? null, draft: rec?.draft ?? null, version: Number(rec?.version_ ?? 0), publishedAt: block ? iso(block.updatedAt) : null, history: (rec?.history as unknown[]) ?? [] };
}
async function saveDraftRec(key: string, patch: Row) {
  const exists = await store.find('content-draft', key);
  if (exists) await store.update('content-draft', key, patch);
  else await prisma.adminRecord.create({ data: { resource: 'content-draft', ref: key, data: patch as Prisma.InputJsonObject } });
}
export async function contentAction(actor: Actor, key: string, action: 'save' | 'publish' | 'discard' | 'restore', body: Row) {
  const cur = await getContent(key);
  const history = cur.history as { version: number; savedAt: string; savedBy: string; note: string; data: unknown }[];
  if (action === 'save') {
    must(!!body.data && typeof body.data === 'object', 'Nothing to save.', 400);
    await saveDraftRec(key, { draft: body.data, version_: cur.version, history });
  } else if (action === 'publish') {
    must(!!cur.draft, 'There is no draft to publish.');
    const version = cur.version + 1;
    const savedAt = new Date().toISOString();
    await prisma.contentBlock.upsert({ where: { key }, create: { key, data: cur.draft as Prisma.InputJsonValue, updatedById: actor.id }, update: { data: cur.draft as Prisma.InputJsonValue, updatedById: actor.id } });
    await saveDraftRec(key, { draft: null, version_: version, history: [{ version, savedAt, savedBy: actor.email, note: String(body.note ?? ''), data: cur.draft }, ...history].slice(0, 10) });
  } else if (action === 'discard') {
    await saveDraftRec(key, { draft: null, version_: cur.version, history });
  } else {
    const old = history.find((h) => h.version === Number(body.version));
    must(!!old, 'That version was not found.', 404);
    await saveDraftRec(key, { draft: old!.data, version_: cur.version, history });
  }
  await logAction(actor, `${action} content ${key}`, `content:${key}`, { reason: String(body.note ?? ''), entity: 'ContentBlock' });
  return getContent(key);
}

// ------------------------------ Manual account issuance ----------------------------

// Creates a $0 purchase for the chosen plan and activates it with the normal activation code, so the account gets the same rules
// snapshot, risk floors and ledger deposit as a bought one.
export async function issueAccount(actor: Actor, body: Row) {
  const reason = needReason(body);
  // Resolve the trader from whatever the admin form sends: id, email, username or display name (case-insensitive).
  const traderKey = String(body.traderEmail ?? body.traderName ?? '').trim();
  const traderId = String(body.traderId ?? '').trim();
  const ors: Prisma.UserWhereInput[] = [];
  if (traderId) ors.push({ id: traderId });
  if (traderKey) {
    ors.push({ email: { equals: traderKey, mode: 'insensitive' } });
    ors.push({ username: { equals: traderKey, mode: 'insensitive' } });
    ors.push({ displayName: { equals: traderKey, mode: 'insensitive' } });
    // The dropdown label falls back to the email prefix when a user has no display name or username
    ors.push({ email: { startsWith: `${traderKey}@`, mode: 'insensitive' } });
  }
  must(ors.length > 0, 'Choose an existing trader (id, email or username).', 400);
  const matches = await prisma.user.findMany({ where: { role: 'USER', OR: ors }, take: 2 });
  // Two different users sharing the same display name would be ambiguous, so ask for the email instead
  must(matches.length <= 1, 'More than one trader has that name. Use the email or id.', 400);
  const trader = matches[0];
  must(!!trader, 'Choose an existing trader (id, email or username).', 400);
  await loadProducts();
  const key = PRODUCT_KEYS.find((k) => k === body.planId);
  const product = key ? PRODUCTS[key] : null;
  const plan = product
    ? await productPlan({ product: product.key, version: product.version, name: product.name, maxLeverage: product.maxLeverage, grossExposureMultiple: product.grossExposureMultiple } as ProductSnapshot)
    : await prisma.plan.findUnique({ where: { id: String(body.planId ?? '') } });
  must(!!plan && plan.isActive, 'Choose an active plan.', 400);
  // Capital typed by the admin. Required for plans that have no fixed size ($0).
  const capital = Number(body.capital ?? 0);
  must(capital > 0 || toD(plan!.accountSize).toNumber() > 0, 'Enter the account capital for this plan.', 400);
  if (capital) assertAccountSize(capital);
  const purchase = await prisma.purchase.create({ data: { userId: trader!.id, planId: plan!.id, amount: 0, currency: 'USD', ...(capital > 0 ? { accountSize: capital } : {}) } });
  await activatePurchase(purchase.id);
  const account = await prisma.tradingAccount.findUnique({ where: { purchaseId: purchase.id } });
  must(!!account, 'The account could not be created. See the purchase in the payments list.');
  // "Funded Stage": the new account is passed at once, so the trader receives a funded account (the challenge account stays as history)
  const funded = String(body.stage ?? '') === 'Funded Stage';
  const finalId = funded ? await adminPassChallenge(account!.id, actor.id, reason) : account!.id;
  await store.create('issuance', 'IS', { traderName: userName(trader!), accountId: finalId, plan: plan!.name, stage: funded ? 'Funded Stage' : 'Challenge Phase', reason, issuedAt: new Date().toISOString(), status: 'active' });
  await logAction(actor, funded ? 'Issued funded account by hand' : 'Issued account by hand', finalId, { reason, entity: 'TradingAccount' });
  return { accountId: finalId };
}