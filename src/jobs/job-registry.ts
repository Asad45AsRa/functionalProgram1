import type { Prisma } from '@prisma/client';
import { prisma } from '../config/prisma';

// =====================================================================
// Registry of the background jobs, used by the admin "Jobs" page.
// jobs/index.ts calls registerJob() when a job is scheduled and recordJobRun() after every run.
// The last result of every job is saved in AdminRecord ("job-runs") so it survives a restart.
// =====================================================================

// Human schedule of every job (the cron expressions live in jobs/index.ts)
export const JOB_SCHEDULES: Record<string, string> = {
  'funding-capture': 'Every hour at :00',
  'funding-apply': 'Every minute',
  'daily-reset': 'Every day (hour set by DAILY_RESET_UTC_HOUR)',
  'daily-reset-hold-retry': 'Every 5 minutes',
  'stale-payments': 'Every 5 minutes',
  'affiliate-commission-release': 'Every 10 minutes',
  'abuse-scan': 'Every 5 minutes',
  'ledger-reconciliation': 'Every hour at :15',
  'daily-report': 'Every day 00:30 UTC',
  'token-cleanup': 'Every day 03:00 UTC',
  'announcement-emails': 'Every minute',
};

const runners = new Map<string, () => Promise<void>>();

export function registerJob(name: string, fn: () => Promise<void>) {
  runners.set(name, fn);
}
export const jobRunner = (name: string) => runners.get(name);

export function recordJobRun(name: string, status: 'ok' | 'failed', durationMs: number, error = '') {
  const data = { lastRunAt: new Date().toISOString(), durationMs, lastError: error.slice(0, 300) } as Prisma.InputJsonObject;
  // Never let bookkeeping break a job
  void prisma.adminRecord
    .upsert({ where: { resource_ref: { resource: 'job-runs', ref: name } }, create: { resource: 'job-runs', ref: name, status, data }, update: { status, data, version: { increment: 1 } } })
    .catch(() => undefined);
}