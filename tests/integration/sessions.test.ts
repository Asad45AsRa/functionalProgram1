import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { User } from '@prisma/client';
import { prisma } from '../../src/config/prisma';
import { startSession } from '../../src/modules/auth/session';
import { assertTestDatabase } from './helpers';

const run = process.env.RUN_DB_TESTS ? describe : describe.skip;

// Fake request/reply: only what startSession reads (headers, ip, cookies) and writes (setCookie).
function signIn(user: User, ua: string, ip: string, cookies: Record<string, string> = {}) {
  const set: Record<string, string> = {};
  const req = { headers: { 'user-agent': ua }, ip, cookies } as unknown as FastifyRequest;
  const reply = { setCookie: (name: string, value: string) => (set[name] = value) } as unknown as FastifyReply;
  return startSession(req, reply, user, 'customer', false).then(() => set);
}

const live = (userId: string) => prisma.refreshToken.count({ where: { userId, revokedAt: null } });

run('active devices: one session per device', () => {
  let user: User;
  const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0';
  const FIREFOX = 'Mozilla/5.0 (Windows NT 10.0; rv:133.0) Gecko/20100101 Firefox/133.0';

  beforeEach(async () => {
    assertTestDatabase();
    await prisma.refreshToken.deleteMany({});
    await prisma.user.deleteMany({ where: { email: 'sessions-test@example.com' } });
    user = await prisma.user.create({ data: { email: 'sessions-test@example.com', referralCode: 'SESSTEST' } });
  });
  afterAll(() => prisma.$disconnect());

  it('signing in again on the same machine replaces the old session', async () => {
    await signIn(user, CHROME, '10.0.0.1');
    await signIn(user, CHROME, '10.0.0.1');
    await signIn(user, CHROME, '10.0.0.1');
    expect(await live(user.id)).toBe(1);
  });

  it('the same browser (its refresh cookie) is replaced even after an IP change', async () => {
    const cookies = await signIn(user, CHROME, '10.0.0.1');
    await signIn(user, CHROME, '10.0.0.2', { pp_rt: cookies.pp_rt });
    expect(await live(user.id)).toBe(1);
  });

  it('different machines or browsers each keep their own session', async () => {
    await signIn(user, CHROME, '10.0.0.1');
    await signIn(user, CHROME, '10.0.0.9');
    await signIn(user, FIREFOX, '10.0.0.1');
    expect(await live(user.id)).toBe(3);
  });
});
