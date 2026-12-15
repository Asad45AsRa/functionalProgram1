import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAccess } from '../../middleware/auth';
import { parse } from '../../utils/validate';
import {
  addMarketFromHyperliquid,
  applyMarketSync,
  exportAdminMarkets,
  getAdminMarket,
  listAdminMarkets,
  MARKET_ACTIONS,
  previewMarketSync,
  runMarketAction,
  updateAdminMarket,
} from '../markets/market.admin';

// =====================================================================
// Admin > Market Management. Registered with the prefix /admin/markets (see admin.routes.ts).
//   GET    /                  list ALL stored Hyperliquid markets (logo, live price, volume, open interest, status)
//   GET    /export            the same list without paging
//   POST   /                  add one market by symbol (created disabled + unverified)
//   POST   /sync              preview what a Hyperliquid sync would add or change (writes nothing)
//   POST   /sync/apply        run the sync
//   GET    /:id               one market with exposure and admin history
//   PATCH  /:id               edit leverage, fee, limits, display name, logo
//   POST   /:id/verify | resume | enable | halt | reduce-only | disable
// =====================================================================

const idParams = z.object({ id: z.string().uuid() });

const listQuery = z.object({
  search: z.string().trim().max(40).optional(),
  status: z.enum(['enabled', 'disabled', 'halted', 'reduce-only']).optional(),
  category: z.string().trim().max(20).optional(),
  verified: z.enum(['true', 'false']).optional(),
  sort: z.enum(['volume', 'symbol', 'change', 'openInterest', 'leverage']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(500).default(50),
});

const editBody = z.object({
  ifVersion: z.coerce.number().optional(),
  displayName: z.string().trim().max(40).nullable().optional(),
  logoUrl: z.string().trim().max(500).nullable().optional(),
  maxLeverage: z.coerce.number().int().min(1).max(200).optional(),
  maxNotionalUsd: z.coerce.number().positive().nullable().optional(),
  minNotionalUsd: z.coerce.number().min(0).optional(),
  fee: z.coerce.number().min(0).max(10).nullable().optional(),
  requireMarkConfirm: z.boolean().optional(),
  fundingSupported: z.boolean().optional(),
  marketType: z.enum(['CRYPTO', 'EQUITY', 'COMMODITY', 'INDEX', 'FX']).optional(),
  status: z.enum(['enabled', 'disabled', 'halted', 'reduce-only']).optional(),
});

export async function adminMarketRoutes(app: FastifyInstance) {
  const view = { preHandler: requireAccess('markets') };
  const manage = { preHandler: requireAccess('markets', 'manage') };
  const sync = { preHandler: requireAccess('markets', 'manage', 'market.sync') };

  app.get('/', view, async (req) => listAdminMarkets(parse(listQuery, req.query)));
  app.get('/export', view, async () => exportAdminMarkets());

  app.post('/', sync, async (req, reply) => {
    const { symbol } = parse(z.object({ symbol: z.string().trim().min(1).max(30) }), req.body);
    return reply.status(201).send(await addMarketFromHyperliquid(symbol, req.user!.id));
  });

  app.post('/sync', sync, async () => previewMarketSync());
  app.post('/sync/apply', sync, async (req) => applyMarketSync(req.user!.id));

  app.get('/:id', view, async (req) => getAdminMarket(parse(idParams, req.params).id));

  app.patch('/:id', manage, async (req) => updateAdminMarket(parse(idParams, req.params).id, parse(editBody, req.body), req.user!.id));

  // Status actions. "halt" needs a reason.
  app.post('/:id/:action', manage, async (req) => {
    const { id, action } = parse(idParams.extend({ action: z.enum(MARKET_ACTIONS as [string, ...string[]]) }), req.params);
    const { reason } = parse(z.object({ reason: z.string().trim().max(300).optional() }), req.body ?? {});
    return runMarketAction(id, action as (typeof MARKET_ACTIONS)[number], req.user!.id, reason);
  });
}