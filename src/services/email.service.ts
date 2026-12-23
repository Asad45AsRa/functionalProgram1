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

interface BrandedEmail {
  banner: string; // file name inside public/emails
  title: string;
  message: string;
  boxLabel: string;
  boxValue: string;
  boxNote?: string;
  isCode?: boolean; // large, spaced digits
  button?: { label: string; path: string };
}

const brandedLayout = (mail: BrandedEmail): string => {
  const valueStyle = mail.isCode ? 'font-size:34px;line-height:44px;letter-spacing:10px;padding-left:10px' : 'font-size:18px;line-height:26px';
  const appUrl = env.FRONTEND_URL.replace(/\/$/, '');
  return `<div style="background:#000000;padding:24px 12px;font-family:Arial,Helvetica,sans-serif">
<div style="max-width:560px;margin:0 auto;background:#0F0F0F;border:1px solid #2E2E2E;border-radius:16px;padding:24px;text-align:center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-bottom:1px solid #2E2E2E"><tr>
<td align="left" style="padding-bottom:16px;color:#C9B27A;font-size:18px;font-weight:700">PERPEYE</td>
<td align="right" style="padding-bottom:16px;color:#8A8A8A;font-size:12px">perpeye.xyz</td>
</tr></table>
<img src="${BANNER_BASE_URL}/${mail.banner}" alt="${mail.title}" width="510" style="display:block;width:100%;height:auto;border:0;margin:24px 0 0">
<h1 style="color:#FFFFFF;font-size:24px;line-height:32px;margin:24px 0 12px">${mail.title}</h1>
<p style="color:#A0A0A0;font-size:14px;line-height:22px;margin:0 0 24px">${mail.message}</p>
<div style="background:#141414;border:1px solid #2E2E2E;border-radius:12px;padding:18px 12px;margin:0 0 20px">
<div style="color:#C9B27A;font-size:12px;margin-bottom:8px">${mail.boxLabel}</div>
<div style="color:#F0DCA8;font-weight:700;${valueStyle}">${mail.boxValue}</div>
${mail.boxNote ? `<div style="color:#8A8A8A;font-size:12px;margin-top:8px">${mail.boxNote}</div>` : ''}
</div>
${mail.button ? goldButton(mail.button.label, `${appUrl}${mail.button.path}`) : ''}
<div style="border-top:1px solid #2E2E2E;margin-top:28px;padding-top:16px;color:#8A8A8A;font-size:12px;line-height:20px">
Perpeye &nbsp;|&nbsp; <a href="mailto:${SUPPORT_ADDRESS}" style="color:#8A8A8A">Support Center</a><br>This is an automated account notification.
</div>
</div></div>`;
};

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
          html: brandedLayout({
            banner: 'Welcome.png',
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
      banner: 'login-code.png',
      title: 'Your login code',
      message: 'Enter this one-time code to securely sign in to your Perpeye account. Never share it with anyone.',
      boxLabel: 'ONE-TIME CODE',
      boxValue: code,
      boxNote: 'Do not share this code.',
      isCode: true,
    }),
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


//services and structures


//services and structures 