import { PrismaClient, Prisma } from '@prisma/client';
import { env } from './env';

// Single Prisma client for the whole process.
export const prisma = new PrismaClient({
  log: ['warn', 'error'],
  // Calls that pass their own limits (risk enforcement, order matcher) keep them.
  transactionOptions: { maxWait: env.PRISMA_TX_MAX_WAIT_MS, timeout: env.PRISMA_TX_TIMEOUT_MS },
});

// Type of the client inside prisma.$transaction(async (tx) => ...)
export type Tx = Prisma.TransactionClient;

/** A call's own $transaction limits, raised to at least the env defaults (PRISMA_TX_*). Defaults are below every fixed limit, so this only matters for a far-away database. */
type TxOptions = { isolationLevel?: Prisma.TransactionIsolationLevel; timeout?: number; maxWait?: number };
export function txLimits(o: TxOptions): TxOptions {
  return { ...o, timeout: Math.max(o.timeout ?? 0, env.PRISMA_TX_TIMEOUT_MS), maxWait: Math.max(o.maxWait ?? 0, env.PRISMA_TX_MAX_WAIT_MS) };
}
