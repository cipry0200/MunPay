import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { getInvoiceNetToPayBani } from '../src/shared/advance';
import { MUNTENIA_CONFERENCE_IBAN } from '../src/shared/iban';
import type { InvoiceRecord } from '../src/shared/types';
import { LedgerStore } from '../src/main/storage';
import { createCoalescedRefreshController } from '../src/renderer/src/utils/refresh-controller';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `munpay-perf-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

interface DatasetMetrics {
  invoiceCount: number;
  advanceSourceCount: number;
  listAdvanceSourcesMs: number;
  listAdvanceSourcesQueries: number;
  listInvoicesMs: number;
  listInvoicesQueries: number;
  snapshotMs: number;
  snapshotQueries: number;
  advanceSummaryMs: number;
  advanceSummaryQueries: number;
}

function withQueryCounter<T>(ledger: LedgerStore, fn: () => T): { result: T; queries: number } {
  const db = (ledger as unknown as { db: DatabaseSync }).db;
  const originalPrepare = db.prepare.bind(db);
  let queries = 0;
  (db as unknown as { prepare: DatabaseSync['prepare'] }).prepare = ((sql: string) => {
    queries += 1;
    return originalPrepare(sql);
  }) as DatabaseSync['prepare'];
  try {
    const result = fn();
    return { result, queries };
  } finally {
    (db as unknown as { prepare: DatabaseSync['prepare'] }).prepare = originalPrepare;
  }
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function measureMedian<T>(
  ledger: LedgerStore,
  runs: number,
  fn: () => T
): { ms: number; queries: number; last: T } {
  // Warmup
  fn();
  const times: number[] = [];
  let queries = 0;
  let last!: T;
  for (let i = 0; i < runs; i += 1) {
    const t0 = performance.now();
    const out = withQueryCounter(ledger, fn);
    const t1 = performance.now();
    times.push(t1 - t0);
    queries = out.queries;
    last = out.result;
  }
  return { ms: median(times), queries, last };
}

function seedSyntheticLedger(invoiceCount: number, advanceSourceCount = 20): LedgerStore {
  const dir = makeTempDir(`n${invoiceCount}`);
  const ledger = new LedgerStore(join(dir, 'ledger.sqlite'));
  ledger.open();

  ledger.upsertPortalAccount({
    id: 'acc_perf',
    label: 'District Perf Test',
    email: 'perf@example.invalid',
    kind: 'biserici'
  });

  const locationCount = 20;
  const providers = [
    { name: 'ENGIE ROMANIA SA', cif: 'RO13093222' },
    { name: 'E.ON ENERGIE ROMANIA SA', cif: 'RO22043010' },
    { name: 'APA NOVA BUCURESTI SA', cif: 'RO12276949' },
    { name: 'HIDROELECTRICA SA', cif: 'RO13267213' }
  ];

  for (let i = 0; i < locationCount; i += 1) {
    ledger.upsertLocationFromSync({
      portalAccountId: 'acc_perf',
      consumptionId: String(1000 + i),
      name: `Biserica Sintetica ${i + 1}`,
      iban: MUNTENIA_CONFERENCE_IBAN,
      payEnabled: true,
      payOpEnabled: false,
      dashboardBalanceBani: '0',
      computedBalanceBani: '0',
      balanceReconciled: true,
      lastSyncAt: '2026-12-28T10:00:00.000Z'
    });
  }

  const invoices: InvoiceRecord[] = [];
  for (let i = 0; i < invoiceCount; i += 1) {
    const locIdx = i % locationCount;
    const consumptionId = String(1000 + locIdx);
    const provider = providers[locIdx % providers.length];
    const invoiceId = String(10000 + i);
    const isSourcePaid = i < advanceSourceCount;
    const isHistoryPaid = !isSourcePaid && i % 3 === 0;
    const isPaid = isSourcePaid || isHistoryPaid;
    const sumaBani = isSourcePaid ? '100000' : String(5000 + (i % 15) * 1000);
    const month = String((i % 12) + 1).padStart(2, '0');
    const day = String((i % 27) + 1).padStart(2, '0');
    const issueDate = isSourcePaid
      ? '2026-09-01'
      : i % 5 === 0
        ? `2026-10-${day}`
        : `2026-${month}-${day}`;

    invoices.push({
      id: `acc_perf:${consumptionId}:${invoiceId}`,
      portalAccountId: 'acc_perf',
      consumptionId,
      invoiceId,
      locationName: `Biserica Sintetica ${locIdx + 1}`,
      providerName: provider.name,
      cif: provider.cif,
      invoiceNumber: `PERF-${invoiceId}`,
      referintaConferinta: `REF/${consumptionId}/PERF-${invoiceId}`,
      issueDate,
      dueDate: '2027-01-15',
      sumaBani,
      paidAmountBani: isPaid ? sumaBani : '0',
      remainingBani: isPaid ? '0' : sumaBani,
      currencyId: 'RON',
      paidFlag: isPaid,
      paymentStatus: isPaid ? 2 : 0,
      isPaid,
      documentsBlobId: null,
      hasAttachment: false,
      opNumber: null,
      opDate: null,
      classification: isPaid ? 'NON_PAYABLE_OTHER' : 'PAYABLE',
      blockingReason: null,
      sharedSiblingLocations: [],
      offsettingPairInvoiceIds: [],
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      payEnabled: true,
      activeTransferId: null,
      activeTransferStatus: null,
      updatedAt: '2026-12-28T10:00:00.000Z'
    });
  }

  ledger.replaceInvoicesForAccount('acc_perf', invoices);

  // Build lookup of unpaid target invoices per location so every allocation matches
  // the source's portalAccountId, consumptionId, and providerName strictly.
  const unpaidByLoc = new Map<string, InvoiceRecord[]>();
  for (const inv of invoices) {
    if (!inv.isPaid) {
      const list = unpaidByLoc.get(inv.consumptionId);
      if (list) list.push(inv);
      else unpaidByLoc.set(inv.consumptionId, [inv]);
    }
  }

  for (let s = 0; s < advanceSourceCount; s += 1) {
    const sourceInv = invoices[s];
    const src = ledger.createAdvanceSource({
      portalAccountId: 'acc_perf',
      consumptionId: sourceInv.consumptionId,
      locationName: sourceInv.locationName,
      providerName: sourceInv.providerName,
      sourceKind: 'invoice_paid',
      sourceInvoiceRecordId: sourceInv.id,
      sourceInvoiceNumber: sourceInv.invoiceNumber,
      initialAmountBani: '100000',
      note: `Synthetic advance ${s + 1}`
    });

    ledger.recordAdvanceCheckpoint({
      advanceSourceId: src.id,
      cutoffMode: 'cutoff_date',
      effectiveDate: '2026-10-15',
      confirmedBalanceBani: '80000',
      note: 'Synthetic checkpoint'
    });

    ledger.recordAdvanceAdjustment({
      advanceSourceId: src.id,
      effectiveDate: '2026-11-01',
      deltaBani: '-1000',
      note: 'Synthetic adjustment'
    });

    const targets = (unpaidByLoc.get(sourceInv.consumptionId) ?? []).slice(0, 3);
    for (const target of targets) {
      ledger.allocateAdvanceToInvoice({
        advanceSourceId: src.id,
        targetInvoiceRecordId: target.id,
        allocatedBani: '2000',
        note: 'Synthetic allocation'
      });
    }
  }

  return ledger;
}

describe('Performance benchmark — synthetic SQLite datasets (270 / 1000 / 5000 invoices, 20 advance sources)', () => {
  it('measures listAdvanceSources, listInvoices, snapshot construction, and advance summary timing + query count', () => {
    const sizes = [270, 1000, 5000];
    const rows: DatasetMetrics[] = [];

    for (const invoiceCount of sizes) {
      const ledger = seedSyntheticLedger(invoiceCount, 20);
      try {
        const adv = measureMedian(ledger, 15, () =>
          ledger.listAdvanceSources({ includeArchived: true })
        );
        expect(adv.last).toHaveLength(20);
        for (const s of adv.last) {
          expect(s.sourceIssueDate).toBe('2026-09-01');
          expect(BigInt(s.remainingBani)).toBeGreaterThanOrEqual(0n);
        }

        const inv = measureMedian(ledger, 10, () => ledger.listInvoices());
        expect(inv.last).toHaveLength(invoiceCount);

        const snap = measureMedian(ledger, 10, () => {
          const portalAccounts = ledger.listPortalAccounts();
          const locations = ledger.listLocations();
          const invoices = ledger.listInvoices();
          const attentionItems = ledger.listAttentionItems();
          let totalPayable = 0n;
          for (const item of invoices) {
            if (
              item.classification === 'PAYABLE' &&
              !item.activeTransferId &&
              !item.isHidden &&
              !item.advanceOverAllocated
            ) {
              const net = getInvoiceNetToPayBani(item);
              if (net > 0n) totalPayable += net;
            }
          }
          const settings = ledger.getSettings();
          const advanceSources = ledger.listAdvanceSources({ includeArchived: true });
          const advanceAllocations = ledger.listAdvanceAllocations({ includeReversed: true });
          const advanceReconciliations = ledger.listAdvanceReconciliations({ includeReversed: true });
          return {
            portalAccounts,
            locations,
            invoices,
            attentionItems,
            totalPayable,
            settings,
            advanceSources,
            advanceAllocations,
            advanceReconciliations
          };
        });
        expect(snap.last.invoices).toHaveLength(invoiceCount);
        expect(snap.last.advanceSources).toHaveLength(20);

        const summary = measureMedian(ledger, 15, () => {
          const sources = ledger.listAdvanceSources({ includeArchived: false });
          const allocs = ledger.listAdvanceAllocations({ includeReversed: false });
          const recons = ledger.listAdvanceReconciliations({ includeReversed: false });
          let totalRemaining = 0n;
          let totalAllocated = 0n;
          for (const s of sources) totalRemaining += BigInt(s.remainingBani);
          for (const a of allocs) totalAllocated += BigInt(a.allocatedBani);
          return {
            sourceCount: sources.length,
            allocCount: allocs.length,
            reconCount: recons.length,
            totalRemaining,
            totalAllocated
          };
        });
        expect(summary.last.sourceCount).toBe(20);
        expect(summary.last.allocCount).toBe(60);
        expect(summary.last.reconCount).toBe(40);

        rows.push({
          invoiceCount,
          advanceSourceCount: 20,
          listAdvanceSourcesMs: adv.ms,
          listAdvanceSourcesQueries: adv.queries,
          listInvoicesMs: inv.ms,
          listInvoicesQueries: inv.queries,
          snapshotMs: snap.ms,
          snapshotQueries: snap.queries,
          advanceSummaryMs: summary.ms,
          advanceSummaryQueries: summary.queries
        });
      } finally {
        ledger.close();
      }
    }

    const lines = [
      '| Invoices | Sources | listAdvanceSources (ms / Q) | listInvoices (ms / Q) | snapshot (ms / Q) | advanceSummary (ms / Q) |',
      '|---:|---:|---:|---:|---:|---:|',
      ...rows.map(
        (r) =>
          `| ${r.invoiceCount} | ${r.advanceSourceCount} | ${r.listAdvanceSourcesMs.toFixed(2)} ms / ${r.listAdvanceSourcesQueries} | ${r.listInvoicesMs.toFixed(2)} ms / ${r.listInvoicesQueries} | ${r.snapshotMs.toFixed(2)} ms / ${r.snapshotQueries} | ${r.advanceSummaryMs.toFixed(2)} ms / ${r.advanceSummaryQueries} |`
      )
    ];
    console.log('\n[PERF BENCHMARK]\n' + lines.join('\n') + '\n');

    // Enforce O(1) bulk query ceiling for listAdvanceSources (was 3M + 1 = 61 queries for M = 20)
    for (const r of rows) {
      expect(r.listAdvanceSourcesQueries).toBeLessThanOrEqual(4);
      expect(r.listInvoicesQueries).toBe(1);
    }
  });
});

describe('refresh-controller — getSnapshotSeq() & refreshIfNoPushSince()', () => {
  function deferred<T>() {
    let resolve!: (v: T) => void;
    let reject!: (err: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function makeController(opts?: {
    fetchFullState?: () => Promise<{
      snapshot: string;
      settings: object;
      transfers: string[];
      browser: object;
      batch: null;
    }>;
  }) {
    let fullFetchCalls = 0;
    let appliedSnap = '';
    const errors: unknown[] = [];

    const ctrl = createCoalescedRefreshController<string, object, string[], object, null>({
      fetchFullState: async () => {
        fullFetchCalls += 1;
        if (opts?.fetchFullState) return opts.fetchFullState();
        return {
          snapshot: `full-${fullFetchCalls}`,
          settings: {},
          transfers: [`tr-${fullFetchCalls}`],
          browser: {},
          batch: null
        };
      },
      fetchTransfers: async () => ['event-tr'],
      applyFullState: (st) => {
        appliedSnap = st.snapshot;
      },
      applySnapshot: (s) => {
        appliedSnap = s;
      },
      applyTransfers: () => {},
      onError: (err) => errors.push(err)
    });

    return {
      ctrl,
      getFullFetchCalls: () => fullFetchCalls,
      getAppliedSnap: () => appliedSnap,
      getErrors: () => errors
    };
  }

  it('tracks a strictly monotonic seq across applied pushes and refresh completions, excluding failed refreshes', async () => {
    let shouldFail = false;
    const h = makeController({
      fetchFullState: async () => {
        if (shouldFail) throw new Error('boom');
        return {
          snapshot: 'ok',
          settings: {},
          transfers: [],
          browser: {},
          batch: null
        };
      }
    });

    expect(h.ctrl.getSnapshotSeq()).toBe(0);

    await h.ctrl.refresh();
    expect(h.ctrl.getSnapshotSeq()).toBe(1);

    h.ctrl.onDashboardEvent('push-1');
    expect(h.ctrl.getSnapshotSeq()).toBe(2);

    shouldFail = true;
    expect(await h.ctrl.refresh()).toBeNull();
    expect(h.ctrl.getSnapshotSeq()).toBe(2); // failure does NOT bump seq
    expect(h.getErrors()).toHaveLength(1);

    shouldFail = false;
    await h.ctrl.refresh();
    expect(h.ctrl.getSnapshotSeq()).toBe(3);
  });

  it('skips redundant reload when dashboardUpdated push already arrived after seqBefore', async () => {
    const h = makeController();

    const seqBefore = h.ctrl.getSnapshotSeq();
    // Simulate mutation emitting dashboardUpdated push before IPC promise returns
    h.ctrl.onDashboardEvent('post-mutation-push');

    const triggered = await h.ctrl.refreshIfNoPushSince(seqBefore);
    expect(triggered).toBe(false);
    expect(h.getFullFetchCalls()).toBe(0);
    expect(h.getAppliedSnap()).toBe('post-mutation-push');
  });

  it('triggers exactly one reload when no push arrived since seqBefore so stale data never lingers', async () => {
    const h = makeController();
    h.ctrl.onDashboardEvent('initial');
    expect(h.getAppliedSnap()).toBe('initial');

    const seqBefore = h.ctrl.getSnapshotSeq();
    // Mutation finishes without pushing dashboardUpdated
    const triggered = await h.ctrl.refreshIfNoPushSince(seqBefore);
    expect(triggered).toBe(true);
    expect(h.getFullFetchCalls()).toBe(1);
    expect(h.getAppliedSnap()).toBe('full-1');
    expect(h.ctrl.getSnapshotSeq()).toBe(seqBefore + 1);
  });

  it('does NOT falsely skip reload when only a pre-mutation refresh completed without a push', async () => {
    const preMutationFetch = deferred<{
      snapshot: string;
      settings: object;
      transfers: string[];
      browser: object;
      batch: null;
    }>();
    let call = 0;
    const h = makeController({
      fetchFullState: async () => {
        call += 1;
        if (call === 1) return preMutationFetch.promise;
        return {
          snapshot: 'fresh-post-mutation',
          settings: {},
          transfers: [],
          browser: {},
          batch: null
        };
      }
    });

    // T0: unrelated refresh starts BEFORE mutation
    const prePromise = h.ctrl.refresh();
    // T1: mutation captures seqBefore while pre-mutation refresh is in flight
    const seqBefore = h.ctrl.getSnapshotSeq();
    // T2: pre-mutation refresh resolves with stale snapshot (NO push fired!)
    preMutationFetch.resolve({
      snapshot: 'stale-pre-mutation',
      settings: {},
      transfers: [],
      browser: {},
      batch: null
    });
    await prePromise;
    expect(h.getAppliedSnap()).toBe('stale-pre-mutation');
    expect(h.ctrl.getSnapshotSeq()).toBe(seqBefore + 1);

    // T3: mutation finishes without push -> must still reload!
    const triggered = await h.ctrl.refreshIfNoPushSince(seqBefore);
    expect(triggered).toBe(true);
    expect(h.getFullFetchCalls()).toBe(2);
    expect(h.getAppliedSnap()).toBe('fresh-post-mutation');
  });

  it('awaits the in-flight trailing refresh when a push arrived mid-refresh instead of issuing a 3rd reload', async () => {
    const first = deferred<{
      snapshot: string;
      settings: object;
      transfers: string[];
      browser: object;
      batch: null;
    }>();
    const trailing = deferred<{
      snapshot: string;
      settings: object;
      transfers: string[];
      browser: object;
      batch: null;
    }>();
    let call = 0;
    const h = makeController({
      fetchFullState: async () => {
        call += 1;
        return call === 1 ? first.promise : trailing.promise;
      }
    });

    const inFlight = h.ctrl.refresh();
    const seqBefore = h.ctrl.getSnapshotSeq();

    // Push arrives while refresh() is in flight -> schedules trailing iteration
    h.ctrl.onDashboardEvent('mid-flight-push');

    const checkPromise = h.ctrl.refreshIfNoPushSince(seqBefore);

    first.resolve({
      snapshot: 'stale-iter-1',
      settings: {},
      transfers: [],
      browser: {},
      batch: null
    });
    await Promise.resolve();
    await Promise.resolve();

    trailing.resolve({
      snapshot: 'fresh-iter-2',
      settings: {},
      transfers: [],
      browser: {},
      batch: null
    });

    const [triggered] = await Promise.all([checkPromise, inFlight]);
    expect(triggered).toBe(false);
    expect(h.getFullFetchCalls()).toBe(2); // NO 3rd redundant reload!
    expect(h.getAppliedSnap()).toBe('fresh-iter-2');
  });

  it('recovers with a refresh when a mid-refresh push trailing iteration fails', async () => {
    const first = deferred<{
      snapshot: string;
      settings: object;
      transfers: string[];
      browser: object;
      batch: null;
    }>();
    let call = 0;
    const h = makeController({
      fetchFullState: async () => {
        call += 1;
        if (call === 1) return first.promise;
        if (call === 2) throw new Error('transient trailing failure');
        return {
          snapshot: 'recovered-snap',
          settings: {},
          transfers: [],
          browser: {},
          batch: null
        };
      }
    });

    const inFlight = h.ctrl.refresh();
    const seqBefore = h.ctrl.getSnapshotSeq();
    h.ctrl.onDashboardEvent('mid-flight-push');

    const checkPromise = h.ctrl.refreshIfNoPushSince(seqBefore);
    first.resolve({
      snapshot: 'stale-iter-1',
      settings: {},
      transfers: [],
      browser: {},
      batch: null
    });

    const [triggered] = await Promise.all([checkPromise, inFlight]);
    expect(triggered).toBe(true);
    expect(h.getFullFetchCalls()).toBe(3);
    expect(h.getAppliedSnap()).toBe('recovered-snap');
  });

  it('handles consecutive mutations independently (push skips first, missing push refreshes second)', async () => {
    const h = makeController();

    const seq1 = h.ctrl.getSnapshotSeq();
    h.ctrl.onDashboardEvent('mutation-1-push');
    expect(await h.ctrl.refreshIfNoPushSince(seq1)).toBe(false);
    expect(h.getFullFetchCalls()).toBe(0);

    const seq2 = h.ctrl.getSnapshotSeq();
    expect(await h.ctrl.refreshIfNoPushSince(seq2)).toBe(true);
    expect(h.getFullFetchCalls()).toBe(1);
    expect(h.getAppliedSnap()).toBe('full-1');
  });
});
