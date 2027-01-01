import { logger } from '../../config/logger';
import { prisma } from '../../config/prisma';
import { accountLabel, emailTemplates, sendEmail } from '../../services/email.service';
import { sendChallengeCertificateEmail } from '../../services/certificate-mail';
import { getSetting } from '../settings/settings.service';

// =====================================================================
// Trader notifications for automatic risk decisions.
//
// Called by the risk engine AFTER the decision transaction committed. It is best effort and never throws:
// a mail problem must never undo, delay or fail a risk decision. It can be switched off with the admin
// setting risk.notifyTraderOnRiskEvents.
// =====================================================================

// The outcomes the risk engine reports (the same shapes as risk.service.ts)
export type RiskOutcomeNotice =
  | { kind: 'BREACHED'; breach: string; accountStatus: string }
  | { kind: 'MARGIN_CLOSE' }
  | { kind: 'PASS_CANDIDATE' }
  | { kind: 'PASSED'; fundedAccountId: string };

const RULE_LABELS: Record<string, string> = {
  DAILY_LOSS: 'daily loss limit',
  MAX_DRAWDOWN: 'maximum drawdown limit',
};

export async function notifyRiskOutcomes(accountId: string, outcomes: RiskOutcomeNotice[]): Promise<void> {
  try {
    // Only breaches and passes are mailed (a margin-only close leaves the account active)
    const relevant = outcomes.filter((o) => o.kind === 'BREACHED' || o.kind === 'PASSED');
    if (relevant.length === 0) return;
    if (!(await getSetting('risk')).notifyTraderOnRiskEvents) return;

    const account = await prisma.tradingAccount.findUnique({
      where: { id: accountId },
      select: { stage: true, user: { select: { email: true } }, plan: { select: { name: true, productKey: true } } },
    });
    if (!account) return;

    for (const outcome of relevant) {
      // Demo accounts have their own emails (a demo pass has no funded stage and no certificate)
      if (account.plan.productKey === 'DEMO') {
        const demoMail =
          outcome.kind === 'BREACHED'
            ? emailTemplates.demoBreached(accountLabel(accountId), RULE_LABELS[outcome.breach] ?? 'risk limit')
            : emailTemplates.demoPassed(accountLabel(accountId));
        await sendEmail({ to: account.user.email, ...demoMail });
        continue;
      }
      const mail =
        outcome.kind === 'BREACHED'
          ? emailTemplates.accountBreached(account.plan.name, RULE_LABELS[outcome.breach] ?? 'risk limit', account.stage, accountLabel(accountId))
          : emailTemplates.challengePassed(account.plan.name, `${accountLabel(accountId)} | ${account.plan.name}`);
      await sendEmail({ to: account.user.email, ...mail });

      // A pass also created the funded account: both funded emails follow
      if (outcome.kind === 'PASSED') {
        await sendChallengeCertificateEmail(accountId);
        const funded = await prisma.tradingAccount.findUnique({ where: { id: outcome.fundedAccountId }, select: { startingBalance: true } });
        const detail = `${accountLabel(outcome.fundedAccountId)}${funded ? ` | $${Number(funded.startingBalance).toLocaleString('en-US')}` : ''}`;
        await sendEmail({ to: account.user.email, ...emailTemplates.fundedQualified(detail) });
        await sendEmail({ to: account.user.email, ...emailTemplates.fundedReady(detail) });
      }
    }
  } catch (err) {
    logger.error({ err, accountId }, 'Risk notification failed');
  }
}