/**
 * Framework-free coalesced refresh controller with strictly monotonic snapshot
 * and transfers sequence counters.
 *
 * Guarantees:
 * - Concurrent `refresh()` calls coalesce onto one loop and trigger a trailing
 *   re-read so callers always receive fresh state without dropping triggers.
 * - `onDashboardEvent(snap)` arriving during an in-flight refresh sets
 *   `trailingNeeded = true` instead of being dropped or racing `listTransfers()`.
 * - Two overlapping idle `onDashboardEvent` calls each get a unique monotonic
 *   `tSeq` so an out-of-order `listTransfers()` response can never overwrite
 *   newer state.
 */

export interface CoalescedFullState<TSnapshot, TSettings, TTransfer, TBrowser, TBatch> {
  snapshot: TSnapshot;
  settings: TSettings;
  transfers: TTransfer[];
  browser: TBrowser;
  batch: TBatch;
}

export interface CoalescedRefreshDeps<TSnapshot, TSettings, TTransfer, TBrowser, TBatch> {
  fetchFullState: () => Promise<CoalescedFullState<TSnapshot, TSettings, TTransfer, TBrowser, TBatch>>;
  fetchTransfers: () => Promise<TTransfer[]>;
  applyFullState: (state: {
    snapshot: TSnapshot;
    settings: TSettings;
    browser: TBrowser;
    batch: TBatch;
  }) => void;
  applySnapshot: (snapshot: TSnapshot) => void;
  applyTransfers: (transfers: TTransfer[]) => void;
  onError?: (err: unknown) => void;
  onFinally?: () => void;
}

export interface CoalescedRefreshController<TSnapshot> {
  refresh: () => Promise<TSnapshot | null>;
  onDashboardEvent: (snapshot: TSnapshot) => void;
  isInFlight: () => boolean;
}

export function createCoalescedRefreshController<
  TSnapshot,
  TSettings,
  TTransfer,
  TBrowser,
  TBatch
>(
  deps: CoalescedRefreshDeps<TSnapshot, TSettings, TTransfer, TBrowser, TBatch>
): CoalescedRefreshController<TSnapshot> {
  let snapshotSeq = 0;
  let transfersSeq = 0;
  let inFlightPromise: Promise<TSnapshot | null> | null = null;
  let trailingNeeded = false;
  let lastSnapshot: TSnapshot | null = null;

  const refresh = (): Promise<TSnapshot | null> => {
    if (inFlightPromise !== null) {
      trailingNeeded = true;
      return inFlightPromise;
    }

    const loop = (async (): Promise<TSnapshot | null> => {
      let lastAttemptSucceeded = false;
      try {
        do {
          trailingNeeded = false;
          lastAttemptSucceeded = false;
          const sSeq = ++snapshotSeq;
          const tSeq = ++transfersSeq;
          try {
            const full = await deps.fetchFullState();
            lastAttemptSucceeded = true;
            if (sSeq === snapshotSeq) {
              lastSnapshot = full.snapshot;
              deps.applyFullState({
                snapshot: full.snapshot,
                settings: full.settings,
                browser: full.browser,
                batch: full.batch
              });
            }
            if (tSeq === transfersSeq) {
              deps.applyTransfers(full.transfers);
            }
          } catch (err) {
            if (sSeq === snapshotSeq) {
              deps.onError?.(err);
            }
          }
        } while (trailingNeeded);
        return lastAttemptSucceeded ? lastSnapshot : null;
      } finally {
        inFlightPromise = null;
        deps.onFinally?.();
      }
    })();

    inFlightPromise = loop;
    return loop;
  };

  const onDashboardEvent = (snapshot: TSnapshot): void => {
    if (inFlightPromise !== null) {
      // Never drop events arriving mid-refresh: schedule a trailing full re-read.
      trailingNeeded = true;
      return;
    }

    const sSeq = ++snapshotSeq;
    const tSeq = ++transfersSeq;
    if (sSeq === snapshotSeq) {
      lastSnapshot = snapshot;
      deps.applySnapshot(snapshot);
    }

    void deps
      .fetchTransfers()
      .then((list) => {
        if (tSeq === transfersSeq) {
          deps.applyTransfers(list);
        }
      })
      .catch(() => undefined);
  };

  return {
    refresh,
    onDashboardEvent,
    isInFlight: () => inFlightPromise !== null
  };
}
