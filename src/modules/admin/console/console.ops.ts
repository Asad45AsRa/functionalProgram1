import { prisma } from '../../../config/prisma';
import { couponPurchases } from '../../payments/discounts';
import { ApiError } from '../../../utils/api-error';
import { jobRunner, JOB_SCHEDULES } from '../../../jobs/job-registry';
import { sendEmail, layout } from '../../../services/email.service';
import { getHealth } from '../../health/health.service';
import { syncPurchaseWithPlisio } from '../../payments/payments.service';
import { priceFeed } from '../../markets/price-feed';
import { toD } from '../../../utils/decimal';
import { lockAccount, getRiskStatus } from '../../risk/risk.service';
import { DEMO_KEY } from '../../trading/demo.service';
import { loadSections } from './console.settings';
import { dispatchAnnouncementEmails, prepareAnnouncement, sendAnnouncementTest } from './announcement-email';
import { must, needReason, store, storeResource, type ResourceDef, type Row } from './console.core';

// =====================================================================
// Operational resources: tickets, announcements, email templates and log, coupons, competitions, notes, KYC cases, demo accounts,
// alerts, error events, webhook logs, jobs, incidents, backups, system health and price feed.
// =====================================================================

export const SLA_MINUTES: Record<string, number> = { high: 60, medium: 240, normal: 1440 };

// ------------------------------ Support tickets ----------------------------

export const tickets: ResourceDef = storeResource('tickets', {
  page: 'tickets',
  prefix: 'TIC',
  defaults: { status: 'open', priority: 'normal', assigned: 'Support Team' },
  beforeSave: (row, _a, isNew) => {
    if (isNew) {
      const created = new Date();
      row.createdAt = created.toISOString();
      // Every ticket must get a first reply before its response target (by priority)
      row.slaDueAt = new Date(created.getTime() + (SLA_MINUTES[String(row.priority)] ?? 1440) * 60_000).toISOString();
    }
  },
  actions: {
    start: { right: 'tickets.reply', run: async (t) => void (await store.update('tickets', String(t.id), { status: 'in progress' })) },
    resolve: { right: 'tickets.reply', run: async (t) => void (await store.update('tickets', String(t.id), { status: 'closed' })) },
    assign: { right: 'tickets.reply', run: async (t, b) => {
      const who = String(b.assigned ?? '').trim();
      must(who.length > 0, 'Choose who to assign the ticket to.', 400);
      await store.update('tickets', String(t.id), { assigned: who });
    } },
  },
});
export const ticketMessages: ResourceDef = { page: 'tickets', readOnly: true, load: () => store.list('ticket-messages', 5000) };

// POST /admin/tickets/:id/reply
export async function replyToTicket(ticketId: string, body: Row, actorEmail: string) {
  const ticket = await store.find('tickets', ticketId);
  if (!ticket) throw ApiError.notFound('Ticket not found.');
  const text = String(body.body ?? '').trim();
  must(text.length > 0, 'Write a reply first.', 400);
  await store.create('ticket-messages', 'TM', { ticketId, author: actorEmail, role: 'staff', body: text, internal: !!body.internal, createdAt: new Date().toISOString() });
  if (!body.internal && ticket.status === 'open') await store.update('tickets', ticketId, { status: 'in progress' });
}

// ------------------------------ Announcements ----------------------------

const announcementStore = storeResource('announcements', {
  page: 'announcements',
  prefix: 'ANN',
  defaults: { status: 'draft', reads: 0, type: 'info', audience: 'All Traders', scheduledAt: '', expiresAt: '', publishedAt: '', emailTopic: 'No email', sender: 'noreply@perpeye.xyz', certificate: 'None', recipientEmail: '', emailStatus: '' },
  beforeSave: (row, _a, isNew) => prepareAnnouncement(row, isNew),
  actions: {
    publish: { run: async (a) => {
      await store.update('announcements', String(a.id), { status: 'published', publishedAt: new Date().toISOString() });
      await dispatchAnnouncementEmails();
    } },
    unpublish: { run: async (a) => void (await store.update('announcements', String(a.id), { status: 'draft' })) },
    'test-email': { run: async (a, b) => {
      const to = String(b.to ?? '').trim();
      must(/^\S+@\S+\.\S+$/.test(to), 'Enter a valid email address.', 400);
      await sendAnnouncementTest(a, to);
    } },
  },
});

// Creating or editing an announcement as "published" sends its email too
export const announcements: ResourceDef = {
  ...announcementStore,
  create: async (body, actor) => {
    const row = await announcementStore.create!(body, actor);
    await dispatchAnnouncementEmails();
    return row;
  },
  patch: async (id, body, actor) => {
    const row = await announcementStore.patch!(id, body, actor);
    await dispatchAnnouncementEmails();
    return row;
  },
};

// ------------------------------ Email templates and log ----------------------------

const fillTemplate = (text: string) => text.replace(/\{\{\s*(\w+)\s*\}\}/g, (_m, key: string) => `[${key}]`);
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

async function sendAndLog(template: Row, to: string) {
  await sendEmail({ to, subject: fillTemplate(String(template.subject)), html: layout(esc(fillTemplate(String(template.subject))), esc(fillTemplate(String(template.body))).replace(/\n/g, '<br>')) });
  // sendEmail never throws (email problems must not break a flow), so a call that returns counts as sent
  await store.create('email-log', 'EL', { template: template.template, to, providerId: '', error: '', sentAt: new Date().toISOString(), status: 'sent' });
}

export const emails: ResourceDef = storeResource('emails', {
  page: 'emails',
  prefix: 'EM',
  defaults: { status: 'enabled', channel: 'Resend' },
  actions: {
    'test-send': { run: async (t, b) => {
      const to = String(b.to ?? '').trim();
      must(/^\S+@\S+\.\S+$/.test(to), 'Enter a valid email address.', 400);
      await sendAndLog(t, to);
    } },
  },
});
export const emailLog: ResourceDef = {
  page: 'emails',
  readOnly: true,
  load: () => store.list('email-log'),
  actions: {
    retry: { run: async (e) => {
      must(['failed', 'bounced'].includes(String(e.status)), 'Only failed emails can be retried.');
      const templates = await store.list('emails');
      const t = templates.find((x) => x.template === e.template);
      must(!!t, 'The template of this email no longer exists.');
      await sendAndLog(t!, String(e.to));
      await store.update('email-log', String(e.id), { status: 'sent', error: '' });
    } },
  },
};

// ------------------------------ Coupons and competitions ----------------------------

// Coupons are kept as records (code, discount, limits, expiry) and applied by payments/discounts.ts.
// Uses and revenue are counted from the purchases.
const couponStats = async (row: Row) => {
  const paid = await prisma.purchase.aggregate({ where: { ...couponPurchases(String(row.code)), status: { in: ['PAID', 'NEEDS_REVIEW'] } }, _count: true, _sum: { amount: true } });
  return { ...row, uses: paid._count, revenue: toD(paid._sum.amount ?? 0).toNumber() };
};
const couponStore = storeResource('coupons', {
  page: 'coupons',
  prefix: 'CP',
  defaults: { status: 'active', uses: 0, revenue: 0, maxUses: 0, perUserLimit: 1, plan: 'All', affiliateCode: '', expiresAt: '' },
  beforeSave: (row) => {
    if (row.code !== undefined) row.code = String(row.code).trim().toUpperCase();
    if (row.discount !== undefined) must(Number(row.discount) > 0 && Number(row.discount) <= 100, 'The discount must be between 1 and 100%.', 400);
  },
});
export const coupons: ResourceDef = {
  ...couponStore,
  load: async (actor) => Promise.all((await couponStore.load(actor)).map(couponStats)),
  get: async (id, actor) => {
    const row = await couponStore.get!(id, actor);
    return row ? couponStats(row) : null;
  },
};
export const competitions: ResourceDef = storeResource('competitions', { page: 'competitions', prefix: 'CMP', defaults: { status: 'draft', participants: 0, prize: '', scoring: 'Highest return %' } });

// ------------------------------ Notes ----------------------------

export const notes: ResourceDef = {
  ...storeResource('notes', { page: 'traders', prefix: 'NT' }),
  noDelete: true,
  create: async (body, a) => store.create('notes', 'NT', { target: body.target, body: String(body.body ?? ''), author: a.email, createdAt: new Date().toISOString() }),
  patch: async () => { throw new ApiError(405, 'READ_ONLY', 'Notes cannot be edited.'); },
};

// ------------------------------ KYC cases ----------------------------

export const kyc: ResourceDef = storeResource('kyc', {
  page: 'kyc',
  prefix: 'KYC',
  defaults: { status: 'pending', reviewer: '', reason: '', restricted: false, submittedAt: new Date().toISOString() },
  beforeSave: async (row, _a, isNew) => {
    if (isNew) {
      row.submittedAt = new Date().toISOString();
      const list = String((await loadSections()).compliance.restrictedCountries).split(',').map((c) => c.trim().toLowerCase()).filter(Boolean);
      row.restricted = list.includes(String(row.country ?? '').toLowerCase());
    }
  },
  actions: {
    approve: { right: 'kyc.review', run: async (k, _b, a) => {
      must(!k.restricted, 'This country is on the restricted list. Reject the case instead.');
      await store.update('kyc', String(k.id), { status: 'approved', reviewer: a.email });
    } },
    reject: { right: 'kyc.review', run: async (k, b, a) => void (await store.update('kyc', String(k.id), { status: 'rejected', reviewer: a.email, reason: needReason(b) })) },
    resubmit: { right: 'kyc.review', run: async (k, b, a) => void (await store.update('kyc', String(k.id), { status: 'resubmit', reviewer: a.email, reason: needReason(b) })) },
  },
});

// ------------------------------ Demo accounts (console records) ----------------------------

// Demo accounts are real trading accounts (plan.productKey DEMO) opened by traders through POST /demo
export const demoAccounts: ResourceDef = {
  page: 'demo',
  readOnly: true,
  load: async () => {
    const rows = await prisma.tradingAccount.findMany({ where: { plan: { productKey: DEMO_KEY } }, orderBy: { createdAt: 'desc' }, take: 500, include: { user: { select: { displayName: true, username: true, email: true } } } });
    return Promise.all(rows.map(async (a) => {
      const balance = toD(a.balance).toNumber();
      const start = toD(a.startingBalance).toNumber();
      const active = a.status === 'ACTIVE';
      // Live equity and target progress for active demos; the booked balance if the risk engine cannot answer
      const s = active ? await getRiskStatus(a.id).catch(() => null) : null;
      const equity = s ? toD(s.equity).toNumber() : balance;
      return {
        id: a.id, traderName: a.user.displayName || a.user.username || a.user.email, balance, startBalance: start, equity,
        pnl: Math.round((equity - start) * 100) / 100, targetProgress: s ? Number(s.profitTarget.progressPct) : 0, restarts: 0,
        status: active ? 'active' : 'closed', createdAt: a.createdAt.toISOString(), lastRestartAt: '',
      };
    }));
  },
  actions: {
    close: { run: async (d, b, actor) => {
      const reason = needReason(b);
      must(d.status === 'active', 'This demo account is already closed.');
      await lockAccount(String(d.id), 'DISABLED', 'MANUAL_LOCK', reason, { reason }, actor.id);
    } },
  },
};

// ------------------------------ Alerts ----------------------------

export const alerts: ResourceDef = storeResource('alerts', { page: 'alerts', prefix: 'AL', defaults: { status: 'enabled', condition: 'above', channel: 'in-app' } });
export const alertHistory: ResourceDef = {
  page: 'alerts',
  readOnly: true,
  load: () => store.list('alert-history'),
  actions: { acknowledge: { run: async (a) => void (await store.update('alert-history', String(a.id), { status: 'acknowledged' })) } },
};

// ------------------------------ Errors, webhooks, incidents, backups ----------------------------

export const errors: ResourceDef = {
  page: 'errors',
  readOnly: true,
  load: () => store.list('errors'),
  actions: {
    acknowledge: { run: async (e) => void (await store.update('errors', String(e.id), { status: 'acknowledged' })) },
    fix: { run: async (e) => void (await store.update('errors', String(e.id), { status: 'fixed' })) },
  },
};

export const webhooks: ResourceDef = {
  page: 'webhooks',
  readOnly: true,
  load: () => store.list('webhooks'),
  actions: {
    // Runs the same server-side re-check the callback runs (only a webhook with a valid signature can be replayed)
    replay: { run: async (w) => {
      must(w.signature === 'valid', 'A webhook with an invalid signature cannot be replayed.');
      const purchase = await prisma.purchase.findFirst({ where: { plisioTxnId: String(w.reference) }, select: { id: true } });
      must(!!purchase, 'No purchase matches this webhook reference.');
      await syncPurchaseWithPlisio(purchase!.id);
      await store.update('webhooks', String(w.id), { status: 'processed', error: '', attempts: Number(w.attempts) + 1 });
    } },
  },
};

export const incidents: ResourceDef = { page: 'health', readOnly: true, load: () => store.list('incidents') };
export const backups: ResourceDef = { page: 'health', readOnly: true, load: () => store.list('backups') };

// ------------------------------ Jobs ----------------------------

export const jobs: ResourceDef = {
  page: 'jobs',
  readOnly: true,
  load: async () => {
    const runs = new Map((await prisma.adminRecord.findMany({ where: { resource: 'job-runs' } })).map((r) => [r.ref, r]));
    return Object.entries(JOB_SCHEDULES).map(([name, schedule]) => {
      const r = runs.get(name);
      const d = (r?.data ?? {}) as Record<string, unknown>;
      return { id: name, name, schedule, lastRunAt: String(d.lastRunAt ?? ''), durationMs: Number(d.durationMs ?? 0), status: r?.status || 'not run yet', nextRunAt: '', lastError: String(d.lastError ?? '') };
    });
  },
  actions: {
    run: { run: async (j) => {
      const fn = jobRunner(String(j.id));
      must(!!fn, 'Background jobs are not running on this server instance (ENABLE_JOBS is off).');
      await fn!();
    } },
  },
};

// ------------------------------ System health and price feed ----------------------------

type DetailedHealth = { database: string; priceFeed: { connected?: boolean }; readiness: { state: string }; prices: { symbol: string; fresh: boolean }[]; queues: { pendingPayouts: number; purchasesNeedingReview: number }; uptimeSeconds: number; memoryMb: number };
const level = (ok: boolean, warn = false) => (ok ? (warn ? 'warning' : 'healthy') : 'down');

export const health: ResourceDef = {
  page: 'health',
  readOnly: true,
  load: async () => {
    const t0 = Date.now();
    const h = (await getHealth(true)) as unknown as DetailedHealth;
    const ms = Date.now() - t0;
    const now = new Date().toISOString();
    const stale = h.prices.filter((p) => !p.fresh).length;
    const feed = h.priceFeed;
    return [
      { id: 'api', service: 'Trading API', status: 'healthy', latencyMs: ms, checkedAt: now, detail: `Uptime ${h.uptimeSeconds} s, memory ${h.memoryMb} MB` },
      { id: 'db', service: 'Database', status: level(h.database === 'ok'), latencyMs: ms, checkedAt: now, detail: h.database === 'ok' ? 'Query answered' : 'Database is down' },
      { id: 'ws', service: 'Hyperliquid price feed', status: level(!!feed.connected, stale > 0), latencyMs: 0, checkedAt: now, detail: feed.connected ? (stale > 0 ? `${stale} market(s) with a stale price` : 'Connected, prices fresh') : 'Feed is not connected' },
      { id: 'engine', service: 'Trading / risk engine', status: h.readiness.state === 'READY' ? 'healthy' : 'warning', latencyMs: 0, checkedAt: now, detail: `Readiness: ${h.readiness.state}` },
      { id: 'queues', service: 'Review queues', status: h.queues.purchasesNeedingReview > 0 ? 'warning' : 'healthy', latencyMs: 0, checkedAt: now, detail: `${h.queues.pendingPayouts} payouts waiting, ${h.queues.purchasesNeedingReview} purchases need review` },
    ];
  },
};

export const feed: ResourceDef = {
  page: 'health',
  readOnly: true,
  load: async () => priceFeed.allPrices().map((p) => ({ id: p.symbol, symbol: p.symbol, lastTickSec: Math.round((Date.now() - p.ts) / 1000), source: 'Hyperliquid WS', status: priceFeed.isFresh(p.symbol) ? 'ok' : 'stale' })),
};