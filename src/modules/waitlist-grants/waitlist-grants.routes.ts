import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAccess } from '../../middleware/auth';
import { ApiError } from '../../utils/api-error';
import { parse } from '../../utils/validate';
import { audit } from '../audit/audit.service';
import { alreadyGranted, grantBreezeAccount, grantHistory } from './waitlist-grants.service';

const MAX_PER_REQUEST = 25; // the admin page sends bigger files in several requests
const MAX_PER_EMAIL = 10;

const slot = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  // One key per account: a repeat of the same key can never create a second account.
  grantKey: z.string().trim().regex(/^[A-Za-z0-9_:.-]{8,120}$/),
});
const grantBody = z.object({ slots: z.array(slot).min(1).max(MAX_PER_REQUEST), reason: z.string().trim().max(200).optional() });
const checkBody = z.object({ keys: z.array(z.string().trim().max(120)).max(1000) });

// Admin console (Account issuance section): gives free $10K Breeze accounts to the winners listed in an uploaded file.
// Mounted inside adminRoutes (prefix /api/v1/admin/winner-grants), so it is cookie-authenticated staff only.
export async function adminWinnerGrantRoutes(app: FastifyInstance) {
  app.get('/', { preHandler: requireAccess('issuance') }, async () => ({ items: await grantHistory() }));

  app.post('/check', { preHandler: requireAccess('issuance') }, async (req) => {
    const { keys } = parse(checkBody, req.body);
    return { granted: await alreadyGranted(keys) };
  });

  app.post('/', { preHandler: requireAccess('issuance', 'manage') }, async (req) => {
    const { slots, reason } = parse(grantBody, req.body);
    const perEmail = new Map<string, number>();
    for (const s of slots) perEmail.set(s.email, (perEmail.get(s.email) ?? 0) + 1);
    if (Array.from(perEmail.values()).some((c) => c > MAX_PER_EMAIL)) throw ApiError.badRequest(`At most ${MAX_PER_EMAIL} accounts per email in one request`);

    const results: { grantKey: string; email: string; status: 'created' | 'already_granted' | 'failed'; accountId?: string; error?: string }[] = [];
    for (const s of slots) {
      try {
        const r = await grantBreezeAccount({ email: s.email, grantKey: s.grantKey, actorId: req.user!.id, reason });
        results.push({ grantKey: s.grantKey, email: s.email, status: r.status, accountId: r.accountId });
      } catch (err) {
        // One bad row never stops the others; the admin can retry it (same key, so no duplicate)
        results.push({ grantKey: s.grantKey, email: s.email, status: 'failed', error: err instanceof ApiError ? err.message : 'Unexpected error' });
      }
    }
    await audit({
      actorId: req.user!.id,
      action: 'waitlist.grant_batch',
      entity: 'Console',
      ip: req.ip,
      metadata: { requested: slots.length, created: results.filter((r) => r.status === 'created').length, failed: results.filter((r) => r.status === 'failed').length, reason: reason ?? '' },
    });
    return { results };
  });
}