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
  info: 'Perpeye <info@perpeye.xyz>',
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
  // Files sent with the mail; inlineContentId shows one inside the HTML as <img src="cid:...">
  attachments?: { filename: string; content: Buffer; inlineContentId?: string }[];
}

// Sends email through Resend. Without an API key (local development) the
// email is printed to the log instead, so you can copy verification links.
export async function sendEmail(input: EmailInput): Promise<boolean> {
  if (!resend) {
    logger.info({ to: input.to, subject: input.subject, html: input.html }, 'EMAIL (not sent, no RESEND_API_KEY)');
    return true;
  }
  try {
    // The SDK returns API errors instead of throwing (bad key, unverified domain...).
    const send = () =>
      resend.emails.send({
        from: SENDERS[input.type ?? 'noreply'],
        to: input.to,
        subject: input.subject,
        html: input.html,
        replyTo: input.replyTo ?? SUPPORT_ADDRESS,
        attachments: input.attachments,
      });
    let { error } = await send();
    // "application_error" = the request never reached Resend (network blip): one retry after a short pause
    if (error?.name === 'application_error') {
      await new Promise((r) => setTimeout(r, 1500));
      ({ error } = await send());
    }
    // Outside production the subject is logged too, so a blocked sign-in code can still be read while testing.
    if (error) logger.error({ err: error, to: input.to, ...(isProd ? {} : { subject: input.subject }) }, 'Failed to send email');
    return !error;
  } catch (err) {
    // Email problems must never break the main flow.
    logger.error({ err, to: input.to }, 'Failed to send email');
    return false;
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

// Emails without a banner (partner invite, payout status, wallet change, admin test) in the same design
export const layout = (title: string, message: string): string => brandedLayout({ title, message });

// ---------------------------------------------------------------------
// Branded layout with a banner image (design: Perpeye email templates PDF)
// ---------------------------------------------------------------------
// Email clients can only load images from a public URL, so this is not FRONTEND_URL (localhost in development).
// The files live in the frontend under public/emails. File names are case sensitive on the server.
const BANNER_BASE_URL = 'https://perpetual-prop-firm.vercel.app/emails';

// Figma: square corners everywhere. The background-color is the fallback for clients without gradients (Outlook desktop).
const goldButton = (label: string, href: string): string =>
  `<a href="${href}" style="display:inline-block;background-color:#99804A;background-image:linear-gradient(90deg,#99804A 0%,#FFFFFF 50%,#99804A 100%);border:solid #FFFFFF;border-width:1px 2px 1px 0;color:#0F0F0F;font-size:18px;line-height:56px;padding:0 34px;text-decoration:none">${label}&nbsp;&rarr;</a>`;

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
  commissionPaid: 'Commissionsuccessfullypaid.png',
  affiliateSuspended: 'AffiliateAccountSuspended.png',
  affiliateCertificate: 'AffiliateCertificate.png',
  challengeCertificate: 'ChallengePassed1.png',
  demoActive: 'YourDemoisactive.png',
  demoPassed: 'Demopassedsuccessfully.png',
  demoBreached: 'Yourdemohasbeenbreached.png',
  lifetimeMilestone: 'LifetimePayoutMilestone.png',
  payoutSubmitted: 'PayoutRequestSubmitted.png',
};

interface BrandedEmail {
  banner?: string; // file name inside public/emails, or a full image URL
  title: string;
  message: string;
  boxLabel?: string;
  boxValue?: string;
  rows?: [label: string, value: string][]; // several labelled lines in one box (values must already be escaped)
  marketing?: boolean; // footer with "Manage email preferences"
  tagline?: string; // white line under the message
  notice?: string; // gold line under the box
  boxNote?: string; // grey line under the box
  isCode?: boolean; // large sign-in code
  button?: { label: string; path: string };
}

const brandedLayout = (mail: BrandedEmail): string => {
  const appUrl = env.FRONTEND_URL.replace(/\/$/, '');
  const image = mail.banner && (/^(https?:\/\/|cid:)/.test(mail.banner) ? mail.banner : `${BANNER_BASE_URL}/${mail.banner}`);
  // Two spans instead of a space, so that copying the code gives the digits only
  const value = mail.isCode && mail.boxValue ? `<span style="margin-right:10px">${mail.boxValue.slice(0, 3)}</span><span>${mail.boxValue.slice(3)}</span>` : mail.boxValue;
  const valueStyle = mail.isCode ? 'font-size:36px;line-height:44px' : 'font-size:20px;line-height:28px';
  return `<div style="max-width:600px;margin:0 auto;background:#0F0F0F;text-align:center;font-family:'Neue Montreal','Helvetica Neue',Helvetica,Arial,sans-serif">
<div style="padding:12px 24px;background:#0F0F0F">
<img src="${BANNER_BASE_URL}/toplogo.png" alt="Perpeye" height="32" style="display:inline-block;height:32px;width:auto;max-width:80%;border:0;color:#FFFFFF;font-size:20px">
</div>
${image ? `<img src="${image}" alt="${mail.title}" width="600" style="display:block;width:100%;height:auto;border:0">` : ''}
<div style="padding:36px 28px 44px">
<h1 style="color:#FFFFFF;font-size:28px;font-weight:500;letter-spacing:-0.5px;line-height:34px;margin:0 0 22px">${mail.title}</h1>
<p style="color:#A0A0A0;font-size:16px;line-height:22px;max-width:480px;margin:0 auto">${mail.message}</p>
${mail.tagline ? `<p style="color:#FFFFFF;font-size:16px;line-height:22px;margin:14px 0 0">${mail.tagline}</p>` : ''}
${value ? `<div style="margin-top:26px"><div style="display:inline-block;min-width:216px;background:#1B1A14;padding:15px 22px">
${mail.boxLabel ? `<div style="color:#A0A0A0;font-size:13px;line-height:18px;margin-bottom:4px">${mail.boxLabel}</div>` : ''}
<div style="color:#99804A;font-weight:600;${valueStyle}">${value}</div>
</div></div>` : ''}
${mail.rows?.length ? `<div style="margin-top:26px"><div style="display:inline-block;min-width:280px;max-width:100%;background:#1B1A14;padding:8px 22px;text-align:left">
${mail.rows.map(([label, text]) => `<div style="padding:8px 0"><div style="color:#A0A0A0;font-size:13px;line-height:18px">${label}</div><div style="color:#99804A;font-weight:600;font-size:17px;line-height:24px;word-break:break-word">${text}</div></div>`).join('')}
</div></div>` : ''}
${mail.notice ? `<p style="color:#99804A;font-size:16px;line-height:22px;margin:30px 0 0">${mail.notice}</p>` : ''}
${mail.boxNote ? `<p style="color:#A0A0A0;font-size:16px;line-height:22px;max-width:460px;margin:0 auto">${mail.boxNote}</p>` : ''}
${mail.button ? `<div style="margin-top:32px">${goldButton(mail.button.label, /^(mailto:|https?:\/\/)/.test(mail.button.path) ? mail.button.path : `${appUrl}${mail.button.path}`)}</div>` : ''}
${mail.marketing ? `<p style="font-size:12px;margin:32px 0 0"><a href="mailto:${SUPPORT_ADDRESS}?subject=Unsubscribe" style="color:#8A8A8A">Manage email preferences</a></p>` : ''}
</div></div>`;
};

// The "Email" choices of the announcement form (the labels must match the frontend page Announcements.tsx)
const ANNOUNCEMENT_TOPICS = {
  'Platform update': { banner: BANNERS.platformUpdate, boxLabel: 'Update', button: 'View Update', marketing: false },
  Maintenance: { banner: BANNERS.maintenance, boxLabel: 'Maintenance window (UTC)', button: 'View Status', marketing: false },
  Giveaway: { banner: BANNERS.giveaway, boxLabel: 'Giveaway', button: 'Enter Giveaway', marketing: true },
  'Exclusive offer': { banner: BANNERS.offer, boxLabel: 'Your offer', button: 'View Offer', marketing: true },
  'Custom banner': { banner: undefined, boxLabel: 'Details', button: 'Open Dashboard', marketing: true },
  'General message': { banner: undefined, boxLabel: 'Details', button: 'Open Dashboard', marketing: false },
};
export type AnnouncementTopic = keyof typeof ANNOUNCEMENT_TOPICS;
export const isAnnouncementTopic = (value: unknown): value is AnnouncementTopic => Object.prototype.hasOwnProperty.call(ANNOUNCEMENT_TOPICS, String(value));

const greeting = (username?: string) => (username ? `Hey @${escapeHtml(username)}` : 'Hey');

export const emailTemplates = {
  // First sign-up only (email code or Google)
  welcome: (portal: 'TRADER' | 'AFFILIATE', referralCode?: string, username?: string) =>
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
            title: 'Welcome To Perpeye.',
            message: `${greeting(username)}, your account is ready. Explore your dashboard, choose your challenge, and start your trading journey.`,
            tagline: 'Trade crypto perps. Prove your skills. Get funded.',
            button: { label: 'Explore your dashboard', path: '/dashboard' },
          }),
        },
  // An admin added this person as an affiliate partner
  partnerInvite: (name: string) => ({
    type: 'partnerships' as SenderType,
    subject: 'You have been added as a Perpeye partner',
    html: layout('Welcome, partner', `Hello ${escapeHtml(name)}, your Perpeye affiliate dashboard is ready. Sign in with this email address to get started.`),
  }),
  // Passwordless sign-in (trader /signup and affiliate /affiliates/join)
  loginCode: (code: string, username?: string) => ({
    type: 'security' as SenderType,
    subject: `${code} is your Perpeye sign-in code`,
    html: brandedLayout({
      banner: BANNERS.loginCode,
      title: 'Your Login Code.',
      message: `${greeting(username)}, use the verification code below to securely sign in to your Perpeye account.`,
      boxValue: code,
      isCode: true,
      notice: 'This code expires in 10 minutes.',
      boxNote: 'Never share this code with anyone. If you didn’t request it, you can safely ignore this email.',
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
        : layout(`Payout ${status.toLowerCase()}`, `Your payout request of <b>${escapeHtml(amount)}</b> is now <b>${escapeHtml(status)}</b>.`),
  }),
  // certificate: the attached certificate PNG shown in place of the banner (inline content id)
  payoutCertificate: (detail: string, certificate?: string) => ({
    type: 'payouts' as SenderType,
    subject: 'Your payout certificate is ready',
    html: brandedLayout({
      banner: certificate ? `cid:${certificate}` : BANNERS.payoutCertificate,
      title: 'Your payout certificate is ready',
      message: certificate
        ? 'Your payout was approved. Here is your payout certificate, also attached to this email. Celebrate your milestone.'
        : 'Your payout certificate is available. Download it from your dashboard and celebrate your milestone.',
      boxLabel: 'Payout certificate',
      boxValue: escapeHtml(detail),
      button: { label: certificate ? 'View Payouts' : 'Download Certificate', path: '/dashboard/payouts' },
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
  // ----- Affiliate account -----
  affiliateSuspended: (name: string, affiliateId: string, reason: string) => ({
    type: 'affiliates' as SenderType,
    subject: 'Important Update Regarding Your Affiliate Account',
    html: brandedLayout({
      banner: BANNERS.affiliateSuspended,
      title: 'Affiliate Account Suspended',
      message: `Hi ${escapeHtml(name)}, your Perpeye affiliate account has been suspended following a review of your affiliate activity. Access to affiliate program features may be restricted while your account is suspended.`,
      rows: [
        ['Affiliate ID', escapeHtml(affiliateId)],
        ['Account status', 'Suspended'],
        ['Reason', escapeHtml(reason)],
      ],
      boxNote: 'If you believe this is an error or would like more information, please contact our support team.',
      button: { label: 'Contact Support', path: `mailto:${SUPPORT_ADDRESS}` },
    }),
  }),
  affiliateCertificate: (name: string, affiliateId: string, level: string, issuedOn: string) => ({
    type: 'affiliates' as SenderType,
    subject: 'Your Perpeye Affiliate Certificate Is Ready',
    html: brandedLayout({
      banner: BANNERS.affiliateCertificate,
      title: 'Affiliate Certificate',
      message: `Congratulations, ${escapeHtml(name)}! We’re pleased to recognize you as a Perpeye affiliate. Your official certificate is attached to this email as a record of your partnership with Perpeye.`,
      rows: [
        ['Affiliate name', escapeHtml(name)],
        ['Affiliate ID', escapeHtml(affiliateId)],
        ['Level', escapeHtml(level)],
        ['Issued on', escapeHtml(issuedOn)],
      ],
      tagline: 'Thank you for being part of the Perpeye community.',
      button: { label: 'View Certificates', path: '/affiliates/dashboard/certificates' },
    }),
  }),
  commissionPaid: (detail: string) => ({
    type: 'affiliates' as SenderType,
    subject: 'Commission successfully paid',
    html: brandedLayout({
      banner: BANNERS.commissionPaid,
      title: 'Commission successfully paid',
      message: 'Your commission withdrawal has been processed. View the payment record in your affiliate dashboard.',
      boxLabel: 'Commission paid',
      boxValue: escapeHtml(detail),
      button: { label: 'View Payment', path: '/affiliates/dashboard/payouts' },
    }),
  }),
  // ----- Trader certificates and payouts -----
  challengePassCertificate: (name: string, account: string, plan: string, passedOn: string) => ({
    type: 'noreply' as SenderType,
    subject: 'Congratulations! You Passed Your Perpeye Challenge',
    html: brandedLayout({
      banner: BANNERS.challengeCertificate,
      title: 'Challenge Passed',
      message: `Congratulations, ${escapeHtml(name)}! You have successfully passed your ${escapeHtml(plan)} challenge by meeting its profit target and all applicable challenge requirements. Your official challenge pass certificate is attached to this email.`,
      rows: [
        ['Trading account', escapeHtml(account)],
        ['Challenge', escapeHtml(plan)],
        ['Result', 'Passed'],
        ['Passed on', escapeHtml(passedOn)],
      ],
      button: { label: 'View Dashboard', path: '/dashboard' },
    }),
  }),
  payoutSubmitted: (name: string, requestId: string, amount: string, network: string) => ({
    type: 'payouts' as SenderType,
    subject: 'We Received Your Payout Request',
    html: brandedLayout({
      banner: BANNERS.payoutSubmitted,
      title: 'Payout Request Submitted',
      message: `Hi ${escapeHtml(name)}, your payout request has been submitted successfully and is awaiting processing. We’ll notify you by email when there is an update to your request.`,
      rows: [
        ['Request ID', escapeHtml(requestId)],
        ['Requested amount', escapeHtml(amount)],
        ['Network', escapeHtml(network)],
        ['Status', 'Pending review'],
      ],
      button: { label: 'View Payout Status', path: '/dashboard/payouts' },
    }),
  }),
  lifetimeMilestone: (name: string, milestone: string, total: string, latest: string, date: string) => ({
    type: 'payouts' as SenderType,
    subject: `Your Perpeye Lifetime Payouts Reached ${milestone}`,
    html: brandedLayout({
      banner: BANNERS.lifetimeMilestone,
      title: 'Lifetime Payout Milestone',
      message: `Congratulations, ${escapeHtml(name)}! You’ve reached a new payout milestone with Perpeye. Your cumulative completed payouts are now ${escapeHtml(total)}.`,
      rows: [
        ['Lifetime payouts', escapeHtml(total)],
        ['Latest completed payout', escapeHtml(latest)],
        ['Milestone date', escapeHtml(date)],
      ],
      button: { label: 'View Payout Dashboard', path: '/dashboard/payouts' },
    }),
  }),
  // ----- Demo accounts -----
  demoActive: (account: string) => ({
    type: 'noreply' as SenderType,
    subject: 'Your demo account is active',
    html: brandedLayout({
      banner: BANNERS.demoActive,
      title: 'Your Demo Is Active',
      message: 'Your free demo account is ready. It trades with virtual money, so open the terminal and practise under the challenge rules.',
      boxLabel: 'Demo account',
      boxValue: escapeHtml(account),
      button: { label: 'Open Terminal', path: '/terminal' },
    }),
  }),
  demoPassed: (account: string) => ({
    type: 'noreply' as SenderType,
    subject: 'You passed your demo',
    html: brandedLayout({
      banner: BANNERS.demoPassed,
      title: 'Demo Passed Successfully',
      message: 'Congratulations! You reached the profit target on your demo account. A demo uses virtual money and does not unlock a funded account or payouts.',
      boxLabel: 'Demo account',
      boxValue: escapeHtml(account),
      button: { label: 'View Challenges', path: '/challenges' },
    }),
  }),
  demoBreached: (account: string, ruleLabel: string) => ({
    type: 'noreply' as SenderType,
    subject: 'Your demo account has been breached',
    html: brandedLayout({
      banner: BANNERS.demoBreached,
      title: 'Your Demo Has Been Breached',
      message: `Your demo account ${escapeHtml(account)} reached the ${escapeHtml(ruleLabel)}. Trading on this demo is now closed. No real money was involved.`,
      boxLabel: 'Breach reason',
      boxValue: escapeHtml(ruleLabel),
      button: { label: 'View Dashboard', path: '/dashboard' },
    }),
  }),
  // Written by staff in Admin > Announcements
  announcement: (a: {
    topic: AnnouncementTopic;
    title: string;
    body: string;
    highlight?: string;
    bannerUrl?: string;
    certificate?: { banner: string; rows: [string, string][]; path: string };
  }) => {
    const t = ANNOUNCEMENT_TOPICS[a.topic];
    return {
      subject: a.title,
      html: brandedLayout({
        banner: a.bannerUrl || t.banner || a.certificate?.banner,
        title: escapeHtml(a.title),
        message: escapeHtml(a.body).replace(/\r?\n/g, '<br>'),
        boxLabel: t.boxLabel,
        boxValue: a.highlight ? escapeHtml(a.highlight) : undefined,
        rows: a.certificate?.rows.map(([label, value]): [string, string] => [label, escapeHtml(value)]),
        button: { label: t.button, path: a.certificate?.path ?? '/dashboard' },
        marketing: t.marketing,
      }),
    };
  },
};


//services and structures


//services and structures