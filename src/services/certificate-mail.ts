import { PDFDocument } from '@napi-rs/canvas';
import { logger } from '../config/logger';
import { prisma } from '../config/prisma';
import { toD } from '../utils/decimal';
import { accountLabel, emailTemplates, sendEmail } from './email.service';
import { loadAssets, renderPayoutCertificate } from './payout-certificate';

// =====================================================================
// Certificates sent by email: affiliate level, challenge pass, payout and lifetime payouts.
// Used by the automatic emails and by Admin > Announcements ("Attach certificate").
// =====================================================================

export type CertificateKind = 'affiliate' | 'challenge' | 'payout' | 'lifetime';

// Labels of the "Attach certificate" field (must match the frontend page Announcements.tsx)
export const CERTIFICATE_CHOICES: Record<string, CertificateKind> = {
  'Affiliate certificate': 'affiliate',
  'Challenge pass certificate': 'challenge',
  'Payout certificate': 'payout',
  'Lifetime payout certificate': 'lifetime',
};

export interface BuiltCertificate {
  attachment: { filename: string; content: Buffer };
  banner: string; // file name in the frontend folder public/emails
  rows: [string, string][]; // plain text, the email template escapes it
  path: string; // dashboard page of this certificate
}

export const formatDate = (d: Date): string => d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

const usd = (value: number) => `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

type Line = [text: string, y: number, size: number, color: string];

// One landscape page in the style of the dashboard's affiliate certificate (1600 x 1000 drawing units)
async function renderPdf(title: string, lines: Line[]): Promise<Buffer> {
  await loadAssets(); // registers the brand font
  const w = 1600;
  const h = 1000;
  const doc = new PDFDocument({ title });
  const ctx = doc.beginPage(w, h);
  ctx.fillStyle = '#0F0F0F';
  ctx.fillRect(0, 0, w, h);
  const glow = ctx.createRadialGradient(w * 0.85, h * 0.9, 0, w * 0.85, h * 0.9, w * 0.6);
  glow.addColorStop(0, 'rgba(153,128,74,0.45)');
  glow.addColorStop(1, 'rgba(153,128,74,0)');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, w, h);
  ctx.strokeStyle = 'rgba(255,255,255,0.13)';
  ctx.lineWidth = 2;
  ctx.strokeRect(40, 40, w - 80, h - 80);
  ctx.textAlign = 'center';
  for (const [text, y, size, color] of lines) {
    ctx.fillStyle = color;
    ctx.font = `${size}px NeueMontreal`;
    ctx.fillText(text, w / 2, y, w - 160);
  }
  doc.endPage();
  return doc.close();
}

const GOLD = '#99804A';
const WHITE = '#FFFFFF';
const SOFT = 'rgba(255,255,255,0.5)';

const findUser = (who: { id?: string; email?: string }) =>
  prisma.user.findFirst({
    where: who.id ? { id: who.id } : { email: who.email?.toLowerCase() },
    select: { id: true, email: true, username: true, avatar: true, createdAt: true, affiliateProfile: { select: { name: true } } },
  });
type CertUser = NonNullable<Awaited<ReturnType<typeof findUser>>>;

const nameOf = (u: CertUser) => u.username ?? u.email.split('@')[0];

async function affiliateData(user: CertUser, level?: string) {
  const achievements = await prisma.affiliateLevelAchievement.findMany({ where: { userId: user.id }, orderBy: { reachedAt: 'desc' } });
  const rank = ['AXIS', 'ONYX', 'APEX'];
  // Without a level: the highest one reached
  const item = level ? achievements.find((a) => a.level === level) : [...achievements].sort((a, b) => rank.indexOf(b.level) - rank.indexOf(a.level))[0];
  if (!item) return null;
  const name = user.affiliateProfile?.name ?? nameOf(user);
  const affiliateId = `AF-${user.id.slice(-4).toUpperCase()}`;
  const certificateId = `PERPEYE-${item.level}-${user.id.replace(/-/g, '').slice(0, 8).toUpperCase()}`;
  const issuedOn = formatDate(item.reachedAt);
  const content = await renderPdf('Perpeye Affiliate Certificate', [
    ['PERPEYE AFFILIATE PROGRAM', 220, 28, GOLD],
    ['Certificate of Achievement', 340, 72, WHITE],
    ['Proudly presented to', 450, 28, SOFT],
    [name, 545, 64, WHITE],
    [`Level ${rank.indexOf(item.level) + 1} · ${item.level}`, 660, 36, GOLD],
    [`Affiliate ID ${affiliateId} · Issued ${issuedOn}`, 720, 26, SOFT],
    [`Certificate ID ${certificateId}`, 860, 20, 'rgba(255,255,255,0.3)'],
  ]);
  return { name, affiliateId, level: item.level, issuedOn, attachment: { filename: 'Perpeye_Affiliate_Certificate.pdf', content } };
}

// A challenge pass: the account moved to the funded stage by passing (sourceAccountId), so Instant and demo accounts never count
async function challengeData(user: CertUser, accountId?: string) {
  const account = await prisma.tradingAccount.findFirst({
    where: { userId: user.id, ...(accountId ? { id: accountId } : {}), sourceAccountId: { not: null } },
    orderBy: { createdAt: 'desc' },
    select: { id: true, startingBalance: true, plan: { select: { name: true, productKey: true } } },
  });
  if (!account || account.plan.productKey === 'DEMO') return null;
  const passed = await prisma.riskEvent.findFirst({ where: { accountId: account.id, type: 'PROFIT_TARGET_REACHED' }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } });
  const name = nameOf(user);
  const label = accountLabel(account.id);
  const plan = `${account.plan.name} | $${Number(account.startingBalance).toLocaleString('en-US')}`;
  const passedOn = formatDate(passed?.createdAt ?? new Date());
  const content = await renderPdf('Perpeye Challenge Pass Certificate', [
    ['PERPEYE', 220, 28, GOLD],
    ['Challenge Pass Certificate', 340, 72, WHITE],
    ['Proudly presented to', 450, 28, SOFT],
    [name, 545, 64, WHITE],
    [plan, 660, 36, GOLD],
    [`Trading account ${label} · Passed ${passedOn}`, 720, 26, SOFT],
    ['perpeye.xyz', 860, 20, 'rgba(255,255,255,0.3)'],
  ]);
  return { name, account: label, plan, passedOn, attachment: { filename: 'Perpeye_Challenge_Pass_Certificate.pdf', content } };
}

/** The certificate of one person, or null when they have not earned it. */
export async function buildCertificate(kind: CertificateKind, who: { id?: string; email?: string }): Promise<BuiltCertificate | null> {
  const user = await findUser(who);
  if (!user) return null;

  if (kind === 'affiliate') {
    const data = await affiliateData(user);
    if (!data) return null;
    return {
      attachment: data.attachment,
      banner: 'AffiliateCertificate.png',
      rows: [['Affiliate ID', data.affiliateId], ['Level', data.level], ['Issued on', data.issuedOn]],
      path: '/affiliates/dashboard/certificates',
    };
  }
  if (kind === 'challenge') {
    const data = await challengeData(user);
    if (!data) return null;
    return {
      attachment: data.attachment,
      banner: 'ChallengePassed1.png',
      rows: [['Trading account', data.account], ['Challenge', data.plan], ['Passed on', data.passedOn]],
      path: '/dashboard',
    };
  }

  const payouts = await prisma.payout.findMany({
    where: { userId: user.id, status: { in: kind === 'lifetime' ? ['CONFIRMED'] : ['APPROVED', 'SENT', 'CONFIRMED'] } },
    orderBy: { updatedAt: 'desc' },
  });
  const latest = payouts[0];
  if (!latest) return null;
  const lifetime = kind === 'lifetime';
  const amount = lifetime ? payouts.reduce((sum, p) => sum + toD(p.amount).toNumber(), 0) : toD(latest.traderShare ?? latest.amount).toNumber();
  const content = await renderPayoutCertificate({
    amount,
    accountLabel: lifetime ? '' : `Account ${accountLabel(latest.accountId)}`,
    name: nameOf(user),
    avatar: user.avatar,
    joined: user.createdAt,
    issued: latest.updatedAt,
    txHash: lifetime ? null : latest.txHash,
    network: lifetime ? '' : latest.network,
    lifetime,
  });
  return {
    attachment: { filename: lifetime ? 'perpeye-lifetime-payouts.png' : 'perpeye-payout-certificate.png', content },
    banner: lifetime ? 'Yourtotalpayoutcertificateready.png' : 'Yourpayoutcertificateready.png',
    rows: [[lifetime ? 'Lifetime payouts' : 'Payout amount', usd(amount)]],
    path: '/dashboard/payouts',
  };
}

// Automatic emails. Best effort: they never throw, so a mail problem cannot fail the action that caused them.
export async function sendAffiliateCertificateEmail(userId: string, level: string): Promise<void> {
  try {
    const user = await findUser({ id: userId });
    const data = user && (await affiliateData(user, level));
    if (!user || !data) return;
    await sendEmail({ to: user.email, ...emailTemplates.affiliateCertificate(data.name, data.affiliateId, data.level, data.issuedOn), attachments: [data.attachment] });
  } catch (err) {
    logger.error({ err, userId }, 'Affiliate certificate email failed');
  }
}

export async function sendChallengeCertificateEmail(accountId: string): Promise<void> {
  try {
    const account = await prisma.tradingAccount.findUnique({ where: { id: accountId }, select: { userId: true } });
    const user = account && (await findUser({ id: account.userId }));
    const data = user && (await challengeData(user, accountId));
    if (!user || !data) return;
    await sendEmail({ to: user.email, ...emailTemplates.challengePassCertificate(data.name, data.account, data.plan, data.passedOn), attachments: [data.attachment] });
  } catch (err) {
    logger.error({ err, accountId }, 'Challenge certificate email failed');
  }
}