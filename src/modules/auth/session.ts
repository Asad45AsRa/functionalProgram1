import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Prisma, User } from '@prisma/client';
import { env, isProd } from '../../config/env';
import { prisma } from '../../config/prisma';
import { generateToken, sha256 } from '../../utils/crypto';
import { signAccessToken } from '../../utils/tokens';

// =====================================================================
// Cookie sessions. The frontend never sees a token: the backend sets two
// httpOnly cookies per app and refreshes them silently.
//   customer app (trader + affiliate):  pp_at / pp_rt
//   admin panel:                        pp_admin_at / pp_admin_rt
// Separate names so one browser can be signed in to both without clashes.
// =====================================================================

export type App = 'customer' | 'admin';

const NAMES: Record<App, { access: string; refresh: string }> = {
  customer: { access: 'pp_at', refresh: 'pp_rt' },
  admin: { access: 'pp_admin_at', refresh: 'pp_admin_rt' },
};

const DAY_MS = 24 * 60 * 60 * 1000;
const secure = env.COOKIE_SECURE ? env.COOKIE_SECURE === 'true' : isProd || env.COOKIE_SAMESITE === 'none';

function baseCookie() {
  return {
    httpOnly: true,
    secure,
    sameSite: env.COOKIE_SAMESITE,
    domain: env.COOKIE_DOMAIN || undefined,
    path: '/',
  } as const;
}

/** Which app a request belongs to (admin API paths use the admin cookies). */
export const appOf = (req: FastifyRequest): App => (req.url.startsWith('/api/v1/admin') ? 'admin' : 'customer');

export const readAccessCookie = (req: FastifyRequest, app: App) => req.cookies?.[NAMES[app].access];
export const readRefreshCookie = (req: FastifyRequest, app: App) => req.cookies?.[NAMES[app].refresh];
export const hasSessionCookie = (req: FastifyRequest) =>
  Object.values(NAMES).some((n) => req.cookies?.[n.access] || req.cookies?.[n.refresh]);

/** Creates a session (refresh token row + both cookies). */
export async function startSession(req: FastifyRequest, reply: FastifyReply, user: User, app: App, mfaVerified: boolean) {
  const refresh = generateToken(48);
  const expiresAt = new Date(Date.now() + env.REFRESH_TOKEN_TTL_DAYS * DAY_MS);
  const userAgent = (req.headers['user-agent'] ?? '').slice(0, 300) || null;
  // One session per device: signing in again replaces the old session instead of adding a row to "Active devices".
  // Same browser = the refresh cookie it still sends. Customer app also: same user agent + IP (cookie lost or cleared).
  // Admin sessions (mfaVerified) are never replaced by a customer sign-in.
  const oldRaw = readRefreshCookie(req, app);
  const sameDevice: Prisma.RefreshTokenWhereInput[] = [];
  if (oldRaw) sameDevice.push({ tokenHash: sha256(oldRaw) });
  if (app === 'customer') sameDevice.push({ userAgent, ip: req.ip, mfaVerified: false });
  const row = await prisma.$transaction(async (tx) => {
    if (sameDevice.length) await tx.refreshToken.updateMany({ where: { userId: user.id, revokedAt: null, OR: sameDevice }, data: { revokedAt: new Date() } });
    return tx.refreshToken.create({ data: { userId: user.id, tokenHash: refresh.hash, mfaVerified, expiresAt, userAgent, ip: req.ip } });
  });
  setCookies(reply, app, accessFor({ sub: user.id, role: user.role, mfa: mfaVerified, sid: row.id }, expiresAt), refresh.raw, expiresAt);
}

// The access token lives as long as its session (REFRESH_TOKEN_TTL_DAYS, 30 days from sign-in), so a signed-in browser
// is not bounced to a refresh every few minutes. Sign-out of one device is still immediate: the token carries its session id.
const accessFor = (payload: Parameters<typeof signAccessToken>[0], sessionExpires: Date) =>
  signAccessToken(payload, Math.max(1, Math.floor((sessionExpires.getTime() - Date.now()) / 1000)));

function setCookies(reply: FastifyReply, app: App, access: string, refresh: string, refreshExpires: Date) {
  reply.setCookie(NAMES[app].access, access, { ...baseCookie(), expires: refreshExpires });
  reply.setCookie(NAMES[app].refresh, refresh, { ...baseCookie(), expires: refreshExpires });
}

export function clearCookies(reply: FastifyReply, app: App) {
  reply.clearCookie(NAMES[app].access, baseCookie());
  reply.clearCookie(NAMES[app].refresh, baseCookie());
}

/**
 * Silent refresh: when the access cookie is missing/expired but the refresh cookie is valid,
 * rotate the refresh token and set new cookies. Returns the user id, or null.
 */
export async function refreshFromCookie(req: FastifyRequest, reply: FastifyReply, app: App) {
  const raw = readRefreshCookie(req, app);
  if (!raw) return null;
  const record = await prisma.refreshToken.findUnique({ where: { tokenHash: sha256(raw) }, include: { user: true } });
  const now = new Date();
  if (!record || record.revokedAt || record.expiresAt < now || !record.user.isActive || record.user.deletedAt) {
    clearCookies(reply, app);
    return null;
  }
  // A staff refresh cookie must never sign into the customer app and vice versa.
  if ((app === 'admin') !== (record.user.role !== 'USER')) {
    clearCookies(reply, app);
    return null;
  }
  if (record.user.tokensValidAfter && record.createdAt < record.user.tokensValidAfter) {
    clearCookies(reply, app);
    return null;
  }

  const next = generateToken(48);
  const [, created] = await prisma.$transaction([
    prisma.refreshToken.update({ where: { id: record.id }, data: { revokedAt: now } }),
    prisma.refreshToken.create({
      data: {
        userId: record.userId,
        tokenHash: next.hash,
        mfaVerified: record.mfaVerified,
        expiresAt: record.expiresAt, // rotation keeps the original session lifetime
        userAgent: record.userAgent,
        ip: req.ip,
        lastUsedAt: now,
      },
    }),
  ]);
  setCookies(
    reply,
    app,
    accessFor({ sub: record.user.id, role: record.user.role, mfa: record.mfaVerified, sid: created.id }, record.expiresAt),
    next.raw,
    record.expiresAt,
  );
  return { userId: record.userId, mfaVerified: record.mfaVerified, sessionHash: next.hash };
}

/** Revokes the current session (logout). */
export async function endSession(req: FastifyRequest, reply: FastifyReply, app: App) {
  const raw = readRefreshCookie(req, app);
  if (raw) {
    await prisma.refreshToken.updateMany({ where: { tokenHash: sha256(raw), revokedAt: null }, data: { revokedAt: new Date() } });
  }
  clearCookies(reply, app);
}

/** Hash of this request's refresh cookie, to mark "current device" in the sessions list. */
export const currentSessionHash = (req: FastifyRequest, app: App) => {
  const raw = readRefreshCookie(req, app);
  return raw ? sha256(raw) : null;
};

/** Short device label from a user agent, e.g. "Windows · Chrome". */
export function deviceLabel(ua: string | null): string {
  if (!ua) return 'Unknown device';
  const os = /Windows/.test(ua) ? 'Windows' : /iPhone|iPad/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : /Mac OS X/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : 'Other';
  const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  return `${os} · ${browser}`;
}

/** Signs a user out everywhere and invalidates every access token already issued. */
export async function revokeAllSessions(userId: string) {
  const now = new Date();
  await prisma.$transaction([
    prisma.refreshToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: now } }),
    prisma.user.update({ where: { id: userId }, data: { tokensValidAfter: now } }),
  ]);
}
