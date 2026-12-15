import { describe, expect, it } from 'vitest';
import { createRiskDispatcher } from '../src/modules/risk/risk-scheduler';

// QA risk handover 02 / 03: one breach with a slow forced close must not delay the other accounts' detection.
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('risk monitor dispatch', () => {
  it('a slow evaluation (forced close) does not delay the others, and the run returns after maxWaitMs', async () => {
    const doneAt: Record<string, number> = {};
    const t0 = Date.now();
    const d = createRiskDispatcher(
      async (id) => {
        await sleep(id === 'breach' ? 400 : 5);
        doneAt[id] = Date.now() - t0;
      },
      { concurrency: 20, maxWaitMs: 60 },
    );
    const ids = ['breach', 'a', 'b', 'c', 'd', 'e', 'f'];
    await d.dispatch(ids);
    const runMs = Date.now() - t0;
    expect(runMs).toBeLessThan(200); // old behaviour: the run waited for the 400 ms close
    for (const id of ids.slice(1)) expect(doneAt[id]).toBeLessThan(100); // all other accounts evaluated right away
    expect(d.inFlight.has('breach')).toBe(true); // the close is still running in the background
  });

  it('an account still being evaluated is skipped by the next run (never evaluated twice at once)', async () => {
    let running = 0;
    let maxRunning = 0;
    const calls: string[] = [];
    const d = createRiskDispatcher(
      async (id) => {
        calls.push(id);
        if (id === 'slow') {
          running++;
          maxRunning = Math.max(maxRunning, running);
          await sleep(150);
          running--;
        }
      },
      { concurrency: 20, maxWaitMs: 20 },
    );
    for (let i = 0; i < 4; i++) await d.dispatch(['slow', 'x']);
    expect(calls.filter((c) => c === 'slow')).toHaveLength(1);
    expect(calls.filter((c) => c === 'x').length).toBeGreaterThanOrEqual(4);
    expect(maxRunning).toBe(1);
    await sleep(160);
    await d.dispatch(['slow']);
    expect(calls.filter((c) => c === 'slow')).toHaveLength(2); // picked up again once it finished
  });

  it('respects the concurrency limit and rotates so no account is starved', async () => {
    const seen = new Set<string>();
    const d = createRiskDispatcher(
      async (id) => {
        seen.add(id);
        await sleep(30);
      },
      { concurrency: 2, maxWaitMs: 50 },
    );
    const ids = ['a', 'b', 'c', 'd', 'e'];
    const first = await d.dispatch(ids);
    expect(first).toHaveLength(2);
    for (let i = 0; i < 4; i++) await d.dispatch(ids);
    expect([...seen].sort()).toEqual(ids);
  });

  it('a failing evaluation is contained and frees its slot', async () => {
    const d = createRiskDispatcher(async (id) => {
      if (id === 'bad') throw new Error('boom');
    }, { concurrency: 5, maxWaitMs: 50 });
    await expect(d.dispatch(['bad', 'ok'])).resolves.toEqual(['bad', 'ok']);
    expect(d.inFlight.size).toBe(0);
  });
});
