import type { MarketType } from '@prisma/client';

// =====================================================================
// Reviewed market limits (the "market registry" defaults).
// Only values that are documented in the product spec live here. Nothing is guessed:
//  * a symbol that is NOT in this catalog is created DISABLED, with the 2x "other crypto" cap,
//    until an admin reviews and approves its leverage / notional limits;
//  * maxNotionalUsd = null means "no per-symbol cap" (the account-wide gross exposure rule still applies).
// The owner must confirm every row before launch. Admins can change them later in the admin panel.
// =====================================================================

export interface CatalogEntry {
  marketType: MarketType;
  // Leverage cap for this symbol (the lower of this value and Hyperliquid's own maximum is used)
  maxLeverage: number;
  // Max open notional (USD) per symbol and side, per account
  maxNotionalUsd: number | null;
  // Resting limit orders also need the mark price to cross the limit
  requireMarkConfirm?: boolean;
}

export const MARKET_CATALOG: Record<string, CatalogEntry> = {
  BTC: { marketType: 'CRYPTO', maxLeverage: 10, maxNotionalUsd: 1_000_000 },
  ETH: { marketType: 'CRYPTO', maxLeverage: 10, maxNotionalUsd: 1_000_000 },
  SOL: { marketType: 'CRYPTO', maxLeverage: 10, maxNotionalUsd: 300_000 },
  // Other launch-whitelist majors (spec section 5): 5x and 150,000 USD per symbol.
  // They are synced like every other market and stay disabled until an admin verifies and enables them.
  HYPE: { marketType: 'CRYPTO', maxLeverage: 5, maxNotionalUsd: 150_000 },
  XRP: { marketType: 'CRYPTO', maxLeverage: 5, maxNotionalUsd: 150_000 },
  DOGE: { marketType: 'CRYPTO', maxLeverage: 5, maxNotionalUsd: 150_000 },
  BNB: { marketType: 'CRYPTO', maxLeverage: 5, maxNotionalUsd: 150_000 },
  ADA: { marketType: 'CRYPTO', maxLeverage: 5, maxNotionalUsd: 150_000 },
  AVAX: { marketType: 'CRYPTO', maxLeverage: 5, maxNotionalUsd: 150_000 },
  LINK: { marketType: 'CRYPTO', maxLeverage: 5, maxNotionalUsd: 150_000 },
  LTC: { marketType: 'CRYPTO', maxLeverage: 5, maxNotionalUsd: 150_000 },
  DOT: { marketType: 'CRYPTO', maxLeverage: 5, maxNotionalUsd: 150_000 },
  BCH: { marketType: 'CRYPTO', maxLeverage: 5, maxNotionalUsd: 150_000 },
  SUI: { marketType: 'CRYPTO', maxLeverage: 5, maxNotionalUsd: 150_000 },
  TRX: { marketType: 'CRYPTO', maxLeverage: 5, maxNotionalUsd: 150_000 },
};

// Used for any symbol that has no reviewed catalog row.
export const UNREVIEWED_DEFAULT: CatalogEntry = { marketType: 'CRYPTO', maxLeverage: 2, maxNotionalUsd: null };

// Marks rows that already received the catalog limits (or were edited by an admin).
export const CATALOG_TIER_VERSION = 'catalog-1';
export const LEGACY_TIER_VERSION = 'v1';

// =====================================================================
// Category of a Hyperliquid contract.
// The main dex only lists crypto. Builder (HIP-3) dexes list stocks, commodities, indices and FX.
//  1. A reviewed catalog row always wins.
//  2. Otherwise the category label published by the dex deployer is used.
//  3. Otherwise a small ticker list is used as a best guess. The admin can change the category of any market in the console.
// =====================================================================

const STOCK_TICKERS = new Set(['TSLA', 'NVDA', 'AAPL', 'MSFT', 'AMZN', 'GOOGL', 'GOOG', 'META', 'COIN', 'HOOD', 'MSTR', 'PLTR', 'AMD', 'INTC', 'NFLX', 'ORCL', 'CRCL', 'BABA', 'TSM', 'SNDK', 'MU', 'URNM']);
const COMMODITY_TICKERS = new Set(['GOLD', 'SILVER', 'XAU', 'XAG', 'OIL', 'WTI', 'BRENTOIL', 'CL', 'COPPER', 'NATGAS', 'PLATINUM', 'PALLADIUM', 'URANIUM']);
const INDEX_TICKERS = new Set(['SPX', 'US500', 'NDX', 'USTECH', 'XYZ100', 'DJI', 'JP225', 'KR200', 'SMALL2000', 'USA500', 'MAG7']);
const FX_TICKERS = new Set(['EUR', 'JPY', 'GBP', 'DXY', 'USDJPY', 'EURUSD', 'GBPUSD', 'USDKRW', 'AUD', 'CHF', 'USDCNH']);

export function marketTypeFor(asset: { name: string; category?: string }): MarketType {
  const reviewed = MARKET_CATALOG[asset.name.toUpperCase()];
  if (reviewed) return reviewed.marketType;

  const label = (asset.category ?? '').toLowerCase();
  if (label) {
    if (/stock|equit|share/.test(label)) return 'EQUITY';
    if (/commod|metal|energy|oil|gold/.test(label)) return 'COMMODITY';
    if (/index|indices|etf/.test(label)) return 'INDEX';
    if (/fx|forex|currenc/.test(label)) return 'FX';
    if (/crypto/.test(label)) return 'CRYPTO';
  }

  // Not a builder-dex coin: the main dex is crypto only
  if (!asset.name.includes(':')) return 'CRYPTO';
  const ticker = asset.name.split(':')[1].toUpperCase();
  if (STOCK_TICKERS.has(ticker)) return 'EQUITY';
  if (COMMODITY_TICKERS.has(ticker)) return 'COMMODITY';
  if (INDEX_TICKERS.has(ticker)) return 'INDEX';
  if (FX_TICKERS.has(ticker)) return 'FX';
  return 'CRYPTO';
}

// Symbol stored in our database for a Hyperliquid contract.
// Builder-dex names ("xyz:TSLA") are stored in upper case ("XYZ:TSLA") because every lookup upper-cases the symbol;
// the exact Hyperliquid key stays in Market.hlKey. Main-dex symbols are stored exactly as before.
export function symbolOfAsset(name: string): string {
  return name.includes(':') ? name.toUpperCase() : name;
}