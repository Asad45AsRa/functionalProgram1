import type { FastifyInstance } from 'fastify';
import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../../config/prisma';
import { requireAccess } from '../../middleware/auth';
import { ApiError } from '../../utils/api-error';
import { toD } from '../../utils/decimal';
import { parse } from '../../utils/validate';
import { audit } from '../audit/audit.service';
import { getCommissionSummary, getEarnings, getLeaderboard as getAffiliateLeaderboard, getOverview, listCommissions, listReferrals } from '../affiliates/affiliates.dashboard';
import * as affiliatePayouts from '../affiliates/affiliates.payouts';
import * as perks from '../affiliates/affiliates.perks';
import { RANGES } from '../affiliates/affiliates.rules';
import { getAffiliateSummary } from '../affiliates/affiliates.service';
import { listMyPurchases } from '../payments/payments.service';
import { getPayoutEligibility, listMyPayouts } from '../payouts/payouts.service';
import * as trading from '../trading/trading.service';

// =====================================================================
// Admin access to ONE trader dashboard and ONE affiliate dashboard, by id.
// Everything here is READ ONLY: it calls the same services the customer's own dashboard uses, with the customer's id,
// so the admin sees exactly what the customer sees (and more: full order, fill, ledger and risk detail).
// Opening a customer is written to the audit log (POST .../open) so staff access stays accountable.
//
//   Trader profile (full detail) GET  /admin/traders/:id/profile   (the trader LIST is the console resource /admin/traders)
//   Trader dashboard (Home etc.) GET  /admin/trader-view/:id
//                                GET  /admin/trader-view/:id/accounts | /purchases | /payouts | /notifications
//                                GET  /admin/trader-view/:id/accounts/:accountId       (full deep dive of one account)
//                                POST /admin/trader-view/:id/open
//   Affiliate dashboard          GET  /admin/affiliate-view/:id                          (whole dashboard in one call)
//                                GET  /admin/affiliate-view/:id/overview | earnings | leaderboard | referrals | commissions |
//                                     payouts | giveaways | certificates | notifications | referral-link
//                                POST /admin/affiliate-view/:id/open
// =====================================================================

const idParams = z.object({ id: z.string().uuid() });
const paging = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});
const STAGE_LABEL = { CHALLENGE: 'Challenge Phase', FUNDED: 'Funded Stage' } as const;
const round2 = (n: number) => Math.round(n * 100) / 100;

// Customers only (staff accounts are managed on the Staff page).
async function loadCustomer(id: string) {
  const user = await prisma.user.findUnique({ where: { id } });
  if (!user || user.role !== 'USER') throw ApiError.notFound('Trader not found');
  return user;
}

// The affiliate dashboard exists only for a customer that joined the affiliate program.
async function loadAffiliateUser(id: string) {
  const user = await loadCustomer(id);
  const profile = await prisma.affiliateProfile.findUnique({ where: { userId: id }, select: { id: true } });
  if (!profile && !user.portals.includes('AFFILIATE')) throw ApiError.notFound('This user is not an affiliate');
  return user;
}

const displayNameOf = (u: { displayName: string | null; username: string | null; email: string }) => u.displayName ?? u.username ?? u.email.split('@')[0];

// The account must belong to this customer (an id from another customer is a 404, never a leak).
async function loadOwnedAccount(userId: string, accountId: string) {
  const account = await prisma.tradingAccount.findFirst({ where: { id: accountId, userId }, include: { plan: { select: { name: true } } } });
  if (!account) throw ApiError.notFound('Account not found');
  return account;
}

// ------------------------------ Lifetime numbers of one trader ----------------------------

async function lifetimeOf(userId: string, accountIds: string[], startingTotal: number, lifetimePayouts: number) {
  if (accountIds.length === 0) {
    return { realizedPnl: 0, totalRoiPct: 0, totalPayouts: lifetimePayouts, volume: 0, tradingDays: 0, winRatePct: 0, avgProfitPerDay: 0, avgHoldMinutes: 0 };
  }
  const [totals, wins, losses, volumeRows, dayRows, histories] = await Promise.all([
    prisma.fill.aggregate({ where: { accountId: { in: accountIds } }, _sum: { realizedPnl: true, fee: true } }),
    prisma.fill.count({ where: { accountId: { in: accountIds }, realizedPnl: { gt: 0 } } }),
    prisma.fill.count({ where: { accountId: { in: accountIds }, realizedPnl: { lt: 0 } } }),
    prisma.$queryRaw<{ volume: string | null }[]>`SELECT SUM(price * size)::text AS volume FROM "Fill" WHERE "accountId" = ANY(${accountIds}::uuid[])`,
    prisma.$queryRaw<{ days: bigint }[]>`SELECT COUNT(DISTINCT date_trunc('day', "createdAt"))::bigint AS days FROM "Fill" WHERE "accountId" = ANY(${accountIds}::uuid[])`,
    Promise.all(accountIds.map((id) => trading.getTradeHistory(userId, id))),
  ]);
  const realized = toD(totals._sum.realizedPnl ?? 0).minus(toD(totals._sum.fee ?? 0)).toNumber();
  const tradingDays = Number(dayRows[0]?.days ?? 0);
  const closes = wins + losses;
  const durations = histories.flatMap((h) => h.trades.map((t) => t.durationSec).filter((s): s is number => s !== null));
  return {
    realizedPnl: round2(realized),
    totalRoiPct: startingTotal > 0 ? round2((realized / startingTotal) * 100) : 0,
    totalPayouts: lifetimePayouts,
    volume: round2(Number(volumeRows[0]?.volume ?? 0)),
    tradingDays,
    winRatePct: closes ? round2((wins / closes) * 100) : 0,
    avgProfitPerDay: tradingDays ? round2(realized / tradingDays) : 0,
    avgHoldMinutes: durations.length ? round2(durations.reduce((s, d) => s + d, 0) / durations.length / 60) : 0,
  };
}

// Lifetime leaderboard position (the same ranking the trader sees), or null when the trader never traded.
async function rankOf(userId: string) {
  const board = await trading.getLeaderboard(userId, 3650, 1);
  const rank = board.you?.rank ?? null;
  if (!rank) return { rank: null, topPercent: null };
  const [{ total }] = await prisma.$queryRaw<{ total: bigint }[]>`SELECT COUNT(DISTINCT a."userId")::bigint AS total FROM "Fill" f JOIN "TradingAccount" a ON a.id = f."accountId"`;
  const count = Number(total);
  return { rank, topPercent: count ? Math.max(1, Math.round((rank / count) * 100)) : null };
}

const PAID_OUT: Prisma.PayoutWhereInput = { status: { in: ['SENT', 'CONFIRMED'] } };

// ------------------------------ Trader dashboard (TraderViewData) ----------------------------

async function buildTraderView(id: string) {
  const user = await loadCustomer(id);
  const accounts = await prisma.tradingAccount.findMany({ where: { userId: id }, include: { plan: { select: { name: true } } }, orderBy: { createdAt: 'desc' } });
  const [risks, payoutRows, purchases, paidOut, rank] = await Promise.all([
    Promise.all(accounts.map((a) => trading.getAccountRisk(id, a.id))),
    prisma.payout.findMany({ where: { userId: id }, include: { account: { select: { id: true } } }, orderBy: { createdAt: 'desc' } }),
    listMyPurchases(id),
    prisma.payout.aggregate({ where: { userId: id, ...PAID_OUT }, _sum: { amount: true } }),
    rankOf(id),
  ]);
  const lifetimePayouts = round2(toD(paidOut._sum.amount ?? 0).toNumber());
  const startingTotal = accounts.reduce((s, a) => s + toD(a.startingBalance).toNumber(), 0);
  const lifetime = await lifetimeOf(id, accounts.map((a) => a.id), startingTotal, lifetimePayouts);

  // Withdrawable = what the trader can request now on funded, active accounts
  const funded = accounts.filter((a) => a.stage === 'FUNDED');
  const eligibility = await Promise.all(funded.map((a) => getPayoutEligibility(id, a.id).catch(() => null)));
  const withdrawable = eligibility.reduce((s, e) => s + (e?.eligible ? e.available.toNumber() : 0), 0);
  const subAccountProfit = funded.reduce((s, a) => s + Math.max(0, toD(a.balance).minus(toD(a.startingBalance)).toNumber()), 0);

  return {
    profile: {
      id: user.id,
      name: displayNameOf(user),
      username: user.username ?? '',
      avatar: user.avatar ?? '',
      joinedAt: user.createdAt.toISOString(),
      status: user.deletedAt ? 'archived' : user.isActive ? 'active' : 'suspended',
      // There is no KYC provider in this backend yet, so the value is a fixed marker
      kyc: 'not required',
      rank: rank.rank,
      topPercent: rank.topPercent,
      lifetimePayouts,
    },
    subAccounts: accounts.map((a, i) => ({
      id: a.id,
      plan: a.plan.name,
      stage: STAGE_LABEL[a.stage],
      status: a.status.toLowerCase().replace(/_/g, ' '),
      allocation: toD(a.startingBalance).toNumber(),
      equity: toD(risks[i].equity).toNumber(),
      dailyDrawdownPct: Number(risks[i].usage.dailyUsedPct),
      maxDrawdownPct: Number(risks[i].usage.staticUsedPct),
      profitTargetPct: Number(risks[i].profitTarget.progressPct),
    })),
    lifetime,
    payouts: {
      withdrawable: round2(withdrawable),
      subAccountProfit: round2(subAccountProfit),
      history: payoutRows.map((p) => ({
        id: p.id,
        date: p.createdAt.toISOString(),
        account: p.account.id,
        amount: toD(p.grossAmount ?? p.amount).toNumber(),
        split: p.splitPct ? toD(p.splitPct).toNumber() : 0,
        afterSplit: toD(p.traderShare ?? p.amount).toNumber(),
        network: p.network,
        status: p.status.toLowerCase(),
      })),
    },
    purchases: purchases.map((p) => ({
      id: p.id,
      date: (p.paidAt ?? p.createdAt).toISOString(),
      plan: p.plan.name,
      amount: toD(p.amount).toNumber(),
      method: p.currency === 'USD' ? 'Crypto (Plisio)' : p.currency,
      status: p.status.toLowerCase(),
    })),
  };
}

export async function adminViewRoutes(app: FastifyInstance) {
  const traders = { preHandler: requireAccess('traders') };
  const traderView = { preHandler: requireAccess('trader-view') };
  const affiliateView = { preHandler: requireAccess('affiliates') };

  // ------------------------------ Trader list and profile ----------------------------

  // Full profile of one trader (everything except secrets)
  app.get('/traders/:id/profile', traders, async (req) => {
    const { id } = parse(idParams, req.params);
    const u = await prisma.user.findUnique({
      where: { id },
      include: { referredBy: { select: { id: true, email: true, username: true } }, affiliateProfile: { select: { id: true, status: true, levelOverride: true } } },
    });
    if (!u || u.role !== 'USER') throw ApiError.notFound('Trader not found');
    const [accountsByStatus, paid, payouts, sessions, referrals] = await Promise.all([
      prisma.tradingAccount.groupBy({ by: ['status'], where: { userId: id }, _count: true }),
      prisma.purchase.aggregate({ where: { userId: id, status: 'PAID' }, _sum: { amount: true }, _count: true }),
      prisma.payout.aggregate({ where: { userId: id, ...PAID_OUT }, _sum: { amount: true }, _count: true }),
      prisma.refreshToken.count({ where: { userId: id, revokedAt: null, expiresAt: { gt: new Date() } } }),
      prisma.user.count({ where: { referredById: id } }),
    ]);
    return {
      id: u.id,
      name: displayNameOf(u),
      username: u.username ?? '',
      email: u.email,
      avatar: u.avatar ?? '',
      status: u.deletedAt ? 'archived' : u.isActive ? 'active' : 'suspended',
      emailVerified: u.emailVerified,
      emailVerifiedAt: u.emailVerifiedAt,
      mfaEnabled: u.mfaEnabled,
      portals: u.portals,
      portalsManagedByAdmin: u.portalsManagedByAdmin,
      leaderboardPublic: u.leaderboardPublic,
      signupPlatform: u.signupPlatform,
      signupHandle: u.signupHandle,
      referralCode: u.referralCode,
      referredBy: u.referredBy,
      affiliate: u.affiliateProfile,
      referralsMade: referrals,
      lastLoginAt: u.lastLoginAt,
      joinedAt: u.createdAt,
      activeSessions: sessions,
      accountsByStatus: Object.fromEntries(accountsByStatus.map((g) => [g.status, g._count])),
      purchases: { paidCount: paid._count, paidTotal: toD(paid._sum.amount ?? 0).toString() },
      payouts: { paidCount: payouts._count, paidTotal: toD(payouts._sum.amount ?? 0).toString() },
      version: u.version,
    };
  });

  // ------------------------------ Trader dashboard ----------------------------

  app.get('/trader-view/:id', traderView, async (req) => buildTraderView(parse(idParams, req.params).id));

  app.post('/trader-view/:id/open', traderView, async (req) => {
    const { id } = parse(idParams, req.params);
    await loadCustomer(id);
    await audit({ actorId: req.user!.id, action: 'trader.view.opened', entity: 'User', entityId: id });
    return { ok: true };
  });

  // Every account of the trader with the live overview (balance, equity, margin, positions)
  app.get('/trader-view/:id/accounts', traderView, async (req) => {
    const { id } = parse(idParams, req.params);
    await loadCustomer(id);
    const accounts = await trading.listMyAccounts(id);
    const overviews = await Promise.all(accounts.map((a) => trading.getAccountOverview(id, a.id)));
    return { items: accounts.map((a, i) => ({ plan: a.plan.name, createdAt: a.createdAt, statusReason: a.statusReason, ruleSnapshot: a.ruleSnapshot, ...overviews[i] })) };
  });

  // Deep dive: everything the account page, trade log and risk page show, in one call
  app.get('/trader-view/:id/accounts/:accountId', traderView, async (req) => {
    const { id, accountId } = parse(idParams.extend({ accountId: z.string().uuid() }), req.params);
    const { limit } = parse(z.object({ limit: z.coerce.number().int().min(1).max(500).default(100) }), req.query);
    await loadCustomer(id);
    const account = await loadOwnedAccount(id, accountId);
    const [overview, risk, performance, riskEvents, activeOrders, orders, fills, ledger, funding, tradeHistory, breachReview] = await Promise.all([
      trading.getAccountOverview(id, accountId),
      trading.getAccountRisk(id, accountId),
      trading.getAccountPerformance(id, accountId),
      trading.getAccountRiskEvents(id, accountId, { limit }),
      trading.listOrders(id, accountId, { limit, active: true }),
      trading.listOrders(id, accountId, { limit }),
      trading.listFills(id, accountId, limit),
      trading.listLedger(id, accountId, limit),
      trading.listFundingPayments(id, accountId, limit),
      trading.getTradeHistory(id, accountId),
      trading.getAccountBreachReview(id, accountId).catch(() => null),
    ]);
    return {
      account: { id: account.id, plan: account.plan.name, stage: STAGE_LABEL[account.stage], status: account.status, statusReason: account.statusReason, createdAt: account.createdAt, ruleSnapshot: account.ruleSnapshot },
      overview,
      risk,
      performance,
      riskEvents,
      activeOrders,
      orders,
      fills,
      ledger,
      funding,
      tradeHistory,
      breachReview,
    };
  });

  app.get('/trader-view/:id/purchases', traderView, async (req) => {
    const { id } = parse(idParams, req.params);
    await loadCustomer(id);
    return { items: await listMyPurchases(id) };
  });
  app.get('/trader-view/:id/payouts', traderView, async (req) => {
    const { id } = parse(idParams, req.params);
    await loadCustomer(id);
    return { items: await listMyPayouts(id) };
  });
  app.get('/trader-view/:id/notifications', traderView, async (req) => {
    const { id } = parse(idParams, req.params);
    await loadCustomer(id);
    return trading.listMyNotifications(id, 100);
  });

  // ------------------------------ Affiliate dashboard ----------------------------

  const range = z.enum(RANGES).default('30d');

  // The whole affiliate dashboard in one call (Overview + Referrals link + Commissions + Payouts + perks)
  app.get('/affiliate-view/:id', affiliateView, async (req) => {
    const { id } = parse(idParams, req.params);
    const { range: r } = parse(z.object({ range }), req.query);
    const user = await loadAffiliateUser(id);
    const [summary, overview, earnings, commissionSummary, payoutSummary, referralLink, certificates, giveaways, notifications] = await Promise.all([
      getAffiliateSummary(id),
      getOverview(id),
      getEarnings(id, r),
      getCommissionSummary(id),
      affiliatePayouts.getPayoutSummary(id),
      perks.getReferralLink(id),
      perks.listCertificates(id),
      perks.listGiveaways(id),
      perks.listNotifications(id, 30),
    ]);
    return {
      user: { id: user.id, name: displayNameOf(user), email: user.email, username: user.username ?? '', avatar: user.avatar ?? '', status: user.isActive ? 'active' : 'suspended', joinedAt: user.createdAt, lastLoginAt: user.lastLoginAt },
      summary,
      overview,
      earnings,
      commissionSummary,
      payoutSummary,
      referralLink,
      certificates,
      giveaways,
      notifications,
    };
  });

  app.post('/affiliate-view/:id/open', affiliateView, async (req) => {
    const { id } = parse(idParams, req.params);
    await loadAffiliateUser(id);
    await audit({ actorId: req.user!.id, action: 'affiliate.view.opened', entity: 'User', entityId: id });
    return { ok: true };
  });

  app.get('/affiliate-view/:id/overview', affiliateView, async (req) => {
    const { id } = parse(idParams, req.params);
    await loadAffiliateUser(id);
    return getOverview(id);
  });
  app.get('/affiliate-view/:id/earnings', affiliateView, async (req) => {
    const { id } = parse(idParams, req.params);
    await loadAffiliateUser(id);
    return getEarnings(id, parse(z.object({ range }), req.query).range);
  });
  app.get('/affiliate-view/:id/leaderboard', affiliateView, async (req) => {
    const { id } = parse(idParams, req.params);
    await loadAffiliateUser(id);
    const q = parse(z.object({ period: z.enum(RANGES).default('30d') }).merge(paging.extend({ pageSize: z.coerce.number().int().min(1).max(100).default(10) })), req.query);
    return getAffiliateLeaderboard(id, { period: q.period, page: q.page, pageSize: q.pageSize });
  });
  app.get('/affiliate-view/:id/referrals', affiliateView, async (req) => {
    const { id } = parse(idParams, req.params);
    await loadAffiliateUser(id);
    const q = parse(z.object({ status: z.string().optional() }).merge(paging), req.query);
    const s = (q.status ?? 'all').toLowerCase();
    return listReferrals(id, { status: s === 'active' || s === 'pending' ? s : 'all', page: q.page, pageSize: q.pageSize });
  });
  app.get('/affiliate-view/:id/commissions', affiliateView, async (req) => {
    const { id } = parse(idParams, req.params);
    await loadAffiliateUser(id);
    const q = parse(z.object({ status: z.string().optional(), kind: z.string().optional() }).merge(paging), req.query);
    return listCommissions(id, q);
  });
  app.get('/affiliate-view/:id/payouts', affiliateView, async (req) => {
    const { id } = parse(idParams, req.params);
    await loadAffiliateUser(id);
    const q = parse(z.object({ status: z.string().optional() }).merge(paging), req.query);
    return affiliatePayouts.listMyPayouts(id, q);
  });
  app.get('/affiliate-view/:id/giveaways', affiliateView, async (req) => {
    const { id } = parse(idParams, req.params);
    await loadAffiliateUser(id);
    return perks.listGiveaways(id);
  });
  app.get('/affiliate-view/:id/certificates', affiliateView, async (req) => {
    const { id } = parse(idParams, req.params);
    await loadAffiliateUser(id);
    return perks.listCertificates(id);
  });
  app.get('/affiliate-view/:id/notifications', affiliateView, async (req) => {
    const { id } = parse(idParams, req.params);
    await loadAffiliateUser(id);
    return perks.listNotifications(id, 100);
  });
  app.get('/affiliate-view/:id/referral-link', affiliateView, async (req) => {
    const { id } = parse(idParams, req.params);
    await loadAffiliateUser(id);
    return perks.getReferralLink(id);
  });
}