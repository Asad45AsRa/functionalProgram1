import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../../src/config/prisma';
import { postLedgerEntry } from '../../src/modules/ledger/ledger.service';
import { getRiskStatus } from '../../src/modules/risk/risk.service';
import { moveToFundedStage } from '../../src/modules/risk/funded-stage';
import { Decimal } from '../../src/utils/decimal';
import { createAccount, createMarket, resetSettings, setMarket, wipeDatabase } from './helpers';

const run = process.env.RUN_DB_TESTS ? describe : describe.skip;

let accountId: string;
let marketId: string;

// Booked rows written directly: the figure is read from fills and funding rows, so no order flow is needed
async function fill(realizedPnl: number, fee: number) {
  const order = await prisma.order.create({ data: { accountId, marketId, side: 'SELL', size: 1, leverage: 10 } });
  await prisma.fill.create({ data: { orderId: order.id, accountId, marketId, side: 'SELL', price: 90000, size: 1, fee, realizedPnl } });
}
// Signed: negative = paid, positive = received
async function funding(amount: number, hourStart: string) {
  await prisma.fundingPayment.create({ data: { accountId, positionId: randomUUID(), marketId, hourStart: new Date(hourStart), side: 'LONG', size: 1, amount, appliedAt: new Date() } });
}
const netRealized = async () => (await getRiskStatus(accountId)).performance;

run('Net Realized P&L (risk performance)', () => {
  beforeEach(async () => {
    await wipeDatabase();
    await resetSettings();
    marketId = (await createMarket({ maxNotionalUsd: 1_000_000, isEnabled: true, isCloseOnly: false })).id;
    setMarket('BTC', { bids: [[89990, 10]], asks: [[90000, 10]], mark: 90000, oracle: 90000 });
    ({ accountId } = await createAccount());
  });
  afterAll(() => prisma.$disconnect());

  it('= gross realized - all booked fees + signed booked funding (paid deducted, received added)', async () => {
    await fill(0, 57.28); // opening fill: fee only
    await fill(120, 57.5); // closing fill
    await funding(-1.79, '2026-11-20T11:00:00Z');
    await funding(0.5, '2026-11-20T12:00:00Z');
    const perf = await netRealized();
    expect(perf.netFunding).toBe('-1.29');
    // 120 - (57.28 + 57.5) - 1.29
    expect(perf.netRealizedPnl).toBe('3.93');
  });

  it('is stage-specific: challenge results are not funded-stage performance', async () => {
    await fill(500, 10);
    await funding(-5, '2026-11-20T11:00:00Z');
    expect((await netRealized()).netRealizedPnl).toBe('485');

    await prisma.$transaction(async (tx) => {
      const account = await tx.tradingAccount.findUniqueOrThrow({ where: { id: accountId }, include: { plan: true } });
      await moveToFundedStage(tx, account, 'test promotion');
    });
    let perf = await netRealized();
    expect(perf.netRealizedPnl).toBe('0');
    expect(perf.fills).toBe(0);
    expect(perf.stageStartedAt).not.toBeNull();

    await new Promise((r) => setTimeout(r, 5));
    await fill(40, 4);
    await funding(-1, '2026-11-21T11:00:00Z');
    perf = await netRealized();
    expect(perf.netRealizedPnl).toBe('35');
  });

  it('a payout settlement (ledger entry) does not change it', async () => {
    await fill(200, 20);
    expect((await netRealized()).netRealizedPnl).toBe('180');
    await prisma.$transaction((tx) => postLedgerEntry(tx, { accountId, type: 'ADJUSTMENT', amount: new Decimal(-180), refType: 'payout', refId: accountId, description: 'test payout' }));
    expect((await netRealized()).netRealizedPnl).toBe('180');
  });
});
