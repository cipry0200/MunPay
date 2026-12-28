/**
 * Offline Batch Importer (`IBatchImporter`):
 * 1. Multi-proof file import (`previewProofFiles` + `commitProofFiles`):
 *    - Validates existence, allowed extensions, max 4 MB, `%PDF-` + `%%EOF`.
 *    - SHA-256 deduplication (`in_batch` and `already_archived`).
 *    - Excludes hidden invoices (`inv.isHidden`) on both preview and commit.
 *    - Inspects via `pdfVerifier.inspectManualProof`, proposes exact/ambiguous/unmatched invoices.
 *    - Archives explicit user-confirmed mappings locally with `proofSource: 'manual_attach'`.
 * 2. Bank statement CSV import (`previewStatementCsv` + `previewStatementCsvAsync` + `commitStatementCsv`):
 *    - UTF-8 with/without BOM, `,` or `;` auto-detection, RFC-4180 quoting, max 10 MB.
 *    - Exact `BigInt` bani parsing (RO `1.234,56` or dot `1234.56`), signed or debit/credit columns.
 *    - Deterministic SHA-256 row fingerprint deduplication (intra-file + DB).
 *    - O(1) bucket-indexed matching via `statement-matcher.ts` (off-thread worker when bundled,
 *      chunked `setImmediate` fallback in unbundled/test environments).
 *
 * SAFETY: This module holds NO reference to `georgeAdapter` or `whatsappMessenger`.
 * Importing proofs or CSV statements NEVER initiates bank payments or WhatsApp messages.
 */

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { canTransition } from '../../shared/fsm';
import { MUNTENIA_CONFERENCE_BENEFICIARY, MUNTENIA_CONFERENCE_IBAN, normalizeIban } from '../../shared/iban';
import { baniToDecimalComma, stringToBani } from '../../shared/money';
import { buildPaymentReference } from '../../shared/templates';
import type {
  BatchProofImportPreview,
  BatchProofImportResult,
  BatchProofPreviewItem,
  ImportedStatementEntry,
  InvoiceRecord,
  PaymentTransfer,
  ProofVerificationMethod,
  StatementCsvImportPreview,
  StatementCsvImportResult,
  StatementCsvPreviewRow,
  StatementImportProgressEvent,
  StatementMatchConfidence
} from '../../shared/types';
import type { IArchiveFs, IBatchImporter, ILedgerStore, IPdfVerifier } from '../interfaces';
import { isDummyConferenceRef } from './invoice-sync';
import { hasPdfEofMarker, MAX_PORTAL_UPLOAD_BYTES, type PdfTextExtractor } from './pdf-verifier';
import {
  buildDuplicatePreviewRow,
  buildMatchedPreviewRow,
  buildStatementMatchIndex,
  computeStatementRowFingerprint,
  detectCsvDelimiter,
  isRowIbanCompatible,
  matchStatementPreviewFromContent,
  matchStatementRowWithIndex,
  MAX_STATEMENT_CSV_BYTES,
  parseCsvAmountToBani,
  parseCsvDateToIso,
  parseRfc4180Csv,
  parseStatementCsvContent,
  STATEMENT_PROGRESS_BATCH_SIZE
} from './statement-matcher';
import type { StatementWorkerMessage } from './statement-worker';
import {
  classifyBankStatusText,
  hasExactBoundedReference,
  hasExactDebitRonAmount
} from './transaction-matcher';

// Re-export pure CSV & matching helpers for backwards compatibility
export {
  detectCsvDelimiter,
  parseRfc4180Csv,
  parseCsvDateToIso,
  parseCsvAmountToBani,
  computeStatementRowFingerprint,
  parseStatementCsvContent,
  MAX_STATEMENT_CSV_BYTES
};

const ALLOWED_PROOF_EXTENSIONS = new Set(['.pdf', '.jpg', '.jpeg', '.png', '.bmp', '.tiff', '.tif']);
const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.bmp', '.tiff', '.tif']);

export interface BatchImporterDeps {
  ledger: ILedgerStore;
  archiveFs: IArchiveFs;
  pdfVerifier: IPdfVerifier;
  extractTextFn?: PdfTextExtractor;
  now?: () => Date;
}

function makeEmptyStatementErrorPreview(
  sourceFileName: string,
  errorMessage: string
): StatementCsvImportPreview {
  return {
    sourceFileName,
    delimiter: ',',
    rows: [],
    totalRows: 0,
    duplicateCount: 0,
    exactCount: 0,
    ambiguousCount: 0,
    unmatchedCount: 0,
    parseErrors: [errorMessage]
  };
}

function scoreInvoiceAgainstProofText(
  invoice: InvoiceRecord,
  searchText: string,
  upperNoWs: string
): number {
  let score = 0;

  const invNum = invoice.invoiceNumber.trim();
  if (invNum.length >= 2 && hasExactBoundedReference(searchText, invNum)) {
    score += 50;
  }

  const ref = invoice.referintaConferinta.trim();
  if (ref && !isDummyConferenceRef(ref) && hasExactBoundedReference(searchText, ref)) {
    score += 20;
  }

  const invBani = stringToBani(invoice.sumaBani);
  if (invBani > 0n && hasExactDebitRonAmount(searchText, invoice.sumaBani)) {
    score += 35;
  }

  const normDest = normalizeIban(invoice.destinationIban);
  if (normDest && upperNoWs.includes(normDest)) {
    score += 15;
  }

  return score;
}

function proposeInvoiceForProof(
  invoices: readonly InvoiceRecord[],
  searchText: string
): {
  confidence: 'exact' | 'ambiguous' | 'unmatched';
  proposedInvoice: InvoiceRecord | null;
  candidateIds: string[];
} {
  if (!searchText.trim()) {
    return { confidence: 'unmatched', proposedInvoice: null, candidateIds: [] };
  }
  const upperNoWs = searchText.replace(/[\s-]+/g, '').toUpperCase();

  const scored: Array<{ invoice: InvoiceRecord; score: number }> = [];
  for (const inv of invoices) {
    const score = scoreInvoiceAgainstProofText(inv, searchText, upperNoWs);
    if (score >= 35) {
      scored.push({ invoice: inv, score });
    }
  }

  if (scored.length === 0) {
    return { confidence: 'unmatched', proposedInvoice: null, candidateIds: [] };
  }

  scored.sort((a, b) => b.score - a.score);
  const topScore = scored[0]!.score;
  const topMatches = scored.filter((s) => s.score === topScore);

  if (topMatches.length === 1 && topScore >= 50) {
    return {
      confidence: 'exact',
      proposedInvoice: topMatches[0]!.invoice,
      candidateIds: [topMatches[0]!.invoice.id]
    };
  }

  return {
    confidence: 'ambiguous',
    proposedInvoice: null,
    candidateIds: topMatches.map((m) => m.invoice.id)
  };
}

function yieldImmediate(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function runStatementPreviewChunked(input: {
  content: string;
  sourceFileName: string;
  existingFingerprints: readonly string[];
  transfers: readonly PaymentTransfer[];
  invoices: readonly InvoiceRecord[];
  hiddenInvoiceKeys?: readonly string[];
  onProgress?: (evt: StatementImportProgressEvent) => void;
}): Promise<StatementCsvImportPreview> {
  input.onProgress?.({
    phase: 'parsing',
    processedRows: 0,
    totalRows: 0,
    percent: 10,
    messageRo: 'Se analizează rândurile din fișierul CSV...'
  });

  const parsed = parseStatementCsvContent(input.content, input.sourceFileName);
  const totalRows = parsed.rows.length;
  const existingFingerprints = new Set(input.existingFingerprints);
  const seenInFile = new Set<string>();
  const index = buildStatementMatchIndex(input.transfers, input.invoices, input.hiddenInvoiceKeys);

  let duplicateCount = 0;
  let exactCount = 0;
  let ambiguousCount = 0;
  let unmatchedCount = 0;
  const rows: StatementCsvPreviewRow[] = new Array(totalRows);

  for (let i = 0; i < totalRows; i++) {
    const row = parsed.rows[i]!;
    const isDuplicate =
      existingFingerprints.has(row.fingerprint) || seenInFile.has(row.fingerprint);
    seenInFile.add(row.fingerprint);

    if (isDuplicate) {
      duplicateCount++;
      rows[i] = buildDuplicatePreviewRow(row);
    } else {
      const match = matchStatementRowWithIndex(row, index);
      if (match.confidence === 'exact') exactCount++;
      else if (match.confidence === 'ambiguous') ambiguousCount++;
      else unmatchedCount++;
      rows[i] = buildMatchedPreviewRow(row, match);
    }

    const processed = i + 1;
    if (processed % STATEMENT_PROGRESS_BATCH_SIZE === 0 || processed === totalRows) {
      const percent = totalRows > 0 ? Math.min(99, 15 + Math.round((processed / totalRows) * 80)) : 95;
      input.onProgress?.({
        phase: 'matching',
        processedRows: processed,
        totalRows,
        percent,
        messageRo: `Se verifică rândurile (${processed}/${totalRows})...`
      });
      if (processed < totalRows) {
        await yieldImmediate();
      }
    }
  }

  input.onProgress?.({
    phase: 'done',
    processedRows: totalRows,
    totalRows,
    percent: 100,
    messageRo: `Analiză finalizată (${totalRows} rânduri).`
  });

  return {
    sourceFileName: input.sourceFileName,
    delimiter: parsed.delimiter,
    rows,
    totalRows,
    duplicateCount,
    exactCount,
    ambiguousCount,
    unmatchedCount,
    parseErrors: parsed.parseErrors
  };
}

export class BatchImporter implements IBatchImporter {
  private readonly ledger: ILedgerStore;
  private readonly archiveFs: IArchiveFs;
  private readonly pdfVerifier: IPdfVerifier;
  private readonly extractTextFn?: PdfTextExtractor;
  private readonly now: () => Date;

  constructor(deps: BatchImporterDeps) {
    this.ledger = deps.ledger;
    this.archiveFs = deps.archiveFs;
    this.pdfVerifier = deps.pdfVerifier;
    this.extractTextFn = deps.extractTextFn;
    this.now = deps.now ?? (() => new Date());
  }

  private validateProofFile(filePath: string): {
    ok: boolean;
    fileName: string;
    sizeBytes: number;
    sha256: string;
    isPdf: boolean;
    isImage: boolean;
    errors: string[];
    rawBuf: Buffer | null;
  } {
    const fileName = basename(filePath);
    const ext = extname(filePath).toLowerCase();
    const isPdf = ext === '.pdf';
    const isImage = IMAGE_EXTENSIONS.has(ext);
    const errors: string[] = [];

    if (!existsSync(filePath)) {
      return {
        ok: false,
        fileName,
        sizeBytes: 0,
        sha256: '',
        isPdf,
        isImage,
        errors: ['Fișierul nu există pe disc.'],
        rawBuf: null
      };
    }

    const stat = statSync(filePath);
    if (!stat.isFile()) {
      return {
        ok: false,
        fileName,
        sizeBytes: 0,
        sha256: '',
        isPdf,
        isImage,
        errors: ['Calea selectată nu este un fișier valid.'],
        rawBuf: null
      };
    }

    if (!ALLOWED_PROOF_EXTENSIONS.has(ext)) {
      errors.push(
        `Extensie neacceptată (${ext || 'fără extensie'}). Sunt permise: .pdf, .jpg, .jpeg, .png, .bmp, .tiff, .tif.`
      );
    }

    if (stat.size <= 0) {
      errors.push('Fișierul este gol (0 bytes).');
    } else if (stat.size > MAX_PORTAL_UPLOAD_BYTES) {
      errors.push(`Fișierul depășește limita de 4 MB (${(stat.size / 1_048_576).toFixed(2)} MB).`);
    }

    let rawBuf: Buffer | null = null;
    let sha256 = '';
    if (stat.size > 0 && stat.size <= MAX_PORTAL_UPLOAD_BYTES) {
      rawBuf = readFileSync(filePath);
      sha256 = createHash('sha256').update(rawBuf).digest('hex');

      if (isPdf) {
        const hasHeader = rawBuf.byteLength >= 10 && rawBuf.subarray(0, 5).toString('ascii') === '%PDF-';
        if (!hasHeader || !hasPdfEofMarker(rawBuf)) {
          errors.push('Fișierul PDF nu este valid sau este incomplet (lipsește %PDF- sau %%EOF).');
        }
      }
    }

    return {
      ok: errors.length === 0,
      fileName,
      sizeBytes: stat.size,
      sha256,
      isPdf,
      isImage,
      errors,
      rawBuf
    };
  }

  private validateAndReadStatementCsv(filePath: string):
    | { ok: true; sourceFileName: string; content: string }
    | { ok: false; preview: StatementCsvImportPreview } {
    const sourceFileName = basename(filePath);
    if (!existsSync(filePath)) {
      return {
        ok: false,
        preview: makeEmptyStatementErrorPreview(sourceFileName, 'Fișierul CSV nu există pe disc.')
      };
    }

    const stat = statSync(filePath);
    if (!stat.isFile()) {
      return {
        ok: false,
        preview: makeEmptyStatementErrorPreview(
          sourceFileName,
          'Calea selectată nu este un fișier valid.'
        )
      };
    }

    if (stat.size > MAX_STATEMENT_CSV_BYTES) {
      return {
        ok: false,
        preview: makeEmptyStatementErrorPreview(
          sourceFileName,
          `Fișierul CSV depășește limita de 10 MB (${(stat.size / 1_048_576).toFixed(2)} MB).`
        )
      };
    }

    return {
      ok: true,
      sourceFileName,
      content: readFileSync(filePath, 'utf8')
    };
  }

  private collectHiddenInvoiceKeys(invoices?: readonly InvoiceRecord[]): string[] {
    const keys = new Set<string>();
    const list = invoices ?? this.ledger.listInvoices();
    for (const inv of list) {
      if (inv.isHidden) {
        keys.add(inv.id);
      }
    }
    const hiddenRows = this.ledger.listHiddenInvoices?.() ?? [];
    for (const h of hiddenRows) {
      keys.add(`${h.portalAccountId}:${h.consumptionId}:${h.invoiceId}`);
    }
    return Array.from(keys);
  }

  async previewProofFiles(filePaths: string[]): Promise<BatchProofImportPreview> {
    const allInvoices = this.ledger.listInvoices();
    const hiddenSet = new Set(this.collectHiddenInvoiceKeys(allInvoices));
    const invoices = allInvoices.filter((inv) => !inv.isHidden && !hiddenSet.has(inv.id));
    const seenSha = new Set<string>();
    const items: BatchProofPreviewItem[] = [];

    let exactCount = 0;
    let ambiguousCount = 0;
    let unmatchedCount = 0;
    let duplicateCount = 0;
    let invalidCount = 0;

    for (const filePath of filePaths) {
      const check = this.validateProofFile(filePath);
      if (!check.ok) {
        invalidCount++;
        items.push({
          filePath,
          fileName: check.fileName,
          sizeBytes: check.sizeBytes,
          sha256: check.sha256,
          duplicateKind: 'none',
          hasTextLayer: false,
          requiresVisualConfirmation: true,
          proposedInvoiceRecordId: null,
          proposedInvoiceNumber: null,
          proposedLocationName: null,
          candidateInvoiceRecordIds: [],
          matchConfidence: 'unmatched',
          warnings: [],
          errors: check.errors
        });
        continue;
      }

      let duplicateKind: BatchProofPreviewItem['duplicateKind'] = 'none';
      if (seenSha.has(check.sha256)) {
        duplicateKind = 'in_batch';
      } else if (this.ledger.hasArchivedPdfSha256?.(check.sha256) === true) {
        duplicateKind = 'already_archived';
      }
      seenSha.add(check.sha256);

      if (duplicateKind !== 'none') {
        duplicateCount++;
        items.push({
          filePath,
          fileName: check.fileName,
          sizeBytes: check.sizeBytes,
          sha256: check.sha256,
          duplicateKind,
          hasTextLayer: false,
          requiresVisualConfirmation: false,
          proposedInvoiceRecordId: null,
          proposedInvoiceNumber: null,
          proposedLocationName: null,
          candidateInvoiceRecordIds: [],
          matchConfidence: 'duplicate',
          warnings: [
            duplicateKind === 'in_batch'
              ? 'Fișier duplicat în același lot de import.'
              : 'Această dovadă (SHA-256) există deja în arhiva locală.'
          ],
          errors: []
        });
        continue;
      }

      let hasTextLayer = false;
      let requiresVisualConfirmation = true;
      let searchText = '';
      const warnings: string[] = [];

      if (check.isPdf) {
        try {
          const inspection = await this.pdfVerifier.inspectManualProof(filePath, {
            destinationIban: MUNTENIA_CONFERENCE_IBAN,
            amountBani: '0'
          });
          hasTextLayer = inspection.hasTextLayer;
          searchText = inspection.extractedTextSample;
        } catch {
          warnings.push('Nu s-a putut extrage textul din PDF; este necesară confirmare vizuală.');
        }

        if (this.extractTextFn && check.rawBuf) {
          try {
            const fullText = await this.extractTextFn(new Uint8Array(check.rawBuf));
            if (fullText.trim().length >= 20) {
              hasTextLayer = true;
              searchText = fullText.replace(/\s+/g, ' ').trim();
            }
          } catch {
            // Keep inspection result
          }
        }

        if (!hasTextLayer) {
          warnings.push('PDF fără strat de text (probabil imagine scanată); necesită confirmare vizuală.');
        }
      } else if (check.isImage) {
        warnings.push('Imagine dovadă; necesită verificare și confirmare vizuală.');
      }

      const proposal = hasTextLayer
        ? proposeInvoiceForProof(invoices, searchText)
        : { confidence: 'unmatched' as const, proposedInvoice: null, candidateIds: [] };

      requiresVisualConfirmation = !hasTextLayer || proposal.confidence !== 'exact';

      if (proposal.confidence === 'exact') exactCount++;
      else if (proposal.confidence === 'ambiguous') ambiguousCount++;
      else unmatchedCount++;

      items.push({
        filePath,
        fileName: check.fileName,
        sizeBytes: check.sizeBytes,
        sha256: check.sha256,
        duplicateKind: 'none',
        hasTextLayer,
        requiresVisualConfirmation,
        proposedInvoiceRecordId: proposal.proposedInvoice?.id ?? null,
        proposedInvoiceNumber: proposal.proposedInvoice?.invoiceNumber ?? null,
        proposedLocationName: proposal.proposedInvoice?.locationName ?? null,
        candidateInvoiceRecordIds: proposal.candidateIds,
        matchConfidence: proposal.confidence,
        warnings,
        errors: []
      });
    }

    return {
      items,
      totalFiles: filePaths.length,
      exactCount,
      ambiguousCount,
      unmatchedCount,
      duplicateCount,
      invalidCount,
      warnings: []
    };
  }

  async commitProofFiles(input: {
    items: Array<{
      filePath: string;
      expectedSha256?: string;
      invoiceRecordId: string;
      visualConfirmed: boolean;
    }>;
  }): Promise<BatchProofImportResult> {
    let importedCount = 0;
    let skippedDuplicateCount = 0;
    let skippedInvalidCount = 0;
    const archivedTransferIds: string[] = [];
    const warnings: string[] = [];
    const seenSha = new Set<string>();

    const settings = this.ledger.getSettings();
    const hiddenSet = new Set(this.collectHiddenInvoiceKeys());

    for (const item of input.items) {
      const check = this.validateProofFile(item.filePath);
      if (!check.ok) {
        skippedInvalidCount++;
        warnings.push(`${check.fileName}: ${check.errors.join(' ')}`);
        continue;
      }

      if (
        item.expectedSha256 &&
        check.sha256.toLowerCase() !== item.expectedSha256.trim().toLowerCase()
      ) {
        skippedInvalidCount++;
        warnings.push(
          `${check.fileName}: Fișier modificat după previzualizare (amprenta nu mai corespunde).`
        );
        continue;
      }

      if (seenSha.has(check.sha256) || this.ledger.hasArchivedPdfSha256?.(check.sha256) === true) {
        skippedDuplicateCount++;
        warnings.push(`${check.fileName}: ignorat (duplicat SHA-256).`);
        continue;
      }

      const invoice = this.ledger.getInvoiceByRecordId(item.invoiceRecordId);
      if (!invoice) {
        skippedInvalidCount++;
        warnings.push(`${check.fileName}: factura "${item.invoiceRecordId}" nu există.`);
        continue;
      }

      if (invoice.isHidden || hiddenSet.has(invoice.id)) {
        skippedInvalidCount++;
        warnings.push(
          `${check.fileName}: Factura este ascunsă — afișeaz-o din nou în Facturi înainte de a asocia dovada.`
        );
        continue;
      }

      const existing = this.ledger.getActiveTransferForInvoice(
        invoice.portalAccountId,
        invoice.consumptionId,
        invoice.invoiceId
      );

      if (existing && existing.status === 'UNKNOWN_PENDING_RECONCILE') {
        skippedInvalidCount++;
        warnings.push(
          `${check.fileName}: transferul existent pentru factura ${invoice.invoiceNumber} este în starea UNKNOWN_PENDING_RECONCILE și nu poate fi suprascris din importul de lot.`
        );
        continue;
      }

      if (existing && !canTransition(existing.status, 'PDF_VERIFIED')) {
        skippedInvalidCount++;
        warnings.push(
          `${check.fileName}: transferul existent pentru factura ${invoice.invoiceNumber} este deja în starea ${existing.status}.`
        );
        continue;
      }

      const inspection = await this.pdfVerifier.inspectManualProof(item.filePath, {
        destinationIban: invoice.destinationIban,
        amountBani: invoice.sumaBani,
        invoiceNumber: invoice.invoiceNumber,
        paymentReference: invoice.referintaConferinta
      });

      // Text contradictions in a readable PDF can NEVER be bypassed by visualConfirmed.
      if (inspection.hasTextLayer && inspection.contradictions.length > 0) {
        skippedInvalidCount++;
        warnings.push(
          `${check.fileName}: PDF respins din cauza contradicțiilor față de factură (${inspection.contradictions.join(' ')}).`
        );
        continue;
      }

      // Reject PDFs whose text explicitly classifies the payment as rejected or pending/unsigned.
      if (inspection.hasTextLayer) {
        let textToClassify = inspection.extractedTextSample;
        if (this.extractTextFn && check.rawBuf) {
          try {
            const fullText = await this.extractTextFn(new Uint8Array(check.rawBuf));
            if (fullText.trim().length >= 20) {
              textToClassify = fullText.replace(/\s+/g, ' ').trim();
            }
          } catch {
            // Fall back to inspection sample
          }
        }
        const statusKind = classifyBankStatusText(textToClassify);
        if (statusKind === 'negative_rejected' || statusKind === 'pending_unsigned') {
          skippedInvalidCount++;
          warnings.push(
            `${check.fileName}: PDF respins — textul indică o plată ${statusKind === 'negative_rejected' ? 'respinsă/neexecutată' : 'în așteptare/nesemnată'}.`
          );
          continue;
        }
      }

      let proofVerificationMethod: ProofVerificationMethod;
      if (
        inspection.hasTextLayer &&
        inspection.matchesAmount === true &&
        inspection.matchesIban === true &&
        inspection.contradictions.length === 0
      ) {
        proofVerificationMethod = 'pdf_text_verified';
      } else {
        if (!item.visualConfirmed) {
          skippedInvalidCount++;
          warnings.push(`${check.fileName}: necesită confirmare vizuală pentru asociere.`);
          continue;
        }
        proofVerificationMethod = 'manual_visual_confirmed';
      }

      const sourceForArchive = inspection.downscaledPath ?? item.filePath;
      const archived = this.archiveFs.archiveProofPdf({
        sourceFilePath: sourceForArchive,
        issueDate: invoice.issueDate,
        locationName: invoice.locationName,
        providerName: invoice.providerName,
        invoiceNumber: invoice.invoiceNumber,
        bankOrderId: existing?.bankOrderId ?? null
      });

      seenSha.add(check.sha256);

      if (!existing) {
        const transferId = randomUUID();
        const builtRef = buildPaymentReference(
          invoice.providerName,
          invoice.referintaConferinta,
          invoice.invoiceNumber
        );
        this.ledger.createTransfer({
          id: transferId,
          batchId: null,
          portalAccountId: invoice.portalAccountId,
          consumptionId: invoice.consumptionId,
          invoiceId: invoice.invoiceId,
          invoiceNumber: invoice.invoiceNumber,
          locationName: invoice.locationName,
          providerName: invoice.providerName,
          issueDate: invoice.issueDate,
          amountBani: invoice.sumaBani,
          sourceIban: settings.defaultSourceIban || '',
          destinationIban: invoice.destinationIban,
          beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
          paymentReference: builtRef.reference,
          referenceCompacted: builtRef.compacted,
          status: 'PDF_VERIFIED',
          proofSource: 'manual_attach',
          proofVerificationMethod,
          archivedPdfPath: archived.archivedPath,
          pdfSha256: archived.sha256,
          pdfSizeBytes: archived.sizeBytes
        });
        archivedTransferIds.push(transferId);
      } else {
        this.ledger.transitionTransfer(existing.id, {
          status: 'PDF_VERIFIED',
          proofSource: 'manual_attach',
          proofVerificationMethod,
          archivedPdfPath: archived.archivedPath,
          pdfSha256: archived.sha256,
          pdfSizeBytes: archived.sizeBytes
        });
        archivedTransferIds.push(existing.id);
      }

      importedCount++;
    }

    return {
      importedCount,
      skippedDuplicateCount,
      skippedInvalidCount,
      archivedTransferIds,
      warnings
    };
  }

  previewStatementCsv(filePath: string): StatementCsvImportPreview {
    const read = this.validateAndReadStatementCsv(filePath);
    if (!read.ok) {
      return read.preview;
    }

    const existingEntries = this.ledger.listImportedStatementEntries?.() ?? [];
    const invoices = this.ledger.listInvoices();
    const hiddenInvoiceKeys = this.collectHiddenInvoiceKeys(invoices);
    return matchStatementPreviewFromContent({
      content: read.content,
      sourceFileName: read.sourceFileName,
      existingFingerprints: existingEntries.map((e) => e.fingerprint),
      transfers: this.ledger.listTransfers(),
      invoices,
      hiddenInvoiceKeys
    });
  }

  async previewStatementCsvAsync(
    filePath: string,
    onProgress?: (evt: StatementImportProgressEvent) => void
  ): Promise<StatementCsvImportPreview> {
    onProgress?.({
      phase: 'reading',
      processedRows: 0,
      totalRows: 0,
      percent: 5,
      messageRo: 'Se citește fișierul CSV...'
    });

    const read = this.validateAndReadStatementCsv(filePath);
    if (!read.ok) {
      return read.preview;
    }

    const existingFingerprints = (this.ledger.listImportedStatementEntries?.() ?? []).map(
      (e) => e.fingerprint
    );
    const transfers = this.ledger.listTransfers();
    const invoices = this.ledger.listInvoices();
    const hiddenInvoiceKeys = this.collectHiddenInvoiceKeys(invoices);
    const workerPath = join(__dirname, 'statement-worker.js');

    if (existsSync(workerPath)) {
      return await new Promise<StatementCsvImportPreview>((resolve, reject) => {
        const worker = new Worker(workerPath, {
          workerData: {
            content: read.content,
            sourceFileName: read.sourceFileName,
            existingFingerprints,
            transfers,
            invoices,
            hiddenInvoiceKeys
          }
        });
        let settled = false;

        const finish = (fn: () => void): void => {
          if (settled) return;
          settled = true;
          void worker.terminate();
          fn();
        };

        worker.on('message', (msg: StatementWorkerMessage) => {
          if (msg.type === 'progress') {
            onProgress?.(msg.event);
          } else if (msg.type === 'result') {
            finish(() => resolve(msg.preview));
          } else if (msg.type === 'error') {
            finish(() => reject(new Error(msg.message)));
          }
        });

        worker.on('error', (err) => {
          finish(() => reject(err));
        });

        worker.on('exit', (code) => {
          if (!settled && code !== 0) {
            finish(() =>
              reject(new Error(`Workerul de analiză CSV s-a oprit neașteptat (cod ${code}).`))
            );
          }
        });
      });
    }

    // Seamless chunked async fallback for unbundled TS / Vitest environments
    return await runStatementPreviewChunked({
      content: read.content,
      sourceFileName: read.sourceFileName,
      existingFingerprints,
      transfers,
      invoices,
      hiddenInvoiceKeys,
      onProgress
    });
  }

  commitStatementCsv(input: {
    filePath: string;
    decisions: Array<{
      rowIndex: number;
      fingerprint: string;
      selectedTransferId: string | null;
      selectedInvoiceRecordId: string | null;
    }>;
  }): StatementCsvImportResult {
    if (!this.ledger.insertImportedStatementEntries) {
      throw new Error('Stocarea extraselor CSV nu este disponibilă.');
    }

    const read = this.validateAndReadStatementCsv(input.filePath);
    if (!read.ok) {
      return {
        importedCount: 0,
        skippedDuplicateCount: 0,
        skippedErrorCount: input.decisions.length,
        warnings: read.preview.parseErrors
      };
    }

    const sourceFileName = read.sourceFileName;
    const parsed = parseStatementCsvContent(read.content, sourceFileName);
    const rowByIndex = new Map(parsed.rows.map((r) => [r.rowIndex, r]));

    const existingEntries = this.ledger.listImportedStatementEntries?.() ?? [];
    const existingFingerprints = new Set(existingEntries.map((e) => e.fingerprint));
    const seenFingerprints = new Set<string>();
    const allTransfers = this.ledger.listTransfers();
    const allInvoices = this.ledger.listInvoices();
    const hiddenInvoiceKeys = this.collectHiddenInvoiceKeys(allInvoices);
    const hiddenInvoiceKeySet = new Set(hiddenInvoiceKeys);
    const matchIndex = buildStatementMatchIndex(allTransfers, allInvoices, hiddenInvoiceKeys);

    const warnings: string[] = [];
    const entriesToInsert: ImportedStatementEntry[] = [];
    let skippedDuplicateCount = 0;
    let skippedErrorCount = 0;
    const nowIso = this.now().toISOString();

    for (const decision of input.decisions) {
      const row = rowByIndex.get(decision.rowIndex);
      if (!row || row.fingerprint !== decision.fingerprint) {
        skippedErrorCount++;
        warnings.push(`Rândul ${decision.rowIndex}: amprenta nu corespunde fișierului CSV.`);
        continue;
      }

      if (existingFingerprints.has(row.fingerprint) || seenFingerprints.has(row.fingerprint)) {
        skippedDuplicateCount++;
        continue;
      }

      const matchedTransferId: string | null = decision.selectedTransferId;
      const matchedInvoiceRecordId: string | null = decision.selectedInvoiceRecordId;

      let matchConfidence: StatementMatchConfidence = 'unmatched';

      if (matchedTransferId || matchedInvoiceRecordId) {
        if (row.currency !== 'RON') {
          skippedErrorCount++;
          warnings.push(
            `Rândul ${decision.rowIndex}: asocierea manuală necesită monedă RON (găsit: ${row.currency}).`
          );
          continue;
        }
        if (row.direction !== 'debit') {
          skippedErrorCount++;
          warnings.push(
            `Rândul ${decision.rowIndex}: doar rândurile de tip debit pot fi asociate la transferuri sau facturi.`
          );
          continue;
        }

        const rowAmountText = `-${baniToDecimalComma(BigInt(row.amountBani))} ${row.currency}`;
        let selectedTransfer: PaymentTransfer | null = null;
        let selectedInvoice: InvoiceRecord | null = null;

        if (matchedTransferId) {
          selectedTransfer = this.ledger.getTransfer(matchedTransferId);
          if (!selectedTransfer) {
            skippedErrorCount++;
            warnings.push(`Rândul ${decision.rowIndex}: transferul selectat "${matchedTransferId}" nu există.`);
            continue;
          }
          const transferInvoiceKey = `${selectedTransfer.portalAccountId}:${selectedTransfer.consumptionId}:${selectedTransfer.invoiceId}`;
          if (hiddenInvoiceKeySet.has(transferInvoiceKey)) {
            skippedErrorCount++;
            warnings.push(
              `Rândul ${decision.rowIndex}: Factura asociată este ascunsă — afișeaz-o din nou din Facturi înainte de a o lega de un rând din extras.`
            );
            continue;
          }
          if (!hasExactDebitRonAmount(rowAmountText, selectedTransfer.amountBani)) {
            skippedErrorCount++;
            warnings.push(
              `Rândul ${decision.rowIndex}: suma din extras nu corespunde exact cu transferul selectat.`
            );
            continue;
          }
          if (!isRowIbanCompatible(row.counterpartyIban, selectedTransfer.destinationIban)) {
            skippedErrorCount++;
            warnings.push(
              `Rândul ${decision.rowIndex}: IBAN-ul partenerului nu corespunde cu IBAN-ul destinație al transferului.`
            );
            continue;
          }
        }

        if (matchedInvoiceRecordId) {
          selectedInvoice = this.ledger.getInvoiceByRecordId(matchedInvoiceRecordId);
          if (!selectedInvoice) {
            skippedErrorCount++;
            warnings.push(`Rândul ${decision.rowIndex}: factura selectată "${matchedInvoiceRecordId}" nu există.`);
            continue;
          }
          if (selectedInvoice.isHidden || hiddenInvoiceKeySet.has(selectedInvoice.id)) {
            skippedErrorCount++;
            warnings.push(
              `Rândul ${decision.rowIndex}: Factura asociată este ascunsă — afișeaz-o din nou din Facturi înainte de a o lega de un rând din extras.`
            );
            continue;
          }
          if (!hasExactDebitRonAmount(rowAmountText, selectedInvoice.sumaBani)) {
            skippedErrorCount++;
            warnings.push(
              `Rândul ${decision.rowIndex}: suma din extras nu corespunde exact cu factura selectată.`
            );
            continue;
          }
          if (!isRowIbanCompatible(row.counterpartyIban, selectedInvoice.destinationIban)) {
            skippedErrorCount++;
            warnings.push(
              `Rândul ${decision.rowIndex}: IBAN-ul partenerului nu corespunde cu IBAN-ul destinație al facturii.`
            );
            continue;
          }
        }

        if (selectedTransfer && selectedInvoice) {
          const transferInvoiceKey = `${selectedTransfer.portalAccountId}:${selectedTransfer.consumptionId}:${selectedTransfer.invoiceId}`;
          if (transferInvoiceKey !== selectedInvoice.id) {
            skippedErrorCount++;
            warnings.push(
              `Rândul ${decision.rowIndex}: transferul selectat nu aparține facturii selectate.`
            );
            continue;
          }
        }

        const objective = matchStatementRowWithIndex(row, matchIndex);
        const matchesObjectiveExact =
          objective.confidence === 'exact' &&
          (matchedTransferId ? objective.proposedTransferId === matchedTransferId : true) &&
          (matchedInvoiceRecordId ? objective.proposedInvoiceRecordId === matchedInvoiceRecordId : true);

        matchConfidence = matchesObjectiveExact ? 'exact' : 'manual_confirmed';
      }

      seenFingerprints.add(row.fingerprint);
      entriesToInsert.push({
        id: randomUUID(),
        fingerprint: row.fingerprint,
        sourceFileName,
        bookingDate: row.bookingDate,
        amountBani: row.amountBani,
        currency: row.currency,
        direction: row.direction,
        counterpartyName: row.counterpartyName,
        counterpartyIban: row.counterpartyIban,
        paymentReference: row.paymentReference,
        bankOrderId: row.bankOrderId,
        matchedTransferId,
        matchedInvoiceRecordId,
        matchConfidence,
        importedAt: nowIso
      });
    }

    if (entriesToInsert.length === 0) {
      return {
        importedCount: 0,
        skippedDuplicateCount,
        skippedErrorCount,
        warnings
      };
    }

    const result = this.ledger.insertImportedStatementEntries(entriesToInsert);
    return {
      importedCount: result.insertedCount,
      skippedDuplicateCount: skippedDuplicateCount + result.skippedDuplicateCount,
      skippedErrorCount,
      warnings
    };
  }
}
