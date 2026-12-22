import { createHash } from 'crypto';
import type { Prisma } from '@prisma/client';
import { prisma, txLimits } from '../../../config/prisma';
import { EXPLORER_TX_URL } from '../../../config/constants';
import { ApiError } from '../../../utils/api-error';
import { toD } from '../../../utils/decimal';
import { audit } from '../../audit/audit.service';
import { reverseCommissionForPurchase } from '../../affiliates/affiliates.service';
import { syncPurchaseWithPlisio } from '../../payments/payments.service';
import { updatePlanVersioned } from '../../plans/plan-versioning';
import { approvePayout, confirmPayout, markPayoutSent, rejectPayout } from '../../payouts/payouts.service';
import { getSetting } from '../../settings/settings.service';
import { loadSections } from './console.settings';
import { iso, logAction, must, needReason, round2, store, type Actor, type ResourceDef, type Row } from './console.core';
import { payoutDualLimit, userName } from './console.trading';

// =====================================================================
// Finance resources: payments, payouts (with dual control), plans, approvals, public payouts, ledger reconciliation,
// leaderboard, audit logs. Money moves only through the SAME services the old admin routes used (payouts.service ...).
// =====================================================================

const CAP = 2000;
export type Check = { label: string; ok: boolean; detail: string };

// ------------------------------ Payments (purchases) ----------------------------

const PURCHASE_STATUS: Record<string, string> = { PENDING: 'pending', PAID: 'paid', EXPIRED: 'expired', FAILED: 'failed', NEEDS_REVIEW: 'needs review' };

async function paymentRows(): Promise<Row[]> {
  const [rows, state, hooks] = await Promise.all([
    prisma.purchase.findMany({
      orderBy: { createdAt: 'desc' }, take: CAP,
      include: { user: { select: { displayName: true, username: true, email: true } }, plan: { select: { name: true, accountSize: true } }, tradingAccount: { select: { id: true } }, commission: { select: { affiliate: { select: { referralCode: true } } } } },
    }),
    store.list('payment-state'),
    store.list('webhooks'),
  ]);
  const override = new Map(state.map((s) => [String(s.id), String(s.status)]));
  const failedRefs = new Set(hooks.filter((h) => h.status === 'failed').map((h) => String(h.reference)));
  return rows.map((p) => {
    const size = toD(p.accountSize ?? p.plan.accountSize).toNumber();
    const amount = toD(p.amount).toNumber();
    return {
      id: p.id,
      traderName: userName(p.user),
      plan: size >= 1000 ? `$${round2(size / 1000)}K` : `$${size}`,
      amount,
      method: 'Crypto (Plisio)',
      invoiceId: p.plisioTxnId ?? '',
      txnId: p.plisioTxnId ?? '',
      coin: p.currency,
      expected: amount,
      received: p.status === 'PAID' ? amount : 0,
      confirmations: 0,
      webhook: failedRefs.has(p.plisioTxnId ?? '-') ? 'failed' : p.status === 'PAID' ? 'processed' : 'none',
      coupon: '',
      affiliate: p.commission?.affiliate.referralCode ?? '',
      account: p.tradingAccount?.id ?? '',
      status: override.get(p.id) ?? PURCHASE_STATUS[p.status] ?? p.status.toLowerCase(),
      createdAt: iso(p.createdAt),
      version: 1,
    };
  });
}
const setPaymentState = (id: string, status: string) => prisma.adminRecord.upsert({ where: { resource_ref: { resource: 'payment-state', ref: id } }, create: { resource: 'payment-state', ref: id, status }, update: { status, version: { increment: 1 } } });

export const payments: ResourceDef = {
  page: 'payments',
  readOnly: true,
  load: paymentRows,
  get: async (id) => (await paymentRows()).find((p) => p.id === id) ?? null,
  actions: {
    // Asks Plisio again (the same re-check the scheduled job runs); activates the account if the invoice is paid
    recheck: { run: async (row) => void (await syncPurchaseWithPlisio(String(row.id))) },
    'resend-activation': { run: async (row) => {
      must(row.status !== 'needs review', 'This purchase is held for review (a capital cap was reached). It is never activated automatically.');
      must(!row.account, 'This payment already activated an account. Nothing was changed.');
      await syncPurchaseWithPlisio(String(row.id));
    } },
    refund: { right: 'refund.issue', run: async (row, body, a) => {
      const reason = needReason(body);
      must(row.status === 'paid', 'Only paid invoices can be refunded.');
      await store.create('approvals', 'APR', { kind: 'refund', target: row.id, summary: `Refund ${row.id} (${row.traderName}): ${reason}`, amount: row.amount, requestedBy: a.email, decidedBy: '', status: 'pending' });
    } },
    dispute: { run: async (row, body) => { needReason(body); await setPaymentState(String(row.id), 'disputed'); } },
  },
};

// ------------------------------ Payouts ----------------------------

const wei = (s: string) => s.toLowerCase();
async function payoutRows(): Promise<Row[]> {
  const [rows, state, approvals, kyc] = await Promise.all([
    prisma.payout.findMany({ orderBy: { createdAt: 'desc' }, take: CAP, include: { user: { select: { id: true, displayName: true, username: true, email: true } }, account: { select: { id: true, status: true } } } }),
    store.list('payout-state'),
    store.list('approvals'),
    store.list('kyc'),
  ]);
  const st = new Map(state.map((s) => [String(s.id), s]));
  const waiting = new Set(approvals.filter((a) => a.kind === 'payout' && a.status === 'pending').map((a) => String(a.target)));
  const kycOk = new Set(kyc.filter((k) => k.status === 'approved').map((k) => String(k.traderId)));
  const walletUsers = new Map<string, Set<string>>();
  for (const p of rows) { const k = wei(p.walletAddress); (walletUsers.get(k) ?? walletUsers.set(k, new Set()).get(k)!).add(p.userId); }
  const open = await prisma.position.groupBy({ by: ['accountId'], where: { status: 'OPEN' }, _count: true });
  const openBy = new Map(open.map((o) => [o.accountId, o._count]));
  return rows.map((p) => {
    const s = st.get(p.id);
    const status = p.status === 'REQUESTED' ? (waiting.has(p.id) ? 'awaiting approval' : 'pending') : p.status === 'APPROVED' ? 'approved' : p.status === 'SENT' || p.status === 'CONFIRMED' ? 'paid' : 'rejected';
    return {
      id: p.id,
      traderId: p.userId,
      traderName: userName(p.user),
      accountId: p.accountId,
      profit: toD(p.grossAmount ?? p.amount).toNumber(),
      split: p.splitPct ? toD(p.splitPct).toNumber() : 0,
      amount: toD(p.traderShare ?? p.amount).toNumber(),
      network: p.network,
      wallet: p.walletAddress,
      kyc: kycOk.has(p.userId) ? 'verified' : 'none',
      txHash: p.txHash ?? '',
      explorerUrl: p.explorerUrl ?? '',
      confirmations: p.confirmations ?? 0,
      firstApprover: String(s?.firstApprover ?? ''),
      secondApprover: String(s?.secondApprover ?? ''),
      reason: p.rejectReason ?? (p.status === 'FAILED' ? 'Failed' : ''),
      public: p.status === 'CONFIRMED',
      openPositions: openBy.get(p.accountId) ?? 0,
      duplicateWallet: (walletUsers.get(wei(p.walletAddress))?.size ?? 0) > 1,
      status,
      requestedAt: iso(p.createdAt),
      version: 1,
    };
  });
}

// The eligibility list shown on the payout drawer. Approving a payout needs every check to pass.
export async function payoutChecks(p: Row): Promise<Check[]> {
  const sections = await loadSections();
  const min = Number(sections.payouts.minPayout);
  const account = await prisma.tradingAccount.findUnique({ where: { id: String(p.accountId) }, select: { status: true } });
  const breach = await prisma.riskEvent.count({ where: { accountId: String(p.accountId), type: { in: ['DAILY_LOSS_BREACH', 'MAX_DRAWDOWN_BREACH'] }, createdAt: { gte: new Date(Date.now() - 72 * 3_600_000) } } });
  const split = Math.abs((Number(p.profit) * Number(p.split)) / 100 - Number(p.amount)) < 0.01;
  const kycNeeded = String(sections.compliance.kycRequired) === 'yes';
  return [
    { label: 'No open positions on the account', ok: Number(p.openPositions ?? 0) === 0, detail: `${p.openPositions ?? 0} open` },
    { label: 'No recent risk breach', ok: breach === 0, detail: breach ? 'A breach was recorded in the last 72 hours' : 'Clean' },
    { label: 'Profit split maths is correct', ok: split, detail: `${p.profit} × ${p.split}% = ${p.amount}` },
    { label: 'KYC verified', ok: !kycNeeded || p.kyc === 'verified', detail: kycNeeded ? String(p.kyc) : 'KYC is not required (Platform settings)' },
    { label: "Wallet is on the trader's payout request", ok: !!String(p.wallet), detail: String(p.wallet || 'No wallet') },
    { label: 'Wallet is not used by another trader', ok: !p.duplicateWallet, detail: p.duplicateWallet ? 'Same wallet found on another trader' : 'Unique' },
    { label: 'Minimum payout reached', ok: Number(p.amount) >= min, detail: `${p.amount} of ${min} minimum` },
    { label: 'Account is not locked', ok: account?.status !== 'DISABLED' && account?.status !== 'BREACHED', detail: String(account?.status ?? 'unknown').toLowerCase() },
  ];
}

const setPayoutState = (id: string, patch: Row) => prisma.adminRecord.upsert({ where: { resource_ref: { resource: 'payout-state', ref: id } }, create: { resource: 'payout-state', ref: id, data: patch as Prisma.InputJsonObject }, update: { data: patch as Prisma.InputJsonObject, version: { increment: 1 } } });

export const payouts: ResourceDef = {
  page: 'payouts',
  readOnly: true,
  load: payoutRows,
  get: async (id) => (await payoutRows()).find((p) => p.id === id) ?? null,
  actions: {
    approve: { right: 'payout.approve', run: async (p, _b, a) => {
      must(p.status === 'pending', 'Only pending payouts can be approved.');
      must(!(await getSetting('killSwitches')).pausePayouts, 'Payouts are paused by a kill switch.');
      const bad = (await payoutChecks(p)).filter((c) => !c.ok);
      must(bad.length === 0, `Checks failed: ${bad.map((c) => c.label).join('; ')}`);
      await setPayoutState(String(p.id), { firstApprover: a.email });
      // Large payouts need a second, different person (dual control)
      if (Number(p.amount) > (await payoutDualLimit())) {
        await store.create('approvals', 'APR', { kind: 'payout', target: p.id, summary: `Payout ${p.id} for ${p.traderName}`, amount: p.amount, requestedBy: a.email, decidedBy: '', status: 'pending' });
        return;
      }
      await approvePayout(String(p.id), a.id);
    } },
    reject: { right: 'payout.approve', run: async (p, body, a) => {
      must(['pending', 'awaiting approval', 'approved'].includes(String(p.status)), 'This payout can no longer be rejected.');
      await rejectPayout(String(p.id), a.id, needReason(body));
    } },
    // Marks the payout as sent with its transaction hash (the chain check runs on "confirm")
    paid: { right: 'payout.approve', run: async (p, body, a) => {
      must(p.status === 'approved', 'Only approved payouts can be marked paid.');
      must(!(await getSetting('killSwitches')).pausePayouts, 'Payouts are paused by a kill switch.');
      const hash = String(body.txHash ?? '').trim();
      must(hash.length >= 10, 'Enter the full transaction hash.', 400);
      await markPayoutSent(String(p.id), a.id, hash);
    } },
    // Verifies the transfer on-chain and completes the payout
    confirm: { right: 'payout.approve', run: async (p, _b, a) => { await confirmPayout(String(p.id), a.id); } },
  },
};

// ------------------------------ Approvals (dual control) ----------------------------

async function decide(row: Row, a: Actor, decision: 'approved' | 'rejected', reason?: string) {
  must(row.status === 'pending', 'This request was already decided.');
  must(row.requestedBy !== a.email, 'A different admin must decide this request.', 403);
  const kind = String(row.kind);
  const target = String(row.target);
  if (decision === 'approved') {
    if (kind === 'payout') { await approvePayout(target, a.id); await setPayoutState(target, { firstApprover: String((await store.find('payout-state', target))?.firstApprover ?? row.requestedBy), secondApprover: a.email }); }
    if (kind === 'refund') { await setPaymentState(target, 'refunded'); await reverseCommissionForPurchase(prisma, target, 'Purchase refunded', a.id); }
    if (kind === 'override') {
      const ev = await prisma.riskEvent.findUnique({ where: { id: target }, select: { accountId: true } });
      if (ev) await prisma.tradingAccount.update({ where: { id: ev.accountId }, data: { status: 'ACTIVE', statusReason: null, version: { increment: 1 } } });
      await prisma.adminRecord.upsert({ where: { resource_ref: { resource: 'risk-state', ref: target } }, create: { resource: 'risk-state', ref: target, status: 'overridden' }, update: { status: 'overridden', version: { increment: 1 } } });
    }
  } else if (kind === 'payout') {
    await rejectPayout(target, a.id, reason ?? 'Rejected by the second approver');
  }
  await store.update('approvals', String(row.id), { status: decision, decidedBy: a.email });
}

export const approvals: ResourceDef = {
  page: 'approvals',
  readOnly: true,
  load: () => store.list('approvals'),
  get: (id) => store.find('approvals', id),
  actions: {
    approve: { right: 'approvals.decide', run: (row, _b, a) => decide(row, a, 'approved') },
    reject: { right: 'approvals.decide', run: (row, body, a) => decide(row, a, 'rejected', needReason(body)) },
  },
};

// ------------------------------ Challenge plans ----------------------------

// Console-only plan fields (fees, exposure, custom choices, payout terms). The trading engine does not read them yet;
// the core rules (size, price, targets, drawdown, leverage) are real columns of the Plan table.
const PLAN_META_KEYS = ['planType', 'challengeRequired', 'takerFeePct', 'makerFeePct', 'maxExposurePct', 'holdHours', 'multiplierMin', 'multiplierMax', 'paymentMin', 'paymentMax', 'profitTargetOptions', 'dailyLossOptions', 'maxLossOptions', 'profitSplitOptions', 'payoutMin', 'payoutCycle'];
const planMetaOf = (b: Row): Row => Object.fromEntries(PLAN_META_KEYS.filter((k) => b[k] !== undefined).map((k) => [k, b[k]]));
async function savePlanMeta(planId: string, b: Row) {
  const meta = planMetaOf(b);
  if (Object.keys(meta).length === 0) return;
  await prisma.adminRecord.upsert({ where: { resource_ref: { resource: 'plan-meta', ref: planId } }, create: { resource: 'plan-meta', ref: planId, data: meta as Prisma.InputJsonObject }, update: { data: meta as Prisma.InputJsonObject, version: { increment: 1 } } });
}
const planRow = (p: Awaited<ReturnType<typeof prisma.plan.findFirstOrThrow>>, split: number, meta: Row = {}): Row => ({
  id: p.id, name: p.name, capital: toD(p.accountSize).toNumber(), price: toD(p.price).toNumber(),
  multiplier: toD(p.price).gt(0) ? round2(toD(p.accountSize).div(toD(p.price)).toNumber()) : 0,
  planType: p.productKey === 'CUSTOM' ? 'custom' : 'fixed', challengeRequired: p.productKey === 'INSTANT' ? 'no' : 'yes',
  drawdownType: p.drawdownType.toLowerCase(), dailyLossMethod: p.dailyLossMethod === 'EQUITY_BASED' ? 'equity-based' : 'balance-based',
  takerFeePct: '', makerFeePct: '', maxExposurePct: p.grossExposureMultiple * 100, holdHours: '',
  multiplierMin: 0, multiplierMax: 0, paymentMin: 0, paymentMax: 0,
  profitTarget: toD(p.profitTargetPct).toNumber(), dailyLoss: toD(p.dailyLossPct).toNumber(), maxLoss: toD(p.maxDrawdownPct).toNumber(),
  profitSplit: split, minDays: p.minTradingDays, maxLeverage: p.maxLeverage,
  profitTargetOptions: '', dailyLossOptions: '', maxLossOptions: '', profitSplitOptions: '', payoutMin: '', payoutCycle: 'On demand',
  status: p.isActive ? 'active' : 'inactive', planVersion: p.ruleVersion, version: p.ruleVersion,
  ...meta,
});

// Console plan fields -> Plan columns (only the fields the console sent)
function planPatch(b: Row): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const num = (k: string, to: string, text = true) => { if (b[k] !== undefined && b[k] !== '') out[to] = text ? String(b[k]) : Number(b[k]); };
  if (b.name !== undefined) out.name = String(b.name);
  num('capital', 'accountSize'); num('price', 'price'); num('profitTarget', 'profitTargetPct'); num('dailyLoss', 'dailyLossPct'); num('maxLoss', 'maxDrawdownPct');
  num('minDays', 'minTradingDays', false); num('maxLeverage', 'maxLeverage', false);
  if (b.drawdownType === 'trailing' || b.drawdownType === 'static') out.drawdownType = b.drawdownType === 'trailing' ? 'TRAILING' : 'STATIC';
  if (b.dailyLossMethod === 'equity-based' || b.dailyLossMethod === 'balance-based') out.dailyLossMethod = b.dailyLossMethod === 'equity-based' ? 'EQUITY_BASED' : 'BALANCE_BASED';
  if (b.status !== undefined) out.isActive = b.status === 'active';
  return out;
}

export const plans: ResourceDef = {
  page: 'plans',
  noDelete: true,
  load: async () => {
    const split = Number((await getSetting('payout')).profitSplitPct);
    const metas = new Map((await store.list('plan-meta')).map((m) => [String(m.id), m]));
    return (await prisma.plan.findMany({ where: { isActive: true }, orderBy: { accountSize: 'asc' } })).map((p) => planRow(p, split, planMetaOf(metas.get(p.id) ?? {})));
  },
  get: async (id) => {
    const p = await prisma.plan.findUnique({ where: { id } });
    return p ? planRow(p, Number((await getSetting('payout')).profitSplitPct), planMetaOf((await store.find('plan-meta', id)) ?? {})) : null;
  },
  create: async (b, a) => {
    must(String(b.name ?? '').trim().length > 0 && Number(b.capital) > 0 && Number(b.price) > 0, 'Enter a name, a capital and a price.', 400);
    const p = await prisma.plan.create({ data: { name: String(b.name), accountSize: String(b.capital), price: String(b.price), profitTargetPct: String(b.profitTarget ?? 8), dailyLossPct: String(b.dailyLoss ?? 4), maxDrawdownPct: String(b.maxLoss ?? 7), maxLeverage: Number(b.maxLeverage ?? 20), minTradingDays: Number(b.minDays ?? 0), ...(planPatch(b) as object) } });
    await savePlanMeta(p.id, b);
    await audit({ actorId: a.id, action: 'plan.created', entity: 'Plan', entityId: p.id });
    return planRow(p, Number((await getSetting('payout')).profitSplitPct), planMetaOf(b));
  },
  patch: async (id, b, a) => {
    // A rule change on a plan that accounts or purchases already use creates a NEW rule version (existing accounts keep their rules)
    const r = await updatePlanVersioned(id, planPatch(b));
    // A new rule version is a new Plan row: the console-only fields follow it
    await savePlanMeta(r.plan.id, { ...planMetaOf((await store.find('plan-meta', id)) ?? {}), ...b });
    await audit({ actorId: a.id, action: r.versioned ? 'plan.versioned' : 'plan.updated', entity: 'Plan', entityId: r.plan.id });
    return planRow(r.plan, Number((await getSetting('payout')).profitSplitPct), planMetaOf((await store.find('plan-meta', r.plan.id)) ?? {}));
  },
};

// ------------------------------ Public payouts ----------------------------

export const publicPayouts: ResourceDef = {
  page: 'public-payouts',
  readOnly: true,
  load: async () => {
    const [rows, hidden] = await Promise.all([prisma.payout.findMany({ where: { status: 'CONFIRMED' }, orderBy: { reviewedAt: 'desc' }, take: CAP }), store.list('public-payout-state')]);
    const off = new Set(hidden.filter((h) => h.status === 'hidden').map((h) => String(h.id)));
    return rows.map((p) => ({ id: p.id, payoutId: p.id, trader: `Trader #${createHash('sha256').update(p.userId).digest('hex').slice(0, 4).toUpperCase()}`, asset: p.asset, amount: toD(p.traderShare ?? p.amount).toNumber(), network: p.network, explorerUrl: p.explorerUrl ?? (p.txHash ? EXPLORER_TX_URL[p.network as keyof typeof EXPLORER_TX_URL] ?? '' : ''), confirmedAt: iso(p.verifiedAt ?? p.updatedAt), status: off.has(p.id) ? 'hidden' : 'visible' }));
  },
  actions: {
    hide: { run: async (row) => void (await prisma.adminRecord.upsert({ where: { resource_ref: { resource: 'public-payout-state', ref: String(row.id) } }, create: { resource: 'public-payout-state', ref: String(row.id), status: 'hidden' }, update: { status: 'hidden', version: { increment: 1 } } })) },
    show: { run: async (row) => void (await prisma.adminRecord.upsert({ where: { resource_ref: { resource: 'public-payout-state', ref: String(row.id) } }, create: { resource: 'public-payout-state', ref: String(row.id), status: 'visible' }, update: { status: 'visible', version: { increment: 1 } } })) },
  },
};

// ------------------------------ Ledger reconciliation ----------------------------

// Compares every account balance with the sum of its ledger entries (the same check the nightly job runs) and keeps the result for the console.
export async function runLedgerReconciliation(actor: Actor) {
  const startedAt = Date.now();
  const { accounts, sums } = await prisma.$transaction(
    async (tx) => ({ sums: await tx.ledgerEntry.groupBy({ by: ['accountId'], _sum: { amount: true } }), accounts: await tx.tradingAccount.findMany({ select: { id: true, balance: true } }) }),
    txLimits({ isolationLevel: 'RepeatableRead', timeout: 60_000 }),
  );
  const byAccount = new Map(sums.map((s) => [s.accountId, toD(s._sum.amount ?? 0)]));
  const runId = `RUN-${(await prisma.adminRecord.count({ where: { resource: 'ledger-runs' } })) + 1}`;
  let mismatches = 0;
  for (const acc of accounts) {
    const ledger = byAccount.get(acc.id) ?? toD(0);
    if (toD(acc.balance).eq(ledger)) continue;
    mismatches++;
    await store.create('ledger', 'LM', { runId, accountId: acc.id, ledgerBalance: ledger.toNumber(), accountBalance: toD(acc.balance).toNumber(), diff: round2(toD(acc.balance).minus(ledger).toNumber()), note: 'Account balance differs from the sum of its ledger entries', detectedAt: new Date().toISOString(), status: 'mismatch' });
  }
  await prisma.adminRecord.create({ data: { resource: 'ledger-runs', ref: runId, status: mismatches ? 'mismatch' : 'balanced', data: { ranAt: new Date().toISOString(), accountsChecked: accounts.length, mismatches, durationMs: Date.now() - startedAt } } });
  await logAction(actor, 'Ran ledger reconciliation', runId);
}

export const ledger: ResourceDef = {
  page: 'ledger',
  readOnly: true,
  load: () => store.list('ledger'),
  get: (id) => store.find('ledger', id),
  actions: { resolve: { run: async (row, body) => { needReason(body); await store.update('ledger', String(row.id), { status: 'resolved' }); } } },
};
export const ledgerRuns: ResourceDef = { page: 'ledger', readOnly: true, load: () => store.list('ledger-runs') };

// ------------------------------ Leaderboard ----------------------------

async function leaderboardRows(): Promise<Row[]> {
  const cfg = (await loadSections()).leaderboard;
  const days = 15;
  const from = cfg.periodMode === 'custom' ? new Date(`${cfg.periodStart}T00:00:00Z`) : new Date(Date.now() - days * 86_400_000);
  const to = cfg.periodMode === 'custom' ? new Date(`${cfg.periodEnd}T23:59:59Z`) : new Date();
  const agg = await prisma.$queryRaw<{ userId: string; net: string; wins: bigint; losses: bigint; volume: string; trades: bigint }[]>`
    SELECT a."userId" AS "userId", SUM(f."realizedPnl" - f.fee)::text AS net,
           COUNT(*) FILTER (WHERE f."realizedPnl" > 0) AS wins, COUNT(*) FILTER (WHERE f."realizedPnl" < 0) AS losses,
           SUM(f.price * f.size)::text AS volume, COUNT(*) FILTER (WHERE f."realizedPnl" <> 0) AS trades
    FROM "Fill" f JOIN "TradingAccount" a ON a.id = f."accountId"
    WHERE f."createdAt" >= ${from} AND f."createdAt" <= ${to} GROUP BY a."userId"`;
  const [users, meta] = await Promise.all([prisma.user.findMany({ where: { id: { in: agg.map((r) => r.userId) } }, select: { id: true, username: true, displayName: true, email: true, leaderboardPublic: true } }), store.list('trader-meta')]);
  const byId = new Map(users.map((u) => [u.id, u]));
  const flagged = new Set(meta.filter((m) => m.flags).map((m) => String(m.id)));
  const rows: Row[] = agg.map((r) => {
    const u = byId.get(r.userId)!;
    const closes = Number(r.wins) + Number(r.losses);
    const hidden = !u.leaderboardPublic;
    const trades = Number(r.trades);
    const why = hidden ? 'Hidden by staff' : trades < Number(cfg.minTrades) ? `Fewer than ${cfg.minTrades} closed trades` : cfg.excludeFlagged === 'yes' && flagged.has(r.userId) ? 'Flagged by staff' : '';
    return { id: r.userId, traderName: userName(u), username: u.username ?? '', pnl: round2(toD(r.net).toNumber()), winRate: closes ? round2((Number(r.wins) / closes) * 100) : 0, volume: round2(toD(r.volume ?? 0).toNumber()), trades, status: hidden ? 'hidden' : 'visible', eligible: why === '', why, rank: '' as number | '', version: 1 };
  });
  const score = (r: Row) => (cfg.rankBy === 'Win rate' ? Number(r.winRate) : Number(r.pnl));
  rows.filter((r) => r.eligible).sort((a, b) => score(b) - score(a) || Number(b.winRate) - Number(a.winRate) || Number(a.trades) - Number(b.trades)).forEach((r, i) => { r.rank = i + 1; });
  return rows.sort((a, b) => (a.rank === '' ? 1 : 0) - (b.rank === '' ? 1 : 0) || Number(a.rank || 0) - Number(b.rank || 0));
}

export const leaderboard: ResourceDef = {
  page: 'leaderboard',
  readOnly: true,
  load: leaderboardRows,
  actions: {
    hide: { right: 'traders.suspend', run: async (row, body) => { needReason(body); must(row.status === 'visible', 'This trader is already hidden.'); await prisma.user.update({ where: { id: String(row.id) }, data: { leaderboardPublic: false } }); } },
    show: { right: 'traders.suspend', run: async (row) => { must(row.status === 'hidden', 'This trader is already visible.'); await prisma.user.update({ where: { id: String(row.id) }, data: { leaderboardPublic: true } }); } },
    'reset-username': { right: 'traders.suspend', run: async (row, body) => {
      needReason(body);
      for (let i = 0; i < 10; i++) {
        const name = `trader_${Math.floor(1000 + Math.random() * 9000)}`;
        if (!(await prisma.user.findUnique({ where: { username: name } }))) return void (await prisma.user.update({ where: { id: String(row.id) }, data: { username: name } }));
      }
      throw new ApiError(409, 'CONFLICT', 'Could not pick a free username. Try again.');
    } },
  },
};

// ------------------------------ Audit logs (hash chain with seals) ----------------------------

const chainHash = (prev: string, e: { id: string; actor: string; action: string; target: string; createdAt: string }) =>
  createHash('sha256').update(`${prev}|${e.id}|${e.actor}|${e.action}|${e.target}|${e.createdAt}`).digest('hex');

async function auditEntries() {
  const rows = await prisma.auditLog.findMany({ orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], include: { actor: { select: { email: true } } } });
  let prev = 'GENESIS';
  return rows.map((l) => {
    const m = (l.metadata && typeof l.metadata === 'object' && !Array.isArray(l.metadata) ? l.metadata : {}) as Record<string, unknown>;
    const entry = { id: l.id, actor: l.actor?.email ?? 'system', action: l.action, target: l.entityId ?? l.entity ?? '', createdAt: l.createdAt.toISOString() };
    const hash = chainHash(prev, entry);
    const row: Row = { ...entry, result: String(m.result ?? 'success'), reason: String(m.reason ?? ''), ip: l.ip ?? '', requestId: String(m.requestId ?? ''), before: m.before ?? null, after: m.after ?? (l.metadata ?? null), prevHash: prev, hash };
    prev = hash;
    return row;
  });
}

export const auditLogs: ResourceDef = {
  page: 'audit-logs',
  readOnly: true,
  load: async () => (await auditEntries()).reverse().slice(0, CAP),
  get: async (id) => (await auditEntries()).find((e) => e.id === id) ?? null,
};

// Tamper check. The chain is recomputed from the first entry and compared with the "seal" saved by the previous check:
// an entry changed or removed before that seal breaks the chain. Then a new seal is saved for everything up to now.
export async function verifyAuditChain(): Promise<{ ok: boolean; checked: number; brokenAt?: string }> {
  const entries = await auditEntries();
  const seal = await store.find('audit-seals', 'latest');
  if (seal) {
    const idx = entries.findIndex((e) => e.id === seal.lastId);
    if (idx === -1 || entries[idx].hash !== seal.hash || idx + 1 !== Number(seal.count)) return { ok: false, checked: Math.max(0, idx), brokenAt: String(seal.lastId) };
  }
  const last = entries[entries.length - 1];
  if (last) {
    const data = { lastId: String(last.id), hash: String(last.hash), count: entries.length, sealedAt: new Date().toISOString() } as Prisma.InputJsonObject;
    if (seal) await store.update('audit-seals', 'latest', data);
    else await prisma.adminRecord.create({ data: { resource: 'audit-seals', ref: 'latest', data } });
  }
  return { ok: true, checked: entries.length };
}