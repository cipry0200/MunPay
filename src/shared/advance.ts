/**
 * Pure, zero-dependency helpers for invoice-level advance calculations
 * and Model B (Cutoff-Anchor Checkpoint + Post-Anchor Adjustments) balance math.
 * All arithmetic uses exact `bigint` bani — never floating-point numbers.
 */

import { stringToBani } from './money';
import type {
  AdvanceAllocation,
  AdvanceReconciliation,
  InvoiceRecord
} from './types';

function safeBani(value: string | null | undefined): bigint {
  if (!value || !value.trim()) return 0n;
  try {
    return stringToBani(value);
  } catch {
    return 0n;
  }
}

export function getInvoiceAdvanceCoveredBani(
  inv: Pick<InvoiceRecord, 'advanceCoveredBani'>
): bigint {
  const covered = safeBani(inv.advanceCoveredBani);
  return covered > 0n ? covered : 0n;
}

export function getInvoiceNetToPayBani(
  inv: Pick<InvoiceRecord, 'isPaid' | 'remainingBani' | 'advanceCoveredBani' | 'netToPayBani'>
): bigint {
  if (inv.isPaid) return 0n;
  const remaining = safeBani(inv.remainingBani);
  const covered = getInvoiceAdvanceCoveredBani(inv);
  if (covered <= 0n) {
    return remaining > 0n ? remaining : 0n;
  }
  return remaining > covered ? remaining - covered : 0n;
}

export function isInvoiceFullyCoveredByAdvance(
  inv: Pick<
    InvoiceRecord,
    'isPaid' | 'remainingBani' | 'advanceCoveredBani' | 'netToPayBani' | 'advanceOverAllocated'
  >
): boolean {
  if (inv.isPaid || inv.advanceOverAllocated) return false;
  const covered = getInvoiceAdvanceCoveredBani(inv);
  return covered > 0n && getInvoiceNetToPayBani(inv) === 0n;
}

export function isInvoicePartiallyCoveredByAdvance(
  inv: Pick<
    InvoiceRecord,
    'isPaid' | 'remainingBani' | 'advanceCoveredBani' | 'netToPayBani' | 'advanceOverAllocated'
  >
): boolean {
  if (inv.isPaid || inv.advanceOverAllocated) return false;
  const covered = getInvoiceAdvanceCoveredBani(inv);
  return covered > 0n && getInvoiceNetToPayBani(inv) > 0n;
}

/**
 * Parses a user-entered RON amount string (Romanian or dot-decimal) into exact integer bani.
 * Examples: "150,50" -> 15050n, "1.250,00" -> 125000n, "150.5" -> 15050n, "200" -> 20000n, "0,00" -> 0n.
 * Rejects empty, negative, non-numeric, or >2 decimal places.
 */
export function parseRonInputToBani(raw: string): bigint | null {
  const cleaned = raw
    .replace(/\bRON\b|\blei\b/gi, '')
    .replace(/[\s\u00A0\u202F]+/g, '')
    .trim();
  if (!cleaned || cleaned.startsWith('-')) return null;

  let normalized = cleaned;
  const hasComma = cleaned.includes(',');
  const hasDot = cleaned.includes('.');

  if (hasComma && hasDot) {
    const lastComma = cleaned.lastIndexOf(',');
    const lastDot = cleaned.lastIndexOf('.');
    if (lastComma > lastDot) {
      // Romanian: 1.250,50
      normalized = cleaned.replace(/\./g, '').replace(',', '.');
    } else {
      // English: 1,250.50
      normalized = cleaned.replace(/,/g, '');
    }
  } else if (hasComma) {
    const parts = cleaned.split(',');
    if (parts.length !== 2) return null;
    normalized = `${parts[0]}.${parts[1]}`;
  } else if (hasDot) {
    const parts = cleaned.split('.');
    if (parts.length > 2) {
      // Multiple dots => thousands separators only (e.g. 1.000.000)
      normalized = parts.join('');
    }
  }

  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(normalized);
  if (!m) return null;
  const lei = BigInt(m[1]!);
  const baniStr = (m[2] ?? '').padEnd(2, '0');
  return lei * 100n + BigInt(baniStr);
}

/**
 * Alias explicitly documenting non-negative RON parsing (`0,00` -> `0n`).
 */
export function parseNonNegativeRonInputToBani(raw: string): bigint | null {
  return parseRonInputToBani(raw);
}

// ---------------------------------------------------------------------------
// Model B — Cutoff-Anchor Checkpoint + Post-Anchor Adjustments Engine
// ---------------------------------------------------------------------------

/**
 * Returns the active checkpoint with the latest `(effectiveDate DESC, createdAt DESC, id DESC)`.
 */
export function pickActiveAdvanceCheckpoint(
  reconciliations: readonly AdvanceReconciliation[]
): AdvanceReconciliation | null {
  const active = reconciliations.filter(
    (r) => r.status === 'active' && r.kind === 'checkpoint' && r.confirmedBalanceBani !== null
  );
  if (active.length === 0) return null;
  active.sort((a, b) => {
    const dCmp = b.effectiveDate.localeCompare(a.effectiveDate);
    if (dCmp !== 0) return dCmp;
    const cCmp = b.createdAt.localeCompare(a.createdAt);
    if (cCmp !== 0) return cCmp;
    return b.id.localeCompare(a.id);
  });
  return active[0] ?? null;
}

/**
 * Determines whether an allocation is already subsumed inside `anchor` (and thus
 * must NOT be subtracted again from `anchor.confirmedBalanceBani`).
 */
export function isAllocationIncludedInAnchor(
  alloc: Pick<AdvanceAllocation, 'targetIssueDate' | 'createdAt'>,
  anchor: AdvanceReconciliation | null
): boolean {
  if (!anchor) return false;
  if (anchor.cutoffMode === 'cutoff_date') {
    const issueDate = (alloc.targetIssueDate ?? '').trim();
    return issueDate ? issueDate <= anchor.effectiveDate : alloc.createdAt <= anchor.createdAt;
  }
  // `as_of_now` (or fallback): anything created at or before anchor is included
  return alloc.createdAt <= anchor.createdAt;
}

/**
 * Determines whether an adjustment occurs strictly after `anchor` and therefore
 * applies on top of `anchor.confirmedBalanceBani`.
 */
export function isAdjustmentPostAnchor(
  adj: Pick<AdvanceReconciliation, 'effectiveDate' | 'createdAt'>,
  anchor: AdvanceReconciliation | null
): boolean {
  if (!anchor) return true;
  if (anchor.cutoffMode === 'cutoff_date') {
    const effDate = (adj.effectiveDate ?? '').trim();
    if (effDate > anchor.effectiveDate) return true;
    if (effDate === anchor.effectiveDate && adj.createdAt > anchor.createdAt) return true;
    return false;
  }
  return adj.createdAt > anchor.createdAt;
}

export interface AdvanceSourceBalanceResult {
  activeCheckpoint: AdvanceReconciliation | null;
  anchorBalanceBani: bigint;
  postAnchorConsumedBani: bigint;
  postAnchorAdjustmentsBani: bigint;
  includedInAnchorCount: number;
  includedInAnchorBani: bigint;
  postAnchorCount: number;
  rawRemainingBani: bigint;
  remainingBani: bigint;
  totalConsumedAllActiveBani: bigint;
  includedAllocationIds: Set<string>;
}

/**
 * Pure Model B balance calculation shared across LedgerStore, Backup V2 merge validation,
 * and AlocaAvansModal live previews.
 *
 * Formula:
 *   remaining = anchor + SUM(post-anchor active adjustments) - SUM(post-anchor active allocations)
 * where `anchor` is the latest active checkpoint's `confirmedBalanceBani` (or `initialAmountBani`).
 */
export function computeAdvanceSourceBalance(input: {
  initialAmountBani: string;
  reconciliations: readonly AdvanceReconciliation[];
  allocations: readonly AdvanceAllocation[];
}): AdvanceSourceBalanceResult {
  const initialBani = safeBani(input.initialAmountBani);
  const activeCheckpoint = pickActiveAdvanceCheckpoint(input.reconciliations);
  const anchorBalanceBani =
    activeCheckpoint && activeCheckpoint.confirmedBalanceBani !== null
      ? safeBani(activeCheckpoint.confirmedBalanceBani)
      : initialBani;

  let postAnchorAdjustmentsBani = 0n;
  for (const r of input.reconciliations) {
    if (r.status !== 'active' || r.kind !== 'adjustment') continue;
    if (isAdjustmentPostAnchor(r, activeCheckpoint)) {
      postAnchorAdjustmentsBani += safeBani(r.deltaBani);
    }
  }

  let postAnchorConsumedBani = 0n;
  let postAnchorCount = 0;
  let includedInAnchorBani = 0n;
  let includedInAnchorCount = 0;
  let totalConsumedAllActiveBani = 0n;
  const includedAllocationIds = new Set<string>();

  for (const alloc of input.allocations) {
    if (alloc.status !== 'active') continue;
    const amt = safeBani(alloc.allocatedBani);
    totalConsumedAllActiveBani += amt;
    if (isAllocationIncludedInAnchor(alloc, activeCheckpoint)) {
      includedInAnchorCount += 1;
      includedInAnchorBani += amt;
      includedAllocationIds.add(alloc.id);
    } else {
      postAnchorCount += 1;
      postAnchorConsumedBani += amt;
    }
  }

  const rawRemainingBani = anchorBalanceBani + postAnchorAdjustmentsBani - postAnchorConsumedBani;
  const remainingBani = rawRemainingBani > 0n ? rawRemainingBani : 0n;

  return {
    activeCheckpoint,
    anchorBalanceBani,
    postAnchorConsumedBani,
    postAnchorAdjustmentsBani,
    includedInAnchorCount,
    includedInAnchorBani,
    postAnchorCount,
    rawRemainingBani,
    remainingBani,
    totalConsumedAllActiveBani,
    includedAllocationIds
  };
}
