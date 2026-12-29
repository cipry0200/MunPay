/**
 * Pure, zero-dependency helpers for invoice-level advance calculations
 * and Model B (Cutoff-Anchor Checkpoint + Post-Anchor Adjustments) balance math.
 * All arithmetic uses exact `bigint` bani — never floating-point numbers.
 */

import { stringToBani } from './money';
import type {
  AdvanceAllocation,
  AdvancePortalUploadState,
  AdvanceReconciliation,
  AdvanceSource,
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

// ---------------------------------------------------------------------------
// Provider Isolation, Double-Deduction Ceiling & External Undo Lock Helpers
// ---------------------------------------------------------------------------

const ROMANIAN_LEGAL_SUFFIX_TOKENS = new Set([
  'srl',
  'sa',
  'ra',
  'snc',
  'pfa',
  'scs',
  'sca',
  'ii',
  'if'
]);

/**
 * Normalizes a Romanian/EU CIF/CUI for deterministic provider matching:
 * strips whitespace/punctuation, removes leading "RO" prefix and leading zeros on numeric CUI.
 * Returns `""` when empty or lacking digits (e.g. `"RO"`, `"-"`, `null`).
 */
export function normalizeCif(cif: string | null | undefined): string {
  if (!cif) return '';
  const cleaned = cif.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!cleaned) return '';
  const withoutRo = cleaned.startsWith('RO') ? cleaned.slice(2) : cleaned;
  if (!/\d/.test(withoutRo)) return '';
  if (/^\d+$/.test(withoutRo)) {
    return withoutRo.replace(/^0+/, '');
  }
  return withoutRo;
}

/**
 * Normalizes a utility provider name into a canonical comparison key:
 * removes diacritics, lowercases, normalizes punctuation and Romanian legal-entity forms
 * (`S.C.`, `S.R.L.`, `S.A.`, `R.A.`, etc.) without merging distinct provider names.
 */
export function normalizeAdvanceProviderKey(name: string | null | undefined): string {
  if (!name) return '';
  let text = name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

  // Collapse dotted Romanian legal abbreviations before stripping general punctuation
  text = text
    .replace(/(?<![a-z0-9.])s\s*\.\s*r\s*\.\s*l(?:\s*\.(?![a-z0-9])|(?![a-z0-9.]))/g, ' srl ')
    .replace(/(?<![a-z0-9.])s\s*\.\s*n\s*\.\s*c(?:\s*\.(?![a-z0-9])|(?![a-z0-9.]))/g, ' snc ')
    .replace(/(?<![a-z0-9.])p\s*\.\s*f\s*\.\s*a(?:\s*\.(?![a-z0-9])|(?![a-z0-9.]))/g, ' pfa ')
    .replace(/(?<![a-z0-9.])s\s*\.\s*c\s*\.\s*s(?:\s*\.(?![a-z0-9])|(?![a-z0-9.]))/g, ' scs ')
    .replace(/(?<![a-z0-9.])s\s*\.\s*c\s*\.\s*a(?:\s*\.(?![a-z0-9])|(?![a-z0-9.]))/g, ' sca ')
    .replace(/(?<![a-z0-9.])s\s*\.\s*c(?:\s*\.(?![a-z0-9])|(?![a-z0-9.]))/g, ' sc ')
    .replace(/(?<![a-z0-9.])s\s*\.\s*a(?:\s*\.(?![a-z0-9])|(?![a-z0-9.]))/g, ' sa ')
    .replace(/(?<![a-z0-9.])r\s*\.\s*a(?:\s*\.(?![a-z0-9])|(?![a-z0-9.]))/g, ' ra ');

  const tokens = text
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  if (tokens.length === 0) return '';

  while (tokens.length > 1 && tokens[0] === 'sc') {
    tokens.shift();
  }
  while (tokens.length > 1 && ROMANIAN_LEGAL_SUFFIX_TOKENS.has(tokens[tokens.length - 1]!)) {
    tokens.pop();
  }

  return tokens.join(' ');
}

export type AdvanceProviderMatchReason =
  | 'wildcard'
  | 'cif_match'
  | 'name_match'
  | 'provider_mismatch'
  | 'ambiguous_target';

export interface AdvanceProviderMatchResult {
  matches: boolean;
  reason?: AdvanceProviderMatchReason;
}

/**
 * Strictly checks whether an advance source is allowed to cover a target invoice's provider.
 * - Explicit wildcard ONLY when both `source.providerName` and `source.providerCif` are blank.
 * - When both sides have a valid normalized CIF, CIF comparison is authoritative (mismatch blocks!).
 * - Missing/ambiguous target provider on a dedicated source is prudently rejected (`ambiguous_target`).
 * - Otherwise normalized provider names must match exactly (`name_match`).
 */
export function doesAdvanceSourceMatchProvider(
  source: { providerName?: string | null; providerCif?: string | null },
  target: { providerName?: string | null; providerCif?: string | null }
): AdvanceProviderMatchResult {
  const rawSrcName = (source.providerName ?? '').trim();
  const rawSrcCif = (source.providerCif ?? '').trim();

  if (!rawSrcName && !rawSrcCif) {
    return { matches: true, reason: 'wildcard' };
  }

  const srcCif = normalizeCif(source.providerCif);
  const tgtCif = normalizeCif(target.providerCif);
  if (srcCif && tgtCif) {
    return srcCif === tgtCif
      ? { matches: true, reason: 'cif_match' }
      : { matches: false, reason: 'provider_mismatch' };
  }

  const srcNameKey = normalizeAdvanceProviderKey(source.providerName);
  const tgtNameKey = normalizeAdvanceProviderKey(target.providerName);

  if (!tgtNameKey) {
    return { matches: false, reason: 'ambiguous_target' };
  }
  if (!srcNameKey) {
    // Dedicated source specified only via CIF (or non-alphanumeric name) without matching target CIF
    return { matches: false, reason: 'ambiguous_target' };
  }

  return srcNameKey === tgtNameKey
    ? { matches: true, reason: 'name_match' }
    : { matches: false, reason: 'provider_mismatch' };
}

export interface ComputeInvoiceAdvanceUsageInput {
  invoiceRecordId: string;
  invoiceGrossBani: string | bigint;
  allocations: ReadonlyArray<
    Pick<AdvanceAllocation, 'targetInvoiceRecordId' | 'allocatedBani' | 'status'> & {
      advanceSourceId?: string;
    }
  >;
  reconciliations: ReadonlyArray<
    Pick<AdvanceReconciliation, 'kind' | 'status' | 'deltaBani' | 'linkedInvoiceRecordId'> & {
      advanceSourceId?: string;
    }
  >;
}

export interface InvoiceAdvanceUsage {
  activeAllocatedBani: bigint;
  linkedAdjustmentBani: bigint;
  totalCoveredBani: bigint;
  remainingEligibleBani: bigint;
  hasDoubleCountingConflict: boolean;
  sameSourceOverlap: boolean;
  overAllocatedBani: bigint;
  activeAllocationCount: number;
  activeLinkedAdjustmentCount: number;
}

function toBigIntBani(value: string | bigint | null | undefined): bigint {
  if (typeof value === 'bigint') return value;
  return safeBani(value);
}

/**
 * Aggregates ALL active advance coverage on an invoice across ALL advance sources:
 * - Sums active `allocations` targeting `invoiceRecordId`
 * - Sums negative active `reconciliations` (`kind === 'adjustment'`) linked to `invoiceRecordId`
 * - Allows legitimate multi-source splits up to `invoiceGrossBani`
 * - Flags `hasDoubleCountingConflict` if total coverage exceeds `invoiceGrossBani` OR if
 *   the same advance source has both an active allocation and an active negative linked adjustment.
 */
export function computeInvoiceAdvanceUsage(
  input: ComputeInvoiceAdvanceUsageInput
): InvoiceAdvanceUsage {
  const grossRaw = toBigIntBani(input.invoiceGrossBani);
  const grossCeiling = grossRaw > 0n ? grossRaw : 0n;

  let activeAllocatedBani = 0n;
  let activeAllocationCount = 0;
  const allocSourceIds = new Set<string>();

  for (const alloc of input.allocations) {
    if (alloc.status !== 'active' || alloc.targetInvoiceRecordId !== input.invoiceRecordId) {
      continue;
    }
    const amt = safeBani(alloc.allocatedBani);
    if (amt <= 0n) continue;
    activeAllocatedBani += amt;
    activeAllocationCount += 1;
    if (alloc.advanceSourceId) {
      allocSourceIds.add(alloc.advanceSourceId);
    }
  }

  let linkedAdjustmentBani = 0n;
  let activeLinkedAdjustmentCount = 0;
  let sameSourceOverlap = false;

  for (const recon of input.reconciliations) {
    if (
      recon.status !== 'active' ||
      recon.kind !== 'adjustment' ||
      recon.linkedInvoiceRecordId !== input.invoiceRecordId
    ) {
      continue;
    }
    const delta = safeBani(recon.deltaBani);
    if (delta >= 0n) continue;
    linkedAdjustmentBani += -delta;
    activeLinkedAdjustmentCount += 1;
    if (recon.advanceSourceId && allocSourceIds.has(recon.advanceSourceId)) {
      sameSourceOverlap = true;
    }
  }

  const totalCoveredBani = activeAllocatedBani + linkedAdjustmentBani;
  const remainingEligibleBani =
    grossCeiling > totalCoveredBani ? grossCeiling - totalCoveredBani : 0n;
  const overAllocatedBani =
    totalCoveredBani > grossCeiling ? totalCoveredBani - grossCeiling : 0n;
  const hasDoubleCountingConflict = overAllocatedBani > 0n || sameSourceOverlap;

  return {
    activeAllocatedBani,
    linkedAdjustmentBani,
    totalCoveredBani,
    remainingEligibleBani,
    hasDoubleCountingConflict,
    sameSourceOverlap,
    overAllocatedBani,
    activeAllocationCount,
    activeLinkedAdjustmentCount
  };
}

export type AllocationUndoLockReasonCode =
  | 'portal_confirmed'
  | 'portal_upload_uncertain'
  | 'portal_paid';

export interface AllocationUndoLockResult {
  locked: boolean;
  reasonCode?: AllocationUndoLockReasonCode;
  messageRo?: string;
}

export interface AllocationUndoPortalInfo {
  includedInAnchor?: boolean;
  portalUploadState?: AdvancePortalUploadState | null;
  portalBlobId?: string | null;
  portalVerifiedAt?: string | null;
}

/**
 * Determines whether simple local Undo on an advance allocation must be blocked
 * because the invoice has already been confirmed/uploaded externally or marked paid on the portal.
 * Pre-cutoff-anchor allocations (which do not alter balance on Undo) remain reversible for `portal_paid`
 * unless an external portal upload was actually initiated/confirmed on that allocation.
 */
export function getAllocationUndoLockReason(
  alloc: Pick<
    AdvanceAllocation,
    'portalUploadState' | 'portalBlobId' | 'portalVerifiedAt' | 'includedInAnchor'
  >,
  invoice?: Pick<InvoiceRecord, 'isPaid' | 'documentsBlobId'> | null,
  portalInfo?: AllocationUndoPortalInfo
): AllocationUndoLockResult {
  const uploadState = portalInfo?.portalUploadState ?? alloc.portalUploadState ?? null;
  const blobId = (portalInfo?.portalBlobId ?? alloc.portalBlobId ?? '').trim();
  const verifiedAt = (portalInfo?.portalVerifiedAt ?? alloc.portalVerifiedAt ?? '').trim();
  const includedInAnchor = portalInfo?.includedInAnchor ?? alloc.includedInAnchor ?? false;

  if (uploadState === 'confirmed' || Boolean(verifiedAt) || Boolean(blobId)) {
    return {
      locked: true,
      reasonCode: 'portal_confirmed',
      messageRo:
        'Nu poți anula simplu această alocare deoarece dovada acoperirii din avans a fost confirmată pe portal (anularea locală nu anulează încărcarea de pe portal). Folosește „Confirmă sold” / „Actualizează soldul” pentru o reconciliere explicită cu istoric.'
    };
  }

  if (uploadState === 'pending_uncertain') {
    return {
      locked: true,
      reasonCode: 'portal_upload_uncertain',
      messageRo:
        'Nu poți anula simplu această alocare deoarece încărcarea dovezii pe portal a rămas în stare incertă (întreruptă sau neconfirmată). Verifică factura pe muntenia.e-utilitati.ro și folosește „Confirmă sold” / „Actualizează soldul” pentru reconciliere explicită.'
    };
  }

  if (invoice?.isPaid && !includedInAnchor) {
    return {
      locked: true,
      reasonCode: 'portal_paid',
      messageRo:
        'Nu poți anula simplu această alocare deoarece factura apare deja achitată pe portal (anularea locală ar putea crea un sold fictiv în avans). Folosește „Confirmă sold” / „Actualizează soldul” pentru o reconciliere explicită cu istoric.'
    };
  }

  return { locked: false };
}

/**
 * Pure candidate selector for linking already-paid portal invoices to an advance source adjustment.
 * Enforces:
 * - Same `(portalAccountId, consumptionId)`
 * - Strict provider isolation via `doesAdvanceSourceMatchProvider`
 * - Excludes source invoice, hidden invoices, non-positive invoices, same-source allocations/adjustments,
 *   and any invoice already covered in full (`remainingEligibleBani <= 0n`) across ALL advance sources.
 */
export function getPaidLinkCandidatesForSource(input: {
  source: Pick<
    AdvanceSource,
    | 'id'
    | 'portalAccountId'
    | 'consumptionId'
    | 'providerName'
    | 'providerCif'
    | 'sourceInvoiceRecordId'
  >;
  invoices: ReadonlyArray<InvoiceRecord>;
  allocations: ReadonlyArray<
    Pick<AdvanceAllocation, 'advanceSourceId' | 'targetInvoiceRecordId' | 'allocatedBani' | 'status'>
  >;
  reconciliations: ReadonlyArray<
    Pick<
      AdvanceReconciliation,
      'advanceSourceId' | 'kind' | 'status' | 'deltaBani' | 'linkedInvoiceRecordId'
    >
  >;
}): InvoiceRecord[] {
  const { source, invoices, allocations, reconciliations } = input;
  const alreadyLinkedThisSource = new Set<string>();
  for (const r of reconciliations) {
    if (r.status === 'active' && r.advanceSourceId === source.id && r.linkedInvoiceRecordId) {
      alreadyLinkedThisSource.add(r.linkedInvoiceRecordId);
    }
  }
  const alreadyAllocatedThisSource = new Set<string>();
  for (const a of allocations) {
    if (a.status === 'active' && a.advanceSourceId === source.id) {
      alreadyAllocatedThisSource.add(a.targetInvoiceRecordId);
    }
  }

  return invoices
    .filter((inv) => {
      if (
        inv.portalAccountId !== source.portalAccountId ||
        inv.consumptionId !== source.consumptionId
      ) {
        return false;
      }
      if (!inv.isPaid || inv.isHidden) return false;
      if (source.sourceInvoiceRecordId && inv.id === source.sourceInvoiceRecordId) return false;
      if (alreadyLinkedThisSource.has(inv.id)) return false;
      if (alreadyAllocatedThisSource.has(inv.id)) return false;
      if (safeBani(inv.sumaBani) <= 0n) return false;

      const provMatch = doesAdvanceSourceMatchProvider(
        { providerName: source.providerName, providerCif: source.providerCif },
        { providerName: inv.providerName, providerCif: inv.cif }
      );
      if (!provMatch.matches) return false;

      const usage = computeInvoiceAdvanceUsage({
        invoiceRecordId: inv.id,
        invoiceGrossBani: inv.sumaBani,
        allocations,
        reconciliations
      });
      return usage.remainingEligibleBani > 0n;
    })
    .sort((a, b) => (b.issueDate || '').localeCompare(a.issueDate || ''));
}
