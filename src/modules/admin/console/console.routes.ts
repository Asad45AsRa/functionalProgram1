import type { FastifyInstance, FastifyRequest } from 'fastify';
import { ApiError } from '../../../utils/api-error';
import { z } from 'zod';
import { requireStaff } from '../../../middleware/auth';
import { parse } from '../../../utils/validate';
import { audit } from '../../audit/audit.service';
import { SETTING_DEFAULTS, getSetting, saveSetting, type SettingKey } from '../../settings/settings.service';
import { emitAdminChange } from './console.bus';
import { authorize, changedOnly, filterRows, logAction, must, pageOf, store, type Actor, type ResourceDef, type Row } from './console.core';
import { accountAnalytics, accountBreach, contentAction, equityCurve, getContent, issueAccount, notifications, operations, overview, planImpact, reports, reserves, search, settingsImpact } from './console.dashboard';
import { approvals, auditLogs, ledger, ledgerRuns, leaderboard, payments, payoutChecks, payouts, plans, publicPayouts, runLedgerReconciliation, verifyAuditChain } from './console.finance';
import { alertHistory, alerts, announcements, backups, competitions, coupons, demoAccounts, emailLog, emails, errors, feed, health, incidents, jobs, kyc, notes, replyToTicket, ticketMessages, tickets, webhooks } from './console.ops';
import { getSettingsView, saveSection, setKillSwitch } from './console.settings';
import { accounts, activity, fees, fills, risk, traderSessions, traders } from './console.trading';
import { challenges } from './console.challenges';

// =====================================================================
// The admin console API (everything the frontend src/components/admin calls), mounted inside adminRoutes (prefix /api/v1/admin).
// Staff sign-in, markets, staff accounts, RBAC, affiliates, trader view and the plain engine settings keep their own route files.
// =====================================================================

const issuance: ResourceDef = { page: 'issuance', readOnly: true, load: () => store.list('issuance') };

// resource name (as the console calls it) -> definition
export const RESOURCES: Record<string, ResourceDef> = {
  traders, 'trader-sessions': traderSessions, accounts, activity, fills, fees, risk,
  payments, payouts, approvals, plans, 'public-payouts': publicPayouts, ledger, 'ledger-runs': ledgerRuns, leaderboard, 'audit-logs': auditLogs,
  tickets, 'ticket-messages': ticketMessages, announcements, emails, 'email-log': emailLog, coupons, competitions, notes, kyc, issuance,
  challenges, 'demo-accounts': demoAccounts, alerts, 'alert-history': alertHistory, errors, webhooks, jobs, incidents, backups, health, feed,
};

const rowOf = async (def: ResourceDef, id: string, actor: Actor): Promise<Row> => {
  const row = def.get ? await def.get(id, actor) : (await def.load(actor)).find((r) => String(r.id) === id) ?? null;
  if (!row) throw ApiError.notFound('Record not found.');
  return row;
};

export async function adminConsoleRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireStaff);
  // After every successful write, tell the open consoles which resource changed (live refresh over /admin/ws)
  app.addHook('onResponse', async (req, reply) => {
    if (req.method === 'GET' || reply.statusCode >= 400) return;
    const topic = req.url.split('?')[0].split('/admin/')[1]?.split('/')[0];
    if (topic) emitAdminChange(topic);
  });
  const actorOf = (req: FastifyRequest): Actor => ({ id: req.user!.id, email: req.user!.email, access: req.access!, req });
  const def = (name: string): ResourceDef => {
    const d = RESOURCES[name];
    if (!d) throw ApiError.notFound('Unknown resource.');
    return d;
  };
  const q = (req: FastifyRequest) => new URL(req.url, 'http://x').searchParams;
  const body = (req: FastifyRequest): Row => (req.body ?? {}) as Row;

  // ------------------------------ Computed pages ----------------------------

  app.get('/overview', async (req) => { const a = actorOf(req); authorize(a, 'overview', false); return overview(a); });
  app.get('/operations', async (req) => { authorize(actorOf(req), 'operations', false); return operations(); });
  app.get('/reserves', async (req) => { authorize(actorOf(req), 'reserves', false); return reserves(); });
  app.get('/reports', async (req) => { authorize(actorOf(req), 'reports', false); const s = q(req); return reports(s.get('from'), s.get('to')); });
  app.get('/notifications', async (req) => ({ items: await notifications(actorOf(req)) }));
  app.get('/search', async (req) => ({ items: await search(actorOf(req), q(req).get('q') ?? '') }));

  // ------------------------------ Settings and kill switches ----------------------------

  // GET /settings answers BOTH the console form (version, sections, killSwitches, history) and the plain engine settings
  // (trading, payout, affiliate, site) that this URL has always returned, so older callers keep working.
  app.get('/settings', async (req) => {
    authorize(actorOf(req), 'settings', false);
    return {
      ...(await getSettingsView()),
      trading: await getSetting('trading'),
      payout: await getSetting('payout'),
      affiliate: await getSetting('affiliate'),
      site: await getSetting('site'),
    };
  });
  // PUT /settings/:key saves either a console section ({ ifVersion, reason, values }) or, as before, an engine setting (the value object itself)
  app.put('/settings/:section', async (req) => {
    const a = actorOf(req);
    authorize(a, 'settings', true, 'settings.edit');
    const { section } = req.params as { section: string };
    const b = body(req);
    if (typeof b.values === 'object' && b.ifVersion !== undefined) {
      await saveSection(a, section, b);
      return {};
    }
    if (!(section in SETTING_DEFAULTS)) throw ApiError.notFound('Unknown setting');
    const value = parse(z.record(z.any()), req.body);
    await saveSetting(section as SettingKey, value);
    await audit({ actorId: a.id, action: 'settings.updated', entity: 'PlatformSetting', entityId: section, metadata: value });
    return { ok: true };
  });
  app.post('/settings/kill-switch', async (req) => {
    const a = actorOf(req);
    authorize(a, 'settings', true, 'settings.kill_switch');
    await setKillSwitch(a, body(req));
    return {};
  });
  app.get('/settings-impact', async (req) => { authorize(actorOf(req), 'settings', false); return settingsImpact(q(req).get('section') ?? ''); });

  // ------------------------------ Website content ----------------------------

  app.get('/content/:key', async (req) => { authorize(actorOf(req), 'cms', false); return getContent((req.params as { key: string }).key); });
  app.put('/content/:key', async (req) => { const a = actorOf(req); authorize(a, 'cms', true); return contentAction(a, (req.params as { key: string }).key, 'save', body(req)); });
  app.post('/content/:key/:action', async (req) => {
    const a = actorOf(req);
    authorize(a, 'cms', true);
    const { key, action } = req.params as { key: string; action: string };
    must(['publish', 'discard', 'restore'].includes(action), 'Unknown action.', 404);
    return contentAction(a, key, action as 'publish' | 'discard' | 'restore', body(req));
  });

  // ------------------------------ Special routes of single resources ----------------------------

  app.get('/accounts/:id/equity', async (req) => { authorize(actorOf(req), 'accounts', false); return equityCurve((req.params as { id: string }).id); });
  app.get('/accounts/:id/analytics', async (req) => { authorize(actorOf(req), 'accounts', false); return accountAnalytics((req.params as { id: string }).id); });
  app.get('/accounts/:id/breach', async (req) => { authorize(actorOf(req), 'accounts', false); return accountBreach((req.params as { id: string }).id); });
  app.get('/payouts/:id/checks', async (req) => {
    const a = actorOf(req);
    authorize(a, 'payouts', false);
    return { items: await payoutChecks(await rowOf(payouts, (req.params as { id: string }).id, a)) };
  });
  app.get('/plans/:id/impact', async (req) => { authorize(actorOf(req), 'plans', false); return planImpact((req.params as { id: string }).id); });
  app.post('/ledger-runs/run', async (req) => { const a = actorOf(req); authorize(a, 'ledger', true); await runLedgerReconciliation(a); return {}; });
  app.post('/audit-logs/verify', async (req) => { authorize(actorOf(req), 'audit-logs', false); return verifyAuditChain(); });
  // The health rows are measured live on every read, so a check only needs to read them again
  app.post('/health/check', async (req) => { authorize(actorOf(req), 'health', true); return {}; });
  app.post('/tickets/:id/reply', async (req) => {
    const a = actorOf(req);
    authorize(a, 'tickets', true, 'tickets.reply');
    const id = (req.params as { id: string }).id;
    await replyToTicket(id, body(req), a.email);
    await logAction(a, body(req).internal ? 'Added internal ticket note' : 'Replied to ticket', id);
    return {};
  });
  app.post('/issuance', async (req) => { const a = actorOf(req); authorize(a, 'issuance', true); return issueAccount(a, body(req)); });

  // ------------------------------ Generic resources ----------------------------

  app.get('/:resource', async (req) => {
    const { resource } = req.params as { resource: string };
    const d = def(resource);
    const a = actorOf(req);
    authorize(a, d.page, false);
    const { slice, total, page, pageSize, facets } = pageOf(await d.load(a), q(req));
    return { items: d.decorate ? await d.decorate(slice) : slice, total, page, pageSize, facets };
  });

  app.get('/:resource/export', async (req) => {
    const { resource } = req.params as { resource: string };
    const d = def(resource);
    const a = actorOf(req);
    authorize(a, d.page, false, resource === 'audit-logs' ? 'audit.export' : undefined);
    return { items: filterRows(await d.load(a), q(req)) };
  });

  app.get('/:resource/:id', async (req) => {
    const { resource, id } = req.params as { resource: string; id: string };
    const d = def(resource);
    const a = actorOf(req);
    authorize(a, d.page, false);
    const row = await rowOf(d, id, a);
    return d.decorate ? (await d.decorate([row]))[0] : row;
  });

  app.post('/:resource', async (req, reply) => {
    const { resource } = req.params as { resource: string };
    const d = def(resource);
    const a = actorOf(req);
    authorize(a, d.page, true);
    if (d.readOnly || !d.create) throw new ApiError(405, 'READ_ONLY', 'This record is created by the system. Use its actions instead.');
    const row = await d.create(body(req), a);
    await logAction(a, `Created ${resource}`, String(row.id), { after: row });
    return reply.status(201).send(row);
  });

  app.patch('/:resource/:id', async (req) => {
    const { resource, id } = req.params as { resource: string; id: string };
    const d = def(resource);
    const a = actorOf(req);
    authorize(a, d.page, true);
    if ((d.readOnly && resource !== 'kyc') || !d.patch) throw new ApiError(405, 'READ_ONLY', 'This record is created by the system. Use its actions instead.');
    const before = await rowOf(d, id, a);
    const row = await d.patch(id, body(req), a);
    const [b, af] = changedOnly(before, row);
    await logAction(a, `Updated ${resource}`, id, { before: b, after: af });
    return row;
  });

  app.delete('/:resource/:id', async (req) => {
    const { resource, id } = req.params as { resource: string; id: string };
    const d = def(resource);
    const a = actorOf(req);
    authorize(a, d.page, true);
    if (d.readOnly || d.noDelete || !d.remove) throw new ApiError(405, 'READ_ONLY', 'This record cannot be deleted. Change its status instead.');
    const before = await rowOf(d, id, a);
    await d.remove(id, a);
    await logAction(a, `Deleted ${resource}`, id, { before });
    return {};
  });

  // One action on one row
  const act = async (a: Actor, resource: string, id: string, action: string, b: Row) => {
    const d = def(resource);
    const h = d.actions?.[action];
    if (!h) throw ApiError.notFound('Unknown action.');
    authorize(a, d.page, true, h.right);
    const row = await rowOf(d, id, a);
    const before = { ...row };
    await h.run(row, b, a);
    const after = await d.get?.(id, a).catch(() => null);
    const [bf, af] = after ? changedOnly(before, after) : [{}, {}];
    await logAction(a, `${resource === 'accounts' ? 'Manual override: ' : ''}${resource} ${action}`, id, { reason: String(b.reason ?? ''), before: bf, after: af });
  };

  // Same action on many rows. Fails only when nothing worked.
  app.post('/:resource/bulk/:action', async (req) => {
    const { resource, action } = req.params as { resource: string; action: string };
    const a = actorOf(req);
    const ids = ((body(req).ids ?? []) as string[]).slice(0, 200);
    let done = 0;
    let firstError: unknown;
    for (const id of ids) {
      try { await act(a, resource, id, action, body(req)); done += 1; } catch (e) { firstError ??= e; }
    }
    if (done === 0 && firstError) throw firstError;
    return { done, failed: ids.length - done };
  });

  app.post('/:resource/:id/:action', async (req) => {
    const { resource, id, action } = req.params as { resource: string; id: string; action: string };
    await act(actorOf(req), resource, id, action, body(req));
    return {};
  });
}