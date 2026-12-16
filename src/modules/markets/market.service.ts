import type { Prisma } from '@prisma/client';
import { Decimal } from '../../utils/decimal';
import { prisma } from '../../config/prisma';
import { logger } from '../../config/logger';
import { ApiError } from '../../utils/api-error';
import { fetchPerpMeta, type HlAsset } from './hyperliquid.client';
import { CATALOG_TIER_VERSION, LEGACY_TIER_VERSION, MARKET_CATALOG, UNREVIEWED_DEFAULT, marketTypeFor, symbolOfAsset } from './market.catalog';
import { resolveMarketLogo } from './market.logo';
import { displayPriceOf, priceFeed, type TrackedMarket } from './price-feed';


// Exchange facts of one Hyperliquid perpetual (decimals, tick, step). They always come from the exchange, never from an admin.
export function exchangeFactsOf(asset: HlAsset) {
  // Hyperliquid perps allow at most (6 - szDecimals) price decimals
  const pricePrecision = Math.max(0, 6 - asset.szDecimals);
  const sizeStep = new Decimal(10).pow(-asset.szDecimals);
  const priceTick = new Decimal(10).pow(-pricePrecision);
  return { pricePrecision, sizeStep, priceTick };
}

// Row data for a market that is not in the database yet.
// A new market is ALWAYS created disabled and unverified: only an admin can approve it (Admin > Market Management).
//  * A symbol with a reviewed catalog row gets the catalog limits.
//  * A symbol without one gets the 2x "other crypto" cap until an admin reviews it.
export function buildNewMarketData(asset: HlAsset): Prisma.MarketCreateInput {
  const { pricePrecision, sizeStep, priceTick } = exchangeFactsOf(asset);
  const reviewed = MARKET_CATALOG[asset.name.toUpperCase()];
  const entry = reviewed ?? UNREVIEWED_DEFAULT;
  return {
    symbol: symbolOfAsset(asset.name),
    baseAsset: asset.name,
    hlKey: asset.name,
    // Crypto, stocks, commodities, indices or FX (see marketTypeFor)
    marketType: marketTypeFor(asset),
    szDecimals: asset.szDecimals,
    pricePrecision,
    priceTick: priceTick.toFixed(),
    sizeStep: sizeStep.toFixed(),
    minSize: sizeStep.toFixed(),
    maxLeverage: Math.min(asset.maxLeverage, entry.maxLeverage),
    maxNotionalUsd: entry.maxNotionalUsd,
    requireMarkConfirm: entry.requireMarkConfirm ?? false,
    riskTierVersion: reviewed ? CATALOG_TIER_VERSION : LEGACY_TIER_VERSION,
    isEnabled: false,
    isVerified: false,
  };
}

// Reads Hyperliquid metadata and saves EVERY listed perpetual in our DB (market registry).
// There is no symbol list in the environment any more: the admin panel decides which markets traders can use.
//  * New rows are created disabled and unverified (see buildNewMarketData).
//  * Existing rows keep their admin settings (enabled / halted / limits / fees / logo). Only exchange
//    facts (decimals, tick, step) are refreshed. A lower Hyperliquid leverage limit always wins.
//  * A contract that Hyperliquid delisted (or no longer lists) becomes CLOSE-ONLY.
// Returns the number of live contracts that were synced.
export async function syncMarkets() {
  const assets = await fetchPerpMeta();
  let synced = 0;
  const listed = new Set<string>();

  for (const asset of assets) {
    const symbol = asset.name.toUpperCase();
    const storedSymbol = symbolOfAsset(asset.name);
    listed.add(storedSymbol);

    // Delisted: no new exposure, existing positions may still be closed. A delisted symbol we never stored is skipped.
    if (asset.isDelisted) {
      const result = await prisma.market.updateMany({
        where: { symbol: storedSymbol, isCloseOnly: false },
        data: { isCloseOnly: true, delistedAt: new Date(), riskTierVersion: `delisted-${Date.now()}` },
      });
      if (result.count > 0) logger.warn({ symbol }, 'Market is delisted on Hyperliquid, switched to close-only');
      continue;
    }

    const { pricePrecision, sizeStep, priceTick } = exchangeFactsOf(asset);
    const reviewed = MARKET_CATALOG[symbol];
    const entry = reviewed ?? UNREVIEWED_DEFAULT;
    const leverageCap = Math.min(asset.maxLeverage, entry.maxLeverage);

    const existing = await prisma.market.findUnique({ where: { symbol: storedSymbol } });

    if (!existing) {
      await prisma.market.create({ data: buildNewMarketData(asset) });
    } else {
      const lowerLeverage = Math.min(existing.maxLeverage, asset.maxLeverage);
      // Rows created by an older version have no reviewed limits yet: apply the catalog once
      const adoptCatalog = !!reviewed && existing.riskTierVersion === LEGACY_TIER_VERSION && existing.maxNotionalUsd === null;

      await prisma.market.update({
        where: { id: existing.id },
        data: {
          hlKey: asset.name,
          szDecimals: asset.szDecimals,
          pricePrecision,
          priceTick: priceTick.toFixed(),
          sizeStep: sizeStep.toFixed(),
          minSize: sizeStep.toFixed(),
          // Back from delisted
          ...(existing.delistedAt ? { delistedAt: null, isCloseOnly: false } : {}),
          ...(adoptCatalog
            ? {
                marketType: marketTypeFor(asset),
                maxLeverage: leverageCap,
                maxNotionalUsd: entry.maxNotionalUsd,
                requireMarkConfirm: entry.requireMarkConfirm ?? false,
                riskTierVersion: CATALOG_TIER_VERSION,
              }
            : lowerLeverage < existing.maxLeverage
              ? { maxLeverage: lowerLeverage, riskTierVersion: `hl-limit-${Date.now()}` }
              : {}),
        },
      });
    }
    synced++;
  }

  // A stored contract that Hyperliquid no longer lists at all becomes close-only too.
  // Safety guard: a tiny answer is treated as a broken response, so one bad reply can never switch every market to close-only.
  if (assets.length >= 20) {
    // Main-dex contracts (no "dex:" prefix)
    const gone = await prisma.market.updateMany({
      where: { isCloseOnly: false, symbol: { notIn: [...listed] }, NOT: { hlKey: { contains: ':' } } },
      data: { isCloseOnly: true, delistedAt: new Date(), riskTierVersion: `delisted-${Date.now()}` },
    });
    if (gone.count > 0) logger.warn({ count: gone.count }, 'Stored markets are no longer listed on Hyperliquid, switched to close-only');

    // Builder-dex contracts: only judged for dexes that answered in THIS sync, so one dex that is temporarily
    // unreachable can never switch its markets to close-only.
    const answeredDexes = [...new Set(assets.map((a) => a.dex).filter((d): d is string => !!d))];
    if (answeredDexes.length > 0) {
      const goneDex = await prisma.market.updateMany({
        where: { isCloseOnly: false, symbol: { notIn: [...listed] }, OR: answeredDexes.map((d) => ({ hlKey: { startsWith: `${d}:` } })) },
        data: { isCloseOnly: true, delistedAt: new Date(), riskTierVersion: `delisted-${Date.now()}` },
      });
      if (goneDex.count > 0) logger.warn({ count: goneDex.count }, 'Stored builder-dex markets are no longer listed, switched to close-only');
    }
  }

  logger.info({ synced }, 'Markets synced from Hyperliquid');
  return synced;
}

export async function getEnabledSymbols(): Promise<string[]> {
  const rows = await prisma.market.findMany({ where: { isEnabled: true }, select: { symbol: true } });
  return rows.map((r) => r.symbol);
}

// Symbol + exact Hyperliquid coin key, used to start the price feed.
export async function getTrackedMarkets(): Promise<TrackedMarket[]> {
  const rows = await prisma.market.findMany({ where: { isEnabled: true }, select: { symbol: true, hlKey: true } });
  return rows.map((r) => ({ symbol: r.symbol, coin: r.hlKey }));
}

type MarketRow = Awaited<ReturnType<typeof prisma.market.findFirstOrThrow>>;

// Public shape of one market with its live data. "tradable" is the single flag the UI needs.
export function presentMarket(m: MarketRow) {
  const tick = priceFeed.getPrice(m.symbol);
  const bookFresh = priceFeed.isBookFresh(m.symbol);
  const markFresh = priceFeed.isMarkFresh(m.symbol);
  return {
    symbol: m.symbol,
    displayName: m.displayName ?? `${m.symbol}-PERP`,
    ...resolveMarketLogo(m),
    marketType: m.marketType,
    maxLeverage: m.maxLeverage,
    maxNotionalUsd: m.maxNotionalUsd?.toString() ?? null,
    minNotionalUsd: m.minNotionalUsd.toString(),
    szDecimals: m.szDecimals,
    pricePrecision: m.pricePrecision,
    priceTick: m.priceTick.toString(),
    sizeStep: m.sizeStep.toString(),
    minSize: m.minSize.toString(),
    isHalted: m.isHalted,
    isCloseOnly: m.isCloseOnly,
    fundingSupported: m.fundingSupported,
    price: tick ? displayPriceOf(tick).toString() : null,
    bid: tick?.bid?.toString() ?? null,
    ask: tick?.ask?.toString() ?? null,
    mark: tick?.mark?.toString() ?? null,
    oracle: tick?.oracle?.toString() ?? null,
    fundingRate: tick?.funding?.toString() ?? null,
    bookFresh,
    markFresh,
    // Trading is blocked while the price is stale
    priceFresh: bookFresh && markFresh,
    tradable: m.isEnabled && !m.isHalted && !m.isCloseOnly && bookFresh && markFresh,
    updatedAt: tick?.ts ?? null,
  };
}

// Public market list with the live price attached.
export async function listMarkets() {
  const markets = await prisma.market.findMany({ where: { isEnabled: true }, orderBy: { symbol: 'asc' } });
  return markets.map(presentMarket);
}

export async function getMarketOrThrow(symbol: string) {
  const market = await prisma.market.findUnique({ where: { symbol: symbol.toUpperCase() } });
  if (!market || !market.isEnabled) throw ApiError.notFound('Market not available');
  return market;
}