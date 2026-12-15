// =====================================================================
// Market logos.
// Every Hyperliquid perpetual gets a logo URL the admin panel and the terminal can show.
//  1. An admin can set a custom logo on a market (Market.logoUrl). That value always wins.
//  2. Otherwise the logo comes from the Hyperliquid app icon host (one SVG per coin).
//  3. "logoFallbacks" lists extra icon hosts. The browser tries them in order when an image fails to load
//     (use the <img onError> handler), and shows a letter badge when all of them fail.
// Nothing here makes a network call: the functions only build URLs.
// =====================================================================

const HL_ICON_BASE = 'https://app.hyperliquid.xyz/coins';
const COMMUNITY_ICON_BASE = 'https://cdn.jsdelivr.net/gh/spothq/cryptocurrency-icons@master/svg/color';

// Hyperliquid prefixes some low-priced coins with "k" (1 kPEPE = 1000 PEPE). The community icon sets use the plain ticker.
function plainTicker(baseAsset: string): string {
  const clean = baseAsset.includes(':') ? baseAsset.split(':')[1] : baseAsset;
  return /^k[A-Z0-9]{2,}$/.test(clean) ? clean.slice(1) : clean;
}

export interface LogoInput {
  baseAsset: string;
  logoUrl?: string | null;
}

export function resolveMarketLogo(m: LogoInput): { logoUrl: string; logoFallbacks: string[]; logoIsCustom: boolean } {
  const ticker = plainTicker(m.baseAsset);
  const fallbacks = [
    // Same Hyperliquid host with the plain ticker (covers the "k" coins)
    `${HL_ICON_BASE}/${encodeURIComponent(ticker)}.svg`,
    `${COMMUNITY_ICON_BASE}/${encodeURIComponent(ticker.toLowerCase())}.svg`,
  ];
  if (m.logoUrl) return { logoUrl: m.logoUrl, logoFallbacks: fallbacks, logoIsCustom: true };
  const primary = `${HL_ICON_BASE}/${encodeURIComponent(m.baseAsset)}.svg`;
  return { logoUrl: primary, logoFallbacks: fallbacks.filter((u) => u !== primary), logoIsCustom: false };
}

// A custom logo must be a plain https image URL (no data: or javascript: URLs, no embedded credentials).
export function isSafeLogoUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && !u.username && !u.password && value.length <= 500;
  } catch {
    return false;
  }
}