import { describe, expect, it } from 'vitest';
import jwt from 'jsonwebtoken';
import { signAccessToken, verifyAccessToken } from '../src/utils/tokens';

describe('access token lifetime', () => {
  it('lives for the session (30 days) and carries the session id', () => {
    const thirtyDays = 30 * 24 * 60 * 60;
    const token = signAccessToken({ sub: 'u1', role: 'USER', mfa: false, sid: 's1' }, thirtyDays);
    const v = verifyAccessToken(token);
    expect(v.sid).toBe('s1');
    const { exp, iat } = jwt.decode(token) as { exp: number; iat: number };
    expect(exp - iat).toBe(thirtyDays);
  });

  it('keeps the short default and no sid when none is given', () => {
    const v = verifyAccessToken(signAccessToken({ sub: 'u1', role: 'USER', mfa: false }));
    expect(v.sid).toBeUndefined();
  });
});
