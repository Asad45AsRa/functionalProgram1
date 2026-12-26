import type { Prisma } from '@prisma/client';
import { prisma, txLimits } from '../../config/prisma';
import { ApiError } from '../../utils/api-error';
import { audit } from '../audit/audit.service';
import { recordAccountEvent } from '../trading/account-events';
import { cancelActiveOrders, lockAccount as lockAccountRow } from '../trading/order-engine';
import { tradingEvents } from '../trading/trading-events';
import { moveToFundedStage } from './funded-stage';
import { notifyRiskOutcomes } from './risk-notifications';

// =====================================================================
// Admin decision: move a CHALLENGE account to the FUNDED stage by hand.
// It does exactly what the risk engine does when the profit target is reached (risk.service passChallenge):
//   * the SAME account moves to the funded stage (the account number never changes),
//   * it restarts from the ORIGINAL starting balance and keeps its saved rules,
//   * the starting balance is booked in the append-only ledger (nothing is edited, no history is rewritten).
// Safety rules: the account must be flat (no open positions); working orders are cancelled; an account is never moved twice.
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

      const fundedAccountId = await moveToFundedStage(tx, account, 'Funded stage activation (admin decision)');

      const details: Prisma.InputJsonObject = { manual: true, actorId, reason, fundedAccountId, previousStatus: account.status };
      const event = await tx.riskEvent.create({ data: { accountId, type: 'PROFIT_TARGET_REACHED', details } });
      await recordAccountEvent(tx, accountId, 'RISK', { riskEventId: event.id, type: 'PROFIT_TARGET_REACHED' });
      await recordAccountEvent(tx, accountId, 'PASS', { fundedAccountId, manual: true });
      await audit({ actorId, action: 'risk.challenge_passed_manual', entity: 'TradingAccount', entityId: accountId, metadata: details }, tx);
      return fundedAccountId;
    },
    txLimits({ timeout: 15_000 }),
  );

  tradingEvents.accountChanged(accountId, 'risk');
  // Tell the trader (best effort, after the commit, never fails the decision)
  void notifyRiskOutcomes(accountId, [{ kind: 'PASSED', fundedAccountId }]);
  return fundedAccountId;
}