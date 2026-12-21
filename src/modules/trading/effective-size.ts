import type { OrderSide, PositionSide } from '@prisma/client';
import type { Tx } from '../../config/prisma';
import { prisma } from '../../config/prisma';
import { Decimal, toD, ZERO } from '../../utils/decimal';

type OrderLike = { marketId: string; side: OrderSide; positionSide: PositionSide | null; closePosition: boolean; reduceOnly: boolean; size: Decimal | string; filledSize: Decimal | string; status?: string };

// REG-02: the quantity an order would work right now. A whole-position (closePosition) exit follows the live size of the leg it
// closes, not its stored size (which is only the size at creation); a reduce-only exit never exceeds that leg.
// Display only: execution still re-reads the live leg under the account lock.
export function effectiveSizeOf(o: OrderLike, legSizes: Map<string, Decimal>): Decimal {
  // A finished order (filled, cancelled, rejected) keeps its stored size in the history
  if (o.status && o.status !== 'NEW' && o.status !== 'PARTIALLY_FILLED') return toD(o.size);
  const remaining = toD(o.size).minus(toD(o.filledSize));
  if (!o.closePosition && !o.reduceOnly) return remaining;
  const leg = o.positionSide ?? (o.side === 'SELL' ? 'LONG' : 'SHORT');
  const live = legSizes.get(`${o.marketId}:${leg}`) ?? ZERO;
  return o.closePosition ? live : Decimal.min(remaining, live);
}

export async function withEffectiveSize<T extends OrderLike>(accountId: string, orders: T[], db: Tx | typeof prisma = prisma) {
  if (orders.length === 0) return [] as (T & { effectiveSize: string })[];
  const positions = await db.position.findMany({ where: { accountId }, select: { marketId: true, side: true, size: true } });
  const legSizes = new Map(positions.map((p) => [`${p.marketId}:${p.side}`, toD(p.size)]));
  return orders.map((o) => ({ ...o, effectiveSize: effectiveSizeOf(o, legSizes).toString() }));
}