import type { FastifyRequest } from 'fastify';
import { Prisma } from '@prisma/client';
import { prisma } from '../../../config/prisma';
import { ApiError } from '../../../utils/api-error';
import { audit } from '../../audit/audit.service';
import { canSection, hasRight, type EffectiveAccess } from '../../rbac/rbac.resolve';
import type { AdminSection, SpecialRight } from '../../rbac/rbac.catalog';

// =====================================================================
// Admin console framework.
// The frontend admin (src/components/admin) talks to ONE generic contract:
//   GET  /admin/<resource>                      list (paging, search, sort, filters, facets)
//   GET  /admin/<resource>/export               the same list without paging
//   GET  /admin/<resource>/:id                  one row
//   POST /admin/<resource>                      create        PATCH /:id  update        DELETE /:id  delete
//   POST /admin/<resource>/:id/<action>         row action    POST /bulk/<action>  { ids }
// Each resource is a ResourceDef below. Resources backed by real tables (traders, accounts, payouts ...) read the real data;
// the others are kept in the generic AdminRecord table (see prisma/schema.prisma).
// =====================================================================

export type Row = Record<string, unknown>;

export interface Actor {
  id: string;
  email: string;
  access: EffectiveAccess;
  req: FastifyRequest;
}

export interface ActionDef {
  // Special right needed for this action (frontend ACTION_RIGHT)
  right?: SpecialRight;
  run: (row: Row, body: Row, actor: Actor) => Promise<void | Row>;
}

export interface ResourceDef {
  // Sidebar page that owns the resource: its level (view / manage) decides access
  page: AdminSection | 'staff';
  // Created and changed only by the system or by row actions
  readOnly?: boolean;
  noDelete?: boolean;
  // Candidate rows, newest first (capped by the adapter). Search, filters, sorting and paging are applied by the framework.
  load: (actor: Actor) => Promise<Row[]>;
  // Fills in expensive live values for the rows of ONE page only (for example account equity)
  decorate?: (rows: Row[]) => Promise<Row[]>;
  get?: (id: string, actor: Actor) => Promise<Row | null>;
  create?: (body: Row, actor: Actor) => Promise<Row>;
  patch?: (id: string, body: Row, actor: Actor) => Promise<Row>;
  remove?: (id: string, actor: Actor) => Promise<void>;
  actions?: Record<string, ActionDef>;
}

// ------------------------------ Errors and checks ----------------------------

export const must = (cond: boolean, message: string, status = 409): void => {
  if (!cond) throw new ApiError(status, status === 400 ? 'BAD_REQUEST' : status === 403 ? 'FORBIDDEN' : 'CONFLICT', message);
};
export const notFound = (what = 'Record'): ApiError => ApiError.notFound(`${what} not found.`);
export const needReason = (body: Row): string => {
  const reason = String(body.reason ?? '').trim();
  if (!reason) throw new ApiError(400, 'REASON_REQUIRED', 'A reason is required.');
  return reason;
};
export const round2 = (n: number) => Math.round(n * 100) / 100;
export const iso = (d: Date | null | undefined) => (d ? d.toISOString() : '');

// ------------------------------ Permissions ----------------------------

// Throws unless the staff member may open (view) or change (manage) the page, and holds the special right of the action.
export function authorize(actor: Actor, page: AdminSection | 'staff', write: boolean, right?: SpecialRight): void {
  if (page === 'staff') {
    if (!actor.access.isSuperAdmin) throw ApiError.forbidden('Only the super admin can manage staff.');
    return;
  }
  if (!canSection(actor.access, page, write ? 'manage' : 'view')) {
    throw ApiError.forbidden(write ? 'You can view this section but not change it.' : 'You do not have access to this section.');
  }
  if (right && !hasRight(actor.access, right)) throw ApiError.forbidden('You do not have the right to do this.');
}
export const canView = (actor: Actor, page: AdminSection) => canSection(actor.access, page, 'view');
export const hasSpecial = (actor: Actor, right: SpecialRight) => hasRight(actor.access, right);

// ------------------------------ Generic list ----------------------------

const RESERVED = new Set(['page', 'pageSize', 'q', 'sort', 'order', 'from', 'to', 'dateKey', 'facet', 'view']);

// Applies equality filters, free text search, date range and sort (list and CSV export use the same rules).
export function filterRows(source: Row[], q: URLSearchParams): Row[] {
  let rows = [...source];
  for (const [key, value] of q) if (!RESERVED.has(key) && value) rows = rows.filter((r) => String(r[key]) === value);
  const term = q.get('q')?.trim().toLowerCase();
  if (term) rows = rows.filter((r) => Object.values(r).some((v) => typeof v !== 'object' && String(v).toLowerCase().includes(term)));
  const dateKey = q.get('dateKey');
  if (dateKey) {
    const from = q.get('from');
    const to = q.get('to');
    rows = rows.filter((r) => {
      const day = String(r[dateKey] ?? '').slice(0, 10);
      return (!from || day >= from) && (!to || day <= to);
    });
  }
  const sort = q.get('sort');
  if (sort) {
    const dir = q.get('order') === 'desc' ? -1 : 1;
    rows.sort((a, b) => {
      const x = a[sort];
      const y = b[sort];
      return (typeof x === 'number' && typeof y === 'number' ? x - y : String(x ?? '').localeCompare(String(y ?? ''))) * dir;
    });
  }
  return rows;
}

export function pageOf(source: Row[], q: URLSearchParams) {
  const rows = filterRows(source, q);
  const pageSize = Math.min(100, Math.max(1, Number(q.get('pageSize') ?? 25)));
  const page = Math.max(1, Number(q.get('page') ?? 1));
  const facets: Record<string, string[]> = {};
  (q.get('facet') ?? '').split(',').filter(Boolean).forEach((key) => {
    facets[key] = [...new Set(source.map((r) => String(r[key] ?? '')).filter(Boolean))].sort();
  });
  return { slice: rows.slice((page - 1) * pageSize, page * pageSize), total: rows.length, page, pageSize, facets };
}

// ------------------------------ AdminRecord store ----------------------------

type RecordRow = Awaited<ReturnType<typeof prisma.adminRecord.findFirstOrThrow>>;

// A stored record becomes a console row: id = ref, status and version are top-level fields
export const toRow = (r: RecordRow): Row => ({ ...(r.data as Row), id: r.ref, status: r.status, version: r.version, createdAt: (r.data as Row).createdAt ?? r.createdAt.toISOString() });

const splitFields = (fields: Row) => {
  const { id: _id, version: _v, status, ...data } = fields;
  return { status: status === undefined ? undefined : String(status), data: data as Prisma.InputJsonObject };
};

export const store = {
  async list(resource: string, take = 2000): Promise<Row[]> {
    return (await prisma.adminRecord.findMany({ where: { resource }, orderBy: { createdAt: 'desc' }, take })).map(toRow);
  },
  async find(resource: string, ref: string): Promise<Row | null> {
    const r = await prisma.adminRecord.findUnique({ where: { resource_ref: { resource, ref } } });
    return r ? toRow(r) : null;
  },
  // Creates a record with the next free ref of its prefix (TIC-01, TIC-02 ...). Retries when two requests pick the same number.
  async create(resource: string, prefix: string, fields: Row): Promise<Row> {
    const { status, data } = splitFields(fields);
    let n = (await prisma.adminRecord.count({ where: { resource } })) + 1;
    for (let i = 0; i < 25; i++, n++) {
      const ref = `${prefix}-${String(n).padStart(2, '0')}`;
      try {
        return toRow(await prisma.adminRecord.create({ data: { resource, ref, status: status ?? '', data } }));
      } catch (err) {
        if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')) throw err;
      }
    }
    throw new ApiError(409, 'CONFLICT', 'Could not allocate an id. Try again.');
  },
  // Merges fields into a record. ifVersion makes it safe against two admins editing at once.
  async update(resource: string, ref: string, fields: Row, ifVersion?: number): Promise<Row> {
    const current = await prisma.adminRecord.findUnique({ where: { resource_ref: { resource, ref } } });
    if (!current) throw notFound();
    const { status, data } = splitFields(fields);
    const result = await prisma.adminRecord.updateMany({
      where: { resource, ref, ...(ifVersion !== undefined ? { version: ifVersion } : { version: current.version }) },
      data: { data: { ...(current.data as Prisma.JsonObject), ...data }, ...(status !== undefined ? { status } : {}), version: { increment: 1 } },
    });
    if (result.count === 0) throw new ApiError(409, 'VERSION_CONFLICT', 'This record was changed by someone else. Reload and try again.');
    return (await store.find(resource, ref))!;
  },
  async remove(resource: string, ref: string): Promise<void> {
    await prisma.adminRecord.deleteMany({ where: { resource, ref } });
  },
};

// Plain (non-versioned) singleton record, for example one settings section
export async function singleton<T extends Prisma.InputJsonObject>(resource: string, ref: string, fallback: T): Promise<T> {
  const r = await prisma.adminRecord.findUnique({ where: { resource_ref: { resource, ref } } });
  return { ...fallback, ...((r?.data as object) ?? {}) } as T;
}
export async function saveSingleton(resource: string, ref: string, data: Prisma.InputJsonObject): Promise<void> {
  await prisma.adminRecord.upsert({ where: { resource_ref: { resource, ref } }, create: { resource, ref, data }, update: { data, version: { increment: 1 } } });
}

// ------------------------------ Audit ----------------------------

// One audit entry for a console action. before / after hold only the changed fields.
export async function logAction(actor: Actor, action: string, target: string, o: { reason?: string; before?: Row; after?: Row; result?: string; entity?: string } = {}) {
  await audit({
    actorId: actor.id,
    action,
    entity: o.entity ?? 'Console',
    entityId: target,
    ip: actor.req.ip,
    metadata: { reason: o.reason ?? '', result: o.result ?? 'success', before: (o.before ?? null) as Prisma.InputJsonValue, after: (o.after ?? null) as Prisma.InputJsonValue, requestId: actor.req.id } as Prisma.InputJsonObject,
  });
}

export const changedOnly = (before: Row, after: Row): [Row, Row] => {
  const b: Row = {};
  const a: Row = {};
  Object.keys(after).forEach((k) => {
    if (JSON.stringify(before[k]) !== JSON.stringify(after[k])) {
      b[k] = before[k];
      a[k] = after[k];
    }
  });
  return [b, a];
};

// A record-store resource: created, listed, edited and deleted in AdminRecord, with optional row actions.
export function storeResource(name: string, o: { page: ResourceDef['page']; prefix: string; readOnly?: boolean; noDelete?: boolean; defaults?: Row; actions?: ResourceDef['actions']; beforeSave?: (row: Row, actor: Actor, isNew: boolean) => Promise<void> | void }): ResourceDef {
  return {
    page: o.page,
    readOnly: o.readOnly,
    noDelete: o.noDelete,
    actions: o.actions,
    load: () => store.list(name),
    get: (id) => store.find(name, id),
    create: async (body, actor) => {
      const fields = { ...(o.defaults ?? {}), ...body };
      await o.beforeSave?.(fields, actor, true);
      return store.create(name, o.prefix, fields);
    },
    patch: async (id, body, actor) => {
      const { ifVersion, ...changes } = body;
      await o.beforeSave?.(changes, actor, false);
      return store.update(name, id, changes, ifVersion === undefined ? undefined : Number(ifVersion));
    },
    remove: (id) => store.remove(name, id),
  };
}

// Sets one status on a stored record (used by many row actions)
export const setStatus = (resource: string, status: string, extra: Row = {}) => async (row: Row) => {
  await store.update(resource, String(row.id), { ...extra, status });
};