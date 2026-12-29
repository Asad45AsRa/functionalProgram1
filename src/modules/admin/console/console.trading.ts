import type { AccountStatus } from '@prisma/client';
import { prisma } from '../../../config/prisma';
import { toD } from '../../../utils/decimal';
import { revokeAllSessions } from '../../auth/session';
import { lockAccount, getRiskStatus } from '../../risk/risk.service';
import { adminPassChallenge } from '../../risk/admin-pass';
import { tradingEvents } from '../../trading/trading-events';
import { deviceLabel } from '../../auth/session';
import { audit } from '../../audit/audit.service';
import { sendEmail } from '../../../services/email.service';
import { iso, must, needReason, notFound, round2, store, type ResourceDef, type Row } from './console.core';

// =====================================================================
// Console resources backed by the real trading tables:
// traders, trader-sessions, accounts, activity (orders), fills, fees, risk.
// =====================================================================

const STAGE_LABEL = { CHALLENGE: 'Challenge Phase', FUNDED: 'Funded Stage' } as const;
const CAP = 2000;

export const userName = (u: { displayName: string | null; username: string | null; email: string }) => u.displayName ?? u.username ?? u.email.split('@')[0];
const compact = (n: number) => (n >= 1000 ? `$${round2(n / 1000)}K` : `$${n}`);

// ------------------------------ Traders ----------------------------

const KYC_LABEL: Record<string, string> = { approved: 'verified', rejected: 'rejected', pending: 'pending', resubmit: 'pending' };

async function traderRows(): Promise<Row[]> {
  const [users, meta, kyc, bad] = await Promise.all([
    prisma.user.findMany({ where: { role: 'USER' }, orderBy: { createdAt: 'desc' }, take: CAP, include: { referredBy: { select: { referralCode: true } }, _count: { select: { accounts: true } } } }),
    store.list('trader-meta'),
    store.list('kyc'),
    prisma.tradingAccount.groupBy({ by: ['userId'], where: { status: { in: ['BREACHED', 'DISABLED'] } }, _count: true }),
  ]);
  const flags = new Map(meta.map((m) => [String(m.id), String(m.flags ?? '')]));
  const kycOf = new Map<string, string>();
  for (const k of [...kyc].reverse()) kycOf.set(String(k.traderId), KYC_LABEL[String(k.status)] ?? 'none');
  const breached = new Map(bad.map((b) => [b.userId, b._count]));
  return users.map((u) => {
    const flag = flags.get(u.id) ?? '';
    return {
      id: u.id,
      name: userName(u),
      username: u.username ?? '',
      avatar: u.avatar ?? 'avatar-01',
      email: u.email,
      country: '',
      accounts: u._count.accounts,
      status: u.deletedAt ? 'archived' : u.isActive ? 'active' : 'suspended',
      kyc: kycOf.get(u.id) ?? 'none',
      emailVerified: u.emailVerified,
      // Derived score: 40 when staff flagged the trader, plus 15 for every breached or locked account (max 100)
      riskScore: Math.min(100, (flag ? 40 : 0) + 15 * (breached.get(u.id) ?? 0)),
      flags: flag,
      lastLoginAt: iso(u.lastLoginAt),
      lastIp: '',
      referralSource: u.referredBy?.referralCode ?? 'direct',
      joinedAt: iso(u.createdAt),
      version: u.version,
    };
  });
}

async function signOutEverywhere(userId: string) {
  await prisma.user.update({ where: { id: userId }, data: { tokensValidAfter: new Date() } });
  await revokeAllSessions(userId);
}

const customerOf = async (id: string) => {
  const u = await prisma.user.findUnique({ where: { id } });
  if (!u || u.role !== 'USER') throw notFound('Trader');
  return u;
};

const randomUsername = () => `trader_${Math.floor(1000 + Math.random() * 9000)}`;
async function resetUsername(userId: string) {
  for (let i = 0; i < 10; i++) {
    const name = randomUsername();
    if (!(await prisma.user.findUnique({ where: { username: name } }))) return void (await prisma.user.update({ where: { id: userId }, data: { username: name } }));
  }
  must(false, 'Could not pick a free username. Try again.');
}

// Suspension number that permanently blocks a trader.
const BLOCK_AT = 3;
const suspensions = (userId: string) => prisma.auditLog.count({ where: { entity: 'User', entityId: userId, action: 'user.disabled' } });

async function mailTrader(userId: string, subject: string, message: string, reason: string) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
  if (!user) return;
  const safe = reason.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  await sendEmail({ to: user.email, type: 'support', subject, html: `<p>${message}</p><p>Reason: ${safe}</p>` });
}

export const traders: ResourceDef = {
  page: 'traders',
  readOnly: true,
  load: traderRows,
  get: async (id) => (await traderRows()).find((t) => t.id === id) ?? null,
  actions: {
    suspend: { right: 'traders.suspend', run: async (row, body, a) => {
      const reason = needReason(body);
      await prisma.user.update({ where: { id: String(row.id) }, data: { isActive: false } });
      await signOutEverywhere(String(row.id));
      await audit({ actorId: a.id, action: 'user.disabled', entity: 'User', entityId: String(row.id), metadata: { reason } });
      const count = await suspensions(String(row.id));
      if (count >= BLOCK_AT) await mailTrader(String(row.id), 'Your Perpeye account is blocked', 'Your account was suspended for the third time and is now permanently blocked.', reason);
      else await mailTrader(String(row.id), `Perpeye warning ${count} of ${BLOCK_AT}`, `Your account has been suspended. This is warning ${count}. A third suspension blocks your account permanently.`, reason);
    } },
    warn: { right: 'traders.suspend', run: async (row, body, a) => {
      const reason = needReason(body);
      await audit({ actorId: a.id, action: 'user.warned', entity: 'User', entityId: String(row.id), metadata: { reason } });
      await mailTrader(String(row.id), 'Perpeye account warning', 'You have received a warning from the Perpeye team.', reason);
    } },
    unsuspend: { right: 'traders.suspend', run: async (row, _b, a) => {
      must((await suspensions(String(row.id))) < BLOCK_AT, 'This trader is permanently blocked after three suspensions.');
      await prisma.user.update({ where: { id: String(row.id) }, data: { isActive: true } });
      await audit({ actorId: a.id, action: 'user.enabled', entity: 'User', entityId: String(row.id) });
    } },
    archive: { right: 'traders.suspend', run: async (row, body) => {
      needReason(body);
      const active = await prisma.tradingAccount.count({ where: { userId: String(row.id), status: 'ACTIVE' } });
      must(active === 0, 'This trader still has active accounts.');
      await prisma.user.update({ where: { id: String(row.id) }, data: { isActive: false, deletedAt: new Date() } });
      await signOutEverywhere(String(row.id));
    } },
    'force-logout': { right: 'traders.suspend', run: async (row) => signOutEverywhere(String(row.id)) },
    'reset-2fa': { right: 'traders.suspend', run: async (row) => void (await prisma.user.update({ where: { id: String(row.id) }, data: { mfaEnabled: false, mfaSecret: null } })) },
    flag: { right: 'traders.suspend', run: async (row, body) => {
      const flag = needReason(body);
      await prisma.adminRecord.upsert({ where: { resource_ref: { resource: 'trader-meta', ref: String(row.id) } }, create: { resource: 'trader-meta', ref: String(row.id), data: { flags: flag } }, update: { data: { flags: flag }, version: { increment: 1 } } });
    } },
    unflag: { right: 'traders.suspend', run: async (row) => {
      await prisma.adminRecord.upsert({ where: { resource_ref: { resource: 'trader-meta', ref: String(row.id) } }, create: { resource: 'trader-meta', ref: String(row.id), data: { flags: '' } }, update: { data: { flags: '' }, version: { increment: 1 } } });
    } },
    'reset-username': { right: 'traders.suspend', run: async (row, body) => { needReason(body); await customerOf(String(row.id)); await resetUsername(String(row.id)); } },
    'reset-avatar': { right: 'traders.suspend', run: async (row, body) => { needReason(body); await prisma.user.update({ where: { id: String(row.id) }, data: { avatar: 'avatar-01' } }); } },
  },
};

// ------------------------------ Trader devices (refresh tokens) ----------------------------

export const traderSessions: ResourceDef = {
  page: 'traders',
  readOnly: true,
  load: async () => {
    const rows = await prisma.refreshToken.findMany({ where: { user: { role: 'USER' } }, orderBy: { createdAt: 'desc' }, take: CAP });
    return rows.map((t) => ({
      id: t.id,
      traderId: t.userId,
      device: deviceLabel(t.userAgent),
      ip: t.ip ?? '',
      startedAt: iso(t.createdAt),
      lastSeenAt: iso(t.lastUsedAt),
      status: t.revokedAt || t.expiresAt < new Date() ? 'signed out' : 'active',
    }));
  },
  actions: {
    revoke: { right: 'traders.suspend', run: async (row) => {
      must(row.status === 'active', 'This device is already signed out.');
      await prisma.refreshToken.update({ where: { id: String(row.id) }, data: { revokedAt: new Date() } });
    } },
  },
};

// ------------------------------ Trading accounts ----------------------------

const ACCOUNT_STATUS: Record<AccountStatus, string> = { ACTIVE: 'active', PASSED: 'passed', BREACHED: 'failed', DISABLED: 'locked', PASS_CANDIDATE: 'active', CLOSURE_PENDING: 'closing' };

async function accountRows(): Promise<Row[]> {
  const rows = await prisma.tradingAccount.findMany({ orderBy: { createdAt: 'desc' }, take: CAP, include: { user: { select: { id: true, displayName: true, username: true, email: true } }, plan: { select: { name: true, ruleVersion: true } } } });
  return rows.map((a) => ({
    id: a.id,
    traderId: a.userId,
    traderName: userName(a.user),
    plan: compact(toD(a.startingBalance).toNumber()),
    stage: STAGE_LABEL[a.stage],
    startBalance: toD(a.startingBalance).toNumber(),
    balance: toD(a.balance).toNumber(),
    equity: toD(a.balance).toNumber(),
    pnl: round2(toD(a.balance).minus(toD(a.startingBalance)).toNumber()),
    dailyLossUsed: 0,
    drawdownUsed: 0,
    highWater: toD(a.highWaterMark).toNumber(),
    targetProgress: 0,
    tradingDays: 0,
    rulesSnapshot: `${a.plan.name} v${a.plan.ruleVersion}`,
    model: a.plan.name,
    status: ACCOUNT_STATUS[a.status],
    createdAt: iso(a.createdAt),
    version: a.version,
  }));
}

// "$used of $limit (rule %)", with the real amounts from the risk engine
const used = (loss: string, limit: string, ratePct: string) => `$${Number(loss).toFixed(2)} of $${Number(limit).toFixed(2)} (${Number(ratePct)}%)`;

// Live equity, loss usage and target progress come from the risk engine (page rows only)
async function decorateAccounts(rows: Row[]): Promise<Row[]> {
  return Promise.all(rows.map(async (r) => {
    try {
      const s = await getRiskStatus(String(r.id));
      return { ...r, equity: toD(s.equity).toNumber(), pnl: round2(toD(s.equity).minus(toD(s.startingBalance)).toNumber()), dailyLossUsed: Number(s.usage.dailyUsedPct), drawdownUsed: Number(s.usage.staticUsedPct), targetProgress: Number(s.profitTarget.progressPct), dailyLossText: used(s.dailyLoss.lossToday, s.dailyLoss.allowance, s.dailyLoss.ratePct), drawdownText: used(s.staticDrawdown.loss, s.staticDrawdown.limit, s.staticDrawdown.ratePct), tradingDays: s.profitTarget.tradingDays };
    } catch {
      return r;
    }
  }));
}

export const accounts: ResourceDef = {
  page: 'accounts',
  readOnly: true,
  load: accountRows,
  decorate: decorateAccounts,
  get: async (id) => (await decorateAccounts((await accountRows()).filter((r) => r.id === id)))[0] ?? null,
  actions: {
    // Manual lock: closes positions and disables the account (same function the old /accounts/:id/lock route used)
    lock: { right: 'account.override', run: async (row, body, a) => { const reason = needReason(body); await lockAccount(String(row.id), 'DISABLED', 'MANUAL_LOCK', reason, { reason }, a.id); } },
    // Manual fail: closes positions and marks the account breached
    fail: { right: 'account.override', run: async (row, body, a) => { const reason = needReason(body); await lockAccount(String(row.id), 'BREACHED', 'MANUAL_LOCK', reason, { reason }, a.id); } },
    // A manual lock closes the positions already, so "force close" uses the same safe path
    'force-close': { right: 'account.override', run: async (row, body, a) => { const reason = needReason(body); await lockAccount(String(row.id), 'DISABLED', 'MANUAL_LOCK', `Force close: ${reason}`, { reason }, a.id); } },
    unlock: { right: 'account.override', run: async (row, body) => {
      needReason(body);
      must(row.status === 'locked', 'Only locked accounts can be unlocked.');
      await prisma.tradingAccount.update({ where: { id: String(row.id) }, data: { status: 'ACTIVE', statusReason: null, version: { increment: 1 } } });
      tradingEvents.accountChanged(String(row.id), 'risk');
    } },
    // Moves a challenge account to the funded stage (same result as reaching the profit target, see risk/admin-pass.ts)
    pass: { right: 'account.override', run: async (row, body, a) => {
      const reason = needReason(body);
      must(row.stage === STAGE_LABEL.CHALLENGE, 'Only a challenge account can be moved to the funded stage.');
      await adminPassChallenge(String(row.id), a.id, reason);
    } },
    // Resetting would rewrite balance history. The ledger is append-only, so issue a new account instead.
    reset: { right: 'account.override', run: async () => must(false, 'Resetting an account is not supported: the ledger is append-only. Issue a new account instead.') },
  },
};

// ------------------------------ Orders, fills, fees ----------------------------

const named = { account: { select: { plan: { select: { name: true } }, user: { select: { displayName: true, username: true, email: true } } } }, market: { select: { symbol: true } } } as const;

export const activity: ResourceDef = {
  page: 'activity',
  readOnly: true,
  load: async () => {
    const rows = await prisma.order.findMany({ orderBy: { createdAt: 'desc' }, take: CAP, include: { ...named, fills: { select: { realizedPnl: true, fee: true } } } });
    return rows.map((o) => ({
      id: o.id,
      accountId: o.accountId, model: o.account.plan.name,
      traderName: userName(o.account.user),
      market: o.market.symbol,
      side: o.side.toLowerCase(),
      size: toD(o.size).toString(),
      entry: toD(o.avgFillPrice ?? o.limitPrice ?? 0).toNumber(),
      pnl: round2(o.fills.reduce((s, f) => s + toD(f.realizedPnl).toNumber() - toD(f.fee).toNumber(), 0)),
      status: o.status === 'NEW' || o.status === 'PARTIALLY_FILLED' ? 'open' : o.status.toLowerCase(),
      slippage: 0,
      flag: '',
      openedAt: iso(o.createdAt),
      version: 1,
    }));
  },
};

export const fills: ResourceDef = {
  page: 'activity',
  readOnly: true,
  load: async () => {
    const rows = await prisma.fill.findMany({ orderBy: { createdAt: 'desc' }, take: CAP, include: named });
    return rows.map((f) => ({
      id: f.id, orderId: f.orderId, accountId: f.accountId, model: f.account.plan.name, market: f.market.symbol, side: f.side.toLowerCase(),
      price: toD(f.price).toNumber(), size: toD(f.size).toNumber(), fee: toD(f.fee).toNumber(), slippage: 0,
      // Best bid / ask of the book that was used for the fill (proof for disputes)
      bid: bookEdge(f.bookLevels, 0), ask: bookEdge(f.bookLevels, 1), mark: toD(f.price).toNumber(), filledAt: iso(f.createdAt),
    }));
  },
};
const bookEdge = (levels: unknown, i: number): number => {
  const first = Array.isArray(levels) ? (levels as unknown[][])[0] : null;
  return Number(Array.isArray(first) ? first[i] ?? 0 : 0);
};

export const fees: ResourceDef = {
  page: 'activity',
  readOnly: true,
  load: async () => {
    const rows = await prisma.ledgerEntry.findMany({ where: { type: { in: ['FEE', 'FUNDING'] } }, orderBy: { createdAt: 'desc' }, take: CAP });
    return rows.map((e) => ({ id: e.id, accountId: e.accountId, kind: e.type.toLowerCase(), market: e.description ?? '', amount: toD(e.amount).toNumber(), at: iso(e.createdAt) }));
  },
};

// ------------------------------ Risk events ----------------------------

const BREACHES = new Set(['DAILY_LOSS_BREACH', 'MAX_DRAWDOWN_BREACH', 'FUNDING_BREACH', 'LIQUIDATION', 'MANUAL_LOCK', 'FORCED_CLOSE']);
const OK_TYPES = new Set(['PROFIT_TARGET_REACHED', 'PASS_CANDIDATE']);
const RULE_LABEL: Record<string, string> = { DAILY_LOSS_BREACH: 'Daily loss', MAX_DRAWDOWN_BREACH: 'Max drawdown', PROFIT_TARGET_REACHED: 'Profit target', LIQUIDATION: 'Liquidation', STALE_PRICE_BLOCK: 'Stale price', MANUAL_LOCK: 'Manual lock', FORCED_CLOSE: 'Forced close', FUNDING_BREACH: 'Funding breach', PASS_CANDIDATE: 'Pass candidate' };
const detail = (d: unknown, ...keys: string[]) => {
  const o = (d && typeof d === 'object' ? d : {}) as Record<string, unknown>;
  for (const k of keys) if (o[k] !== undefined && o[k] !== null) return String(o[k]);
  return '';
};

async function riskRows(): Promise<Row[]> {
  const [events, state] = await Promise.all([
    prisma.riskEvent.findMany({ orderBy: { createdAt: 'desc' }, take: CAP, include: { account: { select: { user: { select: { displayName: true, username: true, email: true } } } } } }),
    store.list('risk-state'),
  ]);
  const override = new Map(state.map((s) => [String(s.id), String(s.status)]));
  return events.map((e) => ({
    id: e.id,
    traderName: userName(e.account.user),
    accountId: e.accountId,
    rule: RULE_LABEL[e.type] ?? e.type,
    level: BREACHES.has(e.type) ? 'high' : OK_TYPES.has(e.type) ? 'low' : 'medium',
    threshold: detail(e.details, 'floor', 'limit', 'threshold'),
    valueAtBreach: detail(e.details, 'equity', 'value'),
    equitySnapshot: Number(detail(e.details, 'equity') || 0),
    action: detail(e.details, 'reason', 'action') || (BREACHES.has(e.type) ? 'Account locked' : 'None'),
    source: detail(e.details, 'actorId') ? 'staff' : 'engine',
    status: override.get(e.id) ?? (BREACHES.has(e.type) ? 'breached' : OK_TYPES.has(e.type) ? 'healthy' : 'review'),
    detectedAt: iso(e.createdAt),
    version: 1,
  }));
}

const setRiskState = async (id: string, status: string) => {
  await prisma.adminRecord.upsert({ where: { resource_ref: { resource: 'risk-state', ref: id } }, create: { resource: 'risk-state', ref: id, status }, update: { status, version: { increment: 1 } } });
};

export const risk: ResourceDef = {
  page: 'risk',
  readOnly: true,
  load: riskRows,
  get: async (id) => (await riskRows()).find((r) => r.id === id) ?? null,
  actions: {
    resolve: { right: 'risk.review', run: async (row, body) => { needReason(body); await setRiskState(String(row.id), 'resolved'); } },
    escalate: { right: 'risk.review', run: async (row) => setRiskState(String(row.id), 'escalated') },
    // An override reopens a breached account, so a second person must approve it (Approvals page)
    override: { right: 'account.override', run: async (row, body, a) => {
      const reason = needReason(body);
      must(row.status === 'breached', 'Only a breach can be overridden.');
      await store.create('approvals', 'APR', { kind: 'override', target: row.id, summary: `Unlock ${row.accountId} after breach: ${reason}`, amount: 0, requestedBy: a.email, decidedBy: '', status: 'pending', accountId: row.accountId });
      await setRiskState(String(row.id), 'escalated');
    } },
  },
};

// Used by the Overview and Reports pages
export async function payoutDualLimit(): Promise<number> {
  const stored = await prisma.adminRecord.findUnique({ where: { resource_ref: { resource: 'settings', ref: 'sections' } } });
  const payouts = ((stored?.data as Record<string, Record<string, unknown>> | undefined)?.payouts ?? {}) as Record<string, unknown>;
  return Number(payouts.dualApprovalAbove ?? 500);
}