import type { Prisma } from '@prisma/client';
import { prisma } from '../../config/prisma';
import { ApiError } from '../../utils/api-error';
import { CUSTOM_MULTIPLIER_RANGE, MAX_ACCOUNT_SIZE, MAX_ACTIVE_CAPITAL, PAYMENT_MIN, PRODUCTS, PRODUCT_KEYS, type Product, type ProductKey } from './checkout-products';

// Admin changes of the four checkout products. The code values are the defaults; only saved changes are stored.
const RESOURCE = 'product-config';
const DEFAULTS = Object.fromEntries(
  PRODUCT_KEYS.map((k) => [k, { ...PRODUCTS[k], maxAccountSize: MAX_ACCOUNT_SIZE, ...(k === 'CUSTOM' ? { multiplierMin: CUSTOM_MULTIPLIER_RANGE.min, multiplierMax: CUSTOM_MULTIPLIER_RANGE.max } : {}) }]),
) as Record<ProductKey, Product>;

export async function loadProducts() {
  const rows = await prisma.adminRecord.findMany({ where: { resource: RESOURCE } });
  for (const key of PRODUCT_KEYS) {
    Object.assign(PRODUCTS[key], DEFAULTS[key], (rows.find((r) => r.ref === key)?.data ?? {}) as Partial<Product>);
  }
}

// Console field -> product field. An empty box or 0 means "leave as it is".
const NUMBERS = {
  multiplier: 'multiplier', multiplierMin: 'multiplierMin', multiplierMax: 'multiplierMax', maxAccountSize: 'maxAccountSize',
  profitTarget: 'profitTargetPct', dailyLoss: 'dailyLossPct', maxLoss: 'maxDrawdownPct', profitSplit: 'profitSplitPct', maxLeverage: 'maxLeverage', maxExposurePct: 'grossExposureMultiple',
} as const;
const CUSTOM_ONLY = ['multiplierMin', 'multiplierMax'];
// Capital Your Way: the trader chooses these
const TRADER_CHOICE = ['profitTarget', 'dailyLoss', 'maxLoss', 'profitSplit'];

const bad = (message: string) => ApiError.unprocessable('INVALID_PRODUCT_SETTING', message);

export async function saveProduct(key: ProductKey, body: Record<string, unknown>) {
  await loadProducts();
  const current = PRODUCTS[key];
  const next = { ...current } as unknown as Record<string, unknown>;

  const name = String(body.name ?? '').trim();
  if (name) next.name = name;
  if (body.status === 'active' || body.status === 'disabled') next.enabled = body.status === 'active';
  for (const [from, to] of Object.entries(NUMBERS)) {
    if (CUSTOM_ONLY.includes(from) && key !== 'CUSTOM') continue;
    if (TRADER_CHOICE.includes(from) && key === 'CUSTOM') continue;
    if (from === 'profitTarget' && !current.challenge) continue;
    const v = Number(body[from] ?? 0);
    if (v === 0) continue;
    if (!(v > 0)) throw bad(`${from} must be a positive number`);
    next[to] = from === 'maxExposurePct' ? v / 100 : v;
  }

  const p = next as unknown as Product;
  const changed = (Object.keys(next) as (keyof Product)[]).filter((k) => p[k] !== current[k]);
  if (changed.length === 0) return;

  // Only the changed values are checked, so one field can be edited on its own
  const has = (...k: (keyof Product)[]) => k.some((x) => changed.includes(x));
  if (has('maxLeverage', 'grossExposureMultiple') && !(Number.isInteger(p.maxLeverage) && Number.isInteger(p.grossExposureMultiple))) throw bad('Leverage must be a whole number and exposure a multiple of 100%');
  if (has('profitTargetPct', 'dailyLossPct', 'maxDrawdownPct', 'profitSplitPct') && [p.profitTargetPct, p.dailyLossPct, p.maxDrawdownPct, p.profitSplitPct].some((v) => v > 100)) throw bad('A percentage cannot be above 100');
  if (has('dailyLossPct', 'maxDrawdownPct') && p.dailyLossPct > p.maxDrawdownPct) throw bad('The daily loss limit cannot be larger than the max drawdown');
  if (key === 'CUSTOM' && has('multiplier', 'multiplierMin', 'multiplierMax') && !(p.multiplierMin! <= p.multiplier && p.multiplier <= p.multiplierMax!)) throw bad('Keep lowest <= base multiplier <= highest');
  if (has('maxAccountSize') && p.maxAccountSize! > MAX_ACTIVE_CAPITAL) throw bad(`Max account size cannot be above $${MAX_ACTIVE_CAPITAL} (total limit per trader)`);
  const highest = key === 'CUSTOM' ? p.multiplierMax! : p.multiplier;
  if (has('maxAccountSize', 'multiplier', 'multiplierMax') && PAYMENT_MIN * highest > p.maxAccountSize!) throw bad(`Max account size must be at least $${PAYMENT_MIN * highest} (lowest fee x multiplier)`);

  // Every change except on / off is a new rule version: existing purchases and accounts keep theirs
  if (changed.some((k) => k !== 'enabled')) p.version = current.version + 1;

  const data = Object.fromEntries(Object.entries(next).filter(([k, v]) => v !== (DEFAULTS[key] as unknown as Record<string, unknown>)[k])) as Prisma.InputJsonObject;
  await prisma.adminRecord.upsert({
    where: { resource_ref: { resource: RESOURCE, ref: key } },
    create: { resource: RESOURCE, ref: key, data },
    update: { data, version: { increment: 1 } },
  });
  await loadProducts();
}