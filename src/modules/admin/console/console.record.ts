import { createHash, randomBytes } from 'crypto';
import type { Prisma } from '@prisma/client';
import { prisma } from '../../../config/prisma';

// =====================================================================
// Writers for the "Error log" and "Webhook log" pages. They are called from the global error handler and the Plisio callback.
// Both are fire-and-forget: a problem while logging must never break the request that is being logged.
// =====================================================================

// Groups identical errors into one row (same service + same message) and counts them.
export function recordServerError(service: string, message: string, requestId: string, severity: 'critical' | 'warning' | 'info' = 'critical'): void {
  const clean = message.slice(0, 300);
  const ref = `ERR-${createHash('sha256').update(`${service}|${clean}`).digest('hex').slice(0, 8)}`;
  void (async () => {
    const now = new Date().toISOString();
    const current = await prisma.adminRecord.findUnique({ where: { resource_ref: { resource: 'errors', ref } } });
    const old = (current?.data ?? {}) as Record<string, unknown>;
    const data = { service, severity, message: clean, count: Number(old.count ?? 0) + 1, firstSeen: old.firstSeen ?? now, lastSeen: now, requestId } as Prisma.InputJsonObject;
    // A fixed error that happens again is new again
    const status = current && current.status !== 'fixed' ? current.status : 'new';
    await prisma.adminRecord.upsert({ where: { resource_ref: { resource: 'errors', ref } }, create: { resource: 'errors', ref, status, data }, update: { status, data, version: { increment: 1 } } });
  })().catch(() => undefined);
}

export function recordWebhook(o: { provider: string; event: string; reference: string; signature: 'valid' | 'invalid'; status: 'processed' | 'failed' | 'denied' | 'ignored-duplicate'; error?: string }): void {
  const ref = `WH-${Date.now().toString(36).toUpperCase()}${randomBytes(2).toString('hex').toUpperCase()}`;
  const data = { provider: o.provider, event: o.event, reference: o.reference, signature: o.signature, error: (o.error ?? '').slice(0, 300), attempts: 1, receivedAt: new Date().toISOString() } as Prisma.InputJsonObject;
  void prisma.adminRecord.create({ data: { resource: 'webhooks', ref, status: o.status, data } }).catch(() => undefined);
}