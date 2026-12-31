import type { Prisma } from '@prisma/client';
import { prisma, type Tx } from '../../config/prisma';
import { ApiError } from '../../utils/api-error';
import { toD } from '../../utils/decimal';
import { PRODUCTS, type ProductKey } from './checkout-products';

// Coupon and affiliate codes of the product checkout. A discount lowers the FEE only, never the account size.
// The price is always computed here; nothing the browser shows is trusted.
type Coupon = { code?: string; discount?: number | string; status?: string; maxUses?: number | string; perUserLimit?: number | string; plan?: string; affiliateCode?: string; expiresAt?: string };

export type DiscountInput = { userId: string; product: ProductKey; fee: number; coupon?: string; referral?: string };

const bad = (message: string) => ApiError.unprocessable('INVALID_CODE', message);
const clean = (v?: string) => String(v ?? '').trim().toUpperCase();
// Purchases that hold one use of a coupon (an unpaid invoice holds it until it expires or fails)
export const couponPurchases = (code: string) => ({ productSnapshot: { path: ['coupon', 'code'], equals: code } });

async function findAffiliate(code: string) {
  const user = await prisma.user.findUnique({ where: { referralCode: code }, select: { id: true, role: true, portals: true, isActive: true, deletedAt: true, affiliateProfile: { select: { status: true } } } });
  if (!user || user.role !== 'USER' || !user.isActive || user.deletedAt || !user.portals.includes('AFFILIATE') || user.affiliateProfile?.status === 'SUSPENDED') return null;
  return user;
}

export async function resolveDiscount(input: DiscountInput, db: Tx | typeof prisma = prisma) {
  const referral = clean(input.referral);
  let couponCode = clean(input.coupon);
  const rows = couponCode || referral ? (await db.adminRecord.findMany({ where: { resource: 'coupons' } })).map((r) => ({ ...(r.data as unknown as Coupon), status: r.status })) : [];
  const expired = (c: Coupon) => !!c.expiresAt && Date.now() > Date.parse(`${String(c.expiresAt).slice(0, 10)}T23:59:59.999Z`);
  const fitsPlan = (c: Coupon) => !c.plan || c.plan === 'All' || c.plan === PRODUCTS[input.product].name;

  let referrerId: string | undefined;
  if (referral) {
    const affiliate = await findAffiliate(referral);
    if (!affiliate) throw bad('This affiliate referral code is not valid');
    if (affiliate.id === input.userId) throw bad('You cannot use your own referral code');
    referrerId = affiliate.id;
    // No coupon typed: the coupon linked to this affiliate code (if the admin made one) applies
    if (!couponCode) couponCode = clean(rows.find((c) => clean(c.affiliateCode) === referral && c.status === 'active' && !expired(c) && fitsPlan(c))?.code);
  }

  const none = { coupon: undefined, referrerId, discount: 0, total: input.fee };
  if (!couponCode) return none;

  const c = rows.find((x) => clean(x.code) === couponCode);
  if (!c || c.status !== 'active') throw bad('This coupon code is not valid');
  if (expired(c)) throw bad('This coupon has expired');
  if (!fitsPlan(c)) throw bad(`This coupon is only valid for the ${c.plan} plan`);

  // 0 or empty = no limit
  const live: Prisma.PurchaseWhereInput = { ...couponPurchases(couponCode), status: { notIn: ['EXPIRED', 'FAILED'] } };
  const [used, mine] = await Promise.all([db.purchase.count({ where: live }), db.purchase.count({ where: { ...live, userId: input.userId } })]);
  if (Number(c.maxUses) > 0 && used >= Number(c.maxUses)) throw bad('This coupon has reached its usage limit');
  if (Number(c.perUserLimit) > 0 && mine >= Number(c.perUserLimit)) throw bad('You have already used this coupon (an unpaid order also counts until it expires)');

  // A coupon linked to an affiliate credits that affiliate
  if (!referrerId && c.affiliateCode) {
    const affiliate = await findAffiliate(clean(c.affiliateCode));
    if (affiliate && affiliate.id !== input.userId) referrerId = affiliate.id;
  }

  const pct = Math.min(100, Math.max(0, Number(c.discount) || 0));
  const discount = toD(input.fee).times(pct).dividedBy(100).toDecimalPlaces(2).toNumber();
  return { coupon: { code: couponCode, discountPct: pct, discount, listPrice: input.fee }, referrerId, discount, total: toD(input.fee).minus(discount).toNumber() };
}