import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../../src/config/prisma';
import { moveToFundedStage } from '../../src/modules/risk/funded-stage';
import { listMyNotifications } from '../../src/modules/trading/trading.service';
import { createAccount, createMarket, wipeDatabase } from './helpers';

const run = process.env.RUN_DB_TESTS ? describe : describe.skip;
const titles = async (userId: string) => (await listMyNotifications(userId)).items.map((i) => i.title);

async function addDemo(userId: string) {
  const plan = await prisma.plan.create({
    data: { name: 'Demo', accountSize: 10_000, price: 0, profitTargetPct: 10, dailyLossPct: 5, maxDrawdownPct: 10, maxLeverage: 20, productKey: 'DEMO', productVersion: Math.floor(Math.random() * 1e9) },
  });
  const a = await prisma.tradingAccount.create({ data: { userId, planId: plan.id, startingBalance: 10_000, highWaterMark: 10_000, dayStartBalance: 10_000, dayStartEquity: 10_000 } });
  return a.id;
}

run('trader notifications', () => {
  beforeEach(wipeDatabase);
  afterAll(() => prisma.$disconnect());

  it('a funded promotion lists Challenge Passed and Funded Stage Ready, once each', async () => {
    const { userId, accountId } = await createAccount();
    await prisma.riskEvent.create({ data: { accountId, type: 'PROFIT_TARGET_REACHED', details: {} } });
    await prisma.$transaction(async (tx) => {
      const account = await tx.tradingAccount.findUniqueOrThrow({ where: { id: accountId }, include: { plan: true } });
      await moveToFundedStage(tx, account, 'test promotion');
    });
    const t = await titles(userId);
    expect(t.filter((x) => x === 'Challenge Passed')).toHaveLength(1);
    expect(t.filter((x) => x === 'Funded Stage Ready')).toHaveLength(1);
    expect(t.indexOf('Funded Stage Ready')).toBeLessThan(t.indexOf('Challenge Passed'));
  });

  it('a demo breach says Demo Account Breached; a real breach keeps its rule title', async () => {
    const { userId, accountId } = await createAccount();
    const demoId = await addDemo(userId);
    await prisma.riskEvent.create({ data: { accountId: demoId, type: 'MAX_DRAWDOWN_BREACH', details: {} } });
    await prisma.riskEvent.create({ data: { accountId, type: 'DAILY_LOSS_BREACH', details: {} } });
    const t = await titles(userId);
    expect(t).toContain('Demo Account Breached');
    expect(t).toContain('Daily loss limit reached');
  });

  it('a demo whose closed net reaches its target lists Demo Challenge Passed', async () => {
    const { userId } = await createAccount();
    const demoId = await addDemo(userId);
    const market = await createMarket();
    expect(await titles(userId)).not.toContain('Demo Challenge Passed');
    const order = await prisma.order.create({ data: { accountId: demoId, marketId: market.id, side: 'SELL', size: 1, leverage: 10 } });
    await prisma.fill.create({ data: { orderId: order.id, accountId: demoId, marketId: market.id, side: 'SELL', price: 90000, size: 1, fee: 5, realizedPnl: 1_010 } });
    expect(await titles(userId)).toContain('Demo Challenge Passed');
  });

  it('a confirmed payout lists Payout Certificate Ready', async () => {
    const { userId, accountId } = await createAccount();
    await prisma.payout.create({ data: { userId, accountId, amount: 100, asset: 'USDC', network: 'ARBITRUM', walletAddress: '0x0', status: 'SENT' } });
    expect(await titles(userId)).not.toContain('Payout Certificate Ready');
    await prisma.payout.updateMany({ where: { userId }, data: { status: 'CONFIRMED' } });
    expect(await titles(userId)).toContain('Payout Certificate Ready');
  });
});
