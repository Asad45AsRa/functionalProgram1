import { Prisma } from '@prisma/client';
import { freeCheckout } from '../../config/env';
import { prisma } from '../../config/prisma';
import { logger } from '../../config/logger';
import { ApiError } from '../../utils/api-error';
import { DEMO_KEY } from '../trading/demo.service';
import { toD } from '../../utils/decimal';
import { accountLabel, emailTemplates, sendEmail } from '../../services/email.service';
import { audit } from '../audit/audit.service';
import { createCommissionForPurchase } from '../affiliates/affiliates.service';
import { resolveDiscount } from './discounts';
import { postLedgerEntry } from '../ledger/ledger.service';
import { createInvoice, fetchInvoiceStatus } from './plisio.client';
import { buildRuleSnapshot } from '../risk/account-rules';
import { getSetting } from '../settings/settings.service';
import {
  MAX_ACTIVE_CAPITAL,
  PRODUCTS,
  assertAccountSize,
  provisioningFrom,
  quote,
  type ProductKey,
  type ProductRules,
  type ProductSnapshot,
} from './checkout-products';
import type { Plan, Prisma as P } from '@prisma/client';
import type { Tx } from '../../config/prisma';

// The plan row of one product VERSION (account FK + rule version, CHK-06). Created on first use from the accepted snapshot and
// never edited: a product change gets a new version and so a new row, existing accounts keep the row they were bought with.
export async function productPlan(snap: ProductSnapshot) {
  const where = { productKey_productVersion: { productKey: snap.product, productVersion: snap.version } };
  const existing = await prisma.plan.findUnique({ where });
  if (existing) return existing;
  return prisma.plan.upsert({
    where,
    update: {},
    create: {
      productKey: snap.product,
      productVersion: snap.version,
      name: snap.name,
      // Variable: the purchase carries the bought size and the paid amount
      accountSize: 0,
      price: 0,
      profitTargetPct: PRODUCTS[snap.product].profitTargetPct,
      dailyLossPct: PRODUCTS[snap.product].dailyLossPct,
      maxDrawdownPct: PRODUCTS[snap.product].maxDrawdownPct,
      maxLeverage: snap.maxLeverage,
      grossExposureMultiple: snap.grossExposureMultiple,
      ruleVersion: snap.version,
    },
  });
}

/**
 * Capital a trader holds right now: every live account, challenge or funded (ACTIVE or PASS_CANDIDATE), demo excluded.
 * A breached / disabled / closing account no longer counts, so its size can be bought again. A PASSED challenge is
 * replaced by its funded account, which is counted instead.
 */
export async function activeCapitalOf(db: Tx | typeof prisma, userId: string) {
  const live = await db.tradingAccount.aggregate({
    // productKey can be NULL (older plans): NOT { productKey: DEMO } alone would drop those rows in SQL
    where: { userId, status: { in: ['ACTIVE', 'PASS_CANDIDATE'] }, plan: { OR: [{ productKey: null }, { productKey: { not: DEMO_KEY } }] } },
    _sum: { startingBalance: true },
  });
  return toD(live._sum.startingBalance ?? 0);
}

function fundedCapError(current: string, requested: number) {
  return ApiError.unprocessable('FUNDED_CAPITAL_CAP', `You can hold at most $${MAX_ACTIVE_CAPITAL.toLocaleString('en-US')} in active accounts at a time. A breached account frees its size again.`, {
    cap: MAX_ACTIVE_CAPITAL,
    current,
    requested,
  });
}

// Pay-what-you-choose checkout: product + fee (+ the Capital Your Way choices) -> purchase with the FROZEN accepted quote -> invoice.
// The price, size and rules are always computed here; nothing the browser shows is trusted.
export async function createProductCheckout(userId: string, input: { product: ProductKey; amount: number; custom?: Partial<ProductRules>; coupon?: string; referral?: string }) {
  // Admin kill switch "pause purchases"
  if ((await getSetting('killSwitches')).pausePurchases) throw ApiError.unprocessable('PURCHASES_PAUSED', 'Purchases are paused for a moment. Try again later.');
  const q = quote(input.product, input.amount, input.custom);
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
  if (!user.emailVerified) throw ApiError.forbidden('Please verify your email before buying');

  // Early, friendly check; the binding check runs again under the per-user lock at activation (CHK-05)
  {
    const current = await activeCapitalOf(prisma, userId);
    if (current.plus(q.fundingAmount).gt(MAX_ACTIVE_CAPITAL)) throw fundedCapError(current.toString(), q.fundingAmount);
  }

  const plan = await productPlan(q.snapshot);
  // Coupon limits are checked and the purchase written under one lock, so a limited coupon cannot be used twice at once
  const code = String(input.coupon ?? input.referral ?? '').trim().toUpperCase();
  const { purchase, price } = await prisma.$transaction(async (tx) => {
    if (code) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'coupon'}))`;
    const price = await resolveDiscount({ userId, product: input.product, fee: q.amount, coupon: input.coupon, referral: input.referral }, tx);
    const purchase = await tx.purchase.create({
      data: {
        userId,
        planId: plan.id,
        // Free checkout (testing): nothing is paid, so $0 is recorded and no affiliate commission is created
        amount: freeCheckout ? 0 : price.total,
        currency: 'USD',
        accountSize: q.fundingAmount,
        productSnapshot: { ...q.snapshot, ...(price.coupon ? { coupon: price.coupon } : {}), ...(price.referrerId ? { referrerId: price.referrerId } : {}) } as unknown as P.InputJsonObject,
      },
    });
    return { purchase, price };
  });

  if (freeCheckout) {
    // Same activation as a confirmed payment: size, stage, rule snapshot, ledger deposit, email, exactly once
    const outcome = await activatePurchase(purchase.id);
    await audit({ actorId: userId, action: 'payment.free_checkout', entity: 'Purchase', entityId: purchase.id, metadata: { product: input.product, version: q.version, amount: q.amount, accountSize: q.fundingAmount } });
    if (outcome?.kind === 'blocked') {
      if (outcome.reason === 'FUNDED_CAPITAL_CAP') throw fundedCapError(outcome.current ?? '0', q.fundingAmount);
      throw ApiError.unprocessable(outcome.reason, 'The account could not be created; the purchase is kept for review');
    }
    const account = await prisma.tradingAccount.findUniqueOrThrow({ where: { purchaseId: purchase.id }, include: { plan: { select: { name: true } } } });
    return { purchaseId: purchase.id, free: true as const, account, quote: q };
  }

  // 100% coupon: nothing to pay, so no invoice. Like a paid order it now waits for the administrator.
  if (price.total <= 0) {
    await receivePayment(purchase.id);
    return { purchaseId: purchase.id, free: false as const, pending: true as const, quote: q };
  }

  let invoice;
  try {
    invoice = await createInvoice({
      orderNumber: purchase.id,
      orderName: `${q.name} · $${q.fundingAmount.toLocaleString('en-US')} account`,
      amountUsd: String(price.total),
      email: user.email,
    });
  } catch (err) {
    // No invoice: release the coupon use
    await prisma.purchase.update({ where: { id: purchase.id }, data: { status: 'FAILED' } });
    throw err;
  }
  await prisma.purchase.update({ where: { id: purchase.id }, data: { plisioTxnId: invoice.txnId, plisioInvoiceUrl: invoice.invoiceUrl } });
  return { purchaseId: purchase.id, free: false as const, invoiceUrl: invoice.invoiceUrl, quote: q };
}

// Legacy fixed-plan checkout ({ planId }). Only approved fixed plans (CHK-07): active, not a product placeholder row, a real
// size and price, inside the per-account ceiling. Activation applies the same caps again.
export async function createCheckout(userId: string, planId: string) {
  // Admin kill switch "pause purchases"
  if ((await getSetting('killSwitches')).pausePurchases) throw ApiError.unprocessable('PURCHASES_PAUSED', 'Purchases are paused for a moment. Try again later.');
  const [user, plan] = await Promise.all([
    prisma.user.findUniqueOrThrow({ where: { id: userId } }),
    prisma.plan.findUnique({ where: { id: planId } }),
  ]);
  if (!plan || !plan.isActive) throw ApiError.notFound('Plan not available');
  if (plan.productKey) throw ApiError.unprocessable('PLAN_NOT_AVAILABLE', 'This plan is sold through the product checkout ({ product, amount })');
  if (!(toD(plan.accountSize).gt(0) && toD(plan.price).gt(0))) throw ApiError.unprocessable('PLAN_NOT_AVAILABLE', 'This plan has no valid size or price');
  assertAccountSize(toD(plan.accountSize).toNumber());
  if (!user.emailVerified) throw ApiError.forbidden('Please verify your email before buying');

  const purchase = await prisma.purchase.create({
    data: { userId, planId, amount: plan.price, currency: 'USD' },
  });

  const invoice = await createInvoice({
    orderNumber: purchase.id,
    orderName: `${plan.name} challenge`,
    amountUsd: plan.price.toString(),
    email: user.email,
  });

  await prisma.purchase.update({
    where: { id: purchase.id },
    data: { plisioTxnId: invoice.txnId, plisioInvoiceUrl: invoice.invoiceUrl },
  });

  return { purchaseId: purchase.id, invoiceUrl: invoice.invoiceUrl };
}

const orderLabel = (purchaseId: string) => `PE-ORD-${purchaseId.slice(-4).toUpperCase()}`;

// "Your account is ready": Instant (directly funded) accounts and challenge accounts have their own email.
// Best effort: the account already exists, so a mail problem must not fail the activation.
async function sendAccountReadyEmail(to: string, purchaseId: string, planName: string) {
  try {
    const account = await prisma.tradingAccount.findUnique({ where: { purchaseId }, select: { id: true, stage: true, startingBalance: true } });
    const detail = account ? `${accountLabel(account.id)} | $${toD(account.startingBalance).toNumber().toLocaleString('en-US')}` : planName;
    const mail = account?.stage === 'FUNDED' ? emailTemplates.instantActivated(detail) : emailTemplates.challengeActivated(planName, detail);
    await sendEmail({ to, ...mail });
  } catch (err) {
    logger.error({ err, purchaseId }, 'Account ready email failed');
  }
}

async function sendPaymentExpiredEmail(userId: string, purchaseId: string) {
  try {
    const user = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { email: true } });
    await sendEmail({ to: user.email, ...emailTemplates.paymentExpired(orderLabel(purchaseId)) });
  } catch (err) {
    logger.error({ err, purchaseId }, 'Payment expired email failed');
  }
}

// Called by the Plisio webhook AND by the stale-payment job.
// Safe to call many times: one purchase can create only one account.
export async function syncPurchaseWithPlisio(purchaseId: string) {
  const purchase = await prisma.purchase.findUnique({ where: { id: purchaseId } });
  if (!purchase || !purchase.plisioTxnId) return;
  if (purchase.status === 'PAID') return;

  const status = await fetchInvoiceStatus(purchase.plisioTxnId);
  logger.info({ purchaseId, status }, 'Plisio status checked');

  if (status === 'completed') {
    // The money is in. The trading account is NOT created here: an administrator issues it from Admin > Challenges.
    await receivePayment(purchaseId);
  } else if (status === 'expired') {
    // The status changes once, so the email is sent once even when the callback and the stale-payment job run together
    const changed = await prisma.purchase.updateMany({ where: { id: purchaseId, status: { notIn: ['PAID', 'EXPIRED'] } }, data: { status: 'EXPIRED' } });
    if (changed.count > 0) await sendPaymentExpiredEmail(purchase.userId, purchaseId);
  } else if (status === 'mismatch') {
    // Wrong amount paid: a human must decide
    await prisma.purchase.update({ where: { id: purchaseId }, data: { status: 'NEEDS_REVIEW' } });
  } else if (status === 'error' || status === 'cancelled') {
    await prisma.purchase.update({ where: { id: purchaseId }, data: { status: 'FAILED' } });
  }
}

// Test challenge (never in production, see the route): gives the user a challenge account without a payment,
// through the same activation as a paid purchase (same rule snapshot, deposit and email). One per user:
// calling again returns the existing account.
export const TEST_CHALLENGE_SIZE = 100_000;

export async function grantTestChallenge(userId: string) {
  const existing = await prisma.tradingAccount.findFirst({
    where: { userId, purchase: { amount: 0 } },
    include: { plan: { select: { name: true } } },
  });
  if (existing) return { account: existing, created: false };

  const plan = await prisma.plan.findFirst({ where: { accountSize: TEST_CHALLENGE_SIZE } });
  if (!plan) throw ApiError.notFound(`No active $${TEST_CHALLENGE_SIZE / 1000}K plan to create a test challenge from`);

  // A $0 purchase marks the account as a test challenge (and keeps purchaseId unique per account)
  const purchase = await prisma.purchase.create({ data: { userId, planId: plan.id, amount: 0, currency: 'USD' } });
  await activatePurchase(purchase.id);
  await audit({ actorId: userId, action: 'payment.test_challenge', entity: 'Purchase', entityId: purchase.id });

  const account = await prisma.tradingAccount.findUniqueOrThrow({ where: { purchaseId: purchase.id }, include: { plan: { select: { name: true } } } });
  return { account, created: true };
}

type Provision = {
  size: P.Decimal | number;
  stage: 'CHALLENGE' | 'FUNDED';
  splitPct: P.Decimal.Value;
  rulesPlan: Plan;
};

// What a purchase provisions. Product purchases: ONLY the frozen accepted snapshot (CHK-06). Classic plans: the plan row.
// Product purchases made before snapshots existed fall back to the product definition they were linked to.
function provisionOf(purchase: P.PurchaseGetPayload<{ include: { plan: true } }>, defaultSplit: P.Decimal.Value): Provision {
  const snap = purchase.productSnapshot as unknown as ProductSnapshot | null;
  if (snap && typeof snap === 'object' && snap.product) {
    const p = provisioningFrom(snap);
    const D = (v: number) => new Prisma.Decimal(v);
    return {
      size: p.size,
      stage: p.stage,
      splitPct: p.profitSplitPct,
      rulesPlan: {
        ...purchase.plan,
        ruleVersion: snap.version,
        profitTargetPct: D(p.rules.profitTargetPct),
        dailyLossPct: D(p.rules.dailyLossPct),
        maxDrawdownPct: D(p.rules.maxDrawdownPct),
        maxLeverage: p.rules.maxLeverage,
        grossExposureMultiple: p.rules.grossExposureMultiple,
      },
    };
  }
  const product = purchase.plan.productKey ? PRODUCTS[purchase.plan.productKey as ProductKey] : null;
  const custom = purchase.customRules as (ProductRules & { multiplier: number }) | null;
  return {
    size: purchase.accountSize ?? purchase.plan.accountSize,
    stage: product && !product.challenge ? 'FUNDED' : 'CHALLENGE',
    splitPct: custom?.profitSplitPct ?? product?.profitSplitPct ?? defaultSplit,
    rulesPlan: custom
      ? {
          ...purchase.plan,
          profitTargetPct: new Prisma.Decimal(custom.profitTargetPct),
          dailyLossPct: new Prisma.Decimal(custom.dailyLossPct),
          maxDrawdownPct: new Prisma.Decimal(custom.maxDrawdownPct),
        }
      : purchase.plan,
  };
}

// Creates the trading account of a purchase and books its starting balance. Used by every activation path.
// purchaseId is UNIQUE on TradingAccount: a second account for one purchase is impossible.
async function createAccountFromPurchase(tx: Tx, purchase: P.PurchaseGetPayload<{ include: { plan: true } }>, prov: Provision) {
  const account = await tx.tradingAccount.create({
    data: {
      userId: purchase.userId,
      planId: purchase.planId,
      purchaseId: purchase.id,
      stage: prov.stage,
      // Immutable rule snapshot (Risk V5.1 RE-03): later plan / product edits never change this account
      ruleSnapshot: buildRuleSnapshot(prov.rulesPlan, prov.size, prov.stage, prov.splitPct),
      startingBalance: prov.size,
      highWaterMark: prov.size,
      dayStartBalance: prov.size,
      dayStartEquity: prov.size,
    },
  });
  await postLedgerEntry(tx, {
    accountId: account.id,
    type: 'DEPOSIT',
    amount: toD(prov.size),
    refType: 'purchase',
    refId: purchase.id,
    idempotencyKey: `purchase:${purchase.id}:deposit`,
    description: prov.stage === 'FUNDED' ? 'Instant funded account activation' : 'Challenge account activation',
  });
  return account;
}

type Activation = { kind: 'created'; userId: string; planName: string } | { kind: 'blocked'; reason: string; current?: string } | null;

// Marks the purchase paid and creates the trading account, exactly once.
// Locks: the purchase row (two callbacks for one purchase) and then the trader's user row (two DIFFERENT purchases of one trader
// are activated one after the other), so the capital caps below cannot be raced (CHK-05). A purchase that would break a cap does
// not create an account: it becomes NEEDS_REVIEW (paid, held for a human decision) and is never re-activated automatically.
export async function activatePurchase(purchaseId: string): Promise<Activation> {
  const outcome = await prisma.$transaction(async (tx): Promise<Activation> => {
    await tx.$queryRaw`SELECT id FROM "Purchase" WHERE id = ${purchaseId}::uuid FOR UPDATE`;
    const purchase = await tx.purchase.findUniqueOrThrow({ where: { id: purchaseId }, include: { plan: true } });
    if (purchase.status === 'PAID' || purchase.status === 'NEEDS_REVIEW') return null; // already decided
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${purchase.userId}::uuid FOR UPDATE`;

    const payoutConfig = await getSetting('payout');
    const hold = async (reason: string, details: P.InputJsonObject) => {
      await tx.purchase.update({ where: { id: purchaseId }, data: { status: 'NEEDS_REVIEW' } });
      await audit({ action: 'payment.activation_held', entity: 'Purchase', entityId: purchaseId, metadata: { reason, ...details } }, tx);
      logger.warn({ purchaseId, reason, ...details }, 'Purchase held for review instead of creating an account');
      return { kind: 'blocked' as const, reason, current: typeof details.current === 'string' ? details.current : undefined };
    };

    let prov: Provision;
    try {
      prov = provisionOf(purchase, payoutConfig.profitSplitPct);
      assertAccountSize(toD(prov.size).toNumber());
    } catch (err) {
      return hold(err instanceof ApiError ? err.code : 'INVALID_PROVISIONING', { size: String(purchase.accountSize ?? purchase.plan.accountSize) });
    }
    {
      const current = await activeCapitalOf(tx, purchase.userId);
      if (current.plus(toD(prov.size)).gt(MAX_ACTIVE_CAPITAL)) {
        return hold('FUNDED_CAPITAL_CAP', { cap: MAX_ACTIVE_CAPITAL, current: current.toString(), requested: toD(prov.size).toString() });
      }
    }

    await tx.purchase.update({ where: { id: purchaseId }, data: { status: 'PAID', paidAt: new Date() } });
    const account = await createAccountFromPurchase(tx, purchase, prov);
    await createCommissionForPurchase(tx, purchase.id);
    await audit({ action: 'payment.activated', entity: 'Purchase', entityId: purchase.id, metadata: { accountId: account.id } }, tx);

    return { kind: 'created', userId: purchase.userId, planName: purchase.plan.name };
  });

  if (outcome?.kind === 'created') {
    const user = await prisma.user.findUniqueOrThrow({ where: { id: outcome.userId } });
    await sendAccountReadyEmail(user.email, purchaseId, outcome.planName);
  }
  return outcome;
}

// Plisio confirmed the money: the purchase becomes PAID ("payment received") and waits for an administrator.
// No trading account is created here. Safe to call many times: only a purchase that is not decided yet is changed.
export async function receivePayment(purchaseId: string) {
  const outcome = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Purchase" WHERE id = ${purchaseId}::uuid FOR UPDATE`;
    const purchase = await tx.purchase.findUniqueOrThrow({ where: { id: purchaseId }, include: { plan: true } });
    if (purchase.status === 'PAID' || purchase.status === 'NEEDS_REVIEW') return null; // already decided

    await tx.purchase.update({ where: { id: purchaseId }, data: { status: 'PAID', paidAt: new Date() } });
    await createCommissionForPurchase(tx, purchaseId);
    await audit({ action: 'payment.received', entity: 'Purchase', entityId: purchaseId, metadata: { awaitingIssuance: true } }, tx);
    return { userId: purchase.userId, planName: purchase.plan.name, amount: purchase.amount.toString() };
  });

  if (outcome) {
    const user = await prisma.user.findUniqueOrThrow({ where: { id: outcome.userId } });
    await sendEmail({ to: user.email, ...emailTemplates.paymentReceived(outcome.planName, `$${toD(outcome.amount).toFixed(2)} | ${orderLabel(purchaseId)}`) });
  }
  return outcome;
}

// Admin action: creates the trading account of a purchase whose payment was received (see receivePayment).
// Same account, rule snapshot and ledger deposit as an automatic activation. A purchase can only ever create ONE account.
export async function issuePaidPurchase(purchaseId: string, actorId: string, reason: string) {
  const issued = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Purchase" WHERE id = ${purchaseId}::uuid FOR UPDATE`;
    const purchase = await tx.purchase.findUniqueOrThrow({ where: { id: purchaseId }, include: { plan: true } });
    if (purchase.status !== 'PAID') throw ApiError.conflict('Only a purchase with a received payment can be issued.');
    if (await tx.tradingAccount.findUnique({ where: { purchaseId }, select: { id: true } })) throw ApiError.conflict('An account was already issued for this purchase.');
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${purchase.userId}::uuid FOR UPDATE`;

    const payoutConfig = await getSetting('payout');
    const prov = provisionOf(purchase, payoutConfig.profitSplitPct);
    assertAccountSize(toD(prov.size).toNumber());
    {
      const current = await activeCapitalOf(tx, purchase.userId);
      if (current.plus(toD(prov.size)).gt(MAX_ACTIVE_CAPITAL)) throw fundedCapError(current.toString(), toD(prov.size).toNumber());
    }

    const account = await createAccountFromPurchase(tx, purchase, prov);
    await audit({ actorId, action: 'payment.account_issued', entity: 'Purchase', entityId: purchaseId, metadata: { accountId: account.id, reason } }, tx);
    return { accountId: account.id, userId: purchase.userId, planName: purchase.plan.name };
  });

  const user = await prisma.user.findUniqueOrThrow({ where: { id: issued.userId } });
  await sendAccountReadyEmail(user.email, purchaseId, issued.planName);
  return issued.accountId;
}

export async function listMyPurchases(userId: string) {
  return prisma.purchase.findMany({
    where: { userId },
    // Plan name / size and the account the purchase created (Purchase History page)
    include: { plan: { select: { name: true, accountSize: true } }, tradingAccount: { select: { id: true } } },
    orderBy: { createdAt: 'desc' },
  });
}