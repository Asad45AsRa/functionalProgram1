import { initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { createHmac, randomInt, timingSafeEqual } from 'crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Portal, Prisma, User } from '@prisma/client';
import { env, fixedLoginCode } from '../../config/env';
import { prisma } from '../../config/prisma';
import { logger } from '../../config/logger';
import { ApiError } from '../../utils/api-error';
import { generateReferralCode } from '../../utils/crypto';
import { emailTemplates, sendEmail } from '../../services/email.service';
import { audit } from '../audit/audit.service';
import { onReferralSignup } from '../affiliates/affiliates.service';
import { loadAccess } from '../rbac/rbac.service';
import { currentSessionHash, deviceLabel, endSession, revokeAllSessions, startSession } from './session';

// =====================================================================
// Customer authentication (trader + affiliate). Passwordless:
//   1. POST /auth/email/start   -> 6-digit code by email
//   2. POST /auth/email/verify  -> signs in (creates the account on first use)
//   3. PATCH /auth/profile      -> username + avatar (onboarding steps 3 and 4)
// or POST /auth/google. Staff use /admin/auth (password + 2FA).
// =====================================================================

const CODE_TTL_MS = 10 * 60 * 1000;
export const RESEND_COOLDOWN_S = 60;
const MAX_ATTEMPTS = 5;

type SignupMeta = { portal: Portal; referralCode?: string; platform?: string; handle?: string };

const hashCode = (email: string, code: string) => createHmac('sha256', env.JWT_REFRESH_SECRET).update(`${email}:${code}`).digest('hex');

export function publicUser(u: User) {
  return {
    id: u.id,
    email: u.email,
    username: u.username,
    avatar: u.avatar,
    leaderboardPublic: u.leaderboardPublic,
    portals: u.portals,
    referralCode: u.referralCode,
    signupPlatform: u.signupPlatform,
    signupHandle: u.signupHandle,
    createdAt: u.createdAt,
  };
}

const needsProfile = (u: User) => !u.username || !u.avatar;

// ------------------------------ Email code ------------------------------

async function issueCode(emailAddr: string, meta: SignupMeta) {
  const last = await prisma.loginCode.findFirst({ where: { email: emailAddr }, orderBy: { createdAt: 'desc' } });
  if (last && Date.now() - last.createdAt.getTime() < RESEND_COOLDOWN_S * 1000) {
    const wait = Math.ceil(RESEND_COOLDOWN_S - (Date.now() - last.createdAt.getTime()) / 1000);
    throw new ApiError(429, 'RESEND_COOLDOWN', `Please wait ${wait}s before requesting a new code`, { retryInSeconds: wait });
  }

  const existing = await prisma.user.findUnique({ where: { email: emailAddr } });
  // Staff, suspended and deleted accounts never get a customer code. Same response, so emails are not revealed.
  const allowed = !existing || (existing.role === 'USER' && existing.isActive && !existing.deletedAt);

  // Testing: FIXED_LOGIN_CODE (never in production) makes every code the same, e.g. 654321.
  const code = fixedLoginCode ?? String(randomInt(0, 1_000_000)).padStart(6, '0');
  await prisma.loginCode.create({
    data: { email: emailAddr, codeHash: hashCode(emailAddr, code), meta: meta as unknown as Prisma.InputJsonValue, expiresAt: new Date(Date.now() + CODE_TTL_MS) },
  });
  if (allowed) await sendEmail({ to: emailAddr, ...emailTemplates.loginCode(code, await handleOf(emailAddr)) });
  return { ok: true, resendInSeconds: RESEND_COOLDOWN_S, expiresInSeconds: CODE_TTL_MS / 1000 };
}

export const startEmailSignIn = (input: { email: string } & SignupMeta) =>
  issueCode(input.email, { portal: input.portal, referralCode: input.referralCode, platform: input.platform, handle: input.handle });

export async function resendEmailCode(emailAddr: string) {
  // Keeps what the first form sent (portal, referral, platform, handle).
  const last = await prisma.loginCode.findFirst({ where: { email: emailAddr }, orderBy: { createdAt: 'desc' } });
  if (!last) throw ApiError.badRequest('Start again with your email');
  return issueCode(emailAddr, (last.meta as unknown as SignupMeta) ?? { portal: 'TRADER' });
}

export async function verifyEmailCode(req: FastifyRequest, reply: FastifyReply, emailAddr: string, code: string) {
  const record = await prisma.loginCode.findFirst({
    where: { email: emailAddr, usedAt: null, expiresAt: { gt: new Date() } },
    orderBy: { createdAt: 'desc' },
  });
  if (!record) throw ApiError.badRequest('This code has expired. Request a new one.');
  if (record.attempts >= MAX_ATTEMPTS) throw new ApiError(429, 'TOO_MANY_ATTEMPTS', 'Too many wrong codes. Request a new one.');

  const expected = Buffer.from(record.codeHash, 'hex');
  const given = Buffer.from(hashCode(emailAddr, code), 'hex');
  if (!timingSafeEqual(expected, given)) {
    await prisma.loginCode.update({ where: { id: record.id }, data: { attempts: { increment: 1 } } });
    throw new ApiError(400, 'BAD_CODE', 'That code is not correct.');
  }
  await prisma.loginCode.updateMany({ where: { email: emailAddr, usedAt: null }, data: { usedAt: new Date() } });

  const { user, isNewUser } = await signInOrCreate(emailAddr, record.meta as unknown as SignupMeta, {});
  // Checked before the new session is saved, so it is compared with the earlier sign-ins only
  const newDevice = isNewUser ? null : await newDeviceOf(user.id, req.headers['user-agent']);
  await startSession(req, reply, user, 'customer', false);
  await audit({ actorId: user.id, action: isNewUser ? 'auth.signup.email' : 'auth.login.email', ip: req.ip });
  if (newDevice) {
    const time = `${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`;
    const portal = (record.meta as unknown as SignupMeta | null)?.portal === 'AFFILIATE' ? 'AFFILIATE' : 'TRADER';
    void sendEmail({ to: emailAddr, ...emailTemplates.newLogin(`${newDevice} | ${time}`, portal) });
  }
  return { user: publicUser(user), isNewUser, needsProfile: needsProfile(user) };
}

// The name in "Hey @...": the username, or the first part of the email address before one is chosen
async function handleOf(email: string): Promise<string> {
  const user = await prisma.user.findUnique({ where: { email }, select: { username: true } }).catch(() => null);
  return user?.username ?? email.split('@')[0]!;
}

// The device label (for example "Windows · Chrome") when this user has signed in before, but never on this kind of device.
// Null for a known device, and when there is no earlier session to compare with. Never blocks the sign-in.
async function newDeviceOf(userId: string, userAgent: string | undefined): Promise<string | null> {
  try {
    const earlier = await prisma.refreshToken.findMany({ where: { userId }, select: { userAgent: true }, distinct: ['userAgent'] });
    if (earlier.length === 0) return null;
    const device = deviceLabel(userAgent ?? null);
    return earlier.some((s) => deviceLabel(s.userAgent) === device) ? null : device;
  } catch (err) {
    logger.warn({ err, userId }, 'New device check failed');
    return null;
  }
}

// ------------------------------ Staff email code ------------------------------

// Stored under a prefixed key, so customer sign-in codes can never mix with staff codes.
const staffCodeKey = (emailAddr: string) => `admin:${emailAddr}`;

// Called after the staff password was accepted
export async function sendAdminLoginCode(emailAddr: string) {
  const key = staffCodeKey(emailAddr);
  const last = await prisma.loginCode.findFirst({ where: { email: key, usedAt: null }, orderBy: { createdAt: 'desc' } });
  // A code sent a moment ago is still valid, so no second email is sent
  if (last && Date.now() - last.createdAt.getTime() < RESEND_COOLDOWN_S * 1000) return;

  const code = fixedLoginCode ?? String(randomInt(0, 1_000_000)).padStart(6, '0');
  await prisma.loginCode.create({
    data: { email: key, codeHash: hashCode(key, code), expiresAt: new Date(Date.now() + CODE_TTL_MS) },
  });
  await sendEmail({ to: emailAddr, ...emailTemplates.loginCode(code, await handleOf(emailAddr)) });
}

export async function verifyAdminLoginCode(emailAddr: string, code: string): Promise<boolean> {
  const key = staffCodeKey(emailAddr);
  const record = await prisma.loginCode.findFirst({
    where: { email: key, usedAt: null, expiresAt: { gt: new Date() } },
    orderBy: { createdAt: 'desc' },
  });
  if (!record || record.attempts >= MAX_ATTEMPTS) return false;

  if (!timingSafeEqual(Buffer.from(record.codeHash, 'hex'), Buffer.from(hashCode(key, code), 'hex'))) {
    await prisma.loginCode.update({ where: { id: record.id }, data: { attempts: { increment: 1 } } });
    return false;
  }
  await prisma.loginCode.updateMany({ where: { email: key, usedAt: null }, data: { usedAt: new Date() } });
  return true;
}

// ------------------------------ Google ------------------------------

// The Firebase app only needs the project id to verify ID tokens (no service account key).
const firebaseApp = env.FIREBASE_PROJECT_ID ? initializeApp({ projectId: env.FIREBASE_PROJECT_ID }) : null;

// Google button: Firebase proves which Google email was picked, then the usual 6-digit code is emailed.
// The session is created by /auth/email/verify, the same as the email flow.
export async function signInWithGoogle(input: { credential: string } & SignupMeta) {
  if (!firebaseApp) throw new ApiError(503, 'GOOGLE_DISABLED', 'Google sign-in is not configured yet');

  // Checks the signature, expiry, issuer and that the token belongs to our Firebase project.
  const token = await getAuth(firebaseApp)
    .verifyIdToken(input.credential)
    .catch(() => null);
  if (!token?.email || !token.email_verified || token.firebase.sign_in_provider !== 'google.com') {
    throw ApiError.unauthorized('Google sign-in failed. Try again.');
  }

  const emailAddr = token.email.toLowerCase();
  const sent = await startEmailSignIn({ ...input, email: emailAddr });
  return { ...sent, email: emailAddr };
}

// ------------------------------ Shared ------------------------------

async function signInOrCreate(emailAddr: string, meta: SignupMeta, extra: { googleSub?: string }) {
  const existing = await prisma.user.findUnique({ where: { email: emailAddr } });
  if (existing) {
    if (existing.role !== 'USER') throw ApiError.forbidden('Staff accounts sign in on the admin console');
    if (!existing.isActive || existing.deletedAt) throw ApiError.forbidden('This account is suspended. Contact support.');
    if (extra.googleSub && existing.googleSub && existing.googleSub !== extra.googleSub) {
      throw ApiError.forbidden('This email is linked to a different Google account');
    }

    // Signing in through a flow joins that dashboard (e.g. a trader using /affiliates/join),
    // unless an admin has set this customer's portals by hand.
    const addPortal = !existing.portalsManagedByAdmin && !existing.portals.includes(meta.portal);
    const user = await prisma.user.update({
      where: { id: existing.id },
      data: {
        lastLoginAt: new Date(),
        emailVerified: true,
        emailVerifiedAt: existing.emailVerifiedAt ?? new Date(),
        ...(extra.googleSub && !existing.googleSub ? { googleSub: extra.googleSub } : {}),
        ...(addPortal ? { portals: { push: meta.portal } } : {}),
        ...(meta.portal === 'AFFILIATE' && meta.platform && !existing.signupPlatform ? { signupPlatform: meta.platform, signupHandle: meta.handle?.replace(/^@/, '') } : {}),
      },
    });
    return { user, isNewUser: false };
  }

  const referrer = meta.referralCode
    ? await prisma.user.findUnique({ where: { referralCode: meta.referralCode.toUpperCase() } })
    : null;
  const user = await prisma.user.create({
    data: {
      email: emailAddr,
      role: 'USER',
      portals: [meta.portal],
      emailVerified: true,
      emailVerifiedAt: new Date(),
      referralCode: generateReferralCode(),
      referredById: referrer?.role === 'USER' ? referrer.id : undefined,
      signupPlatform: meta.portal === 'AFFILIATE' ? meta.platform : undefined,
      signupHandle: meta.portal === 'AFFILIATE' ? meta.handle?.replace(/^@/, '') : undefined,
      googleSub: extra.googleSub,
      lastLoginAt: new Date(),
    },
  });
  // Affiliate program: tell the referrer and re-check their level (best effort, never blocks the sign-up)
  if (user.referredById) void onReferralSignup(user.referredById, user.id);
  // Welcome email, first sign-up only (sendEmail never throws)
  void sendEmail({ to: emailAddr, ...emailTemplates.welcome(meta.portal === 'AFFILIATE' ? 'AFFILIATE' : 'TRADER', user.referralCode, user.username ?? emailAddr.split('@')[0]) });
  return { user, isNewUser: true };
}

export async function getMe(userId: string) {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
  return { user: publicUser(user), needsProfile: needsProfile(user), access: await loadAccess(userId) };
}

export async function updateProfile(userId: string, input: { username?: string; avatar?: string; leaderboardPublic?: boolean }) {
  if (input.username) {
    const taken = await prisma.user.findFirst({ where: { username: { equals: input.username, mode: 'insensitive' }, id: { not: userId } } });
    if (taken) throw ApiError.conflict('That username is taken');
  }
  const user = await prisma.user.update({ where: { id: userId }, data: input });
  await audit({ actorId: userId, action: 'profile.updated', metadata: input });
  return { user: publicUser(user), needsProfile: needsProfile(user) };
}

export async function isUsernameAvailable(username: string) {
  const taken = await prisma.user.findFirst({ where: { username: { equals: username, mode: 'insensitive' } } });
  return { username, available: !taken };
}

// ------------------------------ Sessions (Active devices) ------------------------------

export async function listSessions(req: FastifyRequest, userId: string) {
  const current = currentSessionHash(req, 'customer');
  const rows = await prisma.refreshToken.findMany({
    where: { userId, revokedAt: null, expiresAt: { gt: new Date() } },
    orderBy: { lastUsedAt: 'desc' },
  });
  return rows.map((r) => ({
    id: r.id,
    device: deviceLabel(r.userAgent),
    ip: r.ip,
    lastActiveAt: r.lastUsedAt,
    createdAt: r.createdAt,
    current: r.tokenHash === current,
  }));
}

export async function revokeSession(req: FastifyRequest, reply: FastifyReply, userId: string, sessionId: string) {
  const row = await prisma.refreshToken.findFirst({ where: { id: sessionId, userId } });
  if (!row) throw ApiError.notFound('Session not found');
  await prisma.refreshToken.update({ where: { id: row.id }, data: { revokedAt: new Date() } });
  if (row.tokenHash === currentSessionHash(req, 'customer')) await endSession(req, reply, 'customer');
  return { ok: true };
}

export async function logoutEverywhere(req: FastifyRequest, reply: FastifyReply, userId: string) {
  await revokeAllSessions(userId);
  await endSession(req, reply, 'customer');
  await audit({ actorId: userId, action: 'auth.logout_all', ip: req.ip });
  return { ok: true };
}