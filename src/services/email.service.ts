import { Resend } from 'resend';
import { env, isProd } from '../config/env';
import { logger } from '../config/logger';

const resend = env.RESEND_API_KEY ? new Resend(env.RESEND_API_KEY) : null;

// Sender addresses on the verified domain perpeye.xyz
const SENDERS = {
  noreply: 'Perpeye <noreply@perpeye.xyz>',
  support: 'Perpeye Support <support@perpeye.xyz>',
  payouts: 'Perpeye Payouts <payouts@perpeye.xyz>',
  affiliates: 'Perpeye Affiliates <affiliates@perpeye.xyz>',
  partnerships: 'Perpeye Partnerships <partnerships@perpeye.xyz>',
  security: 'Perpeye Security <security@perpeye.xyz>',
};

export type SenderType = keyof typeof SENDERS;

// Replies to any email go to the support inbox
const SUPPORT_ADDRESS = 'support@perpeye.xyz';

export interface EmailInput {
  to: string;
  subject: string;
  html: string;
  type?: SenderType; // default: noreply
  replyTo?: string; // default: support
}

// Sends email through Resend. Without an API key (local development) the
// email is printed to the log instead, so you can copy verification links.
export async function sendEmail(input: EmailInput): Promise<void> {
  if (!resend) {
    logger.info({ to: input.to, subject: input.subject, html: input.html }, 'EMAIL (not sent, no RESEND_API_KEY)');
    return;
  }
  try {
    // The SDK returns API errors instead of throwing (bad key, unverified domain...).
    const { error } = await resend.emails.send({
      from: SENDERS[input.type ?? 'noreply'],
      to: input.to,
      subject: input.subject,
      html: input.html,
      replyTo: input.replyTo ?? SUPPORT_ADDRESS,
    });
    // Outside production the subject is logged too, so a blocked sign-in code can still be read while testing.
    if (error) logger.error({ err: error, to: input.to, ...(isProd ? {} : { subject: input.subject }) }, 'Failed to send email');
  } catch (err) {
    // Email problems must never break the main flow.
    logger.error({ err, to: input.to }, 'Failed to send email');
  }
}

// One message to many people (admin announcements). Resend accepts up to 100 emails per batch call;
// the pause keeps us under its request rate limit. Never throws.
const BATCH_SIZE = 100;
export async function sendBulkEmail(inputs: EmailInput[]): Promise<{ sent: number; failed: number }> {
  let sent = 0;
  let failed = 0;
  if (!resend) {
    logger.info({ count: inputs.length, subject: inputs[0]?.subject }, 'EMAIL (bulk not sent, no RESEND_API_KEY)');
    return { sent: inputs.length, failed: 0 };
  }
  for (let i = 0; i < inputs.length; i += BATCH_SIZE) {
    const batch = inputs.slice(i, i + BATCH_SIZE);
    try {
      const { error } = await resend.batch.send(
        batch.map((m) => ({ from: SENDERS[m.type ?? 'noreply'], to: m.to, subject: m.subject, html: m.html, replyTo: m.replyTo ?? SUPPORT_ADDRESS })),
      );
      if (error) {
        failed += batch.length;
        logger.error({ err: error, count: batch.length }, 'Failed to send email batch');
      } else sent += batch.length;
    } catch (err) {
      failed += batch.length;
      logger.error({ err, count: batch.length }, 'Failed to send email batch');
    }
    if (i + BATCH_SIZE < inputs.length) await new Promise((resolve) => setTimeout(resolve, 700));
  }
  return { sent, failed };
}

// Plan names are written by staff, but an email must never carry markup that was not meant to be there.
const escapeHtml = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

// How an account is shown to the trader everywhere (same as the frontend)
export const accountLabel = (accountId: string): string => `#PE-${accountId.slice(-4).toUpperCase()}`;

// Shared layout for the welcome emails (same look as the sign-in code email)
const layout = (title: string, message: string): string =>
  `<div style="background:#000000;padding:32px 16px;font-family:Arial,Helvetica,sans-serif">
<div style="max-width:480px;margin:0 auto;background:#0F0F0F;border:1px solid #2E2E2E;border-radius:16px;padding:32px">
<div style="color:#99804A;font-size:22px;font-weight:700;letter-spacing:1px;text-align:center">Perpeye</div>
<p style="color:#FFFFFF;font-size:16px;margin:24px 0 8px">${title}</p>
<p style="color:#A0A0A0;font-size:14px;line-height:22px;margin:0 0 12px">${message}</p>
<p style="color:#A0A0A0;font-size:13px;line-height:20px;margin:0">Questions, complaints or privacy requests? Write to <a href="mailto:${SUPPORT_ADDRESS}" style="color:#99804A">${SUPPORT_ADDRESS}</a>.</p>
</div></div>`;

// ---------------------------------------------------------------------
// Branded layout with a banner image (design: Perpeye email templates PDF)
// ---------------------------------------------------------------------
// Email clients can only load images from a public URL, so this is not FRONTEND_URL (localhost in development).
// The files live in the frontend under public/emails. File names are case sensitive on the server.
const BANNER_BASE_URL = 'https://perpetual-prop-firm.vercel.app/emails';

// Same action button as the frontend (GoldButton): white to #99804A gradient, dark text, square corners.
// background-color is the fallback for clients that drop gradients (Outlook desktop).
const goldButton = (label: string, href: string): string =>
  `<a href="${href}" style="display:block;background-color:#99804A;background-image:linear-gradient(90deg,#FFFFFF 6.863%,#99804A 88.235%);color:#0F0F0F;font-size:14px;line-height:41px;text-align:center;text-decoration:none">${label}</a>`;

// Banner files in the frontend folder public/emails (names must match exactly, including capital letters)
const BANNERS = {
  welcome: 'Welcome.png',
  affiliateWelcome: 'Welcometotheaffiliateprogram.png',
  loginCode: 'login-code.png',
  newLogin: 'Newlogindetected.png',
  paymentSuccessful: 'Paymentsuccessful.png',
  paymentExpired: 'Paymentexpired.png',
  challengeReady: 'Yourchallengeready.png',
  fundedReady: 'Yourfundedaccountisready.png',
  instantReady: 'YourInstantaccountisready.png',
  breached: 'accounthasbeenbreached.png',
  challengePassed: 'Challengepassed.png',
  funded: 'Congratulationsyourefunded.png',
  payoutReceived: 'Payoutrequestreceived.png',
  payoutDeclined: 'Payoutrequestdeclined.png',
  payoutCertificate: 'Yourpayoutcertificateready.png',
  totalPayoutCertificate: 'Yourtotalpayoutcertificateready.png',
  commissionRequested: 'Commissionwithdrawalrequested.png',
  commissionDeclined: 'Commissionwithdrawaldeclined.png',
  platformUpdate: 'Importantplatformupdate.png',
  maintenance: 'Scheduledmaintenance.png',
  giveaway: 'Anewgiveaway.png',
  offer: 'Exclusiveoffer.png',
  winner: 'Congratulationsyuwon.png',
};

interface BrandedEmail {
  banner?: string; // file name inside public/emails, or a full image URL
  title: string;
  message: string;
  boxLabel?: string;
  boxValue?: string;
  marketing?: boolean; // footer with "Manage email preferences"
  boxNote?: string;
  isCode?: boolean; // large, spaced digits
  button?: { label: string; path: string };
}

const brandedLayout = (mail: BrandedEmail): string => {
  const valueStyle = mail.isCode ? 'font-size:34px;line-height:44px;letter-spacing:10px;padding-left:10px' : 'font-size:18px;line-height:26px';
  const appUrl = env.FRONTEND_URL.replace(/\/$/, '');
  const image = mail.banner && (/^https?:\/\//.test(mail.banner) ? mail.banner : `${BANNER_BASE_URL}/${mail.banner}`);
  const footerNote = mail.marketing
    ? `<a href="mailto:${SUPPORT_ADDRESS}?subject=Unsubscribe" style="color:#8A8A8A">Manage email preferences</a>`
    : 'This is an automated account notification.';
  return `<div style="max-width:560px;margin:0 auto;background:#0F0F0F;text-align:center;font-family:Arial,Helvetica,sans-serif">
<div style="padding:16px 24px;text-align:right;color:#8A8A8A;font-size:12px">perpeye.xyz</div>
${image ? `<img src="${image}" alt="${mail.title}" width="560" style="display:block;width:100%;height:auto;border:0">` : ''}
<div style="padding:0 24px 24px">
<h1 style="color:#FFFFFF;font-size:24px;line-height:32px;margin:24px 0 12px">${mail.title}</h1>
<p style="color:#A0A0A0;font-size:14px;line-height:22px;margin:0 0 24px">${mail.message}</p>
${mail.boxValue ? `<div style="background:#141414;border:1px solid #2E2E2E;border-radius:12px;padding:18px 12px;margin:0 0 20px">
<div style="color:#C9B27A;font-size:12px;margin-bottom:8px">${mail.boxLabel ?? ''}</div>
<div style="color:#F0DCA8;font-weight:700;${valueStyle}">${mail.boxValue}</div>
${mail.boxNote ? `<div style="color:#8A8A8A;font-size:12px;margin-top:8px">${mail.boxNote}</div>` : ''}
</div>` : ''}
${mail.button ? goldButton(mail.button.label, `${appUrl}${mail.button.path}`) : ''}
<div style="border-top:1px solid #2E2E2E;margin-top:28px;padding-top:16px;color:#8A8A8A;font-size:12px;line-height:20px">
Perpeye &nbsp;|&nbsp; <a href="mailto:${SUPPORT_ADDRESS}" style="color:#8A8A8A">Support Center</a><br>${footerNote}
</div>
</div></div>`;
};

// The "Email" choices of the announcement form (the labels must match the frontend page Announcements.tsx)
const ANNOUNCEMENT_TOPICS = {
  'Platform update': { banner: BANNERS.platformUpdate, boxLabel: 'Update', button: 'View Update', marketing: false },
  Maintenance: { banner: BANNERS.maintenance, boxLabel: 'Maintenance window (UTC)', button: 'View Status', marketing: false },
  Giveaway: { banner: BANNERS.giveaway, boxLabel: 'Giveaway', button: 'Enter Giveaway', marketing: true },
  'Exclusive offer': { banner: BANNERS.offer, boxLabel: 'Your offer', button: 'View Offer', marketing: true },
  'Custom banner': { banner: undefined, boxLabel: 'Details', button: 'Open Dashboard', marketing: true },
};
export type AnnouncementTopic = keyof typeof ANNOUNCEMENT_TOPICS;
export const isAnnouncementTopic = (value: unknown): value is AnnouncementTopic => Object.prototype.hasOwnProperty.call(ANNOUNCEMENT_TOPICS, String(value));

export const emailTemplates = {
  // First sign-up only (email code or Google)
  welcome: (portal: 'TRADER' | 'AFFILIATE', referralCode?: string) =>
    portal === 'AFFILIATE'
      ? {
          type: 'affiliates' as SenderType,
          subject: 'Welcome to the Perpeye affiliate program',
          html: brandedLayout({
            banner: BANNERS.affiliateWelcome,
            title: 'Welcome to the affiliate program',
            message: 'You are now part of the Perpeye affiliate program. Access your referral link, performance and commission details.',
            boxLabel: 'Referral code',
            boxValue: referralCode ? escapeHtml(referralCode) : undefined,
            button: { label: 'Affiliate Dashboard', path: '/affiliates/dashboard' },
          }),
        }
      : {
          type: 'noreply' as SenderType,
          subject: 'Welcome to Perpeye',
          html: brandedLayout({
            banner: BANNERS.welcome,
            title: 'Welcome to Perpeye',
            message: 'Welcome aboard. Your trading journey starts here. Explore your dashboard and discover the accounts available to you.',
            boxLabel: 'Your next step',
            boxValue: 'Explore your dashboard',
            button: { label: 'Get Started', path: '/dashboard' },
          }),
        },
  // An admin added this person as an affiliate partner
  partnerInvite: (name: string) => ({
    type: 'partnerships' as SenderType,
    subject: 'You have been added as a Perpeye partner',
    html: layout('Welcome, partner', `Hello ${escapeHtml(name)}, your Perpeye affiliate dashboard is ready. Sign in with this email address to get started.`),
  }),
  // Passwordless sign-in (trader /signup and affiliate /affiliates/join)
  loginCode: (code: string) => ({
    type: 'security' as SenderType,
    subject: `${code} is your Perpeye sign-in code`,
    html: brandedLayout({
      banner: BANNERS.loginCode,
      title: 'Your login code',
      message: 'Enter this one-time code to securely sign in to your Perpeye account. Never share it with anyone.',
      boxLabel: 'ONE-TIME CODE',
      boxValue: code,
      boxNote: 'Do not share this code.',
      isCode: true,
    }),
  }),
  // Payment confirmed, the account is issued by our team
  paymentReceived: (planName: string, detail?: string) => ({
    type: 'noreply' as SenderType,
    subject: 'Payment received',
    html: brandedLayout({
      banner: BANNERS.paymentSuccessful,
      title: 'Payment successful',
      message: 'Your payment has been confirmed. You can review your order and account status in your dashboard.',
      boxLabel: 'Amount / order',
      boxValue: escapeHtml(detail ?? planName),
      button: { label: 'View Order', path: '/dashboard/purchases' },
    }),
  }),
  // The 2 hour checkout window closed without a payment
  paymentExpired: (orderRef: string) => ({
    type: 'noreply' as SenderType,
    subject: 'Payment expired',
    html: brandedLayout({
      banner: BANNERS.paymentExpired,
      title: 'Payment expired',
      message: 'Your payment was not received before the 2-hour checkout session expired. Please start a new checkout to complete your purchase.',
      boxLabel: 'Order reference',
      boxValue: `${escapeHtml(orderRef)} | Expired`,
      button: { label: 'Return to Checkout', path: '/challenges' },
    }),
  }),
  // A challenge account was created
  challengeActivated: (planName: string, account?: string) => ({
    type: 'noreply' as SenderType,
    subject: 'Your challenge account is active',
    html: brandedLayout({
      banner: BANNERS.challengeReady,
      title: 'Your challenge is ready',
      message: 'Your challenge account is active. Review the trading rules and open your terminal when you are ready.',
      boxLabel: 'Trading account',
      boxValue: escapeHtml(account ?? planName),
      button: { label: 'Open Terminal', path: '/terminal' },
    }),
  }),
  // An Instant (directly funded) account was created
  instantActivated: (account: string) => ({
    type: 'noreply' as SenderType,
    subject: 'Your Instant account is ready',
    html: brandedLayout({
      banner: BANNERS.instantReady,
      title: 'Your Instant account is ready',
      message: 'Your Instant account is active. Review the account rules and trading conditions before placing an order.',
      boxLabel: 'Instant account',
      boxValue: escapeHtml(account),
      button: { label: 'Open Terminal', path: '/terminal' },
    }),
  }),
  // The funded-stage account created after a passed challenge (sent together with fundedQualified)
  fundedReady: (account: string) => ({
    type: 'noreply' as SenderType,
    subject: 'Your funded account is ready',
    html: brandedLayout({
      banner: BANNERS.fundedReady,
      title: 'Your funded account is ready',
      message: 'Your funded-stage account is now active. Review the applicable rules and access your trading terminal.',
      boxLabel: 'Funded-stage account',
      boxValue: escapeHtml(account),
      button: { label: 'Start Trading', path: '/terminal' },
    }),
  }),
  fundedQualified: (account: string) => ({
    type: 'noreply' as SenderType,
    subject: 'Congratulations, you are funded',
    html: brandedLayout({
      banner: BANNERS.funded,
      title: 'Congratulations, you’re funded!',
      message: 'You have qualified for the funded stage. Your next-stage account details and applicable rules are available in your dashboard.',
      boxLabel: 'Funded stage',
      boxValue: escapeHtml(account),
      button: { label: 'View Funded Account', path: '/dashboard/accounts' },
    }),
  }),
  payoutRequested: (detail: string) => ({
    type: 'payouts' as SenderType,
    subject: 'Payout request received',
    html: brandedLayout({
      banner: BANNERS.payoutReceived,
      title: 'Payout request received',
      message: 'We have received your payout request. You can follow its status in your dashboard while it is being reviewed.',
      boxLabel: 'Requested payout',
      boxValue: escapeHtml(detail),
      button: { label: 'Track Request', path: '/dashboard/payouts' },
    }),
  }),
  // There is a banner only for a declined payout; the other states keep the short message
  payoutUpdate: (status: string, amount: string, reason?: string) => ({
    type: 'payouts' as SenderType,
    subject: `Payout ${status.toLowerCase()}`,
    html:
      status === 'REJECTED'
        ? brandedLayout({
            banner: BANNERS.payoutDeclined,
            title: 'Payout request declined',
            message: `Your payout request of ${escapeHtml(amount)} was declined.`,
            boxLabel: 'Reason',
            boxValue: reason ? escapeHtml(reason) : undefined,
            button: { label: 'View Request', path: '/dashboard/payouts' },
          })
        : `<p>Your payout request of <b>${amount}</b> is now <b>${status}</b>.</p>`,
  }),
  payoutCertificate: (detail: string) => ({
    type: 'payouts' as SenderType,
    subject: 'Your payout certificate is ready',
    html: brandedLayout({
      banner: BANNERS.payoutCertificate,
      title: 'Your payout certificate is ready',
      message: 'Your payout certificate is available. Download it from your dashboard and celebrate your milestone.',
      boxLabel: 'Payout certificate',
      boxValue: escapeHtml(detail),
      button: { label: 'Download Certificate', path: '/dashboard/payouts' },
    }),
  }),
  totalPayoutCertificate: (total: string) => ({
    type: 'payouts' as SenderType,
    subject: 'Your total payout certificate is ready',
    html: brandedLayout({
      banner: BANNERS.totalPayoutCertificate,
      title: 'Your total payout certificate is ready',
      message: 'Your updated lifetime payout certificate is available. View and download it from your dashboard.',
      boxLabel: 'Lifetime payouts',
      boxValue: escapeHtml(total),
      button: { label: 'Download Certificate', path: '/dashboard/payouts' },
    }),
  }),
  commissionRequested: (detail: string) => ({
    type: 'affiliates' as SenderType,
    subject: 'Commission withdrawal requested',
    html: brandedLayout({
      banner: BANNERS.commissionRequested,
      title: 'Commission withdrawal requested',
      message: 'Your commission withdrawal request has been received. Track the status of your request in the affiliate dashboard.',
      boxLabel: 'Withdrawal request',
      boxValue: escapeHtml(detail),
      button: { label: 'Track Withdrawal', path: '/affiliates/dashboard/payouts' },
    }),
  }),
  commissionDeclined: (amount: string, reason: string) => ({
    type: 'affiliates' as SenderType,
    subject: 'Commission withdrawal declined',
    html: brandedLayout({
      banner: BANNERS.commissionDeclined,
      title: 'Commission withdrawal declined',
      message: `Your commission withdrawal request of ${escapeHtml(amount)} was declined.`,
      boxLabel: 'Reason',
      boxValue: escapeHtml(reason),
      button: { label: 'View Request', path: '/affiliates/dashboard/payouts' },
    }),
  }),
  newLogin: (device: string, portal: 'TRADER' | 'AFFILIATE') => ({
    type: 'security' as SenderType,
    subject: 'New login detected',
    html: brandedLayout({
      banner: BANNERS.newLogin,
      title: 'New login detected',
      message: 'We noticed a new sign-in to your account. If this was not you, secure your account and contact support.',
      boxLabel: 'Device / time',
      boxValue: escapeHtml(device),
      button: { label: 'Secure Account', path: portal === 'AFFILIATE' ? '/affiliates/dashboard/profile' : '/dashboard/settings' },
    }),
  }),
  giveawayWinner: (prize: string) => ({
    type: 'noreply' as SenderType,
    subject: 'Congratulations, you won!',
    html: brandedLayout({
      banner: BANNERS.winner,
      title: 'Congratulations, you won!',
      message: 'You are one of our giveaway winners. Your account has been issued and is waiting in your dashboard.',
      boxLabel: 'Your prize',
      boxValue: escapeHtml(prize),
      button: { label: 'View Account', path: '/dashboard/accounts' },
    }),
  }),
  // Automatic account restriction: a daily loss or maximum drawdown rule was breached (all positions were closed at the server mark)
  accountBreached: (planName: string, ruleLabel: string, stage: 'CHALLENGE' | 'FUNDED', account?: string) => ({
    type: 'noreply' as SenderType,
    subject: stage === 'FUNDED' ? 'Your funded account was disabled: risk rule breached' : 'Your challenge account was closed: risk rule breached',
    html: brandedLayout({
      banner: BANNERS.breached,
      title: 'Your account has been breached',
      message: `Your ${escapeHtml(planName)} account ${account ? `${escapeHtml(account)} ` : ''}reached the ${escapeHtml(ruleLabel)}. All working orders were cancelled, all open positions were closed at the server mark price and trading on this account is now ${stage === 'FUNDED' ? 'disabled' : 'closed'}. If you believe a technical fault caused this, you can request a technical review from your dashboard within 72 hours of the breach.`,
      boxLabel: 'Breach reason',
      boxValue: escapeHtml(ruleLabel),
      button: { label: 'View Dashboard', path: '/dashboard' },
    }),
  }),
  // The profit target was reached and a funded account was created
  challengePassed: (planName: string, account?: string) => ({
    type: 'payouts' as SenderType,
    subject: 'Congratulations, you passed the challenge',
    html: brandedLayout({
      banner: BANNERS.challengePassed,
      title: 'Challenge passed successfully',
      message: 'Congratulations! You have successfully hit your profit target. Check your dashboard for your next stage and account status.',
      boxLabel: 'Challenge account',
      boxValue: escapeHtml(account ?? planName),
      button: { label: 'View Dashboard', path: '/dashboard' },
    }),
  }),
  // Written by staff in Admin > Announcements
  announcement: (a: { topic: AnnouncementTopic; title: string; body: string; highlight?: string; bannerUrl?: string }) => {
    const t = ANNOUNCEMENT_TOPICS[a.topic];
    return {
      subject: a.title,
      html: brandedLayout({
        banner: a.bannerUrl || t.banner,
        title: escapeHtml(a.title),
        message: escapeHtml(a.body).replace(/\r?\n/g, '<br>'),
        boxLabel: t.boxLabel,
        boxValue: a.highlight ? escapeHtml(a.highlight) : undefined,
        button: { label: t.button, path: '/dashboard' },
        marketing: t.marketing,
      }),
    };
  },
};


//services and structures


//services and structures