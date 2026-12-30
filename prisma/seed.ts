import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcryptjs';
import { randomBytes } from 'crypto';

// Run with: npm run db:seed
// Safe to run many times: it only creates what is missing.
const prisma = new PrismaClient();

// Company super admin (SUPER_ADMIN_EMAIL / SUPER_ADMIN_PASSWORD in .env).
//  * Missing                     -> created.
//  * Exists as a customer        -> becomes the super admin (its customer data stays on the same user).
//  * Exists, RESET_SUPER_ADMIN_PASSWORD=1 -> its password is set to the .env value again.
//  * OLD_SUPER_ADMIN_EMAIL=you@example.com in .env -> that admin is REPLACED by the company admin (everything in ONE transaction):
//      - no customer data on the old admin (accounts, purchases, payouts, commissions) -> the old row is deleted
//      - it also owns customer data -> nothing is deleted, it only loses the admin role and becomes a normal customer
//    Nothing else in the database is touched. Remove OLD_SUPER_ADMIN_EMAIL from .env after the run.
async function ensureSuperAdmin() {
  const email = process.env.SUPER_ADMIN_EMAIL?.trim().toLowerCase();
  const password = process.env.SUPER_ADMIN_PASSWORD;
  const oldEmail = process.env.OLD_SUPER_ADMIN_EMAIL?.trim().toLowerCase();
  if (!email || !password) throw new Error('Set SUPER_ADMIN_EMAIL and SUPER_ADMIN_PASSWORD in your .env file');
  if (password.length < 12) throw new Error('SUPER_ADMIN_PASSWORD must be at least 12 characters');
  if (oldEmail && oldEmail === email) throw new Error('OLD_SUPER_ADMIN_EMAIL and SUPER_ADMIN_EMAIL are the same');

  const existing = await prisma.user.findUnique({ where: { email } });
  const passwordHash = await bcrypt.hash(password, 12);
  const resetPassword = process.env.RESET_SUPER_ADMIN_PASSWORD === '1';

  await prisma.$transaction(async (tx) => {
    // 1) The company super admin FIRST, so there is never a moment without a super admin
    let adminId: string;
    if (!existing) {
      adminId = (
        await tx.user.create({
          data: {
            email,
            passwordHash,
            role: 'SUPER_ADMIN',
            displayName: 'Super Admin',
            portals: [],
            isProtected: true,
            emailVerified: true,
            emailVerifiedAt: new Date(),
            referralCode: randomBytes(4).toString('hex').toUpperCase(),
          },
        })
      ).id;
      console.log(`Super admin created: ${email} (set up 2-step verification at the first sign-in)`);
    } else if (existing.role === 'USER') {
      // The same email was used on the website first (a customer sign-in creates a USER)
      adminId = existing.id;
      await tx.user.update({
        where: { id: existing.id },
        data: { role: 'SUPER_ADMIN', passwordHash, isProtected: true, isActive: true, deletedAt: null, emailVerified: true, emailVerifiedAt: existing.emailVerifiedAt ?? new Date() },
      });
      console.log(`${email} was a customer account: it is now the super admin (password from .env)`);
    } else if (resetPassword) {
      adminId = existing.id;
      await tx.user.update({ where: { id: existing.id }, data: { role: 'SUPER_ADMIN', passwordHash, isActive: true, deletedAt: null } });
      console.log('Super admin password reset to the value in .env');
    } else {
      adminId = existing.id;
      console.log('Super admin already exists');
    }

    // 2) Replace the old admin, only when OLD_SUPER_ADMIN_EMAIL is set
    if (!oldEmail) return;
    const old = await tx.user.findUnique({ where: { email: oldEmail } });
    if (!old) return void console.log(`Old admin ${oldEmail} was not found: nothing to remove`);
    if (!['SUPER_ADMIN', 'ADMIN', 'MODERATOR'].includes(old.role)) return void console.log(`${oldEmail} is a normal customer, not an admin: it was NOT touched`);

    const [accounts, purchases, payouts, commissions, affiliatePayouts] = await Promise.all([
      tx.tradingAccount.count({ where: { userId: old.id } }),
      tx.purchase.count({ where: { userId: old.id } }),
      tx.payout.count({ where: { userId: old.id } }),
      tx.commission.count({ where: { OR: [{ affiliateUserId: old.id }, { referredUserId: old.id }] } }),
      tx.affiliatePayout.count({ where: { affiliateUserId: old.id } }),
    ]);
    const hasCustomerData = accounts + purchases + payouts + commissions + affiliatePayouts > 0;

    // Sign the old admin out everywhere
    await tx.refreshToken.deleteMany({ where: { userId: old.id } });
    await tx.user.update({ where: { id: old.id }, data: { tokensValidAfter: new Date() } });

    if (hasCustomerData) {
      await tx.staffPermission.deleteMany({ where: { userId: old.id } });
      await tx.staffRight.deleteMany({ where: { userId: old.id } });
      await tx.user.update({ where: { id: old.id }, data: { role: 'USER', isProtected: false, mfaEnabled: false, mfaSecret: null, portals: old.portals.length ? old.portals : ['TRADER'] } });
      console.log(`${oldEmail} also has customer data: nothing deleted. It lost the admin role and is a normal customer now.`);
    } else {
      // Permissions, tokens and e-mail tokens go with the user (cascade). Old audit entries keep their text; the actor becomes empty.
      await tx.user.delete({ where: { id: old.id } });
      console.log(`Old admin ${oldEmail} deleted`);
    }
    await tx.auditLog.create({ data: { actorId: adminId, action: 'admin.replaced', entity: 'User', entityId: adminId, metadata: { note: 'Super admin replaced by the company super admin (seed)' } } });
  });
}

async function main() {
  // ---- Super admin (company credentials from .env) ----
  await ensureSuperAdmin();

  // ---- Placeholder plans. Real values must be approved by the client. ----
  if ((await prisma.plan.count()) === 0) {
    const sizes = [5000, 10000, 25000, 50000, 100000];
    for (const size of sizes) {
      await prisma.plan.create({
        data: {
          name: `$${size / 1000}K Challenge`,
          accountSize: size,
          price: Math.round(size * 0.01), // placeholder price
          profitTargetPct: 8,
          dailyLossPct: 5,
          maxDrawdownPct: 10,
          maxLeverage: 20,
          // Not for sale: only the four checkout products are sold (kept for the local test challenge)
          isActive: false,
        },
      });
    }
    console.log('Placeholder plans created');
  }

  // ---- Empty editable content blocks ----
  for (const key of ['faq', 'rules']) {
    await prisma.contentBlock.upsert({
      where: { key },
      create: { key, title: key.toUpperCase(), data: { items: [] } },
      update: {},
    });
  }
}

main()
  .catch((err) => {
    console.error(err);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());