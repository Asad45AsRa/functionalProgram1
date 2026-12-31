import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { env, isProd } from '../../config/env';
import { logger } from '../../config/logger';
import { prisma } from '../../config/prisma';
import { requirePortal } from '../../middleware/auth';
import { recordWebhook } from '../admin/console/console.record';
import { ApiError } from '../../utils/api-error';
import { parse } from '../../utils/validate';
import { verifyPlisioSignature } from './plisio.client';
import * as service from './payments.service';
import { resolveDiscount } from './discounts';
import { loadProducts } from './product-config';
import { CUSTOM_OPTIONS, FEE_STEP, MAX_ACTIVE_CAPITAL, MAX_ACCOUNT_SIZE, PAYMENT_MIN, PRODUCTS, PRODUCT_KEYS, customRange, maxFeeFor, quote } from './checkout-products';

const productBody = z.object({
  product: z.enum(PRODUCT_KEYS as [string, ...string[]]).transform((v) => v as (typeof PRODUCT_KEYS)[number]),
  amount: z.number(),
  custom: z
    .object({ profitTargetPct: z.number(), dailyLossPct: z.number(), maxDrawdownPct: z.number(), profitSplitPct: z.number() })
    .partial()
    .optional(),
});

const codes = z.object({ coupon: z.string().trim().max(40).optional(), referral: z.string().trim().max(32).optional() });

export async function paymentRoutes(app: FastifyInstance) {
  // Admin product changes apply at once (also with several server instances)
  // If the database cannot be read, the last loaded values (at first the code defaults) stay in use
  const refreshProducts = () => loadProducts().catch((err) => logger.warn({ err }, 'Product settings could not be loaded'));
  app.addHook('onReady', refreshProducts);
  app.addHook('preHandler', refreshProducts);

  // Public: the products that can be bought now (disabled ones are left out), fee range / step, limits, Capital Your Way options
  app.get('/products', async () => ({
    payment: { min: PAYMENT_MIN, max: Math.max(...PRODUCT_KEYS.map((k) => maxFeeFor(k === 'CUSTOM' ? customRange().min : PRODUCTS[k].multiplier, PRODUCTS[k].maxAccountSize))), step: FEE_STEP, currency: 'USD', wholeDollars: FEE_STEP === 1 },
    maxAccountSize: MAX_ACCOUNT_SIZE,
    instantFundedCap: MAX_ACTIVE_CAPITAL,
    products: Object.values(PRODUCTS)
      .filter((p) => p.enabled)
      .map((p) => ({
        key: p.key,
        version: p.version,
        name: p.name,
        multiplier: p.key === 'CUSTOM' ? customRange() : p.multiplier,
        baseMultiplier: p.multiplier,
        // Highest fee that stays inside the account ceiling (Capital Your Way: it depends on the choices, the quote returns it)
        maxFee: p.key === 'CUSTOM' ? { min: maxFeeFor(customRange().max, p.maxAccountSize), max: maxFeeFor(customRange().min, p.maxAccountSize) } : maxFeeFor(p.multiplier, p.maxAccountSize),
        challenge: p.challenge,
        stage: p.challenge ? 'CHALLENGE' : 'FUNDED',
        rules: { profitTargetPct: p.profitTargetPct, dailyLossPct: p.dailyLossPct, maxDrawdownPct: p.maxDrawdownPct, profitSplitPct: p.profitSplitPct, minTradingDays: 0 },
        exposure: { grossExposureMultiple: p.grossExposureMultiple, maxLeverage: p.maxLeverage },
      })),
    customOptions: PRODUCTS.CUSTOM.enabled ? CUSTOM_OPTIONS : null,
  }));

  // Public: what a choice buys (capital, rules, floors). The checkout re-computes it, so the client cannot change the price.
  app.post('/quote', async (req) => {
    const body = parse(productBody, req.body);
    return quote(body.product, body.amount, body.custom);
  });

  // Checkout: { product, amount, custom? } (pay what you choose) or { planId } (classic fixed plan)
  app.post('/checkout', { preHandler: requirePortal('TRADER') }, async (req) => {
    const raw = (req.body ?? {}) as Record<string, unknown>;
    if ('product' in raw) return service.createProductCheckout(req.user!.id, { ...parse(productBody, raw), ...codes.parse(raw) });
    const { planId } = parse(z.object({ planId: z.string().uuid() }), raw);
    return service.createCheckout(req.user!.id, planId);
  });

  // What the trader will pay with these codes (the checkout computes it again)
  app.post('/discount', { preHandler: requirePortal('TRADER'), config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req) => {
    const body = parse(productBody, req.body);
    const q = quote(body.product, body.amount, body.custom);
    const d = await resolveDiscount({ userId: req.user!.id, product: body.product, fee: q.amount, ...codes.parse(req.body) });
    return { code: d.coupon?.code ?? null, discountPct: d.coupon?.discountPct ?? 0, discount: d.discount, total: d.total };
  });

  app.get('/purchases', { preHandler: requirePortal('TRADER') }, async (req) => service.listMyPurchases(req.user!.id));

  // Free $100K test challenge for local / staging testing. Not available in production.
  app.post('/test-challenge', { preHandler: requirePortal('TRADER') }, async (req, reply) => {
    if (isProd) throw ApiError.notFound('Route not found');
    const { account, created } = await service.grantTestChallenge(req.user!.id);
    return reply.status(created ? 201 : 200).send(account);
  });

  // Plisio webhook (public URL, protected by signature + server-side re-check)
  app.post('/plisio/callback', async (req) => {
    const body = (req.body ?? {}) as Record<string, unknown>;

    const hook = { provider: 'plisio', event: `invoice.${String(body.status ?? 'update')}`, reference: String(body.txn_id ?? body.order_number ?? '') };
    if (!verifyPlisioSignature(body, env.PLISIO_API_KEY)) {
      recordWebhook({ ...hook, signature: 'invalid', status: 'denied', error: 'Signature check failed' });
      throw ApiError.badRequest('Invalid signature');
    }

    const orderNumber = String(body.order_number ?? '');
    const purchase = await prisma.purchase.findUnique({ where: { id: orderNumber } }).catch(() => null);
    if (purchase) {
      try {
        await service.syncPurchaseWithPlisio(purchase.id);
        recordWebhook({ ...hook, signature: 'valid', status: purchase.status === 'PAID' ? 'ignored-duplicate' : 'processed', error: purchase.status === 'PAID' ? 'Already handled' : '' });
      } catch (err) {
        // Shown on the admin "Webhook log" page, where staff can replay it
        recordWebhook({ ...hook, signature: 'valid', status: 'failed', error: (err as Error).message });
        throw err;
      }
    } else {
      recordWebhook({ ...hook, signature: 'valid', status: 'failed', error: 'No purchase matches this order number' });
    }

    // Always answer 200 once the signature is valid so Plisio stops retrying
    return { ok: true };
  });
}