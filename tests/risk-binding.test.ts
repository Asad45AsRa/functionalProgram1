import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { riskUsage } from '../src/modules/risk/risk-guards';
import { evaluateRisk } from '../src/modules/risk/risk-rules';

// QA 01: bindingRule and usage.bindingRule must report the same rule (the effective, higher floor).
const d = (v: Decimal.Value) => new Decimal(v);
// Elite #PE-5583: $2,875 (115x $25), daily 3% ($86.25), static 6% -> daily floor 2,788.75, static floor 2,702.50
const elite = (equity: number, dayStart = 2875) =>
  evaluateRisk({ stage: 'CHALLENGE', startingBalance: d(2875), dayStartBalance: d(dayStart), dailyLossPct: d(3), maxDrawdownPct: d(6), profitTargetPct: d(10), equity: d(equity) });
const both = (r: ReturnType<typeof elite>) => {
  const u = riskUsage({ dailyLoss: r.dailyLoss, dailyAllowance: r.dailyAllowance, drawdown: r.drawdown, drawdownLimit: r.drawdownLimit, effectiveRule: r.bindingRule });
  return { bindingRule: r.bindingRule, usageBinding: u.binding, daily: u.dailyUsedPct.toFixed(2), static: u.staticUsedPct.toFixed(2), level: u.level };
};

describe('QA 01 binding rule', () => {
  it('Elite after forced closure (equity 2,642.27, below both floors): both fields DAILY_LOSS, bars capped at 100', () => {
    const r = elite(2642.267974);
    expect(r.dailyFloor.toString()).toBe('2788.75');
    expect(r.staticFloor.toString()).toBe('2702.5');
    expect(r.breach).toBe('DAILY_LOSS');
    expect(both(r)).toEqual({ bindingRule: 'DAILY_LOSS', usageBinding: 'DAILY_LOSS', daily: '100.00', static: '100.00', level: 'BREACHED' });
  });
  it('daily binds (higher daily floor), healthy equity', () => {
    const b = both(elite(2850));
    expect(b.bindingRule).toBe('DAILY_LOSS');
    expect(b.usageBinding).toBe('DAILY_LOSS');
  });
  it('static binds (day start far below start -> lower daily floor)', () => {
    const b = both(elite(2730, 2780)); // daily floor 2780 - 86.25 = 2693.75 < static 2702.50
    expect(b.bindingRule).toBe('MAX_DRAWDOWN');
    expect(b.usageBinding).toBe('MAX_DRAWDOWN');
  });
  it('equal floors report the static rule in both fields', () => {
    const b = both(elite(2750, 2788.75)); // daily floor 2788.75 - 86.25 = 2702.50 = static floor
    expect(b.bindingRule).toBe('MAX_DRAWDOWN');
    expect(b.usageBinding).toBe('MAX_DRAWDOWN');
  });
  it('without an effective rule the usage helper keeps its old behaviour', () => {
    expect(riskUsage({ dailyLoss: d(10), dailyAllowance: d(100), drawdown: d(50), drawdownLimit: d(100) }).binding).toBe('MAX_DRAWDOWN');
  });
});
