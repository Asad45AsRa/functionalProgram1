import type { Market } from '@prisma/client';
import { prisma } from '../../config/prisma';
import { logger } from '../../config/logger';
import { ApiError } from '../../utils/api-error';
import { audit } from '../audit/audit.service';
import { fetchMetaAndAssetCtxs, fetchPerpMeta, type HlAsset, type HlAssetCtx } from './hyperliquid.client';
import { isSafeLogoUrl, resolveMarketLogo } from './market.logo';
import { MARKET_CATALOG, UNREVIEWED_DEFAULT, marketTypeFor, symbolOfAsset } from './market.catalog';
import { buildNewMarketData, exchangeFactsOf, syncMarkets } from './market.service';
import { displayPriceOf, priceFeed } from './price-feed';

// =====================================================================
// Admin market management (Admin > Market Management).
//  * Every Hyperliquid perpetual is stored by syncMarkets(); nothing is chosen through the environment.
//  * An admin VERIFIES a market, then ENABLES it. Only enabled markets get a live price feed and appear for traders.
//  * Exchange facts (tick, size step, decimals) always come from Hyperliquid and can not be edited here.
// =====================================================================

const MARKET_TYPE_LABEL: Record<string, string> = { CRYPTO: 'Crypto', EQUITY: 'Equity', COMMODITY: 'Commodity', INDEX: 'Index', FX: 'FX' };
const round2 = (n: number) => Math.round(n * 100) / 100;

// ------------------------------ Live Hyperliquid data ----------------------------
// One request returns the metadata and live context (price, volume, open interest) of EVERY contract, so it is cached for a few seconds.

export interface LiveMarket {
  asset: HlAsset;
  ctx?: HlAssetCtx;
}

let liveCache: { at: number; byName: Map<string, LiveMarket> } | null = null;
const LIVE_TTL_MS = 10_000;

export async function loadLiveMarkets(force = false): Promise<Map<string, LiveMarket> | null> {
  if (!force && liveCache && Date.now() - liveCache.at < LIVE_TTL_MS) return liveCache.byName;
  try {
    const { assets, ctxs } = await fetchMetaAndAssetCtxs();
    const byName = new Map<string, LiveMarket>();
    for (const asset of assets) byName.set(asset.name, { asset, ctx: ctxs.get(asset.name) });
    liveCache = { at: Date.now(), byName };
    return byName;
  } catch (err) {
    // The admin list still works from the database when Hyperliquid is slow or down
    logger.warn({ err }, 'Admin market list: Hyperliquid live data not available');
    return liveCache?.byName ?? null;
  }
}

// ------------------------------ Presentation ----------------------------

// Admin status words used by the console: enabled | disabled | halted | reduce-only
export function adminStatusOf(m: Pick<Market, 'isEnabled' | 'isHalted' | 'isCloseOnly'>): 'enabled' | 'disabled' | 'halted' | 'reduce-only' {
  if (m.isCloseOnly) return 'reduce-only';
  if (m.isHalted) return 'halted';
  return m.isEnabled ? 'enabled' : 'disabled';
}

export function presentAdminMarket(m: Market, live?: LiveMarket) {
  const tick = priceFeed.getPrice(m.symbol);
  const bookFresh = priceFeed.isBookFresh(m.symbol);
  const markFresh = priceFeed.isMarkFresh(m.symbol);
  const markPx = live?.ctx ? Number(live.ctx.markPx) : null;
  const prevDayPx = live?.ctx ? Number(live.ctx.prevDayPx) : null;
  const change24hPct = markPx && prevDayPx && prevDayPx > 0 ? round2(((markPx - prevDayPx) / prevDayPx) * 100) : null;
  const volume24h = live?.ctx ? Number(live.ctx.dayNtlVlm) : null;
  const openInterestUsd = live?.ctx && markPx ? round2(Number(live.ctx.openInterest) * markPx) : null;

  return {
    id: m.id,
    symbol: m.symbol,
    displayName: m.displayName ?? `${m.symbol}-PERP`,
    baseAsset: m.baseAsset,
    ...resolveMarketLogo(m),
    marketType: m.marketType,
    category: MARKET_TYPE_LABEL[m.marketType] ?? m.marketType,
    status: adminStatusOf(m),
    // Flat copies of the live numbers so the console table can show and sort them
    price: tick ? Number(displayPriceOf(tick).toString()) : markPx,
    change24hPct,
    volume24h: volume24h === null ? null : round2(volume24h),
    openInterestUsd,
    verified: m.isVerified,
    isEnabled: m.isEnabled,
    isHalted: m.isHalted,
    isCloseOnly: m.isCloseOnly,
    delistedAt: m.delistedAt,
    maxLeverage: m.maxLeverage,
    exchangeMaxLeverage: live?.asset.maxLeverage ?? null,
    maxNotionalUsd: m.maxNotionalUsd?.toString() ?? null,
    minNotionalUsd: m.minNotionalUsd.toString(),
    // Fee in percent (0.04 = 0.04%). null = the fee group default applies.
    fee: m.takerFeeRate ? round2(Number(m.takerFeeRate) * 10_000) / 100 : null,
    makerFeeRate: m.makerFeeRate?.toString() ?? null,
    takerFeeRate: m.takerFeeRate?.toString() ?? null,
    tickSize: Number(m.priceTick),
    minSize: Number(m.minSize),
    sizeDecimals: m.szDecimals,
    pricePrecision: m.pricePrecision,
    priceSource: 'Hyperliquid',
    hours: m.marketType === 'CRYPTO' ? '24/7' : 'See exchange',
    fundingMode: m.fundingSupported ? 'mirror' : 'off',
    // Circuit breaker move: shown by the console, the engine has no such rule yet
    breakerPct: '',
    fundingSupported: m.fundingSupported,
    requireMarkConfirm: m.requireMarkConfirm,
    riskTierVersion: m.riskTierVersion,
    live: {
      price: tick ? displayPriceOf(tick).toString() : (live?.ctx?.markPx ?? null),
      bid: tick?.bid?.toString() ?? null,
      ask: tick?.ask?.toString() ?? null,
      mark: tick?.mark?.toString() ?? live?.ctx?.markPx ?? null,
      oracle: tick?.oracle?.toString() ?? live?.ctx?.oraclePx ?? null,
      fundingRate: tick?.funding?.toString() ?? live?.ctx?.funding ?? null,
      change24hPct,
      volume24h: volume24h === null ? null : round2(volume24h),
      openInterestUsd,
      feedTracked: !!tick,
      bookFresh,
      markFresh,
      priceFresh: bookFresh && markFresh,
    },
    tradable: m.isEnabled && !m.isHalted && !m.isCloseOnly && bookFresh && markFresh,
    createdAt: m.createdAt,
    updatedAt: m.updatedAt,
    // The console sends this back as "ifVersion" so two admins can not overwrite each other
    version: m.updatedAt.getTime(),
  };
}

type AdminMarketView = ReturnType<typeof presentAdminMarket>;

// ------------------------------ List ----------------------------

export interface AdminMarketQuery {
  search?: string;
  status?: string;
  category?: string;
  verified?: string;
  sort?: 'volume' | 'symbol' | 'change' | 'openInterest' | 'leverage';
  page: number;
  pageSize: number;
}

export async function listAdminMarkets(q: AdminMarketQuery) {
  const [rows, live] = await Promise.all([prisma.market.findMany(), loadLiveMarkets()]);
  const all = rows.map((m) => presentAdminMarket(m, live?.get(m.hlKey)));

  const term = q.search?.trim().toLowerCase();
  const filtered = all.filter(
    (m) =>
      (!term || m.symbol.toLowerCase().includes(term) || m.displayName.toLowerCase().includes(term)) &&
      (!q.status || m.status === q.status) &&
      (!q.category || m.category.toLowerCase() === q.category.toLowerCase()) &&
      (q.verified === undefined || q.verified === '' || String(m.verified) === q.verified),
  );

  const sorters: Record<NonNullable<AdminMarketQuery['sort']>, (a: AdminMarketView, b: AdminMarketView) => number> = {
    volume: (a, b) => (b.live.volume24h ?? -1) - (a.live.volume24h ?? -1) || a.symbol.localeCompare(b.symbol),
    symbol: (a, b) => a.symbol.localeCompare(b.symbol),
    change: (a, b) => (b.live.change24hPct ?? -Infinity) - (a.live.change24hPct ?? -Infinity),
    openInterest: (a, b) => (b.live.openInterestUsd ?? -1) - (a.live.openInterestUsd ?? -1),
    leverage: (a, b) => b.maxLeverage - a.maxLeverage,
  };
  filtered.sort(sorters[q.sort ?? 'volume']);

  return {
    items: filtered.slice((q.page - 1) * q.pageSize, q.page * q.pageSize),
    total: filtered.length,
    page: q.page,
    pageSize: q.pageSize,
    // Counters for the header cards (always over ALL stored markets, not only the filtered page)
    summary: {
      total: all.length,
      enabled: all.filter((m) => m.status === 'enabled').length,
      verified: all.filter((m) => m.verified).length,
      disabled: all.filter((m) => m.status === 'disabled').length,
      halted: all.filter((m) => m.status === 'halted').length,
      reduceOnly: all.filter((m) => m.status === 'reduce-only').length,
      liveDataAvailable: !!live,
    },
  };
}

export async function exportAdminMarkets() {
  const { items } = await listAdminMarkets({ page: 1, pageSize: 100_000, sort: 'symbol' });
  return { items };
}

async function loadMarket(id: string) {
  const market = await prisma.market.findUnique({ where: { id } });
  if (!market) throw ApiError.notFound('Market not found');
  return market;
}

// One market with its exposure and recent admin history (detail drawer).
export async function getAdminMarket(id: string) {
  const market = await loadMarket(id);
  const [live, openPositions, tradersWithPositions, activeOrders, history] = await Promise.all([
    loadLiveMarkets(),
    prisma.position.count({ where: { marketId: id, status: 'OPEN' } }),
    prisma.position.findMany({ where: { marketId: id, status: 'OPEN' }, distinct: ['accountId'], select: { accountId: true } }),
    prisma.order.count({ where: { marketId: id, status: { in: ['NEW', 'PARTIALLY_FILLED'] } } }),
    prisma.auditLog.findMany({
      where: { entity: 'Market', entityId: id },
      include: { actor: { select: { email: true } } },
      orderBy: { createdAt: 'desc' },
      take: 30,
    }),
  ]);
  return {
    ...presentAdminMarket(market, live?.get(market.hlKey)),
    exposure: { openPositions, accountsWithPositions: tradersWithPositions.length, activeOrders },
    history: history.map((h) => ({ id: h.id, action: h.action, actor: h.actor?.email ?? 'system', at: h.createdAt, details: h.metadata })),
  };
}

// ------------------------------ Sync from Hyperliquid ----------------------------

// Preview only: nothing is written. "added" = on Hyperliquid but not stored yet.
export async function previewMarketSync() {
  const [assets, rows] = await Promise.all([fetchPerpMeta(), prisma.market.findMany()]);
  const bySymbol = new Map(rows.map((r) => [r.symbol, r]));
  const added: { symbol: string; category: string; maxLeverage: number }[] = [];
  const changed: { symbol: string; field: string; from: unknown; to: unknown }[] = [];
  let unchanged = 0;

  for (const asset of assets) {
    const row = bySymbol.get(symbolOfAsset(asset.name));
    if (!row) {
      if (asset.isDelisted) continue;
      const entry = MARKET_CATALOG[asset.name.toUpperCase()] ?? UNREVIEWED_DEFAULT;
      added.push({ symbol: symbolOfAsset(asset.name), category: MARKET_TYPE_LABEL[marketTypeFor(asset)], maxLeverage: Math.min(asset.maxLeverage, entry.maxLeverage) });
      continue;
    }
    const before = changed.length;
    const { priceTick } = exchangeFactsOf(asset);
    if (!priceTick.eq(row.priceTick)) changed.push({ symbol: row.symbol, field: 'tickSize', from: Number(row.priceTick), to: priceTick.toNumber() });
    if (asset.szDecimals !== row.szDecimals) changed.push({ symbol: row.symbol, field: 'sizeDecimals', from: row.szDecimals, to: asset.szDecimals });
    if (asset.maxLeverage < row.maxLeverage) changed.push({ symbol: row.symbol, field: 'maxLeverage', from: row.maxLeverage, to: asset.maxLeverage });
    if (asset.isDelisted && !row.isCloseOnly) changed.push({ symbol: row.symbol, field: 'status', from: adminStatusOf(row), to: 'reduce-only (delisted)' });
    if (changed.length === before) unchanged += 1;
  }
  return { added, changed, unchanged };
}

export async function applyMarketSync(actorId: string) {
  const synced = await syncMarkets();
  liveCache = null;
  await audit({ actorId, action: 'market.synced', entity: 'Market', metadata: { synced } });
  return { synced };
}

// An admin adds ONE market by hand (for example when the startup sync could not reach Hyperliquid).
// The market is created disabled and unverified like every other new market.
export async function addMarketFromHyperliquid(symbolInput: string, actorId: string) {
  const symbol = symbolInput.trim();
  const assets = await fetchPerpMeta();
  const asset = assets.find((a) => a.name.toUpperCase() === symbol.toUpperCase());
  if (!asset) throw ApiError.notFound(`Hyperliquid does not list a perpetual called "${symbol}"`);
  if (asset.isDelisted) throw ApiError.conflict('This contract is delisted on Hyperliquid');
  if (await prisma.market.findUnique({ where: { symbol: symbolOfAsset(asset.name) } })) throw ApiError.conflict('This market already exists');

  const market = await prisma.market.create({ data: buildNewMarketData(asset) });
  await audit({ actorId, action: 'market.added', entity: 'Market', entityId: market.id, metadata: { symbol: market.symbol } });
  return presentAdminMarket(market, (await loadLiveMarkets())?.get(market.hlKey));
}

// ------------------------------ Status actions ----------------------------

export type MarketAction = 'verify' | 'resume' | 'enable' | 'halt' | 'disable' | 'reduce-only';
export const MARKET_ACTIONS: MarketAction[] = ['verify', 'resume', 'enable', 'halt', 'disable', 'reduce-only'];

export async function runMarketAction(id: string, action: MarketAction, actorId: string, reason?: string) {
  const market = await loadMarket(id);
  let data: Parameters<typeof prisma.market.update>[0]['data'];

  switch (action) {
    case 'verify':
      if (market.isVerified) throw ApiError.conflict('This market is already verified');
      data = { isVerified: true };
      break;
    case 'resume':
    case 'enable':
      // An unverified market can never go live
      if (!market.isVerified) throw ApiError.conflict('Verify the market before enabling it.');
      if (market.delistedAt) throw ApiError.conflict('This contract is delisted on Hyperliquid and can not be enabled.');
      data = { isEnabled: true, isHalted: false, isCloseOnly: false };
      break;
    case 'halt':
      if (!reason || reason.trim().length < 3) throw ApiError.badRequest('Give a reason for halting the market.');
      data = { isHalted: true };
      break;
    case 'reduce-only':
      data = { isCloseOnly: true };
      break;
    case 'disable': {
      // Switching a market off while traders hold positions would leave them unable to close. Use reduce-only first.
      const [positions, orders] = await Promise.all([
        prisma.position.count({ where: { marketId: id, status: 'OPEN' } }),
        prisma.order.count({ where: { marketId: id, status: { in: ['NEW', 'PARTIALLY_FILLED'] } } }),
      ]);
      if (positions > 0 || orders > 0) {
        throw ApiError.conflict(`${positions} open position(s) and ${orders} working order(s) exist. Set the market to reduce-only until they are closed.`);
      }
      data = { isEnabled: false };
      break;
    }
    default:
      throw ApiError.notFound('Unknown market action');
  }

  const updated = await prisma.market.update({ where: { id }, data });
  // The live price feed follows the enabled state
  if (updated.isEnabled) priceFeed.track(updated.symbol, updated.hlKey);
  else priceFeed.untrack(updated.symbol);

  await audit({ actorId, action: `market.${action}`, entity: 'Market', entityId: id, metadata: { symbol: updated.symbol, ...(reason ? { reason } : {}) } });
  return presentAdminMarket(updated, (await loadLiveMarkets())?.get(updated.hlKey));
}

// ------------------------------ Edit ----------------------------

export interface MarketEditInput {
  ifVersion?: number;
  displayName?: string | null;
  logoUrl?: string | null;
  maxLeverage?: number;
  maxNotionalUsd?: number | null;
  minNotionalUsd?: number;
  // Percent of notional (0.04 = 0.04%). Sets maker and taker together. null = back to the fee group default.
  fee?: number | null;
  requireMarkConfirm?: boolean;
  fundingSupported?: boolean;
  marketType?: 'CRYPTO' | 'EQUITY' | 'COMMODITY' | 'INDEX' | 'FX';
  // The edit form also carries the status. A change is run as the matching action (verify rules and open-position guard apply).
  status?: 'enabled' | 'disabled' | 'halted' | 'reduce-only';
}

export async function updateAdminMarket(id: string, input: MarketEditInput, actorId: string) {
  const market = await loadMarket(id);
  if (input.ifVersion !== undefined && Number(input.ifVersion) !== market.updatedAt.getTime()) {
    throw ApiError.conflict('This record was changed by someone else. Reload and try again.');
  }

  const live = await loadLiveMarkets();
  const exchangeMax = live?.get(market.hlKey)?.asset.maxLeverage;
  if (input.maxLeverage !== undefined && exchangeMax !== undefined && input.maxLeverage > exchangeMax) {
    throw ApiError.badRequest(`Hyperliquid allows at most ${exchangeMax}x on ${market.symbol}.`);
  }
  if (input.logoUrl && !isSafeLogoUrl(input.logoUrl)) throw ApiError.badRequest('The logo must be an https image URL.');

  const data: Parameters<typeof prisma.market.update>[0]['data'] = {};
  if (input.displayName !== undefined) data.displayName = input.displayName?.trim() || null;
  if (input.logoUrl !== undefined) data.logoUrl = input.logoUrl?.trim() || null;
  if (input.maxLeverage !== undefined) data.maxLeverage = input.maxLeverage;
  if (input.maxNotionalUsd !== undefined) data.maxNotionalUsd = input.maxNotionalUsd;
  if (input.minNotionalUsd !== undefined) data.minNotionalUsd = input.minNotionalUsd;
  if (input.requireMarkConfirm !== undefined) data.requireMarkConfirm = input.requireMarkConfirm;
  if (input.fundingSupported !== undefined) data.fundingSupported = input.fundingSupported;
  if (input.marketType !== undefined) data.marketType = input.marketType;
  if (input.fee !== undefined) {
    const rate = input.fee === null ? null : input.fee / 100;
    data.makerFeeRate = rate;
    data.takerFeeRate = rate;
  }

  // Display-only edits (name, logo) do not start a new risk version. Limits and fees do (stored on every later fill).
  const limitsChanged = Object.keys(data).some((k) => k !== 'displayName' && k !== 'logoUrl');
  const updated = Object.keys(data).length
    ? await prisma.market.update({ where: { id }, data: { ...data, ...(limitsChanged ? { riskTierVersion: `admin-${Date.now()}` } : {}) } })
    : market;
  await audit({ actorId, action: 'market.updated', entity: 'Market', entityId: id, metadata: { symbol: updated.symbol, changes: JSON.parse(JSON.stringify(input)) } });

  // A status chosen in the edit form runs as the normal action (so "verify first" and the open-position guard still apply)
  if (input.status && input.status !== adminStatusOf(updated)) {
    const action: MarketAction = { enabled: 'resume', disabled: 'disable', halted: 'halt', 'reduce-only': 'reduce-only' }[input.status] as MarketAction;
    return runMarketAction(id, action, actorId, action === 'halt' ? 'Set from the market edit form' : undefined);
  }
  return presentAdminMarket(updated, live?.get(updated.hlKey));
}