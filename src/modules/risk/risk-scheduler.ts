// =====================================================================
// Risk monitor dispatch (QA risk handover 02 / 03).
//
// Before: accounts were evaluated in fixed groups of 5, one group after the other, and the monitor run waited for all of
// them. A breaching account runs its first forced-close attempt inside its evaluation (several seconds against a remote
// database), so ONE breach delayed the detection of every other account - in the reported incident the three breaches were
// detected about 8 seconds apart in the same BTC move.
// Now every account is evaluated on its own (bounded concurrency), a run waits at most `maxWaitMs` for them, and an account
// that is still being evaluated is skipped by the next run instead of being evaluated twice at the same time.
// Nothing about the risk decision itself changes: each evaluation still locks its account row and re-reads the state.
// =====================================================================

export interface DispatchOptions {
  // Evaluations running at the same time (across runs)
  concurrency: number;
  // How long one monitor run waits for the evaluations it started before it returns
  maxWaitMs: number;
}

export function createRiskDispatcher(evaluate: (accountId: string) => Promise<void>, opts: DispatchOptions) {
  const inFlight = new Map<string, Promise<void>>();
  let offset = 0;

  return {
    inFlight,
    /** Starts an evaluation for every account that is not already being evaluated; returns the ids started this run. */
    async dispatch(accountIds: string[]): Promise<string[]> {
      const started: string[] = [];
      const waits: Promise<void>[] = [];
      // Rotate the starting point so a saturated pool never starves the same accounts every run
      const n = accountIds.length;
      for (let k = 0; k < n && inFlight.size < opts.concurrency; k++) {
        const id = accountIds[(offset + k) % n];
        if (inFlight.has(id)) continue;
        const p = evaluate(id)
          .catch(() => undefined)
          .finally(() => inFlight.delete(id));
        inFlight.set(id, p);
        started.push(id);
        waits.push(p);
      }
      offset = n ? (offset + started.length) % n : 0;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([Promise.all(waits), new Promise<void>((r) => (timer = setTimeout(r, opts.maxWaitMs)))]);
      clearTimeout(timer);
      return started;
    },
  };
}
