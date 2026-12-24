import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { emailTemplates, sendEmail } from '../../services/email.service';
import { prisma } from '../../config/prisma';
import { logger } from '../../config/logger';
import { ApiError } from '../../utils/api-error';
import { generateReferralCode } from '../../utils/crypto';
import { audit } from '../audit/audit.service';
import { PRODUCTS, type ProductSnapshot } from '../payments/checkout-products';
import { activatePurchase, productPlan } from '../payments/payments.service';

// =====================================================================
// Waitlist / PerpRun giveaway: gives ONE free $10K Breeze challenge account to an email (used by the admin console).
//
//  * The account is created through the normal purchase activation (same rule snapshot, ledger deposit and
//    "challenge account active" email as a paid purchase). The purchase is recorded with amount 0, so no affiliate
//    commission is ever created for it.
//  * The caller (Admin > Account Issuance) sends one `grantKey` per account. The purchase id is derived from that key, so
//    calling again with the same key can NEVER create a second account (retries after a timeout are safe).
//    Two accounts for one email = two different grantKeys (that is how a "double" is given).
//  * If the email has no user yet, a verified customer is created. When the winner later signs in with the same email
//    (email code) they land on this user and see the account.
// =====================================================================

export const GIVEAWAY_ACCOUNT_SIZE = 10_000;

export type GrantResult = {
  status: 'created' | 'already_granted';
  purchaseId: string;
  accountId: string;
  userId: string;
  email: string;
};

/** Stable UUID (v5 style) from the grant key: same key -> same purchase id. */
export function purchaseIdForGrant(grantKey: string): string {
  const h = createHash('sha1').update(`waitlist-grant:${grantKey}`).digest();
  h[6] = (h[6] & 0x0f) | 0x50; // version 5
  h[8] = (h[8] & 0x3f) | 0x80; // RFC 4122 variant
  const x = h.subarray(0, 16).toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

/** The frozen Breeze quote of a free $10K account (fee 0, size fixed). Rules come from the Breeze product definition. */
function breezeSnapshot(): ProductSnapshot {
  const p = PRODUCTS.BREEZE;
  return {
    product: p.key,
    version: p.version,
    name: p.name,
    fee: 0,
    multiplier: p.multiplier,
    accountSize: GIVEAWAY_ACCOUNT_SIZE,
    stage: p.challenge ? 'CHALLENGE' : 'FUNDED',
    profitTargetPct: p.challenge ? p.profitTargetPct : 0,
    dailyLossPct: p.dailyLossPct,
    maxDrawdownPct: p.maxDrawdownPct,
    profitSplitPct: p.profitSplitPct,
    grossExposureMultiple: p.grossExposureMultiple,
    maxLeverage: p.maxLeverage,
    quotedAt: new Date().toISOString(),
  };
}

async function findOrCreateUser(email: string) {
  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing) {
    if (existing.role !== 'USER') throw ApiError.unprocessable('NOT_A_CUSTOMER', 'This email belongs to a staff account');
    if (!existing.isActive || existing.deletedAt) throw ApiError.unprocessable('USER_SUSPENDED', 'This account is suspended');
    return existing;
  }
  try {
    return await prisma.user.create({
      data: {
        email,
        role: 'USER',
        portals: ['TRADER'],
        emailVerified: true,
        emailVerifiedAt: new Date(),
        referralCode: generateReferralCode(),
      },
    });
  } catch (err) {
    // Two requests created the same email at the same moment: use the one that won
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      const user = await prisma.user.findUnique({ where: { email } });
      if (user) return user;
    }
    throw err;
  }
}

export async function grantBreezeAccount(input: { email: string; grantKey: string; actorId?: string; reason?: string }): Promise<GrantResult> {
  const email = input.email.trim().toLowerCase();
  const purchaseId = purchaseIdForGrant(input.grantKey);

  const accountOf = (id: string) => prisma.tradingAccount.findUnique({ where: { purchaseId: id }, select: { id: true, userId: true } });

  // Same key sent before and the account exists: return it, create nothing
  const done = await accountOf(purchaseId);
  if (done) return { status: 'already_granted', purchaseId, accountId: done.id, userId: done.userId, email };

  const user = await findOrCreateUser(email);
  const snap = breezeSnapshot();
  const plan = await productPlan(snap);

  // The purchase row may exist from an earlier call that stopped before the activation: reuse it
  const existing = await prisma.purchase.findUnique({ where: { id: purchaseId } });
  if (existing && existing.userId !== user.id) throw ApiError.conflict('This grant key was already used for a different email');
  if (!existing) {
    try {
      await prisma.purchase.create({
        data: {
          id: purchaseId,
          userId: user.id,
          planId: plan.id,
          amount: 0, // free: no payment, no affiliate commission
          currency: 'USD',
          accountSize: GIVEAWAY_ACCOUNT_SIZE,
          productSnapshot: snap as unknown as Prisma.InputJsonObject,
        },
      });
    } catch (err) {
      // A parallel call with the same key created it first: fall through to the activation (it is idempotent)
      if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')) throw err;
    }
  }

  const outcome = await activatePurchase(purchaseId);
  if (outcome?.kind === 'blocked') {
    throw ApiError.unprocessable(outcome.reason, 'The account could not be created; the purchase is kept for review');
  }

  const account = await accountOf(purchaseId);
  if (!account) throw ApiError.conflict('The account was not created. Try again.');

  // A second concurrent call returns null from activatePurchase (already decided): report it as already granted
  const created = outcome?.kind === 'created';
  if (created) {
    await audit({
      actorId: input.actorId,
      action: 'waitlist.grant',
      entity: 'Purchase',
      entityId: purchaseId,
      metadata: { email, grantKey: input.grantKey, accountId: account.id, size: GIVEAWAY_ACCOUNT_SIZE, product: 'BREEZE', reason: input.reason ?? 'Waitlist winners giveaway' },
    });
    logger.info({ email, accountId: account.id, purchaseId }, 'Waitlist giveaway account granted');
    // Only when the account is new, so a repeated upload never mails a winner twice
    await sendEmail({ to: email, ...emailTemplates.giveawayWinner(`$${GIVEAWAY_ACCOUNT_SIZE.toLocaleString('en-US')} Trading Account`) });
  }
  return { status: created ? 'created' : 'already_granted', purchaseId, accountId: account.id, userId: user.id, email };
}

/** Which of these grant keys already have an account (so the admin page can show "already given" before sending). */
export async function alreadyGranted(keys: string[]): Promise<string[]> {
  const idToKey = new Map(keys.map((k) => [purchaseIdForGrant(k), k]));
  const rows = await prisma.tradingAccount.findMany({ where: { purchaseId: { in: Array.from(idToKey.keys()) } }, select: { purchaseId: true } });
  return rows.map((r) => idToKey.get(r.purchaseId as string)).filter((k): k is string => !!k);
}

/** The accounts given so far (newest first), read from the audit log. */
export async function grantHistory(limit = 500) {
  const rows = await prisma.auditLog.findMany({ where: { action: 'waitlist.grant' }, orderBy: { createdAt: 'desc' }, take: limit });
  return rows.map((r) => {
    const m = (r.metadata ?? {}) as Record<string, unknown>;
    return { grantKey: String(m.grantKey ?? ''), email: String(m.email ?? ''), accountId: String(m.accountId ?? ''), givenAt: r.createdAt.toISOString() };
  });
}

//stored