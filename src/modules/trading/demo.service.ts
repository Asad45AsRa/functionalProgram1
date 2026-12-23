import { prisma } from '../../config/prisma';
import { ApiError } from '../../utils/api-error';
import { toD } from '../../utils/decimal';
import { loadSections } from '../admin/console/console.settings';
import { postLedgerEntry } from '../ledger/ledger.service';
import { PRODUCTS } from '../payments/checkout-products';
import { buildRuleSnapshot } from '../risk/account-rules';

/** Plan.productKey of the free demo. Demo accounts trade like a challenge but never pass to funded, never pay out and stay off the leaderboard. */
export const DEMO_KEY = 'DEMO';

/**
 * Free demo account (admin settings "demo": enabled, balance, profitTarget, restartLimit, maxActiveDemos).
 * Returns the trader's active demo when one exists (repeat clicks are harmless); otherwise opens a new one.
 * Loss limits follow the Breeze evaluation ("same rules as the real assessment"); no purchase, no fee, no affiliate commission.
 */
export async function startDemo(userId: string) {
  const cfg = (await loadSections()).demo;
  if (String(cfg.enabled) !== 'on') throw new ApiError(403, 'DEMO_DISABLED', 'The free demo is not available right now.');
  const balance = Number(cfg.balance) > 0 ? Number(cfg.balance) : 100_000;
  const target = Number(cfg.profitTarget) >= 0 ? Number(cfg.profitTarget) : 10;
  const maxActive = Math.max(1, Number(cfg.maxActiveDemos) || 1);
  const restartLimit = Math.max(0, Number(cfg.restartLimit) || 0);
  const rules = PRODUCTS.BREEZE;

  return prisma.$transaction(async (tx) => {
    // One demo at a time per trader (serialised on the user row so two quick clicks cannot open two)
    await tx.$executeRaw`SELECT 1 FROM "User" WHERE id = ${userId}::uuid FOR UPDATE`;
    const mine = await tx.tradingAccount.findMany({ where: { userId, plan: { productKey: DEMO_KEY } }, orderBy: { createdAt: 'desc' }, include: { plan: { select: { name: true, productKey: true } } } });
    const active = mine.filter((a) => a.status === 'ACTIVE');
    if (active.length >= maxActive) return { account: active[0], created: false };
    // restartLimit 0 = unlimited; otherwise the first demo plus that many new ones
    if (restartLimit > 0 && mine.length > restartLimit) throw new ApiError(409, 'DEMO_LIMIT', `You have used all ${restartLimit} demo restarts.`);

    // One plan row per demo size + target (rows are never edited, like every other plan)
    let plan = await tx.plan.findFirst({ where: { productKey: DEMO_KEY, accountSize: balance, profitTargetPct: target } });
    if (!plan) {
      const last = await tx.plan.findFirst({ where: { productKey: DEMO_KEY }, orderBy: { productVersion: 'desc' }, select: { productVersion: true } });
      plan = await tx.plan.create({
        data: {
          name: 'Demo',
          accountSize: balance,
          price: 0,
          profitTargetPct: target,
          dailyLossPct: rules.dailyLossPct,
          maxDrawdownPct: rules.maxDrawdownPct,
          maxLeverage: rules.maxLeverage,
          grossExposureMultiple: rules.grossExposureMultiple,
          isActive: false, // never offered at checkout
          productKey: DEMO_KEY,
          productVersion: (last?.productVersion ?? 0) + 1,
        },
      });
    }

    const account = await tx.tradingAccount.create({
      data: {
        userId,
        planId: plan.id,
        stage: 'CHALLENGE',
        ruleSnapshot: buildRuleSnapshot(plan, balance, 'CHALLENGE', 0),
        startingBalance: balance,
        highWaterMark: balance,
        dayStartBalance: balance,
        dayStartEquity: balance,
      },
      include: { plan: { select: { name: true, productKey: true } } },
    });
    await postLedgerEntry(tx, {
      accountId: account.id,
      type: 'DEPOSIT',
      amount: toD(balance),
      refType: 'demo',
      refId: account.id,
      idempotencyKey: `demo:${account.id}:deposit`,
      description: 'Free demo account (virtual balance)',
    });
    return { account, created: true };
  });
}
