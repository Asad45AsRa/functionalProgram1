import { describe, expect, it } from 'vitest';
import { Decimal } from '../src/utils/decimal';
import { effectiveSizeOf } from '../src/modules/trading/effective-size';

const legs = (m: Record<string, string>) => new Map(Object.entries(m).map(([k, v]) => [k, new Decimal(v)]));
const order = (o: Partial<Parameters<typeof effectiveSizeOf>[0]>) => ({ marketId: 'btc', side: 'BUY' as const, positionSide: null, closePosition: false, reduceOnly: false, size: '0.1', filledSize: '0', ...o });

describe('effective order size (REG-02)', () => {
  it('whole-position exit follows the live leg: short 0.10 -> 0.60', () => {
    const tp = order({ side: 'BUY', closePosition: true, reduceOnly: true, size: '0.1' });
    expect(effectiveSizeOf(tp, legs({ 'btc:SHORT': '0.6' })).toString()).toBe('0.6');
  });
  it('whole-position exit follows a partial close: long 0.20896 -> 0.10896', () => {
    const sl = order({ side: 'SELL', closePosition: true, reduceOnly: true, size: '0.20896' });
    expect(effectiveSizeOf(sl, legs({ 'btc:LONG': '0.10896' })).toString()).toBe('0.10896');
  });
  it('fixed-size exit is not expanded, only capped to the leg', () => {
    const fixed = order({ side: 'SELL', reduceOnly: true, size: '1' });
    expect(effectiveSizeOf(fixed, legs({ 'btc:LONG': '3' })).toString()).toBe('1');
    expect(effectiveSizeOf(fixed, legs({ 'btc:LONG': '0.4' })).toString()).toBe('0.4');
  });
  it('flat leg -> 0; opening order keeps its remaining size', () => {
    expect(effectiveSizeOf(order({ side: 'SELL', closePosition: true, reduceOnly: true }), legs({})).toString()).toBe('0');
    expect(effectiveSizeOf(order({ size: '2', filledSize: '0.5' }), legs({})).toString()).toBe('1.5');
  });
});
