import type { Plan, Prisma, TradingAccount } from '@prisma/client';
import type { Tx } from '../../config/prisma';
import { toD } from '../../utils/decimal';
import { postLedgerEntry } from '../ledger/ledger.service';
import { cancelActiveOrders } from '../trading/order-engine';
import { buildRuleSnapshot, rulesOf, type RuleSnapshotJson } from './account-rules';

// Moves a challenge account to the funded stage IN PLACE: the account id (account number) never changes.
// The balance restarts at the original Starting Trading Power through an append-only ledger adjustment,
// so the challenge history stays on the same account and evaluation profit is not carried over.
// The caller must hold the account row lock and the account must have no open positions.
export async function moveToFundedStage(tx: Tx, account: TradingAccount & { plan: Plan }, description: string): Promise<string> {
  const rules = rulesOf(account);
  await cancelActiveOrders(tx, account.id, 'STAGE_CHANGE');

  const current = await tx.tradingAccount.findUniqueOrThrow({ where: { id: account.id }, select: { balance: true } });
  // This entry is also the marker the daily reset uses to ignore balances from before the stage change
  await postLedgerEntry(tx, {
    accountId: account.id,
    type: 'ADJUSTMENT',
    amount: rules.startingBalance.minus(toD(current.balance)),
    refType: 'challenge',
    refId: account.id,
    idempotencyKey: `funded:${account.id}:initial`,
    description,
  });

  const baseSnapshot = (account.ruleSnapshot as unknown as RuleSnapshotJson | null) ?? (buildRuleSnapshot(account.plan, rules.startingBalance, 'CHALLENGE', rules.profitSplitPct) as unknown as RuleSnapshotJson);
  // sourceAccountId points to the account itself: it marks "passed a challenge" (not an Instant account)
  const fundedSnapshot = { ...baseSnapshot, stage: 'FUNDED', profitTargetPct: '0', sourceAccountId: account.id };

  await tx.tradingAccount.update({
    where: { id: account.id },
    data: {
      stage: 'FUNDED',
      status: 'ACTIVE',
      statusReason: null,
      sourceAccountId: account.id,
      highWaterMark: rules.startingBalance.toFixed(),
      dayStartBalance: rules.startingBalance.toFixed(),
      dayStartEquity: rules.startingBalance.toFixed(),
      lastDailyResetAt: new Date(),
      ruleSnapshot: fundedSnapshot as unknown as Prisma.InputJsonObject,
      version: { increment: 1 },
    },
  });
  return account.id;
}