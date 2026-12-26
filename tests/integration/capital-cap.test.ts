import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../../src/config/prisma';
import { activeCapitalOf } from '../../src/modules/payments/payments.service';
import { MAX_ACTIVE_CAPITAL } from '../../src/modules/payments/checkout-products';
import { createAccount, wipeDatabase } from './helpers';

const run = process.env.RUN_DB_TESTS ? describe : describe.skip;

// Adds another account of the same trader (the helper creates a new user each time)
async function addAccount(userId: string, size: number, data: { status?: 'ACTIVE' | 'BREACHED' | 'DISABLED' | 'PASSED' | 'PASS_CANDIDATE'; stage?: 'CHALLENGE' | 'FUNDED'; demo?: boolean } = {}) {
  const plan = await prisma.plan.create({
    data: { name: data.demo ? 'Demo' : 'Test', accountSize: size, price: 100, profitTargetPct: 10, dailyLossPct: 5, maxDrawdownPct: 10, maxLeverage: 20, ...(data.demo ? { productKey: 'DEMO', productVersion: Math.floor(Math.random() * 1e9) } : {}) },
  });
  await prisma.tradingAccount.create({
    data: { userId, planId: plan.id, startingBalance: size, highWaterMark: size, dayStartBalance: size, dayStartEquity: size, status: data.status ?? 'ACTIVE', stage: data.stage ?? 'CHALLENGE' },
  });
}

run('max active capital per trader', () => {
  beforeEach(wipeDatabase);
  afterAll(() => prisma.$disconnect());

  it('is $300,000', () => expect(MAX_ACTIVE_CAPITAL).toBe(300_000));

  it('counts live challenge and funded accounts, not breached / disabled / passed / demo ones', async () => {
    const { userId } = await createAccount({ balance: 100_000 }); // ACTIVE challenge
    await addAccount(userId, 50_000, { stage: 'FUNDED' });
    await addAccount(userId, 25_000, { status: 'PASS_CANDIDATE' });
    await addAccount(userId, 80_000, { status: 'BREACHED' });
    await addAccount(userId, 70_000, { status: 'DISABLED', stage: 'FUNDED' });
    await addAccount(userId, 60_000, { status: 'PASSED' });
    await addAccount(userId, 100_000, { demo: true });
    expect((await activeCapitalOf(prisma, userId)).toNumber()).toBe(175_000);
  });

  it('a breach frees its size again', async () => {
    const { userId, accountId } = await createAccount({ balance: 200_000 });
    await addAccount(userId, 100_000);
    expect((await activeCapitalOf(prisma, userId)).toNumber()).toBe(300_000);
    await prisma.tradingAccount.update({ where: { id: accountId }, data: { status: 'BREACHED' } });
    expect((await activeCapitalOf(prisma, userId)).toNumber()).toBe(100_000);
  });
});
