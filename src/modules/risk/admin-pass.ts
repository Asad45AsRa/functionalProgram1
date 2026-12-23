import type { Prisma } from '@prisma/client';
import { prisma, txLimits } from '../../config/prisma';
import { ApiError } from '../../utils/api-error';
import { audit } from '../audit/audit.service';
import { postLedgerEntry } from '../ledger/ledger.service';
import { recordAccountEvent } from '../trading/account-events';
import { cancelActiveOrders, lockAccount as lockAccountRow } from '../trading/order-engine';
import { tradingEvents } from '../trading/trading-events';
import { buildRuleSnapshot, rulesOf, type RuleSnapshotJson } from './account-rules';
import { notifyRiskOutcomes } from './risk-notifications';

// =====================================================================
// Admin decision: move a CHALLENGE account to the FUNDED stage by hand.
// It does exactly what the risk engine does when the profit target is reached (risk.service passChallenge):
//   * the evaluation account is frozen as PASSED (its history stays read-only),
//   * exactly ONE funded account is created with the ORIGINAL starting balance and the saved rules of the evaluation account,
//   * the starting balance is booked in the append-only ledger (nothing is edited, no history is rewritten).
// Safety rules: the account must be flat (no open positions); working orders are cancelled; a second funded account is never created.
// The decision is written to the risk events, the account events and the audit log with the staff member and the reason.
// =====================================================================

const PASSABLE = ['ACTIVE', 'PASS_CANDIDATE', 'BREACHED', 'DISABLED'] as const;

export async function adminPassChallenge(accountId: string, actorId: string, reason: string): Promise<string> {
  const fundedAccountId = await prisma.$transaction(
    async (tx) => {
      await lockAccountRow(tx, accountId);
      const account = await tx.tradingAccount.findUnique({ where: { id: accountId }, include: { plan: true } });
      if (!account) throw ApiError.notFound('Account not found.');
      if (account.stage !== 'CHALLENGE') throw ApiError.conflict('Only a challenge account can be moved to the funded stage.');
      if (account.plan.productKey === 'DEMO') throw ApiError.conflict('A demo account is never moved to the funded stage.');

      // A repeated call returns the funded account that already exists (one stage transition only)
      const existing = await tx.tradingAccount.findFirst({ where: { sourceAccountId: accountId, stage: 'FUNDED' }, select: { id: true } });
      if (existing) throw ApiError.conflict('This account already has a funded account.');
      if (!(PASSABLE as readonly string[]).includes(account.status)) throw ApiError.conflict(`An account that is ${account.status.toLowerCase()} can not be passed.`);

      await cancelActiveOrders(tx, accountId, 'ADMIN_PASS');
      const open = await tx.position.count({ where: { accountId, status: 'OPEN' } });
      if (open > 0) throw ApiError.conflict(`${open} position(s) are still open. Close them first (Lock / Force close), then pass the account.`);

      const rules = rulesOf(account);
      await tx.tradingAccount.update({ where: { id: accountId }, data: { status: 'PASSED', statusReason: 'Passed by an administrator', version: { increment: 1 } } });

      const baseSnapshot = (account.ruleSnapshot as unknown as RuleSnapshotJson | null) ?? (buildRuleSnapshot(account.plan, rules.startingBalance, 'CHALLENGE', rules.profitSplitPct) as unknown as RuleSnapshotJson);
      const fundedSnapshot = { ...baseSnapshot, stage: 'FUNDED', profitTargetPct: '0', sourceAccountId: accountId, createdAt: new Date().toISOString() };
      const funded = await tx.tradingAccount.create({
        data: {
          userId: account.userId,
          planId: account.planId,
          sourceAccountId: account.id,
          stage: 'FUNDED',
          startingBalance: rules.startingBalance.toFixed(),
          highWaterMark: rules.startingBalance.toFixed(),
          dayStartBalance: rules.startingBalance.toFixed(),
          dayStartEquity: rules.startingBalance.toFixed(),
          ruleSnapshot: fundedSnapshot as unknown as Prisma.InputJsonObject,
        },
      });
      await postLedgerEntry(tx, {
        accountId: funded.id,
        type: 'DEPOSIT',
        amount: rules.startingBalance,
        refType: 'challenge',
        refId: account.id,
        idempotencyKey: `funded:${funded.id}:initial`,
        description: 'Funded account activation (admin decision)',
      });

      const details: Prisma.InputJsonObject = { manual: true, actorId, reason, fundedAccountId: funded.id, previousStatus: account.status };
      const event = await tx.riskEvent.create({ data: { accountId, type: 'PROFIT_TARGET_REACHED', details } });
      await recordAccountEvent(tx, accountId, 'RISK', { riskEventId: event.id, type: 'PROFIT_TARGET_REACHED' });
      await recordAccountEvent(tx, accountId, 'PASS', { fundedAccountId: funded.id, manual: true });
      await audit({ actorId, action: 'risk.challenge_passed_manual', entity: 'TradingAccount', entityId: accountId, metadata: details }, tx);
      return funded.id;
    },
    txLimits({ timeout: 15_000 }),
  );

  tradingEvents.accountChanged(accountId, 'risk');
  // Tell the trader (best effort, after the commit, never fails the decision)
  void notifyRiskOutcomes(accountId, [{ kind: 'PASSED', fundedAccountId }]);
  return fundedAccountId;
}