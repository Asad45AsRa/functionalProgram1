import { randomUUID } from 'node:crypto';
import { env } from '../../../config/env';
import { logger } from '../../../config/logger';
import { prisma } from '../../../config/prisma';
import { emailTemplates, isAnnouncementTopic, sendBulkEmail, sendEmail, type SenderType } from '../../../services/email.service';
import { must, store, type Row } from './console.core';

// =====================================================================
// Emails of admin announcements. An announcement with an "Email" topic is sent once to its audience, when it is
// published and its "Publish on" date has arrived (a cron job picks up the later ones).
// =====================================================================

const RESOURCE = 'announcements';
const BANNER_RESOURCE = 'email-banners';
const MAX_BANNER_BYTES = 700_000;

const senderOf = (row: Row): SenderType => (String(row.sender).startsWith('support@') ? 'support' : 'noreply');

// Stores an uploaded banner (data URL) and returns the public address used inside the email
async function saveBanner(dataUrl: string): Promise<string> {
  const match = /^data:(image\/(?:jpeg|png));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  must(!!match, 'The banner must be a JPG or PNG image.', 400);
  must(Buffer.from(match![2]!, 'base64').length <= MAX_BANNER_BYTES, 'The banner image is too large.', 400);
  const ref = randomUUID();
  await prisma.adminRecord.create({ data: { resource: BANNER_RESOURCE, ref, status: '', data: { mime: match![1]!, base64: match![2]! } } });
  return `${env.PUBLIC_API_URL.replace(/\/$/, '')}/api/v1/email-banners/${ref}`;
}

export async function loadBanner(ref: string): Promise<{ mime: string; image: Buffer } | null> {
  const record = await prisma.adminRecord.findUnique({ where: { resource_ref: { resource: BANNER_RESOURCE, ref } } });
  if (!record) return null;
  const data = record.data as { mime: string; base64: string };
  return { mime: data.mime, image: Buffer.from(data.base64, 'base64') };
}

// Runs before an announcement is saved
export async function prepareAnnouncement(row: Row, isNew: boolean): Promise<void> {
  // Only the server writes the sending state
  delete row.emailSentAt;
  delete row.emailStatus;
  delete row.bannerUrl;
  const upload = String(row.bannerImage ?? '');
  delete row.bannerImage;
  if (upload) row.bannerUrl = await saveBanner(upload);
  if (isNew) must(row.emailTopic !== 'Custom banner' || !!row.bannerUrl, 'Upload a banner image for a custom email.', 400);
}

const emailOf = (row: Row) =>
  isAnnouncementTopic(row.emailTopic)
    ? emailTemplates.announcement({
        topic: row.emailTopic,
        title: String(row.title ?? ''),
        body: String(row.body ?? ''),
        highlight: String(row.emailHighlight ?? ''),
        bannerUrl: String(row.bannerUrl ?? ''),
      })
    : null;

// Admin > "Send test email": one copy, nothing is marked as sent
export async function sendAnnouncementTest(row: Row, to: string): Promise<void> {
  const mail = emailOf(row);
  must(!!mail, 'Choose an email topic for this announcement first.', 400);
  await sendEmail({ to, ...mail!, type: senderOf(row) });
}

async function recipientsOf(audience: string): Promise<string[]> {
  // Real (not demo) accounts that can still trade
  const active = { status: 'ACTIVE' as const, plan: { OR: [{ productKey: null }, { productKey: { not: 'DEMO' } }] } };
  const filter =
    audience === 'Affiliates'
      ? { portals: { has: 'AFFILIATE' as const } }
      : audience === 'Challenge Traders'
        ? { accounts: { some: { ...active, stage: 'CHALLENGE' as const } } }
        : audience === 'Funded Traders'
          ? { accounts: { some: { ...active, stage: 'FUNDED' as const } } }
          : { portals: { has: 'TRADER' as const } };
  const users = await prisma.user.findMany({ where: { role: 'USER', isActive: true, deletedAt: null, emailVerified: true, ...filter }, select: { email: true } });
  return users.map((u) => u.email);
}

const isDue = (row: Row) => {
  const now = new Date().toISOString();
  return (
    row.status === 'published' &&
    isAnnouncementTopic(row.emailTopic) &&
    !row.emailSentAt &&
    (!row.scheduledAt || String(row.scheduledAt) <= now) &&
    (!row.expiresAt || String(row.expiresAt) > now)
  );
};

async function deliver(row: Row): Promise<void> {
  const id = String(row.id);
  try {
    const mail = emailOf(row)!;
    const to = await recipientsOf(String(row.audience));
    const { sent, failed } = await sendBulkEmail(to.map((email) => ({ to: email, ...mail, type: senderOf(row) })));
    await store.update(RESOURCE, id, { emailStatus: failed ? `sent ${sent}, failed ${failed}` : `sent ${sent}` });
  } catch (err) {
    logger.error({ err, announcementId: id }, 'Announcement email failed');
    await store.update(RESOURCE, id, { emailStatus: 'failed' }).catch(() => undefined);
  }
}

// Sends every announcement that is due. Each one is claimed first (version check), so two calls or two server
// instances can never send the same announcement twice. The sending itself runs in the background.
export async function dispatchAnnouncementEmails(): Promise<void> {
  try {
    for (const row of (await store.list(RESOURCE)).filter(isDue)) {
      try {
        const claimed = await store.update(RESOURCE, String(row.id), { emailSentAt: new Date().toISOString(), emailStatus: 'sending' }, Number(row.version));
        void deliver(claimed);
      } catch (err) {
        logger.debug({ err, announcementId: row.id }, 'Announcement was claimed or changed elsewhere');
      }
    }
  } catch (err) {
    logger.error({ err }, 'Announcement email check failed');
  }
}