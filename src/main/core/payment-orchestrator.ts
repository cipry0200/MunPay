/**
 * PaymentOrchestrator:
 * - Global single-execution mutex (`isRunning()`).
 * - Code-enforced location walls: `SKIP_EXTERNAL_FUND`, `TRACK_ADVANCE`, `PERSONAL_NO_CASHIER`
 *   (personal locations can NEVER resolve or send WhatsApp to any cashier!).
 * - Hard IBAN allowlist validation (`isAllowedConferenceIban`).
 * - Configurable amount sanity ceilings (`amountWarningBani`, `amountHardBlockBani`).
 * - Deterministic payment reference builder (shortens provider prefix only, never cuts tail).
 * - 2-phase sequential batch runner:
 *   - Phase A (single George session): execute -> confirm `Transmis` orderId + `De la` (primary truth;
 *     balance delta corroborating only) -> raw CDP PDF capture -> `unpdf` verify -> archive to Dovezi/.
 *     Stop-on-first-failure/ambiguity! Guaranteed `closeBankSession()` in `try/finally`.
 *   - Phase B (outside bank session): Portal upload + WhatsApp delivery for all `PDF_VERIFIED` items.
 * - `requestStopAfterCurrent()` lets the current transfer finish safely while leaving queued items untouched.
 * - `powerSaveBlocker` hook prevents OS sleep during active execution.
 * - Read-only recovery (`retryPdfCapture`, `retryPortalUpload`, `autoReconcileTransfer`,
 *   `manualResolveReconcile` after push TTL expires).
 * - Full Manual-Attach ("Am plătit deja") & "Deja încărcată pe portal — trimite doar casierului" flows.
 */

import { randomUUID } from 'node:crypto';
import {
  doesAdvanceSourceMatchProvider,
  getInvoiceAdvanceCoveredBani,
  getInvoiceNetToPayBani,
  isInvoiceFullyCoveredByAdvance
} from '../../shared/advance';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';
import { normalizeMatchText } from './transaction-matcher';
import { formatAnonymousStageLog, measureStageMetric, startMonotonicTimer } from './stage-telemetry';
import {
  isAllowedConferenceIban,
  isValidIban,
  MUNTENIA_CONFERENCE_BENEFICIARY,
  normalizeIban
} from '../../shared/iban';
import { baniToString, formatRon, stringToBani } from '../../shared/money';
import { isValidRoPhone } from '../../shared/phone';
import {
  buildPaymentReference,
  DEFAULT_TEMPLATES,
  renderTemplate
} from '../../shared/templates';
import type {
  AppSettings,
  BatchItemProgress,
  BatchRunProgress,
  ChurchLocation,
  DeliveryMode,
  InvoiceRecord,
  ManualAttachCommitResult,
  PaymentTransfer,
  PreparedPaymentPreview,
  ProofVerificationMethod,
  UploadAdvancePortalProofResult,
  VerifyAdvancePortalProofResult,
  WhatsAppMessageKind,
  WhatsAppMode
} from '../../shared/types';
import type {
  IArchiveFs,
  IBcrGeorgeAdapter,
  IDiagnosticRedactor,
  ILedgerStore,
  IManualAttachAdapter,
  IPaymentOrchestrator,
  IPdfVerifier,
  IPortalAdapter,
  ISecretVault,
  ISelectorManifestService,
  IWhatsAppMessenger,
  PdfVerifyExpectation,
  PdfVerifyResult
} from '../interfaces';
import { toBucharestDateOnly } from './date-utils';

export interface PowerSaveBlockerHook {
  start(): number;
  stop(id: number): void;
}

export interface PaymentOrchestratorDeps {
  ledger: ILedgerStore;
  vault: ISecretVault;
  archiveFs: IArchiveFs;
  pdfVerifier: IPdfVerifier & {
    verifyOfficialBankPdf?: (
      filePath: string,
      options: { modalDomVerified: boolean }
    ) => ReturnType<IPdfVerifier['verifyBankProof']> extends Promise<infer R> ? R : never;
  };
  portalAdapter: IPortalAdapter;
  georgeAdapter: IBcrGeorgeAdapter;
  manualAttachAdapter: IManualAttachAdapter;
  whatsappMessenger: IWhatsAppMessenger;
  selectorManifest: ISelectorManifestService;
  redactor: IDiagnosticRedactor & {
    registerSensitiveValue?: (value: string | null | undefined, kind?: 'secret' | 'name') => void;
  };
  powerSaveBlocker?: PowerSaveBlockerHook;
  onBatchProgress?: (progress: BatchRunProgress) => void;
  assertExternalNotBusy?: () => void;
  now?: () => Date;
}

function buildLocationMessageText(
  settings: AppSettings,
  location: ChurchLocation | null,
  vars: {
    furnizor: string;
    nrFactura: string;
    suma: string;
    dataPlata: string;
    referinta: string;
    nrOrdin?: string;
    templateMode?: WhatsAppMessageKind;
  }
): string {
  const formality = location?.formality ?? 'dumneavoastra';
  const resolvedMode: WhatsAppMessageKind =
    vars.templateMode ?? (location?.sendReimbursementTemplate ? 'reimbursement' : 'proof');
  const useReimb = resolvedMode === 'reimbursement';
  const template = useReimb
    ? formality === 'tu'
      ? settings.reimbursementTemplateTu || DEFAULT_TEMPLATES.reimbursement.tu
      : settings.reimbursementTemplatePolite || DEFAULT_TEMPLATES.reimbursement.dumneavoastra
    : formality === 'tu'
      ? settings.proofTemplateTu || DEFAULT_TEMPLATES.proof.tu
      : settings.proofTemplatePolite || DEFAULT_TEMPLATES.proof.dumneavoastra;

  return renderTemplate(template, {
    casier: location?.cashierName || 'casier',
    biserica: location?.name || '',
    furnizor: vars.furnizor,
    nrFactura: vars.nrFactura,
    suma: vars.suma,
    dataPlata: vars.dataPlata,
    referinta: vars.referinta,
    nrOrdin: vars.nrOrdin
  });
}

function todayIsoDate(now: Date): string {
  return now.toISOString().slice(0, 10);
}

export class PaymentOrchestrator implements IPaymentOrchestrator {
  private readonly deps: PaymentOrchestratorDeps;
  private running = false;
  private activeBatch: BatchRunProgress | null = null;
  private stopAfterCurrent = false;

  constructor(deps: PaymentOrchestratorDeps) {
    this.deps = deps;
  }

  private now(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }

  isRunning(): boolean {
    return this.running;
  }

  getActiveBatch(): BatchRunProgress | null {
    return this.activeBatch ? structuredClone(this.activeBatch) : null;
  }

  requestStopAfterCurrent(): void {
    this.stopAfterCurrent = true;
    if (this.activeBatch) {
      this.activeBatch.stopAfterCurrentRequested = true;
      this.activeBatch.detailRo = 'Se va opri imediat după finalizarea plății curente.';
      this.emitProgress();
    }
  }

  /**
   * Returns the proven bank confirmation date (`YYYY-MM-DD`) strictly from `bankConfirmedAt`.
   * Never misrepresents initiation (`submittedAt`), portal upload (`portalVerifiedAt`),
   * local creation (`createdAt`), or current date as a proven payment date.
   */
  private resolveTransferPaymentDate(transfer: PaymentTransfer): string {
    return toBucharestDateOnly(transfer.bankConfirmedAt) ?? 'conform dovezii atașate';
  }

  /**
   * Single unified builder for independent PDF content verification expectations
   * across live capture, reconciliation, PDF retry, and portal-upload re-verification.
   */
  private buildExpectedPdfVerification(input: {
    destinationIban: string;
    sourceIban?: string;
    amountBani: string;
    paymentReference?: string;
    invoiceNumber?: string;
    beneficiaryName?: string;
    sourceHolderName?: string | null;
    locationCode?: string | null;
    bankOrderId?: string | null;
    bankPrintedReference?: string | null;
    bankConfirmedAt?: string | null;
    submittedAt?: string | null;
    portalAccountId: string;
    consumptionId: string;
    invoiceId: string;
  }): PdfVerifyExpectation {
    const inv = this.deps.ledger.getInvoiceByRecordId(
      `${input.portalAccountId}:${input.consumptionId}:${input.invoiceId}`
    );
    const locCode = input.locationCode ?? inv?.referintaConferinta ?? null;
    const expectedSettlementDateIso = input.bankConfirmedAt
      ? toBucharestDateOnly(input.bankConfirmedAt)
      : null;
    return {
      destinationIban: input.destinationIban,
      ...(input.sourceIban ? { sourceIban: input.sourceIban } : {}),
      amountBani: input.amountBani,
      ...(input.paymentReference ? { paymentReference: input.paymentReference } : {}),
      ...(input.invoiceNumber ? { invoiceNumber: input.invoiceNumber } : {}),
      ...(locCode && locCode.trim() ? { locationCode: locCode.trim() } : {}),
      ...(input.beneficiaryName ? { beneficiaryName: input.beneficiaryName } : {}),
      ...(input.sourceHolderName ? { sourceHolderName: input.sourceHolderName } : {}),
      ...(input.bankOrderId ? { bankOrderId: input.bankOrderId } : {}),
      ...(input.bankPrintedReference ? { bankPrintedReference: input.bankPrintedReference } : {}),
      ...(expectedSettlementDateIso ? { expectedSettlementDateIso } : {}),
      ...(input.submittedAt ? { submittedAt: input.submittedAt } : {}),
      now: this.now()
    };
  }

  private resolveProofVerificationMethod(
    verification: PdfVerifyResult
  ): ProofVerificationMethod {
    return verification.verificationSource === 'local_ocr'
      ? 'pdf_ocr_verified'
      : 'pdf_text_verified';
  }

  private async verifyCapturedPdf(
    filePath: string,
    expected: PdfVerifyExpectation,
    options: { proofCaptureMethod?: string; modalDomVerified?: boolean }
  ): Promise<PdfVerifyResult> {
    if (options.proofCaptureMethod === 'official_bcr_server_pdf') {
      if (this.deps.pdfVerifier.verifyOfficialBankPdfStrict) {
        return this.deps.pdfVerifier.verifyOfficialBankPdfStrict(filePath, {
          modalDomVerified: options.modalDomVerified === true,
          expected
        });
      }
      if (this.deps.pdfVerifier.verifyBankProof) {
        return this.deps.pdfVerifier.verifyBankProof(filePath, expected);
      }
    }
    return this.deps.pdfVerifier.verifyBankProof(filePath, expected);
  }

  /**
   * Re-verifies existence and SHA-256 integrity of an archived proof PDF before
   * uploading to the portal or sending to a cashier on WhatsApp.
   */
  private verifyArchivedPdfIntegrity(transfer: PaymentTransfer): { ok: boolean; reasonRo?: string } {
    if (!transfer.archivedPdfPath || !existsSync(transfer.archivedPdfPath)) {
      return {
        ok: false,
        reasonRo: 'Lipsește fișierul PDF local verificat pe disc.'
      };
    }
    if (transfer.pdfSha256) {
      try {
        const actual = this.deps.archiveFs.computeFileSha256(transfer.archivedPdfPath);
        if (actual.sha256 !== transfer.pdfSha256) {
          return {
            ok: false,
            reasonRo:
              'Fișierul dovezii PDF a fost modificat sau corupt după arhivare (amprenta nu mai corespunde). Operațiunea a fost oprită preventiv.'
          };
        }
      } catch (err) {
        return {
          ok: false,
          reasonRo: `Nu am putut verifica integritatea fișierului PDF: ${err instanceof Error ? err.message : String(err)}`
        };
      }
    }
    return { ok: true };
  }

  /**
   * Mandatory live portal re-check before initiating a real transfer in BCR George.
   */
  private async verifyPreviewLiveOnPortal(preview: PreparedPaymentPreview): Promise<void> {
    const portalAccount = this.deps.ledger.getPortalAccount(preview.portalAccountId);
    const password = this.deps.vault.getPortalPassword(preview.portalAccountId);
    if (!portalAccount || !password) {
      throw new Error(
        `Parola portalului lipsește pentru ${preview.locationName}. Nu putem verifica factura înainte de plată.`
      );
    }

    let live: Awaited<ReturnType<IPortalAdapter['verifyInvoicePaidWithProof']>>;
    try {
      live = await this.deps.portalAdapter.verifyInvoicePaidWithProof(
        portalAccount,
        password,
        preview.consumptionId,
        preview.invoiceId,
        preview.issueDate
      );
    } catch (err) {
      throw new Error(
        `Nu am putut reverifica live factura ${preview.invoiceNumber} pe portal înainte de plată. Încercați din nou. (${err instanceof Error ? err.message : String(err)})`
      );
    }

    if (live.found === false) {
      throw new Error(
        `Factura ${preview.invoiceNumber} nu mai apare pe portalul Conferinței. Resincronizați facturile.`
      );
    }
    if (live.isPaid) {
      this.deps.ledger.markInvoicePaidFromPortalProof?.({
        portalAccountId: preview.portalAccountId,
        consumptionId: preview.consumptionId,
        invoiceId: preview.invoiceId,
        documentsBlobId: live.documentsBlobId,
        verifiedAt: this.now().toISOString()
      });
      throw new Error(
        `Factura ${preview.invoiceNumber} (${preview.locationName}) apare deja achitată pe portal. Plata a fost oprită preventiv.`
      );
    }
    if (live.documentsBlobId) {
      throw new Error(
        `Există deja o dovadă încărcată pe portal pentru factura ${preview.invoiceNumber}. Verificați manual înainte de plată.`
      );
    }
    if (live.paymentStatus === 2) {
      throw new Error(
        `Factura ${preview.invoiceNumber} are plată parțială pe portal și necesită verificare manuală.`
      );
    }
    const expectedPortalRemaining = preview.invoiceRemainingBani ?? preview.amountBani;
    if (live.remainingBani !== undefined && live.remainingBani !== expectedPortalRemaining) {
      throw new Error(
        `Suma facturii ${preview.invoiceNumber} s-a modificat pe portal (${formatRon(live.remainingBani)} față de ${formatRon(expectedPortalRemaining)}). Resincronizați și reconfirmați.`
      );
    }
    if (
      live.destinationIban &&
      normalizeIban(live.destinationIban) !== normalizeIban(preview.destinationIban)
    ) {
      throw new Error(
        `IBAN-ul beneficiarului pentru factura ${preview.invoiceNumber} s-a modificat pe portal. Resincronizați și verificați manual.`
      );
    }
    if (
      live.currencyId !== undefined &&
      live.currencyId !== '' &&
      live.currencyId.toUpperCase() !== 'RON'
    ) {
      throw new Error(
        `Moneda facturii ${preview.invoiceNumber} pe portal nu este RON (${live.currencyId}). Plata automată a fost oprită.`
      );
    }
  }

  /**
   * Transitions ALL interrupted intermediate transfer states safely on startup/shutdown:
   * - `DISCOVERED` / `USER_CONFIRMED` -> `ABORTED` (never submitted)
   * - `INITIATING` / `AWAITING_BIOMETRIC_PAY` -> `UNKNOWN_PENDING_RECONCILE` (lock & reconcile)
   * - `GEORGE_CONFIRMED` -> `PARTIAL_FAILED_PDF` (bank paid; resume PDF capture only)
   * - `PDF_VERIFIED` -> `PARTIAL_FAILED_PORTAL` (PDF ready; resume portal upload only)
   * - `CASHIER_NOTIFIED` -> `COMPLETED` (local finalization)
   */
  recoverStaleInFlightTransfers(): PaymentTransfer[] {
    const recovered: PaymentTransfer[] = [];

    for (const status of ['DISCOVERED', 'USER_CONFIRMED'] as const) {
      for (const row of this.deps.ledger.listTransfers({ status })) {
        recovered.push(
          this.deps.ledger.transitionTransfer(row.id, {
            status: 'ABORTED',
            lastErrorCode: row.lastErrorCode ?? 'INTERRUPTED_PRE_SUBMIT',
            lastErrorMessageRo: 'Operațiune neinițiată întreruptă la închiderea aplicației.'
          })
        );
      }
    }

    for (const status of ['INITIATING', 'AWAITING_BIOMETRIC_PAY'] as const) {
      for (const row of this.deps.ledger.listTransfers({ status })) {
        const baseMs = Date.parse(row.submittedAt ?? row.updatedAt);
        const submittedAt =
          row.submittedAt ??
          (Number.isFinite(baseMs) ? new Date(baseMs).toISOString() : this.now().toISOString());
        const pushExpiresAt =
          row.pushExpiresAt ??
          new Date((Number.isFinite(baseMs) ? baseMs : this.now().getTime()) + 300_000).toISOString();
        recovered.push(
          this.deps.ledger.transitionTransfer(row.id, {
            status: 'UNKNOWN_PENDING_RECONCILE',
            submittedAt,
            pushExpiresAt,
            lastErrorCode: row.lastErrorCode ?? 'INTERRUPTED_IN_FLIGHT',
            lastErrorMessageRo:
              'Operațiunea a fost întreruptă înainte de confirmare. Verificați starea reală în George înainte de orice reîncercare.'
          })
        );
      }
    }

    for (const row of this.deps.ledger.listTransfers({ status: 'GEORGE_CONFIRMED' })) {
      recovered.push(
        this.deps.ledger.transitionTransfer(row.id, {
          status: 'PARTIAL_FAILED_PDF',
          lastErrorCode: row.lastErrorCode ?? 'INTERRUPTED_AFTER_BANK_CONFIRM',
          lastErrorMessageRo:
            'Plata a fost confirmată în George, dar aplicația s-a închis înainte de salvarea dovezii PDF. Apăsați „Reia” pentru a descărca doar dovada.'
        })
      );
    }

    for (const row of this.deps.ledger.listTransfers({ status: 'PDF_VERIFIED' })) {
      recovered.push(
        this.deps.ledger.transitionTransfer(row.id, {
          status: 'PARTIAL_FAILED_PORTAL',
          lastErrorCode: row.lastErrorCode ?? 'INTERRUPTED_BEFORE_PORTAL_UPLOAD',
          lastErrorMessageRo:
            'Dovada PDF este salvată, dar aplicația s-a închis înainte de încărcarea pe portal. Apăsați „Reia” pentru a continua încărcarea.'
        })
      );
    }

    for (const row of this.deps.ledger.listTransfers({ status: 'CASHIER_NOTIFIED' })) {
      recovered.push(
        this.deps.ledger.transitionTransfer(row.id, {
          status: 'COMPLETED',
          lastErrorCode: null,
          lastErrorMessageRo: null
        })
      );
    }

    return recovered;
  }

  private emitProgress(): void {
    if (this.activeBatch) {
      this.activeBatch.updatedAt = this.now().toISOString();
      this.deps.onBatchProgress?.(structuredClone(this.activeBatch));
    }
  }

  private audit(
    scope: string,
    level: 'info' | 'warn' | 'error',
    message: string,
    entityId?: string | null
  ): void {
    this.deps.redactor.record(scope, level, message);
    try {
      this.deps.ledger.appendAuditEvent?.(
        scope,
        level,
        this.deps.redactor.redactString(message),
        entityId ?? null
      );
    } catch {
      // Audit logging must never disrupt payment state machine execution
    }
  }

  private acquireMutex(): void {
    if (this.running) {
      throw new Error('Există deja o operațiune de plată în desfășurare.');
    }
    this.deps.assertExternalNotBusy?.();
    this.running = true;
  }

  private releaseMutex(): void {
    this.running = false;
    this.stopAfterCurrent = false;
  }

  // -------------------------------------------------------------------------
  // Pre-flight Preview & Safety Wall Evaluation
  // -------------------------------------------------------------------------

  prepareBatch(
    invoiceRecordIds: string[],
    options?: { allowDuplicateSiblings?: boolean }
  ): PreparedPaymentPreview[] {
    const settings = this.deps.ledger.getSettings();
    const manifest = this.deps.selectorManifest.getManifest();
    const maxRefLen = manifest.george.referenceMaxLen;
    const warnCeiling = stringToBani(settings.amountWarningBani);
    const hardCeiling = stringToBani(settings.amountHardBlockBani);
    const today = todayIsoDate(this.now());

    const previews: PreparedPaymentPreview[] = [];
    const seenInvoiceIds = new Map<string, string>(); // invoiceId -> first locationName
    const seenRecordIds = new Set<string>();
    const allAccounts = this.deps.ledger.listPortalAccounts();
    const hasChurchAccount = allAccounts.some((a) => a.kind === 'biserici');
    const resolvedInvoices = invoiceRecordIds.map((recordId) => {
      if (seenRecordIds.has(recordId)) {
        throw new Error(`Factura (${recordId}) apare duplicat în selecția lotului.`);
      }
      seenRecordIds.add(recordId);
      const inv = this.deps.ledger.getInvoiceByRecordId(recordId);
      if (!inv) {
        throw new Error(`Factura selectată (${recordId}) nu a fost găsită.`);
      }
      return inv;
    });
    const distinctAccountIds = new Set(resolvedInvoices.map((inv) => inv.portalAccountId));
    const isMixedAccountBatch = distinctAccountIds.size > 1;

    for (const inv of resolvedInvoices) {
      const loc = this.deps.ledger.getLocation(inv.portalAccountId, inv.consumptionId);
      const portalAccount = this.deps.ledger.getPortalAccount(inv.portalAccountId);
      const warnings: string[] = [];
      const minorNotes: string[] = [];
      const hardBlocks: string[] = [];

      if (isMixedAccountBatch) {
        hardBlocks.push(
          'Nu poți combina în același lot de plată facturi din conturi diferite (District și Personal). Plătește pe rând din fiecare cont.'
        );
      }

      // 0. Post-restore reconciliation guard: block new bank payments until a full portal sync clears the flag
      if (settings.postRestoreSyncRequired) {
        hardBlocks.push(
          settings.postRestoreSyncReasonRo ||
            'După restaurarea copiei de siguranță este obligatorie o sincronizare completă cu portalul e-utilitati înainte de a iniția plăți noi (pentru a preveni plățile duplicate).'
        );
      }

      // 1. Check active locking transfer
      const activeTransfer = this.deps.ledger.getActiveTransferForInvoice(
        inv.portalAccountId,
        inv.consumptionId,
        inv.invoiceId
      );
      if (activeTransfer) {
        hardBlocks.push(
          `Există deja o tranzacție activă sau în curs de verificare (${activeTransfer.status}) pentru această factură.`
        );
      }

      // 2. Hidden / Paid / anomaly guards
      if (inv.isHidden) {
        hardBlocks.push(
          'Factura este ascunsă — reactiveaz-o din fila „Ascunse” dacă dorești să o plătești.'
        );
      }
      if (inv.isPaid) {
        hardBlocks.push('Factura apare deja achitată pe portal.');
      }
      if (inv.classification === 'UNPAID_WITH_PROOF') {
        hardBlocks.push('Există deja o dovadă încărcată pe portal pentru această factură.');
      }
      if (inv.classification === 'PARTIAL_PAID') {
        hardBlocks.push('Factura este parțial achitată — necesită verificare manuală.');
      }
      if (inv.classification === 'OFFSETTING_PAIR') {
        hardBlocks.push('Factură în pereche storno (+ / -) — necesită verificare manuală.');
      }
      if (inv.classification === 'CREDIT_OR_ZERO') {
        hardBlocks.push('Factura are valoare 0 sau negativă și nu poate fi plătită.');
      }
      if (inv.classification === 'BLOCKED_DUMMY_REF') {
        hardBlocks.push('Referința conferinței lipsește sau este provizorie („dummy”).');
      }

      // 3. Code-enforced location rules
      if (loc?.rule === 'SKIP_EXTERNAL_FUND') {
        hardBlocks.push('Locația este marcată „Plătit din alt fond” — exclusă de la plata prin BCR George.');
      }

      // 4. Hard destination IBAN allowlist wall
      const destIban = normalizeIban(inv.destinationIban);
      if (!destIban || !isAllowedConferenceIban(destIban, settings.allowedConferenceIbans)) {
        hardBlocks.push(
          `IBAN-ul destinație (${inv.destinationIban || 'lipsă'}) nu face parte din lista aprobată pentru Conferința Muntenia.`
        );
      }

      // 5. Source IBAN check (per-account first; never silently reuse church IBAN for personal payments)
      const perAccountSource = settings.sourceIbanByAccountId?.[inv.portalAccountId]?.iban ?? '';
      const rawSourceIban =
        perAccountSource.trim() ||
        (portalAccount?.kind === 'personal' && hasChurchAccount ? '' : settings.defaultSourceIban);
      const sourceIban = normalizeIban(rawSourceIban);
      if (sourceIban && !isValidIban(sourceIban)) {
        hardBlocks.push('Contul bancar sursă (RON) configurat nu are un IBAN valid.');
      }

      // 6. Amount sanity ceilings (use net remaining after active advance allocations)
      const portalRemainingBani = stringToBani(inv.remainingBani);
      const advanceCoveredBani = getInvoiceAdvanceCoveredBani(inv);
      if (inv.advanceOverAllocated || advanceCoveredBani > portalRemainingBani) {
        hardBlocks.push(
          'Alocarea din avans depășește restul raportat de portal. Anulează sau ajustează alocarea din avans înainte de plată.'
        );
      }
      const amountBani = portalRemainingBani > advanceCoveredBani
        ? portalRemainingBani - advanceCoveredBani
        : 0n;
      if (advanceCoveredBani > 0n && amountBani <= 0n) {
        hardBlocks.push(
          'Factura este acoperită integral din avans (0,00 RON de plată prin BCR George).'
        );
      }
      const exceedsWarningCeiling = amountBani > warnCeiling;
      const exceedsHardBlockCeiling = amountBani > hardCeiling;
      if (exceedsHardBlockCeiling) {
        hardBlocks.push(
          `Suma (${formatRon(amountBani)}) depășește plafonul maxim de siguranță (${formatRon(hardCeiling)}).`
        );
      } else if (exceedsWarningCeiling) {
        warnings.push(
          `Sumă peste pragul de atenție (${formatRon(warnCeiling)}). Verificați atent înainte de confirmare.`
        );
      }
      if (advanceCoveredBani > 0n && amountBani > 0n) {
        minorNotes.push(
          `Total factură ${formatRon(portalRemainingBani)}, acoperit din avans ${formatRon(advanceCoveredBani)} — se transferă prin BCR George diferența exactă de ${formatRon(amountBani)}.`
        );
      }

      // 6b. Calm overpayment guardrail: warn (non-blocking) if matching active advance exists
      let matchingActiveAdvance: PreparedPaymentPreview['matchingActiveAdvance'] = null;
      if (advanceCoveredBani === 0n && !inv.isPaid) {
        const locSources =
          this.deps.ledger.listAdvanceSources?.({
            portalAccountId: inv.portalAccountId,
            consumptionId: inv.consumptionId
          }) ?? [];
        const matchRank = (reason?: string) =>
          reason === 'cif_match' ? 0 : reason === 'name_match' ? 1 : 2;
        const candidates = locSources
          .filter((s) => s.status === 'active' && stringToBani(s.remainingBani) > 0n)
          .map((s) => ({
            source: s,
            match: doesAdvanceSourceMatchProvider(
              { providerName: s.providerName, providerCif: s.providerCif },
              { providerName: inv.providerName, providerCif: inv.cif }
            )
          }))
          .filter((c) => c.match.matches);
        candidates.sort((a, b) => {
          const rDiff = matchRank(a.match.reason) - matchRank(b.match.reason);
          if (rDiff !== 0) return rDiff;
          return a.source.createdAt.localeCompare(b.source.createdAt);
        });
        const bestMatch = candidates[0]?.source;
        if (bestMatch) {
          matchingActiveAdvance = {
            sourceId: bestMatch.id,
            remainingBani: bestMatch.remainingBani,
            providerName: bestMatch.providerName,
            locationName: bestMatch.locationName
          };
          warnings.push(
            `Există un avans activ de ${formatRon(bestMatch.remainingBani)} (${bestMatch.providerName || bestMatch.locationName}) pentru această locație. Verifică dacă factura trebuie acoperită din avans înainte de plata prin BCR George.`
          );
        }
      }

      // 7. Currency check: block non-RON hard, warn on blank currency
      if (inv.currencyId !== '' && inv.currencyId.toUpperCase() !== 'RON') {
        hardBlocks.push(
          `Moneda facturii (${inv.currencyId}) nu este RON — plata automată prin BCR George este blocată.`
        );
      } else if (inv.currencyId === '') {
        warnings.push('Moneda nu este specificată pe portal — confirmați că suma este în RON.');
      }

      // 8. Portal upload disabled warning
      if (!inv.payEnabled) {
        warnings.push('Încărcarea dovezii pe portal este dezactivată pentru această locație.');
      }

      // 9. Collective/shared sibling guard:
      // (a) ALWAYS block selecting 2 locations sharing the same invoice_id in a single batch.
      // (b) Across separate batches: hard-block if a sibling transfer is still unresolved or
      //     not uploaded to the portal yet; warn (requiring explicit confirmation + live portal
      //     re-check) if a sibling was already uploaded (never assume obligations are identical!).
      const priorSiblingLoc = seenInvoiceIds.get(inv.invoiceId);
      if (priorSiblingLoc) {
        hardBlocks.push(
          `Factură comună (${inv.invoiceNumber}) selectată la mai multe locații (${priorSiblingLoc} și ${inv.locationName}). Plătiți pe rând câte o locație pe lot pentru a verifica actualizarea automată pe portal.`
        );
      } else {
        seenInvoiceIds.set(inv.invoiceId, inv.locationName);
        const siblingTransfers = this.deps.ledger
          .listTransfers({ portalAccountId: inv.portalAccountId })
          .filter((t) => t.invoiceId === inv.invoiceId && t.consumptionId !== inv.consumptionId);
        const unresolvedSibling = siblingTransfers.find((t) =>
          (
            [
              'DISCOVERED',
              'USER_CONFIRMED',
              'INITIATING',
              'AWAITING_BIOMETRIC_PAY',
              'UNKNOWN_PENDING_RECONCILE',
              'GEORGE_CONFIRMED',
              'PDF_VERIFIED',
              'PARTIAL_FAILED_PDF',
              'PARTIAL_FAILED_PORTAL'
            ] as readonly string[]
          ).includes(t.status)
        );
        if (unresolvedSibling) {
          hardBlocks.push(
            `Există deja o plată nefinalizată sau neîncărcată pe portal (${unresolvedSibling.status}) pentru aceeași factură (${inv.invoiceNumber}) la locația ${unresolvedSibling.locationName}. Finalizați și resincronizați mai întâi acel transfer înainte de a plăti altă locație.`
          );
        } else {
          const uploadedSibling = siblingTransfers.find((t) =>
            (['PORTAL_UPLOADED', 'CASHIER_NOTIFIED', 'COMPLETED'] as readonly string[]).includes(t.status)
          );
          if (uploadedSibling) {
            warnings.push(
              `Factură comună (${inv.invoiceNumber}): locația ${uploadedSibling.locationName} are deja o dovadă încărcată pe portal. Nu presupunem că obligațiile sunt identice — verificăm live pe portal înainte de orice plată.`
            );
          }
        }
      }

      // 10. Deterministic reference builder
      const refResult = buildPaymentReference(
        inv.providerName,
        inv.referintaConferinta,
        inv.invoiceNumber,
        maxRefLen
      );
      if (refResult.exceedsLimit) {
        hardBlocks.push(
          `Referința de plată depășește limita maximă de ${maxRefLen} caractere chiar și după scurtarea furnizorului.`
        );
      } else if (refResult.compacted) {
        minorNotes.push(
          `Numele furnizorului a fost scurtat în referința bancară pentru a încadra codul și numărul facturii în ${maxRefLen} caractere.`
        );
      }

      // 11. Code-enforced PERSONAL_NO_CASHIER wall
      const isPersonal = loc?.rule === 'PERSONAL_NO_CASHIER' || portalAccount?.kind === 'personal';
      const defaultWhatsappTemplateMode: WhatsAppMessageKind = loc?.sendReimbursementTemplate
        ? 'reimbursement'
        : 'proof';
      let whatsappBlockedReason: string | null = null;
      let whatsappPreviewText = '';
      let whatsappPreviewProofText = '';
      let whatsappPreviewReimbursementText = '';
      if (isPersonal) {
        whatsappBlockedReason = 'Cont/locație personală — nu se trimite notificare către casier.';
      } else if (!loc?.cashierPhoneE164 || !isValidRoPhone(loc.cashierPhoneE164)) {
        whatsappBlockedReason = 'Numărul de telefon al casierului lipsește sau este invalid.';
        warnings.push('Casierul nu are un număr WhatsApp valid — dovada nu va fi trimisă automat.');
      } else {
        whatsappPreviewProofText = buildLocationMessageText(settings, loc, {
          furnizor: inv.providerName,
          nrFactura: inv.invoiceNumber,
          suma: formatRon(amountBani),
          dataPlata: 'la data confirmării plății',
          referinta: refResult.reference,
          templateMode: 'proof'
        });
        whatsappPreviewReimbursementText = buildLocationMessageText(settings, loc, {
          furnizor: inv.providerName,
          nrFactura: inv.invoiceNumber,
          suma: formatRon(amountBani),
          dataPlata: 'la data confirmării plății',
          referinta: refResult.reference,
          templateMode: 'reimbursement'
        });
        whatsappPreviewText =
          defaultWhatsappTemplateMode === 'reimbursement'
            ? whatsappPreviewReimbursementText
            : whatsappPreviewProofText;
      }

      previews.push({
        invoiceRecordId: inv.id,
        portalAccountId: inv.portalAccountId,
        consumptionId: inv.consumptionId,
        invoiceId: inv.invoiceId,
        invoiceNumber: inv.invoiceNumber,
        locationName: inv.locationName,
        providerName: inv.providerName,
        issueDate: inv.issueDate,
        amountBani: baniToString(amountBani),
        invoiceRemainingBani: inv.remainingBani,
        advanceCoveredBani: baniToString(advanceCoveredBani),
        sourceIban,
        destinationIban: destIban,
        beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
        paymentReference: refResult.reference,
        referenceCompacted: refResult.compacted,
        exceedsReferenceLimit: refResult.exceedsLimit,
        exceedsWarningCeiling,
        exceedsHardBlockCeiling,
        cashierName: isPersonal ? '' : loc?.cashierName ?? '',
        cashierPhoneE164: isPersonal ? '' : loc?.cashierPhoneE164 ?? '',
        whatsappPreviewText,
        defaultWhatsappTemplateMode,
        whatsappPreviewProofText,
        whatsappPreviewReimbursementText,
        whatsappBlockedReason,
        missingCashierPhone: !isPersonal && (!loc?.cashierPhoneE164 || !isValidRoPhone(loc.cashierPhoneE164)),
        isPersonalLocation: isPersonal,
        minorNotes,
        warnings,
        hardBlocks,
        matchingActiveAdvance
      });
    }

    return previews;
  }

  // -------------------------------------------------------------------------
  // 2-Phase Sequential Batch Execution
  // -------------------------------------------------------------------------

  async startBatch(input: {
    invoiceRecordIds: string[];
    sourceIban: string;
    allowDuplicateSiblings?: boolean;
    confirmedWarnings: boolean;
    skipWhatsAppInvoiceIds?: string[];
    whatsappTemplateByInvoiceId?: Record<string, WhatsAppMessageKind>;
    expectedPreviews: Array<{
      invoiceRecordId: string;
      amountBani: string;
      destinationIban: string;
      paymentReference: string;
      beneficiaryName?: string;
      issueDate?: string;
    }>;
  }): Promise<BatchRunProgress> {
    this.acquireMutex();
    const skipWhatsAppSet = new Set(input.skipWhatsAppInvoiceIds ?? []);
    const blockerId = this.deps.powerSaveBlocker?.start() ?? null;
    const batchId = `batch_${randomUUID()}`;

    try {
      const georgeUserId = this.deps.vault.getGeorgeUserId();
      if (!georgeUserId) {
        throw new Error('Codul de utilizator BCR George lipsește. Configurați-l în Setări → BCR George.');
      }
      this.deps.redactor.registerSensitiveValue?.(georgeUserId, 'secret');

      const previews = this.prepareBatch(input.invoiceRecordIds, {
        allowDuplicateSiblings: input.allowDuplicateSiblings
      });

      const hardBlock = previews.find((p) => p.hardBlocks.length > 0);
      if (hardBlock) {
        throw new Error(`Plata este blocată pentru ${hardBlock.invoiceNumber}: ${hardBlock.hardBlocks[0]}`);
      }
      const hasWarnings = previews.some((p) => p.warnings.length > 0);
      if (hasWarnings && !input.confirmedWarnings) {
        throw new Error('Confirmați avertismentele de siguranță înainte de a iniția plata.');
      }

      // Mandatory, complete, and unique snapshot match between Safety Card approval and batch start
      if (!Array.isArray(input.expectedPreviews) || input.expectedPreviews.length === 0) {
        throw new Error(
          'Lipsește confirmarea completă a datelor de plată (previzualizarea aprobată). Redeschideți cardul de verificare și confirmați din nou.'
        );
      }
      if (input.expectedPreviews.length !== previews.length) {
        throw new Error(
          'Lista de previzualizări confirmate nu corespunde numărului de facturi din lot. Verificați și reconfirmați plata.'
        );
      }
      const expectedMap = new Map<string, (typeof input.expectedPreviews)[number]>();
      for (const exp of input.expectedPreviews) {
        if (expectedMap.has(exp.invoiceRecordId)) {
          throw new Error(
            'Lista de previzualizări confirmate conține intrări duplicate. Verificați și reconfirmați plata.'
          );
        }
        expectedMap.set(exp.invoiceRecordId, exp);
      }
      for (const p of previews) {
        const exp = expectedMap.get(p.invoiceRecordId);
        if (
          !exp ||
          exp.amountBani !== p.amountBani ||
          normalizeIban(exp.destinationIban) !== normalizeIban(p.destinationIban) ||
          exp.paymentReference !== p.paymentReference ||
          (exp.beneficiaryName !== undefined && exp.beneficiaryName !== p.beneficiaryName) ||
          (exp.issueDate !== undefined && exp.issueDate !== p.issueDate)
        ) {
          throw new Error(
            `Datele facturii ${p.invoiceNumber} s-au modificat după afișarea ecranului de confirmare. Verificați și reconfirmați plata.`
          );
        }
      }

      // Mandatory live portal re-check BEFORE opening BCR George!
      for (const preview of previews) {
        await this.verifyPreviewLiveOnPortal(preview);
      }

      let normSourceIban = normalizeIban(input.sourceIban);
      if (normSourceIban && !isValidIban(normSourceIban)) {
        throw new Error('Contul sursă selectat nu are un IBAN valid.');
      }

      const items: BatchItemProgress[] = previews.map((p) => ({
        transferId: `tr_${randomUUID()}`,
        invoiceRecordId: p.invoiceRecordId,
        invoiceNumber: p.invoiceNumber,
        locationName: p.locationName,
        providerName: p.providerName,
        amountBani: p.amountBani,
        status: 'DISCOVERED',
        step: 'queued',
        messageRo: 'În coadă',
        archivedPdfPath: null,
        errorCode: null
      }));

      if (items[0]) {
        items[0].messageRo = 'Se deschide sesiunea BCR George…';
      }
      this.activeBatch = {
        batchId,
        phase: 'bank_phase_a',
        activeIndex: 0,
        totalCount: items.length,
        stopAfterCurrentRequested: false,
        items,
        headlineRo: `Pregătire lot (${items.length} ${items.length === 1 ? 'factură' : 'facturi'})`,
        detailRo: 'Se deschide sesiunea BCR George…',
        updatedAt: this.now().toISOString()
      };
      this.emitProgress();

      // Phase A: Single BCR George Session
      const pdfVerifiedTransfers: Array<{ transfer: PaymentTransfer; itemIndex: number }> = [];
      let bankHalted = false;
      let bankSessionOpened = false;

      try {
        this.audit('batch', 'info', `Deschidere sesiune BCR George (lot ${batchId}, ${items.length} facturi).`, batchId);
        await this.deps.georgeAdapter.openBankSession(georgeUserId);
        bankSessionOpened = true;
        this.audit('batch', 'info', 'Sesiune BCR George autentificată.', batchId);

        // Auto-discover sole RON account INSIDE the already-open bank session
        // so the pastor is NEVER prompted twice for George ID biometric login!
        if (!normSourceIban) {
          const discovered = await this.deps.georgeAdapter.discoverSourceAccounts(georgeUserId);
          const ronAccounts = discovered.filter(
            (a) => a.currency.toUpperCase() === 'RON' && isValidIban(a.iban)
          );
          if (ronAccounts.length === 1) {
            normSourceIban = normalizeIban(ronAccounts[0]!.iban);
            this.deps.ledger.updateSettings({
              defaultSourceIban: normSourceIban,
              defaultSourceLabel: ronAccounts[0]!.label
            });
          } else if (ronAccounts.length === 0) {
            throw new Error('Nu a fost găsit niciun cont BCR în RON. Verificați în Setări → BCR George.');
          } else {
            throw new Error(
              'Există mai multe conturi BCR în RON. Selectați contul dorit în Setări → BCR George.'
            );
          }
        }

        for (let i = 0; i < previews.length; i++) {
          if (this.stopAfterCurrent) {
            bankHalted = true;
            for (let j = i; j < items.length; j++) {
              items[j]!.step = 'stopped';
              items[j]!.messageRo = 'Oprit la cererea utilizatorului înainte de inițiere.';
            }
            this.activeBatch.headlineRo = 'Oprit după plata curentă';
            this.activeBatch.detailRo = 'Facturile rămase nu au fost trimise către bancă.';
            this.emitProgress();
            break;
          }

          const preview = previews[i]!;
          const item = items[i]!;
          this.activeBatch.activeIndex = i;
          this.activeBatch.headlineRo = `Factura ${i + 1} din ${previews.length} — ${preview.locationName}`;

          // Re-verify live on portal right before starting subsequent batch items (i > 0)
          if (i > 0) {
            try {
              await this.verifyPreviewLiveOnPortal(preview);
            } catch (err) {
              const errMsg = err instanceof Error ? err.message : String(err);
              item.step = 'failed_pre_submit';
              item.messageRo = errMsg;
              item.errorCode = 'LIVE_PORTAL_PRECHECK_FAILED';
              bankHalted = true;
              this.markRemainingStopped(items, i + 1);
              this.emitProgress();
              break;
            }
          }

          const stagingPdfPath = this.deps.archiveFs.getStagingPdfPath(item.transferId);
          this.deps.archiveFs.ensureStagingDir(item.transferId);

          // Persist transfer ONLY when item `i` actually starts
          let transfer = this.deps.ledger.createTransfer({
            id: item.transferId,
            batchId,
            portalAccountId: preview.portalAccountId,
            consumptionId: preview.consumptionId,
            invoiceId: preview.invoiceId,
            invoiceNumber: preview.invoiceNumber,
            locationName: preview.locationName,
            providerName: preview.providerName,
            issueDate: preview.issueDate,
            amountBani: preview.amountBani,
            sourceIban: normSourceIban,
            destinationIban: preview.destinationIban,
            beneficiaryName: preview.beneficiaryName,
            paymentReference: preview.paymentReference,
            referenceCompacted: preview.referenceCompacted,
            status: 'DISCOVERED',
            stagingPdfPath,
            skipWhatsApp: skipWhatsAppSet.has(preview.invoiceRecordId),
            whatsappTemplateMode: preview.isPersonalLocation
              ? null
              : (input.whatsappTemplateByInvoiceId?.[preview.invoiceRecordId] ??
                  preview.defaultWhatsappTemplateMode ??
                  'proof')
          });
          transfer = this.deps.ledger.transitionTransfer(transfer.id, { status: 'USER_CONFIRMED' });
          transfer = this.deps.ledger.transitionTransfer(transfer.id, { status: 'INITIATING' });
          item.status = transfer.status;
          item.step = 'awaiting_george_id';
          item.messageRo = 'Se pregătește ordinul în BCR George…';
          this.audit('bank', 'info', `Inițiere transfer factura ${preview.invoiceNumber}.`, transfer.id);
          this.emitProgress();

          let outcome: Awaited<ReturnType<IBcrGeorgeAdapter['executeSingleTransfer']>>;
          let preSubmitIntentPersisted = false;
          try {
            outcome = await this.deps.georgeAdapter.executeSingleTransfer({
              transferId: transfer.id,
              georgeUserId,
              sourceIban: normSourceIban,
              destinationIban: preview.destinationIban,
              beneficiaryName: preview.beneficiaryName,
              amountBani: preview.amountBani,
              paymentReference: preview.paymentReference,
              stagingPdfPath,
              onBeforeSubmit: (intent) => {
                // Durable pre-submit intent persistence strictly BEFORE clicking submit in George
                transfer = this.deps.ledger.transitionTransfer(transfer.id, {
                  status: 'AWAITING_BIOMETRIC_PAY',
                  sourceIban: intent.sourceIban,
                  preSubmitOrderIds: intent.preSubmitOrderIds,
                  balanceBeforeBani: intent.balanceBeforeBani,
                  submittedAt: intent.submittedAt,
                  pushExpiresAt: intent.pushExpiresAt
                });
                preSubmitIntentPersisted = true;
                item.status = transfer.status;
                this.audit(
                  'bank',
                  'info',
                  `Intenție de plată salvată durabil înainte de trimitere (factura ${preview.invoiceNumber}).`,
                  transfer.id
                );
              },
              onStatus: (phase, messageRo) => {
                if (phase === 'capturing_pdf') {
                  item.step = 'capturing_pdf';
                } else if (phase !== 'logging_out') {
                  item.step = 'awaiting_george_id';
                }
                item.messageRo = messageRo;
                this.activeBatch!.detailRo = messageRo;
                this.audit('bank', 'info', `[${phase}] ${messageRo}`, transfer.id);
                this.emitProgress();
              }
            });
          } catch (err) {
            const nowDate = this.now();
            const msg = err instanceof Error ? err.message : String(err);
            this.audit('george-exec', 'error', msg, transfer.id);
            const fallbackSubmittedAt = transfer.submittedAt ?? nowDate.toISOString();
            const fallbackExpiresAt =
              transfer.pushExpiresAt ?? new Date(nowDate.getTime() + 300_000).toISOString();
            outcome = {
              kind: 'unknown_pending_reconcile',
              submittedAt: fallbackSubmittedAt,
              pushExpiresAt: fallbackExpiresAt,
              preSubmitOrderIds: transfer.preSubmitOrderIds,
              balanceBeforeBani: transfer.balanceBeforeBani,
              errorCode: 'UNEXPECTED_BANK_ERROR',
              messageRo:
                'Comunicarea cu BCR George a fost întreruptă neașteptat. Verificați starea reală în bancă înainte de orice reîncercare.',
              technical: msg
            };
          }

          if (outcome.kind === 'confirmed') {
            // Transition to AWAITING_BIOMETRIC_PAY if onBeforeSubmit was not invoked by a mock adapter
            if (!preSubmitIntentPersisted && transfer.status === 'INITIATING') {
              transfer = this.deps.ledger.transitionTransfer(transfer.id, {
                status: 'AWAITING_BIOMETRIC_PAY',
                preSubmitOrderIds: outcome.preSubmitOrderIds,
                balanceBeforeBani: outcome.balanceBeforeBani,
                submittedAt: outcome.submittedAt ?? undefined,
                pushExpiresAt: outcome.pushExpiresAt ?? undefined
              });
            }
            // Primary truth = confirmed Transmis order_id matching IBAN/amount/ref/De la.
            // Balance delta is stored as secondary corroboration only and NEVER vetoes a confirmed order_id.
            transfer = this.deps.ledger.transitionTransfer(transfer.id, {
              status: 'GEORGE_CONFIRMED',
              bankOrderId: outcome.bankOrderId,
              bankPrintedReference: outcome.bankPrintedReference ?? null,
              balanceAfterBani: outcome.balanceAfterBani,
              bankConfirmedAt:
                outcome.bankTransactionDate ?? outcome.bankConfirmedAt ?? null,
              bankVerifiedAt: outcome.bankVerifiedAt ?? this.now().toISOString(),
              bankStatusEvidence: outcome.bankStatusEvidence ?? null,
              proofSource: 'george_cdp'
            });
            item.status = transfer.status;
            item.bankConfirmed = true;
            this.audit(
              'bank',
              'info',
              `Ordin confirmat în George (${outcome.bankOrderId}, metodă=${outcome.proofCaptureMethod ?? 'cdp_print_fallback'}, modalVerificat=${String(outcome.modalDomVerified ?? false)}).`,
              transfer.id
            );

            // Independently verify captured PDF content (native text OR offline local OCR)
            // BEFORE archiving and strictly BEFORE closing the bank session:
            if (outcome.pdfCapturedPath && existsSync(outcome.pdfCapturedPath)) {
              const expectedPdf = this.buildExpectedPdfVerification({
                portalAccountId: transfer.portalAccountId,
                consumptionId: transfer.consumptionId,
                invoiceId: transfer.invoiceId,
                destinationIban: preview.destinationIban,
                sourceIban: normSourceIban,
                amountBani: preview.amountBani,
                paymentReference: preview.paymentReference,
                invoiceNumber: preview.invoiceNumber,
                beneficiaryName: transfer.beneficiaryName,
                sourceHolderName: outcome.sourceHolderName ?? null,
                bankOrderId: outcome.bankOrderId,
                bankPrintedReference: outcome.bankPrintedReference ?? null,
                bankConfirmedAt: outcome.bankTransactionDate ?? null,
                submittedAt: transfer.submittedAt
              });
              const verification = await this.verifyCapturedPdf(outcome.pdfCapturedPath, expectedPdf, {
                proofCaptureMethod: outcome.proofCaptureMethod,
                modalDomVerified: outcome.modalDomVerified
              });

              if (verification.valid) {
                let archived: ReturnType<IArchiveFs['archiveProofPdf']>;
                try {
                  archived = this.deps.archiveFs.archiveProofPdf({
                    sourceFilePath: outcome.pdfCapturedPath,
                    issueDate: preview.issueDate,
                    locationName: preview.locationName,
                    providerName: preview.providerName,
                    invoiceNumber: preview.invoiceNumber,
                    bankOrderId: outcome.bankOrderId
                  });
                } catch (archiveErr) {
                  const errMsg = `Arhivarea dovezii PDF pe disc a eșuat: ${archiveErr instanceof Error ? archiveErr.message : String(archiveErr)}. Plata este confirmată în bancă — eliberați spațiu și reluați doar descărcarea dovezii.`;
                  this.audit('pdf', 'error', errMsg, transfer.id);
                  transfer = this.deps.ledger.transitionTransfer(transfer.id, {
                    status: 'PARTIAL_FAILED_PDF',
                    lastErrorCode: 'PDF_ARCHIVE_FAILED',
                    lastErrorMessageRo: errMsg,
                    lastErrorTechnical: this.deps.redactor.redactString(
                      archiveErr instanceof Error ? `${archiveErr.name}: ${archiveErr.message}` : String(archiveErr)
                    )
                  });
                  item.status = transfer.status;
                  item.step = 'needs_attention';
                  item.messageRo = errMsg;
                  item.errorCode = 'PDF_ARCHIVE_FAILED';
                  bankHalted = true;
                  this.markRemainingStopped(items, i + 1);
                  break;
                }
                if (!existsSync(archived.archivedPath)) {
                  const errMsg = 'Arhivarea dovezii PDF pe disc nu a putut fi confirmată.';
                  this.audit('pdf', 'error', errMsg, transfer.id);
                  transfer = this.deps.ledger.transitionTransfer(transfer.id, {
                    status: 'PARTIAL_FAILED_PDF',
                    lastErrorCode: 'PDF_ARCHIVE_MISSING',
                    lastErrorMessageRo: errMsg
                  });
                  item.status = transfer.status;
                  item.step = 'needs_attention';
                  item.messageRo = errMsg;
                  item.errorCode = 'PDF_ARCHIVE_MISSING';
                  bankHalted = true;
                  this.markRemainingStopped(items, i + 1);
                  break;
                }
                if (verification.sha256 && archived.sha256 !== verification.sha256) {
                  const errMsg =
                    'Fișierul PDF arhivat nu mai corespunde amprentei documentului verificat. Plata în bancă este confirmată — nu replătiți.';
                  this.audit('pdf', 'error', errMsg, transfer.id);
                  transfer = this.deps.ledger.transitionTransfer(transfer.id, {
                    status: 'PARTIAL_FAILED_PDF',
                    lastErrorCode: 'PDF_INTEGRITY_MISMATCH',
                    lastErrorMessageRo: errMsg
                  });
                  item.status = transfer.status;
                  item.step = 'needs_attention';
                  item.messageRo = errMsg;
                  item.errorCode = 'PDF_INTEGRITY_MISMATCH';
                  bankHalted = true;
                  this.markRemainingStopped(items, i + 1);
                  break;
                }
                const proofVerificationMethod = this.resolveProofVerificationMethod(verification);
                transfer = this.deps.ledger.transitionTransfer(transfer.id, {
                  status: 'PDF_VERIFIED',
                  proofVerificationMethod,
                  archivedPdfPath: archived.archivedPath,
                  pdfSha256: archived.sha256,
                  pdfSizeBytes: archived.sizeBytes
                });
                item.status = transfer.status;
                item.archivedPdfPath = archived.archivedPath;
                item.messageRo =
                  proofVerificationMethod === 'pdf_ocr_verified'
                    ? 'Plată confirmată și dovadă PDF verificată prin OCR local.'
                    : 'Plată confirmată și dovadă PDF verificată.';
                this.audit(
                  'pdf',
                  'info',
                  `PDF verificat și arhivat (${archived.sizeBytes} octeți, sursa=${verification.verificationSource ?? 'native_text'}, conf=${verification.ocrConfidence ?? 'n/a'}, ms=${verification.ocrDurationMs ?? 0}).`,
                  transfer.id
                );
                pdfVerifiedTransfers.push({ transfer, itemIndex: i });
              } else {
                const reasonCode = verification.reasonCode ?? 'PDF_VERIFY_FAILED';
                const errMsg = verification.contradictions.join(' ') || 'Verificarea PDF a eșuat.';
                this.audit(
                  'pdf',
                  'error',
                  `Verificare PDF oprită: cod=${reasonCode}, sursa=${verification.verificationSource ?? 'none'}, lipsa=${(verification.missingEssentialFields ?? []).join(',') || 'none'}, conf=${verification.ocrConfidence ?? 'n/a'}.`,
                  transfer.id
                );
                transfer = this.deps.ledger.transitionTransfer(transfer.id, {
                  status: 'PARTIAL_FAILED_PDF',
                  lastErrorCode: reasonCode,
                  lastErrorMessageRo: errMsg
                });
                item.status = transfer.status;
                item.step = 'needs_attention';
                item.messageRo = errMsg;
                item.errorCode = reasonCode;
                bankHalted = true;
                this.markRemainingStopped(items, i + 1);
                break;
              }
            } else {
              const errMsg = outcome.pdfErrorMessageRo ?? 'Plata a fost confirmată, dar capturarea PDF a eșuat.';
              this.audit('pdf', 'error', errMsg, transfer.id);
              transfer = this.deps.ledger.transitionTransfer(transfer.id, {
                status: 'PARTIAL_FAILED_PDF',
                lastErrorCode: 'PDF_CAPTURE_FAILED',
                lastErrorMessageRo: errMsg
              });
              item.status = transfer.status;
              item.step = 'needs_attention';
              item.messageRo = errMsg;
              item.errorCode = 'PDF_CAPTURE_FAILED';
              bankHalted = true;
              this.markRemainingStopped(items, i + 1);
              break;
            }
          } else if (outcome.kind === 'rejected_pre_submit' && !preSubmitIntentPersisted) {
            this.audit('bank', 'warn', `Respins pre-submit (${outcome.errorCode}): ${outcome.messageRo}`, transfer.id);
            transfer = this.deps.ledger.transitionTransfer(transfer.id, {
              status: 'REJECTED_PRE_SUBMIT',
              lastErrorCode: outcome.errorCode,
              lastErrorMessageRo: outcome.messageRo,
              lastErrorTechnical: outcome.technical
                ? this.deps.redactor.redactString(outcome.technical)
                : null
            });
            item.status = transfer.status;
            item.step = 'failed_pre_submit';
            item.messageRo = outcome.messageRo;
            item.errorCode = outcome.errorCode;
            bankHalted = true;
            this.markRemainingStopped(items, i + 1);
            break;
          } else if (outcome.kind === 'aborted' && !preSubmitIntentPersisted) {
            this.audit('bank', 'warn', `Oprit pre-submit (${outcome.errorCode}): ${outcome.messageRo}`, transfer.id);
            transfer = this.deps.ledger.transitionTransfer(transfer.id, {
              status: 'ABORTED',
              lastErrorCode: outcome.errorCode,
              lastErrorMessageRo: outcome.messageRo,
              lastErrorTechnical: outcome.technical
                ? this.deps.redactor.redactString(outcome.technical)
                : null
            });
            item.status = transfer.status;
            item.step = 'stopped';
            item.messageRo = outcome.messageRo;
            item.errorCode = outcome.errorCode;
            bankHalted = true;
            this.markRemainingStopped(items, i + 1);
            break;
          } else {
            // Post-submit rejection/abort OR UNKNOWN_PENDING_RECONCILE:
            // NEVER attempt illegal AWAITING_BIOMETRIC_PAY -> ABORTED! Keep locked and preserve snapshot!
            const nowDate = this.now();
            const submittedAtToKeep =
              transfer.submittedAt ??
              (outcome.kind === 'unknown_pending_reconcile' ? outcome.submittedAt : nowDate.toISOString());
            const expiresAtToKeep =
              transfer.pushExpiresAt ??
              (outcome.kind === 'unknown_pending_reconcile'
                ? outcome.pushExpiresAt
                : new Date(nowDate.getTime() + 300_000).toISOString());
            const preIdsToKeep =
              preSubmitIntentPersisted
                ? transfer.preSubmitOrderIds
                : outcome.kind === 'unknown_pending_reconcile'
                  ? outcome.preSubmitOrderIds
                  : transfer.preSubmitOrderIds;
            const balanceToKeep =
              preSubmitIntentPersisted
                ? transfer.balanceBeforeBani
                : outcome.kind === 'unknown_pending_reconcile'
                  ? outcome.balanceBeforeBani
                  : transfer.balanceBeforeBani;

            this.audit('bank', 'error', `Stare neconfirmată (${outcome.errorCode}): ${outcome.messageRo}`, transfer.id);
            transfer = this.deps.ledger.transitionTransfer(transfer.id, {
              status: 'UNKNOWN_PENDING_RECONCILE',
              submittedAt: submittedAtToKeep,
              pushExpiresAt: expiresAtToKeep,
              preSubmitOrderIds: preIdsToKeep,
              balanceBeforeBani: balanceToKeep,
              lastErrorCode: outcome.errorCode,
              lastErrorMessageRo: outcome.messageRo,
              lastErrorTechnical: outcome.technical
                ? this.deps.redactor.redactString(outcome.technical)
                : null
            });
            item.status = transfer.status;
            item.step = 'needs_attention';
            item.messageRo = outcome.messageRo;
            item.errorCode = outcome.errorCode;
            bankHalted = true;
            this.markRemainingStopped(items, i + 1);
            break;
          }

          this.emitProgress();
        }
      } finally {
        if (bankSessionOpened) {
          this.activeBatch.detailRo = 'Se închide sesiunea BCR George în siguranță…';
          this.emitProgress();
        }
        try {
          await this.deps.georgeAdapter.closeBankSession();
          this.audit('batch', 'info', 'Sesiune BCR George închisă.', batchId);
        } catch (err) {
          this.audit(
            'george',
            'warn',
            `Eroare la închiderea sesiunii George: ${err instanceof Error ? err.message : String(err)}`,
            batchId
          );
        }
      }

      // Phase B: Portal Upload + WhatsApp outside the bank session (avoids idle logout!)
      let postBankNeedsAttention = false;
      let portalNeedsAttention = false;
      let whatsappNeedsAttention = false;
      if (pdfVerifiedTransfers.length > 0) {
        this.activeBatch.phase = 'post_phase_b';
        this.activeBatch.headlineRo = 'Finalizare dovezi pe portal și WhatsApp';
        this.emitProgress();

        for (const { transfer: verifiedTransfer, itemIndex } of pdfVerifiedTransfers) {
          const item = items[itemIndex]!;
          item.bankConfirmed = true;
          this.activeBatch.activeIndex = itemIndex;

          try {
            item.step = 'uploading_portal';
            item.messageRo = 'Se încarcă dovada pe e-utilitati…';
            this.activeBatch.detailRo = item.messageRo;
            this.emitProgress();

            const afterPortal = await this.performPortalUploadForTransfer(
              verifiedTransfer,
              (evt) => {
                item.messageRo = evt.messageRo;
                this.activeBatch!.detailRo = evt.messageRo;
                this.audit('portal-upload', 'info', `[${evt.stage}] ${evt.messageRo}`, verifiedTransfer.id);
                this.emitProgress();
              },
              { preVerifiedSha256: verifiedTransfer.pdfSha256 ?? undefined }
            );
            item.status = afterPortal.status;

            if (afterPortal.status === 'PARTIAL_FAILED_PORTAL') {
              item.portalUploaded = false;
              postBankNeedsAttention = true;
              portalNeedsAttention = true;
              item.step = 'needs_attention';
              item.errorCode = afterPortal.lastErrorCode ?? 'PORTAL_UPLOAD_ERROR';
              item.messageRo =
                afterPortal.lastErrorMessageRo ?? 'Încărcarea pe portal a eșuat. Reluați pasul rămas.';
              this.activeBatch.detailRo = item.messageRo;
              this.emitProgress();
              continue;
            }

            item.portalUploaded = true;
            const latestAfterPortal = this.deps.ledger.getTransfer(afterPortal.id) ?? afterPortal;
            const itemLoc = this.deps.ledger.getLocation(
              latestAfterPortal.portalAccountId,
              latestAfterPortal.consumptionId
            );
            const itemAccount = this.deps.ledger.getPortalAccount(latestAfterPortal.portalAccountId);
            const isItemPersonal =
              itemLoc?.rule === 'PERSONAL_NO_CASHIER' || itemAccount?.kind === 'personal';
            const isItemSkipped =
              latestAfterPortal.skipWhatsApp === true ||
              latestAfterPortal.whatsappMode === 'skipped_user' ||
              skipWhatsAppSet.has(item.invoiceRecordId);

            if (!isItemPersonal && !isItemSkipped) {
              item.step = 'sending_whatsapp';
              item.messageRo = 'Se pregătește trimiterea către casier…';
              this.activeBatch.detailRo = item.messageRo;
              this.emitProgress();
            }

            const transferToFinalize =
              skipWhatsAppSet.has(item.invoiceRecordId) && latestAfterPortal.skipWhatsApp !== true
                ? this.deps.ledger.transitionTransfer(latestAfterPortal.id, {
                    status: latestAfterPortal.status,
                    skipWhatsApp: true,
                    whatsappMode: 'skipped_user'
                  })
                : latestAfterPortal;

            const afterWa = await this.finalizeAfterPortalUpload(transferToFinalize, {
              runWhatsApp: true
            });
            item.status = afterWa.status;
            item.whatsappSkippedByUser =
              afterWa.whatsappMode === 'skipped_user' || afterWa.skipWhatsApp === true;
            item.whatsappDeliveryUncertain =
              afterWa.lastErrorCode === 'WHATSAPP_DELIVERY_UNCERTAIN';

            const waNeedsAttention = afterWa.status === 'PARTIAL_FAILED_WHATSAPP';
            const missingCashierPhone =
              afterWa.status === 'PORTAL_UPLOADED' && afterWa.lastErrorCode === 'CASHIER_PHONE_MISSING';
            if (waNeedsAttention) {
              postBankNeedsAttention = true;
              whatsappNeedsAttention = true;
              item.errorCode = afterWa.lastErrorCode ?? 'WHATSAPP_SEND_FAILED';
            } else if (missingCashierPhone) {
              item.errorCode = 'CASHIER_PHONE_MISSING';
              item.portalUploaded = true;
              item.bankConfirmed = true;
            }
            item.step =
              afterWa.status === 'COMPLETED' || afterWa.status === 'CASHIER_NOTIFIED'
                ? 'done'
                : afterWa.status === 'PORTAL_UPLOADED'
                  ? 'done'
                  : 'needs_attention';
            item.messageRo =
              afterWa.status === 'COMPLETED'
                ? item.whatsappSkippedByUser
                  ? 'Finalizat (fără notificare WhatsApp către casier).'
                  : 'Finalizat'
                : missingCashierPhone
                  ? 'Încărcată pe portal — fără trimitere WhatsApp (lipsește numărul casierului).'
                  : afterWa.status === 'PORTAL_UPLOADED'
                    ? 'Încărcat pe portal — gata de trimis pe WhatsApp.'
                    : afterWa.lastErrorMessageRo ?? 'Verificați trimiterea WhatsApp.';
            this.activeBatch.detailRo = item.messageRo;
            this.emitProgress();
          } catch (err) {
            const rawErr = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
            const redacted = this.deps.redactor.redactString(rawErr);
            this.audit(
              'post-bank',
              'error',
              `Eroare izolată după confirmarea bancară (${verifiedTransfer.invoiceNumber}): ${redacted}`,
              verifiedTransfer.id
            );
            postBankNeedsAttention = true;
            const current = this.deps.ledger.getTransfer(verifiedTransfer.id) ?? verifiedTransfer;
            if (item.portalUploaded) {
              whatsappNeedsAttention = true;
              try {
                const updated =
                  current.status === 'PORTAL_UPLOADED' || current.status === 'PARTIAL_FAILED_WHATSAPP'
                    ? this.deps.ledger.transitionTransfer(current.id, {
                        status: 'PARTIAL_FAILED_WHATSAPP',
                        lastErrorCode: 'WHATSAPP_SEND_FAILED',
                        lastErrorMessageRo:
                          'Factura e plătită. Dovada e pe portal. WhatsApp nu s-a deschis.',
                        lastErrorTechnical: redacted
                      })
                    : current;
                item.status = updated.status;
              } catch {
                item.status = current.status;
              }
              item.errorCode = 'WHATSAPP_SEND_FAILED';
              item.messageRo =
                'Factura e plătită. Dovada e pe portal. WhatsApp nu s-a deschis.';
            } else {
              portalNeedsAttention = true;
              item.status = current.status;
              item.errorCode = 'PORTAL_UPLOAD_ERROR';
              item.messageRo =
                'Plata în bancă a reușit, dar încărcarea pe portal a întâmpinat o eroare. Reluați pasul rămas.';
            }
            item.step = 'needs_attention';
            this.activeBatch.detailRo = item.messageRo;
            this.emitProgress();
          }
        }
      }

      const hasHaltedOrAttention = bankHalted || postBankNeedsAttention;
      this.activeBatch.phase = hasHaltedOrAttention ? 'halted' : 'completed';
      this.activeBatch.headlineRo = bankHalted
        ? 'Lot oprit pentru siguranță'
        : whatsappNeedsAttention && !portalNeedsAttention
          ? 'Plata în bancă a reușit — dovada e pe portal, verifică WhatsApp'
          : postBankNeedsAttention
            ? 'Plata în bancă a reușit — un pas ulterior necesită reluare'
            : 'Lot finalizat';
      this.emitProgress();
      return structuredClone(this.activeBatch);
    } finally {
      if (blockerId !== null) {
        try {
          this.deps.powerSaveBlocker?.stop(blockerId);
        } catch {
          // Ignore blocker release error
        }
      }
      this.releaseMutex();
    }
  }

  private markRemainingStopped(items: BatchItemProgress[], fromIndex: number): void {
    for (let j = fromIndex; j < items.length; j++) {
      items[j]!.step = 'stopped';
      items[j]!.messageRo = 'Neinițiat (lotul a fost oprit la factura anterioară).';
    }
  }

  // -------------------------------------------------------------------------
  // Post-Bank Steps (Portal Upload + WhatsApp with PERSONAL_NO_CASHIER wall)
  // -------------------------------------------------------------------------

  private async performPortalUploadForTransfer(
    transfer: PaymentTransfer,
    onProgress?: (event: import('../../shared/types').SyncProgressEvent) => void,
    options?: { preVerifiedSha256?: string }
  ): Promise<PaymentTransfer> {
    const integrity = this.verifyArchivedPdfIntegrity(transfer);
    const verifiedPdfPath = transfer.archivedPdfPath;
    if (!integrity.ok || !verifiedPdfPath) {
      this.audit('portal-upload', 'error', integrity.reasonRo ?? 'Verificare integritate PDF eșuată.', transfer.id);
      return this.deps.ledger.transitionTransfer(transfer.id, {
        status: 'PARTIAL_FAILED_PORTAL',
        lastErrorCode: verifiedPdfPath && existsSync(verifiedPdfPath)
          ? 'PDF_INTEGRITY_MISMATCH'
          : 'MISSING_LOCAL_PDF',
        lastErrorMessageRo: integrity.reasonRo ?? 'Lipsește fișierul PDF local verificat.'
      });
    }

    const portalAccount = this.deps.ledger.getPortalAccount(transfer.portalAccountId);
    const password = this.deps.vault.getPortalPassword(transfer.portalAccountId);
    if (!portalAccount || !password) {
      this.audit('portal-upload', 'error', 'Parola portalului e-utilitati lipsește.', transfer.id);
      return this.deps.ledger.transitionTransfer(transfer.id, {
        status: 'PARTIAL_FAILED_PORTAL',
        lastErrorCode: 'MISSING_PORTAL_CREDENTIALS',
        lastErrorMessageRo: 'Parola portalului e-utilitati lipsește. Reintroduceți parola în Setări.'
      });
    }

    const inv = this.deps.ledger.getInvoiceByRecordId(
      `${transfer.portalAccountId}:${transfer.consumptionId}:${transfer.invoiceId}`
    );

    // B08 idempotent check: if the portal ALREADY accepted the upload (e.g. crash right after
    // HTTP 200 before local SQLite update), adopt it directly without re-uploading, re-running OCR,
    // or touching George.
    if (
      (transfer.status === 'PARTIAL_FAILED_PORTAL' || transfer.status === 'PDF_VERIFIED') &&
      typeof this.deps.portalAdapter.verifyInvoicePaidWithProof === 'function'
    ) {
      try {
        const liveCheck = await this.deps.portalAdapter.verifyInvoicePaidWithProof(
          portalAccount,
          password,
          transfer.consumptionId,
          transfer.invoiceId,
          transfer.issueDate
        );
        if (liveCheck.isPaid && liveCheck.documentsBlobId) {
          const verifiedAt = this.now().toISOString();
          this.audit(
            'portal-upload',
            'info',
            `Dovada era deja înregistrată pe portal (blob=${liveCheck.documentsBlobId}); adoptată fără re-încărcare.`,
            transfer.id
          );
          const adopted = this.deps.ledger.transitionTransfer(transfer.id, {
            status: 'PORTAL_UPLOADED',
            portalBlobId: liveCheck.documentsBlobId,
            portalVerifiedAt: verifiedAt,
            lastErrorCode: null,
            lastErrorMessageRo: null,
            lastErrorTechnical: null
          });
          this.deps.ledger.markInvoicePaidFromPortalProof?.({
            portalAccountId: transfer.portalAccountId,
            consumptionId: transfer.consumptionId,
            invoiceId: transfer.invoiceId,
            documentsBlobId: liveCheck.documentsBlobId,
            verifiedAt,
            onlyIfUnpaid: true
          });
          this.deps.ledger.pruneSupersededFailedAttempts?.({
            portalAccountId: transfer.portalAccountId,
            consumptionId: transfer.consumptionId,
            invoiceId: transfer.invoiceId
          });
          return adopted;
        }
      } catch {
        // Best-effort pre-check; continue to verification + normal upload if call failed transiently
      }
    }

    // Independent content/OCR verification of the ACTUAL PDF destined for portal upload
    // (covers retryPortalUpload, resumeTransfer, post-restart, post-restore, and legacy rows!).
    const actualSha256 = (() => {
      try {
        return this.deps.archiveFs.computeFileSha256(verifiedPdfPath).sha256;
      } catch {
        return '';
      }
    })();
    const isExplicitlyManuallyApproved =
      transfer.proofSource === 'manual_attach' &&
      transfer.proofVerificationMethod === 'manual_visual_confirmed';
    const isPortalExisting =
      transfer.proofSource === 'portal_existing' &&
      transfer.proofVerificationMethod === 'portal_existing_verified';
    const alreadyVerifiedThisRun = Boolean(
      options?.preVerifiedSha256 && actualSha256 && options.preVerifiedSha256 === actualSha256
    );
    let verifiedMethodOverride: ProofVerificationMethod | null = null;

    if (!isExplicitlyManuallyApproved && !isPortalExisting && !alreadyVerifiedThisRun) {
      const expectedForUpload = this.buildExpectedPdfVerification({
        portalAccountId: transfer.portalAccountId,
        consumptionId: transfer.consumptionId,
        invoiceId: transfer.invoiceId,
        destinationIban: transfer.destinationIban,
        sourceIban: transfer.sourceIban,
        amountBani: transfer.amountBani,
        paymentReference: transfer.paymentReference,
        invoiceNumber: transfer.invoiceNumber,
        beneficiaryName: transfer.beneficiaryName,
        bankOrderId: transfer.bankOrderId,
        bankPrintedReference: transfer.bankPrintedReference ?? null,
        bankConfirmedAt: transfer.bankConfirmedAt,
        submittedAt: transfer.submittedAt
      });
      const uploadCheck = await this.verifyCapturedPdf(verifiedPdfPath, expectedForUpload, {
        proofCaptureMethod:
          transfer.proofSource === 'george_cdp' ? 'official_bcr_server_pdf' : 'cdp_print_fallback',
        modalDomVerified: true
      });
      if (!uploadCheck.valid) {
        const reasonCode = uploadCheck.reasonCode ?? 'PDF_VERIFY_FAILED';
        const errMsg =
          uploadCheck.contradictions.join(' ') ||
          'Dovada PDF pregătită pentru încărcare nu a trecut verificarea independentă. Plata în bancă nu trebuie reluată.';
        this.audit(
          'portal-upload',
          'error',
          `Încărcare pe portal oprită înainte de upload: cod=${reasonCode}, sursa=${uploadCheck.verificationSource ?? 'none'}, lipsa=${(uploadCheck.missingEssentialFields ?? []).join(',') || 'none'}, conf=${uploadCheck.ocrConfidence ?? 'n/a'}.`,
          transfer.id
        );
        return this.deps.ledger.transitionTransfer(transfer.id, {
          status: 'PARTIAL_FAILED_PORTAL',
          lastErrorCode: reasonCode,
          lastErrorMessageRo: errMsg
        });
      }
      if (
        transfer.proofVerificationMethod !== 'pdf_ocr_verified' &&
        transfer.proofVerificationMethod !== 'pdf_text_verified'
      ) {
        verifiedMethodOverride = this.resolveProofVerificationMethod(uploadCheck);
      }
      this.audit(
        'portal-upload',
        'info',
        `PDF reverificat independent înainte de încărcare (sursa=${uploadCheck.verificationSource ?? 'native_text'}, conf=${uploadCheck.ocrConfidence ?? 'n/a'}, ms=${uploadCheck.ocrDurationMs ?? 0}).`,
        transfer.id
      );
    }

    this.audit('portal-upload', 'info', `Start încărcare dovadă pe portal pentru factura ${transfer.invoiceNumber}.`, transfer.id);

    try {
      const result = await this.deps.portalAdapter.uploadPaymentProof({
        portalAccount,
        password,
        consumptionId: transfer.consumptionId,
        invoiceId: transfer.invoiceId,
        invoiceNumber: transfer.invoiceNumber,
        issueDate: transfer.issueDate,
        proofFilePath: verifiedPdfPath,
        siblingConsumptionIds: inv?.sharedSiblingLocations,
        onProgress
      });

      if (!result.verified) {
        this.audit('portal-upload', 'error', 'Portalul nu a confirmat încărcarea dovezii (verified=false).', transfer.id);
        return this.deps.ledger.transitionTransfer(transfer.id, {
          status: 'PARTIAL_FAILED_PORTAL',
          lastErrorCode: 'PORTAL_VERIFY_FAILED',
          lastErrorMessageRo: 'Portalul nu a confirmat încărcarea dovezii. Verificați manual.'
        });
      }

      this.audit(
        'portal-upload',
        'info',
        `Dovadă încărcată și verificată pe portal (blob=${result.portalBlobId ?? 'n/a'}).`,
        transfer.id
      );

      const updated = this.deps.ledger.transitionTransfer(transfer.id, {
        status: 'PORTAL_UPLOADED',
        ...(verifiedMethodOverride ? { proofVerificationMethod: verifiedMethodOverride } : {}),
        portalBlobId: result.portalBlobId,
        portalVerifiedAt: result.verifiedAt,
        lastErrorCode: null,
        lastErrorMessageRo: null,
        lastErrorTechnical: null
      });
      this.deps.ledger.markInvoicePaidFromPortalProof?.({
        portalAccountId: transfer.portalAccountId,
        consumptionId: transfer.consumptionId,
        invoiceId: transfer.invoiceId,
        documentsBlobId: result.portalBlobId,
        verifiedAt: result.verifiedAt
      });
      for (const siblingConsumptionId of result.siblingUpdatedIds ?? []) {
        if (siblingConsumptionId === transfer.consumptionId) continue;
        this.deps.ledger.markInvoicePaidFromPortalProof?.({
          portalAccountId: transfer.portalAccountId,
          consumptionId: siblingConsumptionId,
          invoiceId: transfer.invoiceId,
          documentsBlobId: result.portalBlobId,
          verifiedAt: result.verifiedAt,
          onlyIfUnpaid: true
        });
      }
      this.deps.ledger.pruneSupersededFailedAttempts?.({
        portalAccountId: transfer.portalAccountId,
        consumptionId: transfer.consumptionId,
        invoiceId: transfer.invoiceId
      });
      return updated;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const technicalRaw =
        err &&
        typeof err === 'object' &&
        'technical' in err &&
        typeof (err as { technical?: unknown }).technical === 'string' &&
        (err as { technical: string }).technical.trim().length > 0
          ? `${msg} (${(err as { technical: string }).technical})`
          : msg;
      this.audit('portal-upload', 'error', technicalRaw, transfer.id);
      return this.deps.ledger.transitionTransfer(transfer.id, {
        status: 'PARTIAL_FAILED_PORTAL',
        lastErrorCode: 'PORTAL_UPLOAD_ERROR',
        lastErrorMessageRo:
          'Nu am putut încărca dovada pe portal. Plata bancară este deja făcută — apăsați „Reia încărcarea”.',
        lastErrorTechnical: this.deps.redactor.redactString(technicalRaw)
      });
    }
  }

  private async finalizeAfterPortalUpload(
    transfer: PaymentTransfer,
    opts?: { runWhatsApp?: boolean }
  ): Promise<PaymentTransfer> {
    const latest = this.deps.ledger.getTransfer(transfer.id) ?? transfer;
    if (latest.status === 'COMPLETED') {
      return latest;
    }

    const loc = this.deps.ledger.getLocation(latest.portalAccountId, latest.consumptionId);
    const portalAccount = this.deps.ledger.getPortalAccount(latest.portalAccountId);

    // Code-enforced PERSONAL_NO_CASHIER wall (applies across ALL flows)
    if (loc?.rule === 'PERSONAL_NO_CASHIER' || portalAccount?.kind === 'personal') {
      const completed = this.deps.ledger.transitionTransfer(latest.id, {
        status: 'COMPLETED',
        whatsappMode: 'skipped_personal',
        lastErrorCode: null,
        lastErrorMessageRo: null,
        lastErrorTechnical: null
      });
      this.deps.ledger.pruneSupersededFailedAttempts?.({
        portalAccountId: latest.portalAccountId,
        consumptionId: latest.consumptionId,
        invoiceId: latest.invoiceId
      });
      return completed;
    }

    // Durable user opt-out wall (ZERO WhatsApp calls across batch, retries, resume, and recovery)
    if (latest.skipWhatsApp === true || latest.whatsappMode === 'skipped_user') {
      const completed = this.deps.ledger.transitionTransfer(latest.id, {
        status: 'COMPLETED',
        whatsappMode: 'skipped_user',
        skipWhatsApp: true,
        lastErrorCode: null,
        lastErrorMessageRo: null,
        lastErrorTechnical: null
      });
      this.deps.ledger.pruneSupersededFailedAttempts?.({
        portalAccountId: latest.portalAccountId,
        consumptionId: latest.consumptionId,
        invoiceId: latest.invoiceId
      });
      return completed;
    }

    if (opts?.runWhatsApp) {
      return this.performWhatsAppStepForTransfer(latest);
    }

    return latest;
  }

  private async performWhatsAppStepForTransfer(
    transfer: PaymentTransfer,
    options?: {
      modeOverride?: WhatsAppMode;
      forceResendAfterDedupWarning?: boolean;
      templateMode?: WhatsAppMessageKind;
    }
  ): Promise<PaymentTransfer> {
    const loc = this.deps.ledger.getLocation(transfer.portalAccountId, transfer.consumptionId);
    const portalAccount = this.deps.ledger.getPortalAccount(transfer.portalAccountId);
    const settings = this.deps.ledger.getSettings();

    // Code-enforced PERSONAL_NO_CASHIER wall (applies to George AND Manual-Attach flows!)
    if (loc?.rule === 'PERSONAL_NO_CASHIER' || portalAccount?.kind === 'personal') {
      return this.deps.ledger.transitionTransfer(transfer.id, {
        status: 'COMPLETED',
        whatsappMode: 'skipped_personal',
        lastErrorCode: null,
        lastErrorMessageRo: null
      });
    }

    if (!loc?.cashierPhoneE164 || !isValidRoPhone(loc.cashierPhoneE164)) {
      // Leave in PORTAL_UPLOADED so user can fill the phone or explicitly finish without WhatsApp
      return this.deps.ledger.transitionTransfer(transfer.id, {
        status: transfer.status,
        lastErrorCode: 'CASHIER_PHONE_MISSING',
        lastErrorMessageRo: 'Numărul de telefon al casierului lipsește. Completați-l sau finalizați fără WhatsApp.'
      });
    }

    const mode = options?.modeOverride ?? settings.whatsappMode;
    const isPortalExisting = transfer.proofSource === 'portal_existing';

    if (!transfer.archivedPdfPath && !(isPortalExisting && mode === 'wa_me_manual')) {
      return this.deps.ledger.transitionTransfer(transfer.id, {
        status: 'PARTIAL_FAILED_WHATSAPP',
        lastErrorCode: 'MISSING_LOCAL_PDF',
        lastErrorMessageRo: 'Lipsește fișierul PDF local pentru trimiterea pe WhatsApp.'
      });
    }
    if (!isPortalExisting) {
      const integrity = this.verifyArchivedPdfIntegrity(transfer);
      if (!integrity.ok) {
        return this.deps.ledger.transitionTransfer(transfer.id, {
          status: 'PARTIAL_FAILED_WHATSAPP',
          lastErrorCode:
            transfer.archivedPdfPath && existsSync(transfer.archivedPdfPath)
              ? 'PDF_INTEGRITY_MISMATCH'
              : 'MISSING_LOCAL_PDF',
          lastErrorMessageRo: integrity.reasonRo ?? 'Fișierul dovezii PDF nu a putut fi verificat.'
        });
      }
    }

    const resolvedTemplateMode: WhatsAppMessageKind =
      options?.templateMode ??
      transfer.whatsappTemplateMode ??
      (loc?.sendReimbursementTemplate ? 'reimbursement' : 'proof');

    const messageText = buildLocationMessageText(settings, loc, {
      furnizor: transfer.providerName,
      nrFactura: transfer.invoiceNumber,
      suma: formatRon(transfer.amountBani),
      dataPlata: this.resolveTransferPaymentDate(transfer),
      referinta: transfer.paymentReference,
      nrOrdin: transfer.bankOrderId ?? undefined,
      templateMode: resolvedTemplateMode
    });

    if (mode === 'wa_me_manual') {
      // Mode A waits for user's explicit "Am trimis dovada" attestation
      try {
        await this.deps.whatsappMessenger.sendProof({
          mode: 'wa_me_manual',
          cashierPhoneE164: loc.cashierPhoneE164,
          messageText,
          archivedPdfPath: transfer.archivedPdfPath ?? '',
          invoiceNumber: transfer.invoiceNumber,
          bankOrderId: transfer.bankOrderId
        });
      } catch (err) {
        const rawErr = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
        const redacted = this.deps.redactor.redactString(rawErr);
        this.audit('whatsapp', 'error', `Eroare deschidere WhatsApp manual: ${redacted}`, transfer.id);
        return this.deps.ledger.transitionTransfer(transfer.id, {
          status: 'PARTIAL_FAILED_WHATSAPP',
          whatsappMode: 'wa_me_manual',
          lastErrorCode: 'WHATSAPP_OPEN_FAILED',
          lastErrorMessageRo: 'Factura e plătită. Dovada e pe portal. WhatsApp nu s-a deschis.',
          lastErrorTechnical: redacted
        });
      }
      return this.deps.ledger.transitionTransfer(transfer.id, {
        status: transfer.status,
        whatsappMode: 'wa_me_manual',
        lastErrorCode: null,
        lastErrorMessageRo: null
      });
    }

    // B09 & D10: Never blind-resend automatically after an uncertain post-click delivery!
    if (
      mode === 'web_cdp_auto' &&
      transfer.lastErrorCode === 'WHATSAPP_DELIVERY_UNCERTAIN' &&
      !options?.forceResendAfterDedupWarning
    ) {
      return this.deps.ledger.transitionTransfer(transfer.id, {
        status: 'PARTIAL_FAILED_WHATSAPP',
        lastErrorCode: 'WHATSAPP_DELIVERY_UNCERTAIN',
        lastErrorMessageRo:
          'Factura e plătită. Dovada e pe portal. Livrarea pe WhatsApp este incertă — verifică conversația înainte de a retrimite.'
      });
    }

    let outcome: Awaited<ReturnType<IWhatsAppMessenger['sendProof']>>;
    try {
      outcome = await this.deps.whatsappMessenger.sendProof({
        mode: 'web_cdp_auto',
        cashierPhoneE164: loc.cashierPhoneE164,
        messageText,
        archivedPdfPath: transfer.archivedPdfPath!,
        invoiceNumber: transfer.invoiceNumber,
        bankOrderId: transfer.bankOrderId,
        forceResendAfterDedupWarning: options?.forceResendAfterDedupWarning
      });
    } catch (err) {
      const rawErr = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      const redacted = this.deps.redactor.redactString(rawErr);
      this.audit('whatsapp', 'error', `Eroare trimitere WhatsApp Web: ${redacted}`, transfer.id);
      return this.deps.ledger.transitionTransfer(transfer.id, {
        status: 'PARTIAL_FAILED_WHATSAPP',
        lastErrorCode: 'WHATSAPP_SEND_FAILED',
        lastErrorMessageRo: 'Factura e plătită. Dovada e pe portal. WhatsApp nu s-a deschis.',
        lastErrorTechnical: redacted
      });
    }

    if (outcome.kind === 'auto_sent_acked') {
      const notified = this.deps.ledger.transitionTransfer(transfer.id, {
        status: 'CASHIER_NOTIFIED',
        whatsappMode: 'auto_cdp',
        whatsappAckAt: outcome.ackAt,
        lastErrorCode: null,
        lastErrorMessageRo: null
      });
      const completed = this.deps.ledger.transitionTransfer(notified.id, { status: 'COMPLETED' });
      this.deps.ledger.pruneSupersededFailedAttempts?.({
        portalAccountId: transfer.portalAccountId,
        consumptionId: transfer.consumptionId,
        invoiceId: transfer.invoiceId
      });
      return completed;
    }

    if (outcome.kind === 'uncertain_delivery') {
      return this.deps.ledger.transitionTransfer(transfer.id, {
        status: 'PARTIAL_FAILED_WHATSAPP',
        lastErrorCode: 'WHATSAPP_DELIVERY_UNCERTAIN',
        lastErrorMessageRo:
          'Factura e plătită. Dovada e pe portal. Livrarea pe WhatsApp este incertă — verifică conversația înainte de a retrimite.',
        lastErrorTechnical: outcome.technical
          ? this.deps.redactor.redactString(outcome.technical)
          : null
      });
    }

    if (outcome.kind === 'dedup_warning') {
      return this.deps.ledger.transitionTransfer(transfer.id, {
        status: 'PARTIAL_FAILED_WHATSAPP',
        lastErrorCode: 'WHATSAPP_DEDUP_WARNING',
        lastErrorMessageRo: outcome.messageRo
      });
    }

    if (outcome.kind === 'invalid_number') {
      return this.deps.ledger.transitionTransfer(transfer.id, {
        status: 'PARTIAL_FAILED_WHATSAPP',
        lastErrorCode: 'WHATSAPP_INVALID_NUMBER',
        lastErrorMessageRo: outcome.messageRo
      });
    }

    return this.deps.ledger.transitionTransfer(transfer.id, {
      status: 'PARTIAL_FAILED_WHATSAPP',
      lastErrorCode:
        outcome.kind === 'partial_failed' && outcome.errorCode
          ? outcome.errorCode
          : 'WHATSAPP_SEND_FAILED',
      lastErrorMessageRo: outcome.kind === 'partial_failed' ? outcome.messageRo : 'Trimiterea WhatsApp necesită verificare.',
      lastErrorTechnical:
        outcome.kind === 'partial_failed' && outcome.technical
          ? this.deps.redactor.redactString(outcome.technical)
          : null
    });
  }

  // -------------------------------------------------------------------------
  // Read-Only Recovery & Reconciliation (NEVER re-opens bank transfer form!)
  // -------------------------------------------------------------------------

  async resumeTransfer(transferId: string): Promise<PaymentTransfer> {
    const t = this.deps.ledger.getTransfer(transferId);
    if (!t) throw new Error('Transferul nu a fost găsit.');
    if (t.status === 'GEORGE_CONFIRMED') {
      this.deps.ledger.transitionTransfer(t.id, {
        status: 'PARTIAL_FAILED_PDF',
        lastErrorCode: t.lastErrorCode ?? 'RESUMED_AFTER_BANK_CONFIRM',
        lastErrorMessageRo:
          'Reluare descărcare dovadă PDF după confirmarea bancară în BCR George.'
      });
      return this.retryPdfCapture(transferId);
    }
    if (t.status === 'PDF_VERIFIED') {
      this.deps.ledger.transitionTransfer(t.id, {
        status: 'PARTIAL_FAILED_PORTAL',
        lastErrorCode: t.lastErrorCode ?? 'RESUMED_BEFORE_PORTAL_UPLOAD',
        lastErrorMessageRo: 'Reluare încărcare dovadă PDF pe portalul Conferinței.'
      });
      return this.retryPortalUpload(transferId);
    }
    if (t.status === 'CASHIER_NOTIFIED') {
      return this.deps.ledger.transitionTransfer(t.id, {
        status: 'COMPLETED',
        lastErrorCode: null,
        lastErrorMessageRo: null
      });
    }
    if (t.status === 'PARTIAL_FAILED_PDF') return this.retryPdfCapture(transferId);
    if (t.status === 'PARTIAL_FAILED_PORTAL') return this.retryPortalUpload(transferId);
    if (t.status === 'UNKNOWN_PENDING_RECONCILE') return this.autoReconcileTransfer(transferId);
    if (t.status === 'PORTAL_UPLOADED' || t.status === 'PARTIAL_FAILED_WHATSAPP') {
      return this.finalizeAfterPortalUpload(t, { runWhatsApp: true });
    }
    return t;
  }

  async retryPdfCapture(transferId: string): Promise<PaymentTransfer> {
    this.acquireMutex();
    try {
      const transfer = this.deps.ledger.getTransfer(transferId);
      if (!transfer) throw new Error('Transferul nu a fost găsit.');
      if (transfer.status !== 'PARTIAL_FAILED_PDF') {
        throw new Error('Reluarea capturii PDF este disponibilă doar pentru transferurile cu PDF eșuat.');
      }
      if (!transfer.bankOrderId) {
        throw new Error('Lipsește numărul ordinului bancar pentru recapturarea dovezii.');
      }
      const georgeUserId = this.deps.vault.getGeorgeUserId();
      if (!georgeUserId) {
        throw new Error('Codul de utilizator BCR George lipsește.');
      }
      const stagingPdfPath = this.deps.archiveFs.getStagingPdfPath(transfer.id);
      this.deps.archiveFs.ensureStagingDir(transfer.id);

      const captured = await this.deps.georgeAdapter.captureOrderPdf({
        georgeUserId,
        bankOrderId: transfer.bankOrderId,
        stagingPdfPath,
        expectedModal: {
          sourceIban: transfer.sourceIban,
          destinationIban: transfer.destinationIban,
          amountBani: transfer.amountBani,
          paymentReference: transfer.paymentReference
        }
      });
      if (!existsSync(captured.pdfPath)) {
        throw new Error('Fișierul PDF recapturat lipsește de pe disc.');
      }
      const expectedPdf = this.buildExpectedPdfVerification({
        portalAccountId: transfer.portalAccountId,
        consumptionId: transfer.consumptionId,
        invoiceId: transfer.invoiceId,
        destinationIban: transfer.destinationIban,
        sourceIban: transfer.sourceIban,
        amountBani: transfer.amountBani,
        paymentReference: transfer.paymentReference,
        invoiceNumber: transfer.invoiceNumber,
        beneficiaryName: transfer.beneficiaryName,
        sourceHolderName: captured.sourceHolderName ?? null,
        bankOrderId: transfer.bankOrderId,
        bankPrintedReference: captured.bankPrintedReference ?? transfer.bankPrintedReference ?? null,
        bankConfirmedAt: captured.bankTransactionDate ?? transfer.bankConfirmedAt ?? null,
        submittedAt: transfer.submittedAt
      });
      const verification = await this.verifyCapturedPdf(captured.pdfPath, expectedPdf, {
        proofCaptureMethod: captured.proofCaptureMethod,
        modalDomVerified: captured.modalDomVerified
      });
      if (!verification.valid) {
        const reasonCode = verification.reasonCode ?? 'PDF_VERIFY_FAILED';
        const errMsg = verification.contradictions.join(' ') || 'Verificarea PDF recapturat a eșuat.';
        this.audit(
          'retry-pdf',
          'error',
          `Verificare PDF recapturat oprită: cod=${reasonCode}, sursa=${verification.verificationSource ?? 'none'}, lipsa=${(verification.missingEssentialFields ?? []).join(',') || 'none'}, conf=${verification.ocrConfidence ?? 'n/a'}.`,
          transfer.id
        );
        this.deps.ledger.transitionTransfer(transfer.id, {
          status: 'PARTIAL_FAILED_PDF',
          ...(captured.bankPrintedReference
            ? { bankPrintedReference: captured.bankPrintedReference }
            : {}),
          lastErrorCode: reasonCode,
          lastErrorMessageRo: errMsg
        });
        throw new Error(errMsg);
      }

      const archived = this.deps.archiveFs.archiveProofPdf({
        sourceFilePath: captured.pdfPath,
        issueDate: transfer.issueDate,
        locationName: transfer.locationName,
        providerName: transfer.providerName,
        invoiceNumber: transfer.invoiceNumber,
        bankOrderId: transfer.bankOrderId
      });
      if (verification.sha256 && archived.sha256 !== verification.sha256) {
        throw new Error(
          'Fișierul PDF arhivat nu mai corespunde amprentei documentului verificat. Plata în bancă este confirmată — nu replătiți.'
        );
      }

      const proofVerificationMethod = this.resolveProofVerificationMethod(verification);
      const verified = this.deps.ledger.transitionTransfer(transfer.id, {
        status: 'PDF_VERIFIED',
        proofVerificationMethod,
        archivedPdfPath: archived.archivedPath,
        pdfSha256: archived.sha256,
        pdfSizeBytes: archived.sizeBytes,
        bankPrintedReference: captured.bankPrintedReference ?? transfer.bankPrintedReference ?? null,
        bankConfirmedAt: captured.bankTransactionDate ?? transfer.bankConfirmedAt ?? null,
        bankVerifiedAt: captured.bankVerifiedAt ?? transfer.bankVerifiedAt ?? this.now().toISOString(),
        bankStatusEvidence: captured.bankStatusEvidence ?? transfer.bankStatusEvidence ?? null,
        lastErrorCode: null,
        lastErrorMessageRo: null
      });
      this.audit(
        'retry-pdf',
        'info',
        `PDF recapturat și verificat (${archived.sizeBytes} octeți, sursa=${verification.verificationSource ?? 'native_text'}, conf=${verification.ocrConfidence ?? 'n/a'}, ms=${verification.ocrDurationMs ?? 0}).`,
        transfer.id
      );

      const uploaded = await this.performPortalUploadForTransfer(verified, undefined, {
        preVerifiedSha256: archived.sha256
      });
      if (uploaded.status === 'PARTIAL_FAILED_PORTAL') {
        throw new Error(
          uploaded.lastErrorMessageRo ??
            'Dovada PDF a fost salvată, dar încărcarea pe portal a eșuat. Apăsați „Reia încărcarea”.'
        );
      }
      return this.finalizeAfterPortalUpload(uploaded, { runWhatsApp: false });
    } finally {
      this.releaseMutex();
    }
  }

  async retryPortalUpload(transferId: string): Promise<PaymentTransfer> {
    this.acquireMutex();
    try {
      const transfer = this.deps.ledger.getTransfer(transferId);
      if (!transfer) throw new Error('Transferul nu a fost găsit.');
      if (transfer.status !== 'PARTIAL_FAILED_PORTAL' && transfer.status !== 'PDF_VERIFIED') {
        throw new Error(
          'Reluarea încărcării pe portal este disponibilă doar pentru transferurile cu dovada PDF salvată sau cu încărcare eșuată.'
        );
      }
      this.audit('retry-portal', 'info', `Reluare încărcare pe portal pentru factura ${transfer.invoiceNumber}.`, transfer.id);
      // Transition read-only back through upload helper
      const result = await this.performPortalUploadForTransfer(transfer);
      if (result.status === 'PARTIAL_FAILED_PORTAL') {
        throw new Error(
          result.lastErrorMessageRo ??
            'Nu am putut încărca dovada pe portal. Plata bancară este deja făcută — apăsați „Reia încărcarea”.'
        );
      }
      return this.finalizeAfterPortalUpload(result, { runWhatsApp: false });
    } finally {
      this.releaseMutex();
    }
  }

  async autoReconcileTransfer(transferId: string): Promise<PaymentTransfer> {
    this.acquireMutex();
    const reconcileStart = startMonotonicTimer();
    try {
      const transfer = this.deps.ledger.getTransfer(transferId);
      if (!transfer) throw new Error('Transferul nu a fost găsit.');
      if (transfer.status !== 'UNKNOWN_PENDING_RECONCILE') {
        return transfer;
      }
      const georgeUserId = this.deps.vault.getGeorgeUserId();
      if (!georgeUserId) {
        throw new Error('Codul de utilizator BCR George lipsește.');
      }

      const stagingPdfPath = this.deps.archiveFs.getStagingPdfPath(transfer.id);
      this.deps.archiveFs.ensureStagingDir(transfer.id);

      const result = await this.deps.georgeAdapter.reconcileOrder({
        georgeUserId,
        sourceIban: transfer.sourceIban,
        destinationIban: transfer.destinationIban,
        beneficiaryName: transfer.beneficiaryName,
        amountBani: transfer.amountBani,
        paymentReference: transfer.paymentReference,
        preSubmitOrderIds: transfer.preSubmitOrderIds,
        balanceBeforeBani: transfer.balanceBeforeBani,
        submittedAt: transfer.submittedAt,
        pushExpiresAt: transfer.pushExpiresAt,
        stagingPdfPath
      });

      if (result.outcome === 'found_transmis' && result.bankOrderId) {
        let current = this.deps.ledger.transitionTransfer(transfer.id, {
          status: 'GEORGE_CONFIRMED',
          bankOrderId: result.bankOrderId,
          bankPrintedReference: result.bankPrintedReference ?? transfer.bankPrintedReference ?? null,
          balanceAfterBani: result.balanceAfterBani ?? null,
          bankConfirmedAt: result.bankTransactionDate ?? null,
          bankVerifiedAt: result.bankVerifiedAt ?? this.now().toISOString(),
          bankStatusEvidence: result.bankStatusEvidence ?? null,
          proofSource: 'george_cdp',
          lastErrorCode: null,
          lastErrorMessageRo: null
        });

        // If the same read-only session also downloaded the official PDF, verify & archive it
        if (result.pdfCapturedPath && existsSync(result.pdfCapturedPath)) {
          const expectedPdf = this.buildExpectedPdfVerification({
            portalAccountId: transfer.portalAccountId,
            consumptionId: transfer.consumptionId,
            invoiceId: transfer.invoiceId,
            destinationIban: transfer.destinationIban,
            sourceIban: transfer.sourceIban,
            amountBani: transfer.amountBani,
            paymentReference: transfer.paymentReference,
            invoiceNumber: transfer.invoiceNumber,
            beneficiaryName: transfer.beneficiaryName,
            sourceHolderName: result.sourceHolderName ?? null,
            bankOrderId: result.bankOrderId,
            bankPrintedReference: result.bankPrintedReference ?? transfer.bankPrintedReference ?? null,
            bankConfirmedAt: result.bankTransactionDate ?? null,
            submittedAt: transfer.submittedAt
          });
          const verification = await this.verifyCapturedPdf(result.pdfCapturedPath, expectedPdf, {
            proofCaptureMethod: result.proofCaptureMethod,
            modalDomVerified: result.modalDomVerified
          });

          if (!verification.valid) {
            const reasonCode = verification.reasonCode ?? 'PDF_VERIFY_FAILED';
            const errMsg =
              verification.contradictions.join(' ') ||
              'Plata este confirmată în bancă, dar verificarea PDF a eșuat. Poți relua doar descărcarea dovezii.';
            this.audit(
              'reconcile',
              'warn',
              formatAnonymousStageLog(measureStageMetric('reconcile_total', reconcileStart, 'fail', reasonCode)),
              transfer.id
            );
            return this.deps.ledger.transitionTransfer(current.id, {
              status: 'PARTIAL_FAILED_PDF',
              lastErrorCode: reasonCode,
              lastErrorMessageRo: errMsg
            });
          }

          let archived: ReturnType<IArchiveFs['archiveProofPdf']>;
          try {
            archived = this.deps.archiveFs.archiveProofPdf({
              sourceFilePath: result.pdfCapturedPath,
              issueDate: transfer.issueDate,
              locationName: transfer.locationName,
              providerName: transfer.providerName,
              invoiceNumber: transfer.invoiceNumber,
              bankOrderId: result.bankOrderId
            });
          } catch (archiveErr) {
            const errMsg =
              'Plata este confirmată în bancă, dar salvarea dovezii PDF pe disc a eșuat. Eliberează spațiu și apasă «Reia».';
            this.audit(
              'reconcile',
              'error',
              formatAnonymousStageLog(measureStageMetric('reconcile_total', reconcileStart, 'fail', 'PDF_ARCHIVE_FAILED')),
              transfer.id
            );
            return this.deps.ledger.transitionTransfer(current.id, {
              status: 'PARTIAL_FAILED_PDF',
              lastErrorCode: 'PDF_ARCHIVE_FAILED',
              lastErrorMessageRo: errMsg,
              lastErrorTechnical: this.deps.redactor.redactString(
                archiveErr instanceof Error ? `${archiveErr.name}: ${archiveErr.message}` : String(archiveErr)
              )
            });
          }
          if (verification.sha256 && archived.sha256 !== verification.sha256) {
            return this.deps.ledger.transitionTransfer(current.id, {
              status: 'PARTIAL_FAILED_PDF',
              lastErrorCode: 'PDF_INTEGRITY_MISMATCH',
              lastErrorMessageRo:
                'Fișierul PDF arhivat nu mai corespunde amprentei documentului verificat. Plata în bancă este confirmată — nu replătiți.'
            });
          }

          const proofVerificationMethod = this.resolveProofVerificationMethod(verification);
          current = this.deps.ledger.transitionTransfer(current.id, {
            status: 'PDF_VERIFIED',
            proofVerificationMethod,
            archivedPdfPath: archived.archivedPath,
            pdfSha256: archived.sha256,
            pdfSizeBytes: archived.sizeBytes,
            lastErrorCode: null,
            lastErrorMessageRo: null
          });

          const portalStart = startMonotonicTimer();
          const uploaded = await this.performPortalUploadForTransfer(current, undefined, {
            preVerifiedSha256: archived.sha256
          });
          this.audit(
            'reconcile',
            uploaded.status === 'PARTIAL_FAILED_PORTAL' ? 'warn' : 'info',
            formatAnonymousStageLog(
              measureStageMetric(
                'portal_upload',
                portalStart,
                uploaded.status === 'PARTIAL_FAILED_PORTAL' ? 'fail' : 'ok',
                uploaded.lastErrorCode ?? uploaded.status
              )
            ),
            transfer.id
          );
          if (uploaded.status === 'PARTIAL_FAILED_PORTAL') {
            this.audit(
              'reconcile',
              'warn',
              formatAnonymousStageLog(
                measureStageMetric('reconcile_total', reconcileStart, 'fail', 'PARTIAL_FAILED_PORTAL')
              ),
              transfer.id
            );
            return uploaded;
          }
          const finalized = await this.finalizeAfterPortalUpload(uploaded, { runWhatsApp: false });
          this.audit(
            'reconcile',
            'info',
            formatAnonymousStageLog(measureStageMetric('reconcile_total', reconcileStart, 'ok', finalized.status)),
            transfer.id
          );
          return finalized;
        }

        // Confirmed in bank, but no PDF captured yet -> clean separation for 1-click PDF retry
        const pendingCode = result.diagnosticCode === 'MODAL_PDF_DOWNLOAD_FAILED'
          ? 'MODAL_PDF_DOWNLOAD_FAILED'
          : 'PDF_PENDING_AFTER_RECONCILE';
        this.audit(
          'reconcile',
          'warn',
          formatAnonymousStageLog(measureStageMetric('reconcile_total', reconcileStart, 'ok', pendingCode)),
          transfer.id
        );
        return this.deps.ledger.transitionTransfer(current.id, {
          status: 'PARTIAL_FAILED_PDF',
          lastErrorCode: pendingCode,
          lastErrorMessageRo:
            result.pdfErrorMessageRo ??
            'Plata este confirmată în BCR George, dar salvarea dovezii PDF nu a reușit. Apasă «Reia» pentru a descărca doar dovada, fără a plăti din nou.'
        });
      }
      if (result.outcome === 'confirmed_not_executed') {
        this.audit(
          'reconcile',
          'info',
          formatAnonymousStageLog(
            measureStageMetric('reconcile_total', reconcileStart, 'ok', result.diagnosticCode ?? 'FAILED_ORDER_LISTED')
          ),
          transfer.id
        );
        return this.deps.ledger.transitionTransfer(transfer.id, {
          status: 'EXPIRED_NOT_EXECUTED',
          lastErrorCode: result.diagnosticCode ?? null,
          lastErrorMessageRo: result.messageRo
        });
      }
      this.audit(
        'reconcile',
        'warn',
        formatAnonymousStageLog(
          measureStageMetric('reconcile_total', reconcileStart, 'fail', result.diagnosticCode ?? 'RECONCILE_STILL_UNKNOWN')
        ),
        transfer.id
      );
      return this.deps.ledger.transitionTransfer(transfer.id, {
        status: 'UNKNOWN_PENDING_RECONCILE',
        lastErrorCode: result.diagnosticCode ?? transfer.lastErrorCode ?? 'RECONCILE_STILL_UNKNOWN',
        lastErrorMessageRo: result.messageRo
      });
    } finally {
      this.releaseMutex();
    }
  }

  async manualResolveReconcile(input: {
    transferId: string;
    outcome: 'not_executed' | 'executed_with_pdf';
    pdfFilePath?: string;
    userAttested: true;
  }): Promise<PaymentTransfer> {
    this.acquireMutex();
    try {
      const transfer = this.deps.ledger.getTransfer(input.transferId);
      if (!transfer) throw new Error('Transferul nu a fost găsit.');
      if (transfer.status !== 'UNKNOWN_PENDING_RECONCILE') {
        throw new Error('Reconcilierea manuală este permisă doar pentru transferurile în așteptare.');
      }

      // Enforce push TTL countdown before unlocking manual "not executed" override
      if (transfer.pushExpiresAt && Date.now() < Date.parse(transfer.pushExpiresAt)) {
        const secsLeft = Math.ceil((Date.parse(transfer.pushExpiresAt) - Date.now()) / 1000);
        throw new Error(
          `Așteptați expirarea ferestrei de aprobare George ID (${secsLeft} secunde rămase) înainte de rezolvarea manuală.`
        );
      }

      if (input.outcome === 'not_executed') {
        return this.deps.ledger.transitionTransfer(transfer.id, {
          status: 'EXPIRED_NOT_EXECUTED',
          lastErrorCode: null,
          lastErrorMessageRo: 'Confirmat manual în George Mobile: tranzacția nu s-a executat.'
        });
      }

      if (!input.pdfFilePath || !existsSync(input.pdfFilePath)) {
        throw new Error('Selectați o dovadă PDF validă descărcată din George pentru a marca tranzacția ca executată.');
      }

      const fileStats = statSync(input.pdfFilePath);
      if (fileStats.size <= 0 || fileStats.size > 4_194_304) {
        throw new Error('Fișierul dovezii este gol sau depășește limita maximă de 4 MB.');
      }

      let sourceToArchive = input.pdfFilePath;
      let verificationMethod: ProofVerificationMethod = 'manual_visual_confirmed';
      const inv = this.deps.ledger.getInvoiceByRecordId(
        `${transfer.portalAccountId}:${transfer.consumptionId}:${transfer.invoiceId}`
      );

      if (inv && typeof this.deps.manualAttachAdapter?.inspectPdfOrImage === 'function') {
        const inspection = await this.deps.manualAttachAdapter.inspectPdfOrImage(
          inv,
          input.pdfFilePath,
          { expectedAmountBani: transfer.amountBani }
        );
        if (inspection.contradictions.length > 0) {
          throw new Error(
            `Dovada selectată nu poate fi acceptată: ${inspection.contradictions[0]}`
          );
        }
        sourceToArchive = inspection.downscaledPath ?? input.pdfFilePath;
        verificationMethod = inspection.requiresVisualConfirmation
          ? 'manual_visual_confirmed'
          : 'pdf_text_verified';
      } else {
        const rawBytes = readFileSync(input.pdfFilePath);
        const headerOk = rawBytes.length >= 10 && rawBytes.subarray(0, 5).toString('ascii') === '%PDF-';
        const tailStart = Math.max(0, rawBytes.length - 1024);
        const eofOk = rawBytes.subarray(tailStart).toString('ascii').includes('%%EOF');
        if (!headerOk || !eofOk) {
          throw new Error('Fișierul selectat nu este un document PDF valid sau este incomplet.');
        }
      }

      const archived = this.deps.archiveFs.archiveProofPdf({
        sourceFilePath: sourceToArchive,
        issueDate: transfer.issueDate,
        locationName: transfer.locationName,
        providerName: transfer.providerName,
        invoiceNumber: transfer.invoiceNumber,
        bankOrderId: transfer.bankOrderId
      });

      const verified = this.deps.ledger.transitionTransfer(transfer.id, {
        status: 'PDF_VERIFIED',
        proofSource: 'manual_attach',
        proofVerificationMethod: verificationMethod,
        archivedPdfPath: archived.archivedPath,
        pdfSha256: archived.sha256,
        pdfSizeBytes: archived.sizeBytes,
        lastErrorCode: null,
        lastErrorMessageRo: null
      });

      // Continue straight into portal upload so reconciled transfers never sit stranded invisibly in PDF_VERIFIED
      const uploaded = await this.performPortalUploadForTransfer(verified);
      if (uploaded.status === 'PARTIAL_FAILED_PORTAL') {
        return uploaded;
      }
      return this.finalizeAfterPortalUpload(uploaded, { runWhatsApp: false });
    } finally {
      this.releaseMutex();
    }
  }

  /**
   * D05 safe recovery when an archived proof PDF was deleted or tampered after bank confirmation.
   * NEVER opens BCR George or re-initiates a payment!
   */
  async recoverMissingArchivedPdf(input: {
    transferId: string;
    filePath: string;
    visualConfirmed: boolean;
  }): Promise<PaymentTransfer> {
    this.acquireMutex();
    try {
      const transfer = this.deps.ledger.getTransfer(input.transferId);
      if (!transfer) throw new Error('Transferul nu a fost găsit.');
      if (
        transfer.status !== 'PARTIAL_FAILED_PDF' &&
        transfer.status !== 'PDF_VERIFIED' &&
        transfer.status !== 'PARTIAL_FAILED_PORTAL' &&
        transfer.status !== 'PORTAL_UPLOADED' &&
        transfer.status !== 'PARTIAL_FAILED_WHATSAPP'
      ) {
        throw new Error(
          'Recuperarea dovezii PDF este permisă doar pentru plățile confirmate deja în bancă.'
        );
      }
      if (!input.filePath || !existsSync(input.filePath)) {
        throw new Error('Selectați un fișier PDF valid existent pe disc.');
      }
      const fileStats = statSync(input.filePath);
      if (fileStats.size <= 0 || fileStats.size > 4_194_304) {
        throw new Error('Fișierul dovezii este gol sau depășește limita maximă de 4 MB.');
      }

      let sourceToArchive = input.filePath;
      let verificationMethod: ProofVerificationMethod = 'manual_visual_confirmed';
      const inv = this.deps.ledger.getInvoiceByRecordId(
        `${transfer.portalAccountId}:${transfer.consumptionId}:${transfer.invoiceId}`
      );
      if (inv && typeof this.deps.manualAttachAdapter?.inspectPdfOrImage === 'function') {
        const inspection = await this.deps.manualAttachAdapter.inspectPdfOrImage(
          inv,
          input.filePath,
          { expectedAmountBani: transfer.amountBani }
        );
        if (inspection.contradictions.length > 0) {
          throw new Error(`Dovada selectată nu poate fi acceptată: ${inspection.contradictions[0]}`);
        }
        if (inspection.requiresVisualConfirmation && !input.visualConfirmed) {
          throw new Error('Confirmați vizual dovada înainte de continuare.');
        }
        sourceToArchive = inspection.downscaledPath ?? input.filePath;
        verificationMethod = inspection.requiresVisualConfirmation
          ? 'manual_visual_confirmed'
          : 'pdf_text_verified';
      } else {
        if (!input.visualConfirmed) {
          throw new Error(
            'Nu există detalii complete de factură locală pentru validare automată. Confirmați vizual dovada înainte de continuare.'
          );
        }
        const rawBytes = readFileSync(input.filePath);
        const headerOk = rawBytes.length >= 10 && rawBytes.subarray(0, 5).toString('ascii') === '%PDF-';
        const tailStart = Math.max(0, rawBytes.length - 1024);
        const eofOk = rawBytes.subarray(tailStart).toString('ascii').includes('%%EOF');
        if (!headerOk || !eofOk) {
          throw new Error('Fișierul selectat nu este un document PDF valid sau este incomplet.');
        }
      }

      const archived = this.deps.archiveFs.archiveProofPdf({
        sourceFilePath: sourceToArchive,
        issueDate: transfer.issueDate,
        locationName: transfer.locationName,
        providerName: transfer.providerName,
        invoiceNumber: transfer.invoiceNumber,
        bankOrderId: transfer.bankOrderId
      });

      const targetStatus =
        transfer.status === 'PARTIAL_FAILED_PDF' ? 'PDF_VERIFIED' : transfer.status;
      const updated = this.deps.ledger.transitionTransfer(transfer.id, {
        status: targetStatus,
        proofSource: 'manual_attach',
        proofVerificationMethod: verificationMethod,
        archivedPdfPath: archived.archivedPath,
        pdfSha256: archived.sha256,
        pdfSizeBytes: archived.sizeBytes,
        lastErrorCode: null,
        lastErrorMessageRo: null
      });
      this.audit('pdf-recover', 'info', 'Dovadă PDF lipsă/coruptă recuperată fără replată bancară.', transfer.id);

      if (updated.status === 'PARTIAL_FAILED_PORTAL' || updated.status === 'PDF_VERIFIED') {
        // Never bypass full strict verification (`verifyCapturedPdf`) with preVerifiedSha256
        // because ManualAttachAdapter inspects fewer fields than the full transfer expectation.
        const uploaded = await this.performPortalUploadForTransfer(updated);
        if (uploaded.status === 'PARTIAL_FAILED_PORTAL') {
          return uploaded;
        }
        return this.finalizeAfterPortalUpload(uploaded, { runWhatsApp: false });
      }
      return updated;
    } finally {
      this.releaseMutex();
    }
  }

  // -------------------------------------------------------------------------
  // Manual-Attach Fallback ("Am plătit deja") & Portal-Already-Paid Skip
  // -------------------------------------------------------------------------

  async commitManualAttach(input: {
    invoiceRecordId: string;
    filePath: string;
    visualConfirmed: boolean;
    contradictionOverrideConfirmed: boolean;
    skipPortalUploadIfAlreadyDone?: boolean;
    skipWhatsApp?: boolean;
  }): Promise<ManualAttachCommitResult> {
    this.acquireMutex();
    try {
      const inv = this.deps.ledger.getInvoiceByRecordId(input.invoiceRecordId);
      if (!inv) throw new Error('Factura nu a fost găsită.');

      const existingActive = this.deps.ledger.getActiveTransferForInvoice(
        inv.portalAccountId,
        inv.consumptionId,
        inv.invoiceId
      );
      if (existingActive) {
        throw new Error(
          `Există deja o înregistrare activă (${existingActive.status}) pentru această factură.`
        );
      }

      const invNetToPay = getInvoiceNetToPayBani(inv);
      const effectiveAmountBani =
        getInvoiceAdvanceCoveredBani(inv) > 0n && invNetToPay > 0n
          ? baniToString(invNetToPay)
          : inv.remainingBani;

      const inspection = await this.deps.manualAttachAdapter.inspectPdfOrImage(inv, input.filePath, {
        expectedAmountBani: effectiveAmountBani
      });
      if (inspection.requiresVisualConfirmation && !input.visualConfirmed) {
        throw new Error('Confirmați vizual dovada înainte de continuare.');
      }
      if (inspection.contradictions.length > 0 && !input.contradictionOverrideConfirmed) {
        throw new Error(
          `Dovada selectată are neconcordanțe: ${inspection.contradictions[0]}`
        );
      }

      const prepared = this.deps.manualAttachAdapter.copyAndPrepareProof(
        inv,
        inspection.downscaledPath ?? input.filePath
      );

      const settings = this.deps.ledger.getSettings();
      const loc = this.deps.ledger.getLocation(inv.portalAccountId, inv.consumptionId);
      const portalAccount = this.deps.ledger.getPortalAccount(inv.portalAccountId);
      const ref = buildPaymentReference(inv.providerName, inv.referintaConferinta, inv.invoiceNumber);

      let transfer = this.deps.ledger.createTransfer({
        id: `tr_manual_${randomUUID()}`,
        batchId: null,
        portalAccountId: inv.portalAccountId,
        consumptionId: inv.consumptionId,
        invoiceId: inv.invoiceId,
        invoiceNumber: inv.invoiceNumber,
        locationName: inv.locationName,
        providerName: inv.providerName,
        issueDate: inv.issueDate,
        amountBani: effectiveAmountBani,
        sourceIban: settings.defaultSourceIban || '',
        destinationIban: inv.destinationIban,
        beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
        paymentReference: ref.reference,
        referenceCompacted: ref.compacted,
        status: 'DISCOVERED',
        proofSource: 'manual_attach',
        skipWhatsApp: Boolean(input.skipWhatsApp)
      });

      transfer = this.deps.ledger.transitionTransfer(transfer.id, {
        status: 'PDF_VERIFIED',
        proofSource: 'manual_attach',
        proofVerificationMethod:
          inspection.requiresVisualConfirmation || inspection.contradictions.length > 0
            ? 'manual_visual_confirmed'
            : 'pdf_text_verified',
        archivedPdfPath: prepared.archivedPath,
        pdfSha256: prepared.sha256,
        pdfSizeBytes: prepared.sizeBytes
      });

      let portalUploaded = false;
      if (input.skipPortalUploadIfAlreadyDone && inv.isPaid && inv.documentsBlobId) {
        const verifiedAt = this.now().toISOString();
        transfer = this.deps.ledger.transitionTransfer(transfer.id, {
          status: 'PORTAL_UPLOADED',
          portalBlobId: inv.documentsBlobId,
          portalVerifiedAt: verifiedAt
        });
        this.deps.ledger.markInvoicePaidFromPortalProof?.({
          portalAccountId: inv.portalAccountId,
          consumptionId: inv.consumptionId,
          invoiceId: inv.invoiceId,
          documentsBlobId: inv.documentsBlobId,
          verifiedAt
        });
        this.deps.ledger.pruneSupersededFailedAttempts?.({
          portalAccountId: inv.portalAccountId,
          consumptionId: inv.consumptionId,
          invoiceId: inv.invoiceId
        });
        portalUploaded = true;
      } else {
        transfer = await this.performPortalUploadForTransfer(transfer, undefined, {
          preVerifiedSha256: prepared.sha256
        });
        portalUploaded = transfer.status === 'PORTAL_UPLOADED';
      }

      // Enforce PERSONAL_NO_CASHIER wall strictly in Manual-Attach as well!
      const isPersonal = loc?.rule === 'PERSONAL_NO_CASHIER' || portalAccount?.kind === 'personal';
      if (isPersonal && portalUploaded) {
        transfer = await this.finalizeAfterPortalUpload(transfer, { runWhatsApp: false });
        return {
          transfer,
          portalUploaded: true,
          whatsappReady: false,
          whatsappMode: 'skipped_personal',
          waMeUrl: null,
          whatsappMessageText: null
        };
      }

      if (input.skipWhatsApp && portalUploaded) {
        transfer = await this.finalizeAfterPortalUpload(transfer, { runWhatsApp: false });
        if (transfer.status !== 'COMPLETED') {
          transfer = this.deps.ledger.transitionTransfer(transfer.id, {
            status: 'COMPLETED',
            whatsappMode: 'skipped_user',
            skipWhatsApp: true,
            lastErrorCode: null,
            lastErrorMessageRo: null,
            lastErrorTechnical: null
          });
          this.deps.ledger.pruneSupersededFailedAttempts?.({
            portalAccountId: transfer.portalAccountId,
            consumptionId: transfer.consumptionId,
            invoiceId: transfer.invoiceId
          });
        }
        return {
          transfer,
          portalUploaded: true,
          whatsappReady: false,
          whatsappMode: 'skipped_user',
          waMeUrl: null,
          whatsappMessageText: null
        };
      }

      const canWa =
        portalUploaded && Boolean(loc?.cashierPhoneE164 && isValidRoPhone(loc.cashierPhoneE164));
      const waMessage = canWa
        ? buildLocationMessageText(settings, loc, {
            furnizor: inv.providerName,
            nrFactura: inv.invoiceNumber,
            suma: formatRon(effectiveAmountBani),
            dataPlata: this.resolveTransferPaymentDate(transfer),
            referinta: ref.reference
          })
        : null;
      const waMeUrl =
        canWa && loc && waMessage
          ? this.deps.whatsappMessenger.buildWaMeUrl(loc.cashierPhoneE164, waMessage)
          : null;

      return {
        transfer,
        portalUploaded,
        whatsappReady: canWa,
        whatsappMode: (settings.whatsappMode === 'web_cdp_auto'
          ? 'auto_cdp'
          : 'wa_me_manual') as DeliveryMode,
        waMeUrl,
        whatsappMessageText: waMessage
      };
    } finally {
      this.releaseMutex();
    }
  }

  /**
   * Optional 1-click portal upload for an invoice covered 100% by an active advance.
   * Uses the Conference accounting table / advance proof document (PDF or image <= 4 MB),
   * bypasses BCR George and bank-OP PdfVerifier checks, and NEVER creates a fake
   * `payment_transfers` row.
   */
  async uploadAdvanceProofToPortal(input: {
    invoiceRecordId: string;
    filePath?: string;
    reconciliationId?: string;
  }): Promise<UploadAdvancePortalProofResult> {
    this.acquireMutex();
    try {
      const inv = this.deps.ledger.getInvoiceByRecordId(input.invoiceRecordId);
      if (!inv) {
        throw new Error('Factura selectată nu a fost găsită.');
      }
      if (inv.isHidden) {
        throw new Error('Factura este ascunsă. Afișeaz-o înainte de încărcarea pe portal.');
      }
      if (inv.isPaid) {
        throw new Error('Factura apare deja achitată pe portal.');
      }
      const activeTransfer = this.deps.ledger.getActiveTransferForInvoice(
        inv.portalAccountId,
        inv.consumptionId,
        inv.invoiceId
      );
      if (activeTransfer) {
        throw new Error(
          `Există deja un transfer bancar activ (${activeTransfer.status}) pe această factură.`
        );
      }
      if (!isInvoiceFullyCoveredByAdvance(inv)) {
        throw new Error(
          'Încărcarea dovezii de avans este disponibilă doar pentru facturile acoperite 100% din avans.'
        );
      }

      const portalAccount = this.deps.ledger.getPortalAccount(inv.portalAccountId);
      const password = this.deps.vault.getPortalPassword(inv.portalAccountId);
      if (!portalAccount || !password) {
        throw new Error('Parola portalului lipsește. Configurați-o în Setări.');
      }

      let sourcePath: string | null = input.filePath?.trim() || null;
      let resolvedRelPath: string | null = null;
      if (!sourcePath && input.reconciliationId) {
        const recon = this.deps.ledger.getAdvanceReconciliation?.(input.reconciliationId) ?? null;
        if (!recon || !recon.documentRelPath) {
          throw new Error('Documentul atașat reperului contabil nu a fost găsit.');
        }
        resolvedRelPath = recon.documentRelPath;
        sourcePath =
          this.deps.archiveFs.resolvePortableRelativePath?.(recon.documentRelPath) ?? null;
      }

      if (!sourcePath || !existsSync(sourcePath)) {
        throw new Error(
          'Selectează un fișier PDF sau o imagine cu dovada avansului (tabelul contabilității).'
        );
      }

      const ext = extname(sourcePath).toLowerCase();
      if (ext === '.xlsx' || ext === '.xls' || ext === '.csv') {
        throw new Error(
          'Fișierele Excel/CSV (.xlsx, .xls, .csv) pot fi respinse de portalul e-utilitati. Salvează tabelul ca PDF și selectează-l aici.'
        );
      }
      const allowedPortalExts = new Set(['.pdf', '.jpg', '.jpeg', '.png']);
      if (!allowedPortalExts.has(ext)) {
        throw new Error(
          'Format de fișier nesuportat pentru portal. Folosește PDF, JPG sau PNG (maxim 4 MB).'
        );
      }

      const stats = statSync(sourcePath);
      if (stats.size <= 0 || stats.size > 4_194_304) {
        throw new Error('Fișierul dovezii este gol sau depășește limita de 4 MB a portalului.');
      }

      let proofFilePath = sourcePath;
      const archiveRoot = this.deps.archiveFs.getArchiveRoot?.() ?? '';
      const normalizedRoot = archiveRoot
        ? resolve(archiveRoot).endsWith(sep)
          ? resolve(archiveRoot)
          : resolve(archiveRoot) + sep
        : '';
      const isInsideArchive = Boolean(normalizedRoot && resolve(sourcePath).startsWith(normalizedRoot));
      if (!isInsideArchive && typeof this.deps.archiveFs.archiveAdvanceDocument === 'function') {
        const archived = this.deps.archiveFs.archiveAdvanceDocument({
          sourceFilePath: sourcePath,
          effectiveDate: inv.issueDate,
          locationName: inv.locationName,
          providerName: inv.providerName
        });
        proofFilePath = archived.archivedPath;
        resolvedRelPath = archived.portableRelPath;
      } else if (!resolvedRelPath && typeof this.deps.archiveFs.toPortableRelativePath === 'function') {
        resolvedRelPath = this.deps.archiveFs.toPortableRelativePath(sourcePath);
      }

      this.audit(
        'advance-portal-upload',
        'info',
        `Încărcare dovadă avans pe portal pentru factura ${inv.invoiceNumber}.`,
        inv.id
      );

      // Persist pending_uncertain BEFORE making the external portal upload call so crashes/timeouts
      // lock simple local Undo until verified or explicitly reconciled.
      this.deps.ledger.markAdvanceAllocationsPortalUploadPending?.({
        targetInvoiceRecordId: inv.id,
        startedAt: this.now().toISOString(),
        portalProofRelPath: resolvedRelPath
      });

      const uploadRes = await this.deps.portalAdapter.uploadPaymentProof({
        portalAccount,
        password,
        consumptionId: inv.consumptionId,
        invoiceId: inv.invoiceId,
        invoiceNumber: inv.invoiceNumber,
        issueDate: inv.issueDate,
        proofFilePath,
        siblingConsumptionIds: inv.sharedSiblingLocations
      });

      if (!uploadRes.verified) {
        throw new Error(
          'Portalul nu a confirmat încărcarea dovezii de avans. Verifică factura direct pe muntenia.e-utilitati.ro.'
        );
      }

      this.deps.ledger.markAdvanceAllocationsPortalUploaded?.({
        targetInvoiceRecordId: inv.id,
        portalBlobId: uploadRes.portalBlobId,
        verifiedAt: uploadRes.verifiedAt,
        portalProofRelPath: resolvedRelPath
      });
      this.deps.ledger.markInvoicePaidFromPortalProof?.({
        portalAccountId: inv.portalAccountId,
        consumptionId: inv.consumptionId,
        invoiceId: inv.invoiceId,
        documentsBlobId: uploadRes.portalBlobId,
        verifiedAt: uploadRes.verifiedAt
      });
      for (const siblingConsumptionId of uploadRes.siblingUpdatedIds ?? []) {
        if (siblingConsumptionId === inv.consumptionId) continue;
        this.deps.ledger.markInvoicePaidFromPortalProof?.({
          portalAccountId: inv.portalAccountId,
          consumptionId: siblingConsumptionId,
          invoiceId: inv.invoiceId,
          documentsBlobId: uploadRes.portalBlobId,
          verifiedAt: uploadRes.verifiedAt,
          onlyIfUnpaid: true
        });
      }

      return {
        invoiceRecordId: inv.id,
        portalBlobId: uploadRes.portalBlobId,
        verifiedAt: uploadRes.verifiedAt,
        portalProofRelPath: resolvedRelPath,
        siblingUpdatedIds: uploadRes.siblingUpdatedIds ?? []
      };
    } finally {
      this.releaseMutex();
    }
  }

  /**
   * Read-only portal verification for an interrupted (`pending_uncertain`) advance proof upload.
   * NEVER creates a bank transfer or re-uploads a document automatically.
   */
  async verifyAdvancePortalProof(invoiceRecordId: string): Promise<VerifyAdvancePortalProofResult> {
    this.acquireMutex();
    try {
      const inv = this.deps.ledger.getInvoiceByRecordId(invoiceRecordId);
      if (!inv) {
        throw new Error('Factura nu a fost găsită.');
      }
      const portalAccount = this.deps.ledger.getPortalAccount(inv.portalAccountId);
      const password = this.deps.vault.getPortalPassword(inv.portalAccountId);
      if (!portalAccount || !password) {
        throw new Error('Parola portalului lipsește. Configurați-o în Setări.');
      }

      const check = await this.deps.portalAdapter.verifyInvoicePaidWithProof(
        portalAccount,
        password,
        inv.consumptionId,
        inv.invoiceId,
        inv.issueDate
      );
      const verifiedAt = this.now().toISOString();
      const blobId = check.documentsBlobId?.trim() || null;

      // The portal also returns false/null when the requested invoice row is absent.
      // Only a positive row match can authorize clearing the pending allocation.
      if (check.found !== true || (!check.isPaid && blobId)) {
        const messageRo = check.found !== true
          ? `Nu am găsit factura ${inv.invoiceNumber} în răspunsul portalului. Actualizează facturile și verifică din nou. Alocarea rămâne blocată.`
          : `Factura ${inv.invoiceNumber} are o dovadă atașată, dar portalul nu confirmă plata. Verifică factura pe portal. Alocarea rămâne blocată.`;
        this.audit('advance-portal-verify', 'warn', messageRo, inv.id);
        return {
          invoiceRecordId: inv.id,
          outcome: 'inconclusive',
          portalBlobId: check.found === true ? blobId : null,
          verifiedAt,
          messageRo
        };
      }

      if (check.isPaid && blobId) {
        this.deps.ledger.markAdvanceAllocationsPortalUploaded?.({
          targetInvoiceRecordId: inv.id,
          portalBlobId: blobId,
          verifiedAt,
          portalProofRelPath: null
        });
        this.deps.ledger.markInvoicePaidFromPortalProof?.({
          portalAccountId: inv.portalAccountId,
          consumptionId: inv.consumptionId,
          invoiceId: inv.invoiceId,
          documentsBlobId: blobId,
          verifiedAt
        });
        this.audit(
          'advance-portal-verify',
          'info',
          `Dovada avansului pentru factura ${inv.invoiceNumber} a fost confirmată pe portal (blob=${blobId}).`,
          inv.id
        );
        return {
          invoiceRecordId: inv.id,
          outcome: 'confirmed',
          portalBlobId: blobId,
          verifiedAt,
          messageRo: `Confirmat pe portal: factura ${inv.invoiceNumber} este achitată și are dovada atașată. Avertizarea a fost închisă.`
        };
      }

      if (!check.isPaid && !blobId) {
        const reasonRo = `Verificat pe portal (${verifiedAt}): dovada pentru factura ${inv.invoiceNumber} nu apare încărcată. Starea neconfirmată a fost curățată pentru reîncercare.`;
        this.deps.ledger.clearAdvanceAllocationsPortalUploadPending?.({
          targetInvoiceRecordId: inv.id,
          checkedAt: verifiedAt,
          reasonRo
        });
        this.audit('advance-portal-verify', 'info', reasonRo, inv.id);
        return {
          invoiceRecordId: inv.id,
          outcome: 'not_found_on_portal',
          portalBlobId: null,
          verifiedAt,
          messageRo: `Dovada nu apare pe portal pentru factura ${inv.invoiceNumber}. Poți încărca dovada acum, fără o plată nouă.`
        };
      }

      this.audit(
        'advance-portal-verify',
        'warn',
        `Factura ${inv.invoiceNumber} apare achitată pe portal, dar fără dovadă atașată. Starea rămâne pentru verificare.`,
        inv.id
      );
      return {
        invoiceRecordId: inv.id,
        outcome: 'paid_without_proof',
        portalBlobId: null,
        verifiedAt,
        messageRo: `Factura ${inv.invoiceNumber} apare achitată pe portal, dar fără dovadă atașată. Verifică documentul direct pe muntenia.e-utilitati.ro.`
      };
    } finally {
      this.releaseMutex();
    }
  }

  async portalAlreadyPaidCashierOnly(invoiceRecordId: string): Promise<ManualAttachCommitResult> {
    this.acquireMutex();
    try {
      const inv = this.deps.ledger.getInvoiceByRecordId(invoiceRecordId);
      if (!inv) throw new Error('Factura nu a fost găsită.');

      const loc = this.deps.ledger.getLocation(inv.portalAccountId, inv.consumptionId);
      const portalAccount = this.deps.ledger.getPortalAccount(inv.portalAccountId);
      const password = this.deps.vault.getPortalPassword(inv.portalAccountId);
      if (!portalAccount || !password) {
        throw new Error('Parola portalului lipsește. Configurați-o în Setări.');
      }

      // Live portal truth check before skipping to cashier notification!
      const check = await this.deps.portalAdapter.verifyInvoicePaidWithProof(
        portalAccount,
        password,
        inv.consumptionId,
        inv.invoiceId,
        inv.issueDate
      );
      if (!check.isPaid || !check.documentsBlobId) {
        throw new Error(
          'Portalul nu confirmă încă atât statusul „Achitată”, cât și dovada atașată pentru această factură.'
        );
      }

      const verifiedAt = this.now().toISOString();
      this.deps.ledger.markInvoicePaidFromPortalProof?.({
        portalAccountId: inv.portalAccountId,
        consumptionId: inv.consumptionId,
        invoiceId: inv.invoiceId,
        documentsBlobId: check.documentsBlobId,
        verifiedAt
      });

      const sumaBani = stringToBani(inv.sumaBani);
      const advanceCoveredBani = getInvoiceAdvanceCoveredBani(inv);
      if (advanceCoveredBani > 0n && advanceCoveredBani >= sumaBani) {
        throw new Error(
          'Factura este acoperită integral din avans (0,00 RON de plată / de decontat). Nu este necesară înregistrarea unui transfer pentru casier.'
        );
      }
      const effectiveAmountBani =
        advanceCoveredBani > 0n && sumaBani > advanceCoveredBani
          ? baniToString(sumaBani - advanceCoveredBani)
          : inv.sumaBani;

      const settings = this.deps.ledger.getSettings();
      const ref = buildPaymentReference(inv.providerName, inv.referintaConferinta, inv.invoiceNumber);

      let transfer = this.deps.ledger.getActiveTransferForInvoice(
        inv.portalAccountId,
        inv.consumptionId,
        inv.invoiceId
      );
      if (!transfer) {
        transfer = this.deps.ledger.createTransfer({
          id: `tr_existing_${randomUUID()}`,
          batchId: null,
          portalAccountId: inv.portalAccountId,
          consumptionId: inv.consumptionId,
          invoiceId: inv.invoiceId,
          invoiceNumber: inv.invoiceNumber,
          locationName: inv.locationName,
          providerName: inv.providerName,
          issueDate: inv.issueDate,
          amountBani: effectiveAmountBani,
          sourceIban: settings.defaultSourceIban || '',
          destinationIban: inv.destinationIban,
          beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
          paymentReference: ref.reference,
          referenceCompacted: ref.compacted,
          status: 'DISCOVERED',
          proofSource: 'portal_existing',
          portalBlobId: check.documentsBlobId,
          portalVerifiedAt: this.now().toISOString()
        });
        transfer = this.deps.ledger.transitionTransfer(transfer.id, {
          status: 'PORTAL_UPLOADED',
          proofVerificationMethod: 'portal_existing_verified',
          portalBlobId: check.documentsBlobId,
          portalVerifiedAt: verifiedAt
        });
        this.deps.ledger.pruneSupersededFailedAttempts?.({
          portalAccountId: transfer.portalAccountId,
          consumptionId: transfer.consumptionId,
          invoiceId: transfer.invoiceId
        });
      }

      // Enforce PERSONAL_NO_CASHIER wall strictly!
      const isPersonal = loc?.rule === 'PERSONAL_NO_CASHIER' || portalAccount.kind === 'personal';
      if (isPersonal) {
        transfer = this.deps.ledger.transitionTransfer(transfer.id, {
          status: 'COMPLETED',
          whatsappMode: 'skipped_personal'
        });
        this.deps.ledger.pruneSupersededFailedAttempts?.({
          portalAccountId: transfer.portalAccountId,
          consumptionId: transfer.consumptionId,
          invoiceId: transfer.invoiceId
        });
        return {
          transfer,
          portalUploaded: true,
          whatsappReady: false,
          whatsappMode: 'skipped_personal',
          waMeUrl: null,
          whatsappMessageText: null
        };
      }

      const canWa = Boolean(loc?.cashierPhoneE164 && isValidRoPhone(loc.cashierPhoneE164));
      const waMessage = canWa
        ? buildLocationMessageText(settings, loc, {
            furnizor: inv.providerName,
            nrFactura: inv.invoiceNumber,
            suma: formatRon(transfer.amountBani),
            dataPlata: this.resolveTransferPaymentDate(transfer),
            referinta: ref.reference
          })
        : null;
      const waMeUrl =
        canWa && loc && waMessage
          ? this.deps.whatsappMessenger.buildWaMeUrl(loc.cashierPhoneE164, waMessage)
          : null;

      return {
        transfer,
        portalUploaded: true,
        whatsappReady: canWa,
        whatsappMode: (settings.whatsappMode === 'web_cdp_auto'
          ? 'auto_cdp'
          : 'wa_me_manual') as DeliveryMode,
        waMeUrl,
        whatsappMessageText: waMessage
      };
    } finally {
      this.releaseMutex();
    }
  }

  async sendWhatsAppForTransfer(input: {
    transferId: string;
    mode?: WhatsAppMode;
    forceResendAfterDedupWarning?: boolean;
    explicitManualSend?: boolean;
    templateMode?: WhatsAppMessageKind;
  }): Promise<PaymentTransfer> {
    this.acquireMutex();
    try {
      const transfer = this.deps.ledger.getTransfer(input.transferId);
      if (!transfer) throw new Error('Transferul nu a fost găsit.');

      // Explicit manual send validation (History / manual re-open):
      // Enforce personal wall, valid RO phone, PDF integrity, and force safe `wa_me_manual` ONLY.
      if (input.explicitManualSend === true) {
        const loc = this.deps.ledger.getLocation(transfer.portalAccountId, transfer.consumptionId);
        const portalAccount = this.deps.ledger.getPortalAccount(transfer.portalAccountId);
        if (loc?.rule === 'PERSONAL_NO_CASHIER' || portalAccount?.kind === 'personal') {
          throw new Error('Nu se poate trimite mesaj casierului pentru o locație personală.');
        }
        if (!loc?.cashierPhoneE164 || !isValidRoPhone(loc.cashierPhoneE164)) {
          throw new Error('Numărul de telefon al casierului lipsește sau este invalid.');
        }
        const isPortalExisting = transfer.proofSource === 'portal_existing';
        if (!isPortalExisting) {
          const integrity = this.verifyArchivedPdfIntegrity(transfer);
          if (!integrity.ok) {
            throw new Error(
              integrity.reasonRo
                ? `${integrity.reasonRo} Recuperați sau atașați dovada PDF înainte de a deschide WhatsApp.`
                : 'Lipsește fișierul PDF arhivat. Recuperați sau atașați dovada PDF înainte de a deschide WhatsApp.'
            );
          }
        }

        const resolvedTemplateMode: WhatsAppMessageKind =
          input.templateMode ??
          transfer.whatsappTemplateMode ??
          (loc.sendReimbursementTemplate ? 'reimbursement' : 'proof');

        // Already-COMPLETED transfers: NEVER mutate financial status or FSM state!
        if (transfer.status === 'COMPLETED') {
          const settings = this.deps.ledger.getSettings();
          const messageText = buildLocationMessageText(settings, loc, {
            furnizor: transfer.providerName,
            nrFactura: transfer.invoiceNumber,
            suma: formatRon(transfer.amountBani),
            dataPlata: this.resolveTransferPaymentDate(transfer),
            referinta: transfer.paymentReference,
            nrOrdin: transfer.bankOrderId ?? undefined,
            templateMode: resolvedTemplateMode
          });
          try {
            await this.deps.whatsappMessenger.sendProof({
              mode: 'wa_me_manual',
              cashierPhoneE164: loc.cashierPhoneE164,
              messageText,
              archivedPdfPath: transfer.archivedPdfPath ?? '',
              invoiceNumber: transfer.invoiceNumber,
              bankOrderId: transfer.bankOrderId
            });
          } catch (err) {
            const rawErr = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
            const redacted = this.deps.redactor.redactString(rawErr);
            this.audit(
              'whatsapp',
              'error',
              `Deschiderea manuală WhatsApp din Istoric a eșuat: ${redacted}`,
              transfer.id
            );
            throw new Error('Factura e plătită. Dovada e pe portal. WhatsApp nu s-a deschis.');
          }
          return transfer;
        }

        return await this.performWhatsAppStepForTransfer(transfer, {
          modeOverride: 'wa_me_manual',
          templateMode: resolvedTemplateMode,
          forceResendAfterDedupWarning: input.forceResendAfterDedupWarning
        });
      }

      return await this.performWhatsAppStepForTransfer(transfer, {
        modeOverride: input.mode,
        templateMode: input.templateMode,
        forceResendAfterDedupWarning: input.forceResendAfterDedupWarning
      });
    } finally {
      this.releaseMutex();
    }
  }

  markCashierNotified(
    transferId: string,
    options?: boolean | { skippedNoPhone?: boolean; skippedByUser?: boolean }
  ): PaymentTransfer {
    this.acquireMutex();
    try {
      const transfer = this.deps.ledger.getTransfer(transferId);
      if (!transfer) throw new Error('Transferul nu a fost găsit.');

      const opts =
        typeof options === 'boolean'
          ? { skippedNoPhone: options, skippedByUser: false }
          : {
              skippedNoPhone: Boolean(options?.skippedNoPhone),
              skippedByUser: Boolean(options?.skippedByUser)
            };

      if (opts.skippedByUser) {
        const completed = this.deps.ledger.transitionTransfer(transfer.id, {
          status: 'COMPLETED',
          whatsappMode: 'skipped_user',
          skipWhatsApp: true,
          lastErrorCode: null,
          lastErrorMessageRo: null,
          lastErrorTechnical: null
        });
        this.deps.ledger.pruneSupersededFailedAttempts?.({
          portalAccountId: transfer.portalAccountId,
          consumptionId: transfer.consumptionId,
          invoiceId: transfer.invoiceId
        });
        return completed;
      }

      if (opts.skippedNoPhone) {
        const completed = this.deps.ledger.transitionTransfer(transfer.id, {
          status: 'COMPLETED',
          whatsappMode: 'skipped_no_phone',
          lastErrorCode: null,
          lastErrorMessageRo: null,
          lastErrorTechnical: null
        });
        this.deps.ledger.pruneSupersededFailedAttempts?.({
          portalAccountId: transfer.portalAccountId,
          consumptionId: transfer.consumptionId,
          invoiceId: transfer.invoiceId
        });
        return completed;
      }

      if (transfer.status === 'COMPLETED') {
        return transfer;
      }

      const notified =
        transfer.status === 'CASHIER_NOTIFIED'
          ? transfer
          : this.deps.ledger.transitionTransfer(transfer.id, {
              status: 'CASHIER_NOTIFIED',
              whatsappAckAt: this.now().toISOString(),
              whatsappMode: transfer.whatsappMode ?? 'wa_me_manual',
              lastErrorCode: null,
              lastErrorMessageRo: null,
              lastErrorTechnical: null
            });
      const completed = this.deps.ledger.transitionTransfer(notified.id, { status: 'COMPLETED' });
      this.deps.ledger.pruneSupersededFailedAttempts?.({
        portalAccountId: transfer.portalAccountId,
        consumptionId: transfer.consumptionId,
        invoiceId: transfer.invoiceId
      });
      return completed;
    } finally {
      this.releaseMutex();
    }
  }
}

export function buildSyncLocationsSnapshot(invoices: InvoiceRecord[], locations: ChurchLocation[]) {
  return { invoices, locations };
}
