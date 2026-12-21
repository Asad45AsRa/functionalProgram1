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

// Plan names are written by staff, but an email must never carry markup that was not meant to be there.
const escapeHtml = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

// Shared layout for the welcome emails (same look as the sign-in code email)
const layout = (title: string, message: string): string =>
  `<div style="background:#000000;padding:32px 16px;font-family:Arial,Helvetica,sans-serif">
<div style="max-width:480px;margin:0 auto;background:#0F0F0F;border:1px solid #2E2E2E;border-radius:16px;padding:32px">
<div style="color:#99804A;font-size:22px;font-weight:700;letter-spacing:1px;text-align:center">Perpeye</div>
<p style="color:#FFFFFF;font-size:16px;margin:24px 0 8px">${title}</p>
<p style="color:#A0A0A0;font-size:14px;line-height:22px;margin:0 0 12px">${message}</p>
<p style="color:#A0A0A0;font-size:13px;line-height:20px;margin:0">Questions, complaints or privacy requests? Write to <a href="mailto:${SUPPORT_ADDRESS}" style="color:#99804A">${SUPPORT_ADDRESS}</a>.</p>
</div></div>`;

export const emailTemplates = {
  // First sign-up only (email code or Google)
  welcome: (portal: 'TRADER' | 'AFFILIATE') =>
    portal === 'AFFILIATE'
      ? {
          type: 'affiliates' as SenderType,
          subject: 'Welcome to the Perpeye affiliate program',
          html: layout('Welcome, affiliate', 'Your affiliate account is ready. Open your dashboard to get your referral link.'),
        }
      : {
          type: 'noreply' as SenderType,
          subject: 'Welcome to Perpeye',
          html: layout('Welcome to Perpeye', 'Your account is ready. Open your dashboard to choose a trading challenge.'),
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
    // Same look as the sign-up screens: #0F0F0F card, #99804A gold. Inline styles only (email clients).
    html: `<div style="background:#000000;padding:32px 16px;font-family:Arial,Helvetica,sans-serif">
<div style="max-width:440px;margin:0 auto;background:#0F0F0F;border:1px solid #2E2E2E;border-radius:16px;padding:32px;text-align:center">
<div style="color:#99804A;font-size:22px;font-weight:700;letter-spacing:1px">Perpeye</div>
<p style="color:#FFFFFF;font-size:16px;margin:24px 0 8px">Your sign-in code</p>
<div style="color:#99804A;font-size:34px;font-weight:700;letter-spacing:10px;padding:16px 0 16px 10px;border:1px solid #99804A;border-radius:12px;margin:16px 0">${code}</div>
<p style="color:#A0A0A0;font-size:13px;line-height:20px;margin:16px 0 0">This code expires in 10 minutes.<br>If you did not ask for it, you can ignore this email.</p>
</div></div>`,
  }),
  // Payment confirmed, the account is issued by our team
  paymentReceived: (planName: string) => ({
    type: 'noreply' as SenderType,
    subject: 'Payment received',
    html: `<p>We received your payment for the <b>${planName}</b> challenge. Your account will be issued to you shortly.</p>`,
  }),
  challengeActivated: (planName: string) => ({
    type: 'noreply' as SenderType,
    subject: 'Your challenge account is active',
    html: `<p>Your <b>${planName}</b> challenge account is now active. Good luck trading!</p>`,
  }),
  payoutUpdate: (status: string, amount: string) => ({
    type: 'payouts' as SenderType,
    subject: `Payout ${status.toLowerCase()}`,
    html: `<p>Your payout request of <b>${amount}</b> is now <b>${status}</b>.</p>`,
  }),
  // Automatic account restriction: a daily loss or maximum drawdown rule was breached (all positions were closed at the server mark)
  accountBreached: (planName: string, ruleLabel: string, stage: 'CHALLENGE' | 'FUNDED') => ({
    type: 'noreply' as SenderType,
    subject: stage === 'FUNDED' ? 'Your funded account was disabled: risk rule breached' : 'Your challenge account was closed: risk rule breached',
    html: `<div style="background:#000000;padding:32px 16px;font-family:Arial,Helvetica,sans-serif">
<div style="max-width:480px;margin:0 auto;background:#0F0F0F;border:1px solid #2E2E2E;border-radius:16px;padding:32px">
<div style="color:#99804A;font-size:22px;font-weight:700;letter-spacing:1px;text-align:center">Perpeye</div>
<p style="color:#FFFFFF;font-size:16px;margin:24px 0 8px">Risk rule breached</p>
<p style="color:#A0A0A0;font-size:14px;line-height:22px;margin:0 0 12px">Your <b style="color:#FFFFFF">${escapeHtml(planName)}</b> account reached the <b style="color:#FFFFFF">${escapeHtml(ruleLabel)}</b>.
All working orders were cancelled, all open positions were closed at the server mark price and trading on this account is now ${stage === 'FUNDED' ? 'disabled' : 'closed'}.</p>
<p style="color:#A0A0A0;font-size:14px;line-height:22px;margin:0">If you believe a technical fault caused this, you can request a technical review from your dashboard within 72 hours of the breach.</p>
</div></div>`,
  }),
  // The profit target was reached and a funded account was created
  challengePassed: (planName: string) => ({
    type: 'payouts' as SenderType,
    subject: 'Congratulations, you passed the challenge',
    html: `<div style="background:#000000;padding:32px 16px;font-family:Arial,Helvetica,sans-serif">
<div style="max-width:480px;margin:0 auto;background:#0F0F0F;border:1px solid #2E2E2E;border-radius:16px;padding:32px">
<div style="color:#99804A;font-size:22px;font-weight:700;letter-spacing:1px;text-align:center">Perpeye</div>
<p style="color:#FFFFFF;font-size:16px;margin:24px 0 8px">Challenge passed</p>
<p style="color:#A0A0A0;font-size:14px;line-height:22px;margin:0">You reached the profit target of your <b style="color:#FFFFFF">${escapeHtml(planName)}</b> challenge. Your funded account is ready in your dashboard.</p>
</div></div>`,
  }),
};