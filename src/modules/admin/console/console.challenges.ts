import type { AccountStatus } from '@prisma/client';
import { prisma } from '../../../config/prisma';
import { toD } from '../../../utils/decimal';
import { adminPassChallenge } from '../../risk/admin-pass';
import { issuePaidPurchase } from '../../payments/payments.service';
import { iso, must, needReason, round2, type ResourceDef, type Row } from './console.core';
import { userName } from './console.trading';

// =====================================================================
// Admin > Challenges.
// A trader pays for a challenge (Plisio). The payment is recorded as "payment received", but NO trading account is created
// by the payment itself: an administrator issues the account from this page.
//   * issue         creates the trading account of a purchase whose payment was received (exactly one per purchase)
//   * mark-funded   moves the account of a purchase to the FUNDED stage, even when the account was breached
//                   (same function as Trading accounts > Pass, see risk/admin-pass.ts: the old account is frozen as PASSED,
//                   one funded account is created with the original balance, nothing in the ledger is rewritten)
// =====================================================================

const CAP = 2000;
const AWAITING = 'awaiting issuance';
const STAGE_LABEL = { CHALLENGE: 'Challenge Phase', FUNDED: 'Funded Stage' } as const;
const ACCOUNT_STATUS: Record<AccountStatus, string> = { ACTIVE: 'active', PASSED: 'passed', BREACHED: 'breached', DISABLED: 'locked', PASS_CANDIDATE: 'active', CLOSURE_PENDING: 'closing' };
const compact = (n: number) => (n >= 1000 ? `$${round2(n / 1000)}K` : `$${n}`);

async function challengeRows(): Promise<Row[]> {
  // Every purchase whose payment arrived (a purchase held for review is listed too, so nobody loses sight of it)
  const purchases = await prisma.purchase.findMany({
    where: { status: { in: ['PAID', 'NEEDS_REVIEW'] } },
    orderBy: { createdAt: 'desc' },
    take: CAP,
    include: {
      user: { select: { id: true, displayName: true, username: true, email: true } },
      plan: { select: { name: true, accountSize: true } },
      tradingAccount: { select: { id: true, stage: true, status: true, startingBalance: true, balance: true } },
    },
  });

  // The funded account that was created from a challenge account (if any)
  const accountIds = purchases.map((p) => p.tradingAccount?.id).filter((id): id is string => !!id);
  const funded = accountIds.length
    ? await prisma.tradingAccount.findMany({ where: { sourceAccountId: { in: accountIds }, stage: 'FUNDED' }, select: { id: true, sourceAccountId: true } })
    : [];
  const fundedBySource = new Map(funded.map((f) => [f.sourceAccountId as string, f.id]));

  return purchases.map((p) => {
    const acc = p.tradingAccount;
    const size = toD(p.accountSize ?? p.plan.accountSize).toNumber();
    const fundedId = acc ? (fundedBySource.get(acc.id) ?? '') : '';
    const status = p.status === 'NEEDS_REVIEW' ? 'needs review' : acc ? ACCOUNT_STATUS[acc.status] : AWAITING;
    return {
      id: p.id,
      traderId: p.userId,
      traderName: userName(p.user),
      email: p.user.email,
      plan: p.plan.name,
      capital: size,
      size: compact(size),
      amount: toD(p.amount).toNumber(),
      payment: p.status === 'PAID' ? 'payment received' : 'needs review',
      paidAt: iso(p.paidAt),
      accountId: acc?.id ?? '',
      stage: acc ? STAGE_LABEL[acc.stage] : '-',
      fundedAccountId: fundedId,
      status,
      createdAt: iso(p.createdAt),
      version: 1,
    };
  });
}

export const challenges: ResourceDef = {
  page: 'challenges',
  readOnly: true,
  load: challengeRows,
  get: async (id) => (await challengeRows()).find((r) => r.id === id) ?? null,
  actions: {
    // Creates the trading account for a paid purchase
    issue: {
      run: async (row, body, actor) => {
        const reason = needReason(body);
        must(row.status === AWAITING, 'An account was already issued for this purchase, or the purchase is held for review.');
        await issuePaidPurchase(String(row.id), actor.id, reason);
      },
    },
    // Moves the purchased account to the funded stage. Works for an active, locked or breached challenge account.
    'mark-funded': {
      right: 'account.override',
      run: async (row, body, actor) => {
        const reason = needReason(body);
        must(!!row.accountId, 'Issue the account first.');
        must(row.stage === STAGE_LABEL.CHALLENGE, 'Only a challenge account can be moved to the funded stage.');
        must(!row.fundedAccountId, 'This account already has a funded account.');
        await adminPassChallenge(String(row.accountId), actor.id, reason);
      },
    },
  },
};