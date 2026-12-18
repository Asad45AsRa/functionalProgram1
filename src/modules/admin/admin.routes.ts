import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../../config/prisma';
import { authenticate, requireAccess } from '../../middleware/auth';
import { ApiError } from '../../utils/api-error';
import { parse } from '../../utils/validate';
import { audit } from '../audit/audit.service';
import { getHealth } from '../health/health.service';
import * as payouts from '../payouts/payouts.service';
import { lockAccount } from '../risk/risk.service';
import { SETTING_DEFAULTS, getSetting, saveSetting, type SettingKey } from '../settings/settings.service';
import { adminStaffRoutes } from './admin.staff.routes';
import { updatePlanVersioned } from '../plans/plan-versioning';
import { adminRiskRoutes } from '../risk/risk.admin.routes';
import { adminRbacRoutes } from '../rbac/rbac.routes';
import { adminMarketRoutes } from './admin.markets.routes';
import { adminViewRoutes } from './admin.views.routes';
import { adminAffiliateRoutes } from '../affiliates/affiliates.admin.routes';
import { adminConsoleRoutes } from './console/console.routes';
import { adminWinnerGrantRoutes } from '../waitlist-grants/waitlist-grants.routes';

const page = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});
const idParams = z.object({ id: z.string().uuid() });

const planSchema = z.object({
  name: z.string().min(1),
  accountSize: z.string().regex(/^\d+(\.\d+)?$/),
  price: z.string().regex(/^\d+(\.\d+)?$/),
  profitTargetPct: z.string().regex(/^\d+(\.\d+)?$/),
  dailyLossPct: z.string().regex(/^\d+(\.\d+)?$/),
  maxDrawdownPct: z.string().regex(/^\d+(\.\d+)?$/),
  maxLeverage: z.number().int().min(1).max(200).default(20),
  minTradingDays: z.number().int().min(0).default(0),
  dailyLossMethod: z.enum(['BALANCE_BASED', 'EQUITY_BASED']).default('BALANCE_BASED'),
  drawdownType: z.enum(['STATIC', 'TRAILING']).default('STATIC'),
  isActive: z.boolean().default(true),
});

export async function adminRoutes(app: FastifyInstance) {
  // Every admin endpoint needs a logged in user; permissions are per section.
  app.addHook('preHandler', authenticate);

  // Staff management (super admin only)
  await app.register(adminStaffRoutes, { prefix: '/staff' });
  await app.register(adminRiskRoutes, { prefix: '/risk' });
  // Permission catalog + customer portal management
  await app.register(adminRbacRoutes, { prefix: '/rbac' });
  // Market management (all Hyperliquid markets, logos, verify / enable) and read-only trader / affiliate dashboards by id
  await app.register(adminMarketRoutes, { prefix: '/markets' });
  await app.register(adminViewRoutes);
  // Affiliate admin (affiliates, referrals, commissions, payouts, giveaways)
  await app.register(adminAffiliateRoutes);
  // Free $10K Breeze accounts for the waitlist winners (Account Issuance page)
  await app.register(adminWinnerGrantRoutes, { prefix: '/winner-grants' });
  // The console API for every other admin page (see console/console.routes.ts). Registered last: its generic /:resource routes only
  // answer names that no route above owns. The older endpoints that used the same paths live under /legacy/....
  await app.register(adminConsoleRoutes);

  // ------------------------------ Dashboard ----------------------------
  app.get('/dashboard', { preHandler: requireAccess('overview') }, async () => {
    const [users, activeAccounts, breached, pendingPayouts, revenue] = await Promise.all([
      prisma.user.count({ where: { role: 'USER' } }),
      prisma.tradingAccount.count({ where: { status: 'ACTIVE' } }),
      prisma.tradingAccount.count({ where: { status: 'BREACHED' } }),
      prisma.payout.count({ where: { status: 'REQUESTED' } }),
      prisma.purchase.aggregate({ where: { status: 'PAID' }, _sum: { amount: true } }),
    ]);
    return { users, activeAccounts, breached, pendingPayouts, revenue: revenue._sum.amount?.toString() ?? '0' };
  });

  // -------------------------------- Users ------------------------------
  app.get('/users', { preHandler: requireAccess('traders') }, async (req) => {
    const { page: p, pageSize } = parse(page, req.query);
    const search = (req.query as { search?: string }).search;
    const where = search ? { email: { contains: search, mode: 'insensitive' as const } } : {};
    const [items, total] = await Promise.all([
      prisma.user.findMany({
        where: { ...where, role: 'USER' },
        select: { id: true, email: true, isActive: true, emailVerified: true, createdAt: true },
        orderBy: { createdAt: 'desc' },
        skip: (p - 1) * pageSize,
        take: pageSize,
      }),
      prisma.user.count({ where: { ...where, role: 'USER' } }),
    ]);
    return { items, total, page: p, pageSize };
  });

  app.patch('/users/:id/status', { preHandler: requireAccess('traders', 'manage', 'traders.suspend') }, async (req) => {
    const { id } = parse(idParams, req.params);
    const { isActive } = parse(z.object({ isActive: z.boolean() }), req.body);
    const target = await prisma.user.findUnique({ where: { id } });
    if (!target || target.role !== 'USER') throw ApiError.notFound('User not found');

    await prisma.user.update({ where: { id }, data: { isActive } });
    if (!isActive) {
      await prisma.refreshToken.updateMany({ where: { userId: id, revokedAt: null }, data: { revokedAt: new Date() } });
    }
    await audit({ actorId: req.user!.id, action: isActive ? 'user.enabled' : 'user.disabled', entity: 'User', entityId: id });
    return { ok: true };
  });

  // -------------------------------- Plans ------------------------------
  app.get('/legacy/plans', { preHandler: requireAccess('plans') }, async () =>
    prisma.plan.findMany({ orderBy: { accountSize: 'asc' } }),
  );

  app.post('/legacy/plans', { preHandler: requireAccess('plans', 'manage') }, async (req, reply) => {
    const plan = await prisma.plan.create({ data: parse(planSchema, req.body) });
    await audit({ actorId: req.user!.id, action: 'plan.created', entity: 'Plan', entityId: plan.id });
    return reply.status(201).send(plan);
  });

  app.patch('/legacy/plans/:id', { preHandler: requireAccess('plans', 'manage') }, async (req) => {
    const { id } = parse(idParams, req.params);
    // A rule change on a plan that accounts or purchases already use creates a NEW rule version (existing accounts keep their rules)
    const result = await updatePlanVersioned(id, parse(planSchema.partial(), req.body));
    await audit({
      actorId: req.user!.id,
      action: result.versioned ? 'plan.versioned' : 'plan.updated',
      entity: 'Plan',
      entityId: result.plan.id,
      metadata: result.versioned ? { previousPlanId: result.previousPlanId, ruleVersion: result.plan.ruleVersion } : undefined,
    });
    return { ...result.plan, versioned: result.versioned, previousPlanId: result.previousPlanId ?? null };
  });

  // ------------------------------ Accounts -----------------------------
  app.get('/legacy/accounts', { preHandler: requireAccess('accounts') }, async (req) => {
    const { page: p, pageSize } = parse(page, req.query);
    const status = (req.query as { status?: string }).status;
    const where = status ? { status: status as 'ACTIVE' } : {};
    const [items, total] = await Promise.all([
      prisma.tradingAccount.findMany({
        where,
        include: { user: { select: { email: true } }, plan: { select: { name: true } } },
        orderBy: { createdAt: 'desc' },
        skip: (p - 1) * pageSize,
        take: pageSize,
      }),
      prisma.tradingAccount.count({ where }),
    ]);
    return { items, total, page: p, pageSize };
  });

  // Manual lock: closes positions and disables the account
  app.post('/legacy/accounts/:id/lock', { preHandler: requireAccess('accounts', 'manage', 'account.override') }, async (req) => {
    const { id } = parse(idParams, req.params);
    const { reason } = parse(z.object({ reason: z.string().min(3) }), req.body);
    await lockAccount(id, 'DISABLED', 'MANUAL_LOCK', reason, { reason }, req.user!.id);
    return { ok: true };
  });

  // Full ledger of an account (transparency for admins)
  app.get('/legacy/accounts/:id/ledger', { preHandler: requireAccess('ledger') }, async (req) => {
    const { id } = parse(idParams, req.params);
    return prisma.ledgerEntry.findMany({ where: { accountId: id }, orderBy: { createdAt: 'desc' }, take: 200 });
  });

  // ----------------------------- Risk events ---------------------------
  app.get('/risk-events', { preHandler: requireAccess('risk') }, async (req) => {
    const { page: p, pageSize } = parse(page, req.query);
    const [items, total] = await Promise.all([
      prisma.riskEvent.findMany({
        include: { account: { select: { id: true, user: { select: { email: true } } } } },
        orderBy: { createdAt: 'desc' },
        skip: (p - 1) * pageSize,
        take: pageSize,
      }),
      prisma.riskEvent.count(),
    ]);
    return { items, total, page: p, pageSize };
  });

  // ------------------------------- Payouts -----------------------------
  app.get('/legacy/payouts', { preHandler: requireAccess('payouts') }, async (req) => {
    const status = (req.query as { status?: 'REQUESTED' }).status;
    return payouts.listPayoutsForAdmin(status);
  });
  app.post('/legacy/payouts/:id/approve', { preHandler: requireAccess('payouts', 'manage', 'payout.approve') }, async (req) => {
    await payouts.approvePayout(parse(idParams, req.params).id, req.user!.id);
    return { ok: true };
  });
  app.post('/legacy/payouts/:id/reject', { preHandler: requireAccess('payouts', 'manage', 'payout.approve') }, async (req) => {
    const { reason } = parse(z.object({ reason: z.string().min(3) }), req.body);
    await payouts.rejectPayout(parse(idParams, req.params).id, req.user!.id, reason);
    return { ok: true };
  });
  app.post('/legacy/payouts/:id/sent', { preHandler: requireAccess('payouts', 'manage', 'payout.approve') }, async (req) => {
    const { txHash } = parse(z.object({ txHash: z.string().min(10).max(128) }), req.body);
    await payouts.markPayoutSent(parse(idParams, req.params).id, req.user!.id, txHash);
    return { ok: true };
  });
  app.post('/legacy/payouts/:id/confirm', { preHandler: requireAccess('payouts', 'manage', 'payout.approve') }, async (req) => {
    await payouts.confirmPayout(parse(idParams, req.params).id, req.user!.id);
    return { ok: true };
  });

  // ------------------------------ Affiliates ---------------------------
  app.get('/legacy/commissions', { preHandler: requireAccess('affiliate-payouts') }, async () =>
    prisma.commission.findMany({
      include: { affiliate: { select: { email: true } } },
      orderBy: { createdAt: 'desc' },
      take: 200,
    }),
  );
  app.patch('/legacy/commissions/:id', { preHandler: requireAccess('affiliate-payouts', 'manage', 'payout.approve') }, async (req) => {
    const { id } = parse(idParams, req.params);
    const { status } = parse(z.object({ status: z.enum(['APPROVED', 'PAID', 'REJECTED']) }), req.body);
    await prisma.commission.update({ where: { id }, data: { status } });
    await audit({ actorId: req.user!.id, action: 'commission.updated', entity: 'Commission', entityId: id, metadata: { status } });
    return { ok: true };
  });

  // ---------------------- Website content (FAQ, rules) -----------------
  app.get('/legacy/content', { preHandler: requireAccess('cms') }, async () =>
    prisma.contentBlock.findMany({ orderBy: { key: 'asc' } }),
  );
  app.put('/legacy/content/:key', { preHandler: requireAccess('cms', 'manage') }, async (req) => {
    const { key } = req.params as { key: string };
    const body = parse(z.object({ title: z.string().optional(), data: z.any() }), req.body);
    const block = await prisma.contentBlock.upsert({
      where: { key },
      create: { key, title: body.title, data: body.data ?? {}, updatedById: req.user!.id },
      update: { title: body.title, data: body.data ?? {}, updatedById: req.user!.id },
    });
    await audit({ actorId: req.user!.id, action: 'content.updated', entity: 'ContentBlock', entityId: block.id, metadata: { key } });
    return block;
  });

  // Platform settings: GET /settings and PUT /settings/:key now live in console/console.routes.ts. They answer the console form AND the
  // plain engine settings (trading, payout, affiliate, site) with the same URLs and results as before.

  // ------------------------------ Audit logs ---------------------------
  app.get('/legacy/audit-logs', { preHandler: requireAccess('audit-logs') }, async (req) => {
    const { page: p, pageSize } = parse(page, req.query);
    const [items, total] = await Promise.all([
      prisma.auditLog.findMany({
        include: { actor: { select: { email: true } } },
        orderBy: { createdAt: 'desc' },
        skip: (p - 1) * pageSize,
        take: pageSize,
      }),
      prisma.auditLog.count(),
    ]);
    return { items, total, page: p, pageSize };
  });

  // ---------------------------- System health --------------------------
  app.get('/system-health', { preHandler: requireAccess('health') }, async () => getHealth(true));
}