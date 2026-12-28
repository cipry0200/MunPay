/**
 * Deterministic invoice classifier and dashboard reconciler for `muntenia.e-utilitati.ro`.
 *
 * Encodes all 6 empirical anomalies measured on 309 live Muntenia invoices:
 * 1. `paid == 1 && payment_status == 0` on ALL paid rows -> treat paid as `paid == 1 || payment_status == 1`.
 * 2. `paid == 0 && documentsBlob_id != null` -> hard-block (`UNPAID_WITH_PROOF`, Verificare manuală).
 * 3. `payment_status == 2` (partial payment) -> hard-block (`PARTIAL_PAID`, Verificare manuală).
 * 4. `<= 0 RON` credit/zero rows non-payable (`CREDIT_OR_ZERO`), plus exact same-location + same-provider
 *    unpaid `+X / -X` offsetting pair detection (`OFFSETTING_PAIR`).
 * 5. Shared `invoice_id` / `invoice_number` sibling detection across `consumption_id`s.
 * 6. Empty/`"dummy"` `referinta_conferinta` -> `BLOCKED_DUMMY_REF`, blank `currencyID` -> `UNKNOWN_CURRENCY`,
 *    null `due_date` guard, `recordsTotal` truncation & exact-bani `.dashboard__amount` reconciliation.
 */

import {
  baniToString,
  parseDashboardAmountToBani,
  parseRawDecimalToBani,
  stringToBani
} from '../../shared/money';
import type { InvoiceClassification, InvoiceRecord, LocationRule } from '../../shared/types';

export interface RawPortalInvoiceRow {
  provider_name?: string | null;
  cif?: string | null;
  invoice_number?: string | null;
  invoice_id?: string | number | null;
  referinta_conferinta?: string | null;
  issue_date?: string | null;
  due_date?: string | null;
  suma?: string | number | bigint | null;
  currencyID?: string | null;
  paid?: string | number | boolean | null;
  payment_status?: string | number | null;
  paid_amount?: string | number | bigint | null;
  op_number?: string | null;
  op_date?: string | null;
  documentsBlob_id?: string | number | null;
  has_attachment?: string | number | boolean | null;
}

export interface RawLocationInvoiceInput {
  consumptionId: string;
  locationName: string;
  destinationIban: string;
  payEnabled: boolean;
  rule: LocationRule;
  dashboardBalanceTextOrBani: string;
  isAlreadyBani?: boolean;
  recordsTotal: number;
  rows: RawPortalInvoiceRow[];
  /**
   * Optional exact raw decimal tokens extracted by `extractRawJsonFieldMap`
   * parallel to `rows`, guaranteeing zero IEEE-754 float coercion.
   */
  rawAmounts?: Array<{
    sumaBani: bigint;
    paidAmountBani: bigint;
  }>;
}

export interface ClassifiedLocationSummary {
  consumptionId: string;
  dashboardBalanceBani: string;
  computedBalanceBani: string;
  balanceReconciled: boolean;
  recordsTotal: number;
  fetchedCount: number;
  truncated: boolean;
  statusNoteRo: string | null;
}

export interface ClassifiedPortalAccountResult {
  invoices: InvoiceRecord[];
  locationSummaries: ClassifiedLocationSummary[];
  allBalancesReconciled: boolean;
  totalPayableBani: string;
}

function toFlag(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '1' || trimmed.toLowerCase() === 'true';
  }
  return false;
}

function toInt(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number.parseInt(value, 10);
    return Number.isFinite(n) ? n : fallback;
  }
  return fallback;
}

function normalizeProviderKey(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toUpperCase();
}

export function isDummyConferenceRef(ref: string): boolean {
  const cleaned = ref.trim().toLowerCase();
  return cleaned === '' || cleaned === 'dummy' || cleaned === 'null' || cleaned === 'n/a' || cleaned === '-';
}

/**
 * Classifies and reconciles all invoices across a portal account's locations.
 * Pure deterministic function using `bigint` bani throughout.
 */
export function classifyAndReconcileInvoices(
  portalAccountId: string,
  locations: RawLocationInvoiceInput[],
  nowIso: string = new Date().toISOString()
): ClassifiedPortalAccountResult {
  const records: InvoiceRecord[] = [];
  const locationSummaries: ClassifiedLocationSummary[] = [];
  const ruleByLocation = new Map<string, LocationRule>();

  // Pass 1: Build raw normalized InvoiceRecord list and compute exact location balances
  for (const loc of locations) {
    ruleByLocation.set(loc.consumptionId, loc.rule);

    let computedBalanceBani = 0n;
    const dashboardBalanceBani = loc.isAlreadyBani
      ? stringToBani(loc.dashboardBalanceTextOrBani)
      : parseDashboardAmountToBani(loc.dashboardBalanceTextOrBani);

    for (let i = 0; i < loc.rows.length; i++) {
      const raw = loc.rows[i]!;
      const rawAmt = loc.rawAmounts?.[i];

      const sumaBani = rawAmt
        ? rawAmt.sumaBani
        : raw.suma !== null && raw.suma !== undefined && String(raw.suma).trim() !== ''
          ? parseRawDecimalToBani(raw.suma)
          : 0n;

      const paidAmountBani = rawAmt
        ? rawAmt.paidAmountBani
        : raw.paid_amount !== null &&
            raw.paid_amount !== undefined &&
            String(raw.paid_amount).trim() !== ''
          ? parseRawDecimalToBani(raw.paid_amount)
          : 0n;

      const paidFlag = toFlag(raw.paid);
      const paymentStatus = toInt(raw.payment_status, 0);
      // Anomaly #1: paid == 1 while payment_status == 0 on ALL paid rows!
      const isPaid = paidFlag || paymentStatus === 1;

      const remainingBani = sumaBani - paidAmountBani;

      // Dashboard amount = signed sum of ALL unmarked rows across ALL years minus paid_amount.
      // Convention: dashboard shows debt as negative (e.g. -1 439,86 lei). We match either exact
      // signed value or negated signed value cleanly after checking both sums below.
      if (!isPaid) {
        computedBalanceBani += remainingBani;
      }

      const invoiceId = String(raw.invoice_id ?? '').trim();
      const invoiceNumber = String(raw.invoice_number ?? '').trim();
      const providerName = String(raw.provider_name ?? '').trim();
      const issueDate = String(raw.issue_date ?? '').trim().slice(0, 10);
      const rawDueDate = raw.due_date ? String(raw.due_date).trim().slice(0, 10) : '';
      const dueDate = rawDueDate.length === 10 ? rawDueDate : null;
      const referintaConferinta = String(raw.referinta_conferinta ?? '').trim();
      const currencyId = String(raw.currencyID ?? '').trim().toUpperCase();
      const documentsBlobId =
        raw.documentsBlob_id !== null &&
        raw.documentsBlob_id !== undefined &&
        String(raw.documentsBlob_id).trim() !== '' &&
        String(raw.documentsBlob_id).trim() !== '0'
          ? String(raw.documentsBlob_id).trim()
          : null;

      records.push({
        id: `${portalAccountId}:${loc.consumptionId}:${invoiceId}`,
        portalAccountId,
        consumptionId: loc.consumptionId,
        invoiceId,
        locationName: loc.locationName,
        providerName,
        cif: String(raw.cif ?? '').trim(),
        invoiceNumber,
        referintaConferinta,
        issueDate,
        dueDate,
        sumaBani: baniToString(sumaBani),
        paidAmountBani: baniToString(paidAmountBani),
        remainingBani: baniToString(remainingBani),
        currencyId,
        paidFlag,
        paymentStatus,
        isPaid,
        documentsBlobId,
        hasAttachment: toFlag(raw.has_attachment),
        opNumber: raw.op_number ? String(raw.op_number).trim() : null,
        opDate: raw.op_date ? String(raw.op_date).trim() : null,
        classification: 'PAYABLE',
        blockingReason: null,
        sharedSiblingLocations: [],
        offsettingPairInvoiceIds: [],
        destinationIban: loc.destinationIban,
        payEnabled: loc.payEnabled,
        activeTransferId: null,
        activeTransferStatus: null,
        updatedAt: nowIso
      });
    }

    const truncated = loc.recordsTotal > loc.rows.length;
    // `.dashboard__amount` displays debt as negative (e.g. -1 439,86 lei) or positive depending on sign convention
    const absMatches =
      computedBalanceBani === dashboardBalanceBani ||
      -computedBalanceBani === dashboardBalanceBani;
    const balanceReconciled = !truncated && absMatches;

    let statusNoteRo: string | null = null;
    if (truncated) {
      statusNoteRo = `Sold parțial neverificat: s-au primit ${loc.rows.length} din ${loc.recordsTotal} facturi.`;
    } else if (!absMatches) {
      statusNoteRo = 'Sold parțial neverificat: suma facturilor diferă de soldul afișat pe portal.';
    }

    locationSummaries.push({
      consumptionId: loc.consumptionId,
      dashboardBalanceBani: baniToString(dashboardBalanceBani),
      computedBalanceBani: baniToString(computedBalanceBani),
      balanceReconciled,
      recordsTotal: loc.recordsTotal,
      fetchedCount: loc.rows.length,
      truncated,
      statusNoteRo
    });
  }

  // Pass 2: Shared invoice_id / invoice_number sibling detection across consumptionIds (Anomaly #5)
  const locationsByInvoiceId = new Map<string, Set<string>>();
  const locationsByInvoiceNumber = new Map<string, Set<string>>();
  for (const r of records) {
    if (r.invoiceId) {
      let set = locationsByInvoiceId.get(r.invoiceId);
      if (!set) {
        set = new Set<string>();
        locationsByInvoiceId.set(r.invoiceId, set);
      }
      set.add(r.consumptionId);
    }
    if (r.invoiceNumber) {
      let set = locationsByInvoiceNumber.get(r.invoiceNumber);
      if (!set) {
        set = new Set<string>();
        locationsByInvoiceNumber.set(r.invoiceNumber, set);
      }
      set.add(r.consumptionId);
    }
  }

  for (const r of records) {
    const siblings = new Set<string>();
    const byId = locationsByInvoiceId.get(r.invoiceId);
    if (byId) {
      for (const cId of byId) {
        if (cId !== r.consumptionId) siblings.add(cId);
      }
    }
    const byNum = locationsByInvoiceNumber.get(r.invoiceNumber);
    if (byNum) {
      for (const cId of byNum) {
        if (cId !== r.consumptionId) siblings.add(cId);
      }
    }
    r.sharedSiblingLocations = Array.from(siblings).sort();
  }

  // Pass 3: Offsetting unpaid +X / -X pairs within same location + provider (Anomaly #4)
  const unpairedGroups = new Map<string, InvoiceRecord[]>();
  for (const r of records) {
    if (r.isPaid) continue;
    const rem = stringToBani(r.remainingBani);
    if (rem === 0n) continue;
    const key = `${r.consumptionId}|${normalizeProviderKey(r.providerName)}`;
    let list = unpairedGroups.get(key);
    if (!list) {
      list = [];
      unpairedGroups.set(key, list);
    }
    list.push(r);
  }

  const offsettingInvoiceIds = new Map<string, Set<string>>();
  for (const group of unpairedGroups.values()) {
    const positives = group.filter((r) => stringToBani(r.remainingBani) > 0n);
    const negatives = group.filter((r) => stringToBani(r.remainingBani) < 0n);
    const usedNeg = new Set<string>();

    for (const pos of positives) {
      const posAmt = stringToBani(pos.remainingBani);
      const matchNeg = negatives.find(
        (neg) => !usedNeg.has(neg.id) && stringToBani(neg.remainingBani) === -posAmt
      );
      if (matchNeg) {
        usedNeg.add(matchNeg.id);
        let pSet = offsettingInvoiceIds.get(pos.id);
        if (!pSet) {
          pSet = new Set();
          offsettingInvoiceIds.set(pos.id, pSet);
        }
        pSet.add(matchNeg.invoiceId);

        let nSet = offsettingInvoiceIds.get(matchNeg.id);
        if (!nSet) {
          nSet = new Set();
          offsettingInvoiceIds.set(matchNeg.id, nSet);
        }
        nSet.add(pos.invoiceId);
      }
    }
  }

  // Pass 4: Deterministic classification priority
  let totalPayableBani = 0n;
  for (const r of records) {
    const rem = stringToBani(r.remainingBani);
    const rule = ruleByLocation.get(r.consumptionId) ?? 'BANK_TRANSFER';
    const pairIds = offsettingInvoiceIds.get(r.id);
    if (pairIds) {
      r.offsettingPairInvoiceIds = Array.from(pairIds).sort();
    }

    let classification: InvoiceClassification = 'PAYABLE';
    let blockingReason: string | null = null;

    if (r.isPaid) {
      classification = 'PAID';
    } else if (r.documentsBlobId !== null) {
      // Anomaly #2: unpaid flag but proof already uploaded!
      classification = 'UNPAID_WITH_PROOF';
      blockingReason =
        'Verificare manuală: există deja o dovadă încărcată pe portal, deși factura apare neachitată.';
    } else if (r.paymentStatus === 2) {
      // Anomaly #3: partial payment
      classification = 'PARTIAL_PAID';
      blockingReason = 'Verificare manuală: factura apare cu plată parțială pe portal.';
    } else if (r.offsettingPairInvoiceIds.length > 0) {
      // Anomaly #4b: offsetting +X / -X pair
      classification = 'OFFSETTING_PAIR';
      blockingReason =
        'Verificare manuală: există o factură storno cu aceeași sumă la același furnizor (pereche + / -).';
    } else if (rem <= 0n) {
      // Anomaly #4a: credit or zero
      classification = 'CREDIT_OR_ZERO';
      blockingReason =
        rem === 0n
          ? 'Factura are valoare 0,00 RON și nu necesită plată.'
          : 'Factură de credit / storno (sumă negativă).';
    } else if (rule === 'SKIP_EXTERNAL_FUND') {
      classification = 'BLOCKED_RULE';
      blockingReason = 'Locație marcată „Fond extern” — exclusă de la plata automată prin BCR George.';
    } else if (rule === 'TRACK_ADVANCE') {
      classification = 'BLOCKED_RULE';
      blockingReason =
        'Locație marcată „Urmărire avans” — plătiți diferența manual și atașați dovada.';
    } else if (isDummyConferenceRef(r.referintaConferinta)) {
      // Anomaly #6a: dummy/empty conference reference
      classification = 'BLOCKED_DUMMY_REF';
      blockingReason =
        'Lipsește codul de referință al conferinței (sau este marcaj provizoriu). Nu se poate iniția transfer standard.';
    } else if (r.currencyId !== 'RON') {
      // Anomaly #6b: blank or unsupported currencyID
      classification = 'UNKNOWN_CURRENCY';
      blockingReason = r.currencyId
        ? `Monedă nesuportată (${r.currencyId}) — nu se poate iniția transfer automat în RON.`
        : 'Moneda nu este specificată pe portal — confirmați explicit că suma este în RON.';
    } else {
      classification = 'PAYABLE';
      blockingReason = null;
    }

    r.classification = classification;
    r.blockingReason = blockingReason;

    if (classification === 'PAYABLE') {
      totalPayableBani += rem;
    }
  }

  return {
    invoices: records,
    locationSummaries,
    allBalancesReconciled: locationSummaries.every((s) => s.balanceReconciled),
    totalPayableBani: baniToString(totalPayableBani)
  };
}
