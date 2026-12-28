/**
 * Portal History Importer ("Importă din platformă").
 *
 * Links already-paid invoices from `muntenia.e-utilitati.ro` into `payment_transfers`
 * as lightweight `COMPLETED` (`portal_existing`) history records:
 * - Default mode (`downloadLocalPdfs: false`): ZERO local files written to disk;
 *   each row keeps `portalBlobId` and opens on demand via `ProofRetentionService`.
 * - Optional mode (`downloadLocalPdfs: true`): sequentially downloads available proofs
 *   into `An / Biserică / Lună / Furnizor_NrFactura.<ext>` with gentle throttling,
 *   also upgrading existing link-only `portal_existing` records missing local files.
 *
 * Safety invariants:
 * - NEVER stores portal `opNumber` in `bankOrderId` (which has `UNIQUE(bank_order_id)`
 *   and multiple invoices paid together can share an OP number); uses `bankPrintedReference`.
 * - Sets `portalVerifiedAt` to import/download time (`nowIso`) so newly downloaded copies
 *   honor `localProofRetentionDays` instead of being auto-cleaned on next launch.
 * - Sets `skipWhatsApp: true` so imported historical rows never prompt cashier WhatsApp sends.
 * - Fully idempotent: re-running skips already-linked rows and never duplicates transfers.
 */

import { randomUUID } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { MUNTENIA_CONFERENCE_BENEFICIARY, MUNTENIA_CONFERENCE_IBAN } from '../../shared/iban';
import { baniToString, stringToBani } from '../../shared/money';
import type {
  InvoiceRecord,
  PaymentTransfer,
  PortalHistoryImportPreview,
  PortalHistoryImportProgressEvent,
  PortalHistoryImportResult,
  PortalHistoryScope
} from '../../shared/types';
import type { IArchiveFs, ILedgerStore, IPortalAdapter, ISecretVault } from '../interfaces';

export interface PortalHistoryImporterDeps {
  ledger: ILedgerStore & {
    pruneSupersededFailedAttempts?: (key: {
      portalAccountId: string;
      consumptionId: string;
      invoiceId: string;
    }) => number;
  };
  archiveFs?: IArchiveFs;
  portalAdapter?: IPortalAdapter;
  vault?: ISecretVault;
  now?: () => Date;
  throttleMs?: number;
  onAudit?: (level: 'info' | 'warn' | 'error', message: string, entityId?: string | null) => void;
}

const IGNORED_OP_NUMBERS = new Set(['0', '-', 'n/a', 'null', 'dummy']);

export function normalizePortalOpDate(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed || trimmed === '0000-00-00') return null;

  const isoMatch = /^(\d{4})-(\d{2})-(\d{2})/.exec(trimmed);
  if (isoMatch) {
    const [, y, m, d] = isoMatch;
    const month = Number.parseInt(m!, 10);
    const day = Number.parseInt(d!, 10);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${y}-${m}-${d}`;
    }
    return null;
  }

  const roMatch = /^(\d{2})\.(\d{2})\.(\d{4})/.exec(trimmed);
  if (roMatch) {
    const [, d, m, y] = roMatch;
    const month = Number.parseInt(m!, 10);
    const day = Number.parseInt(d!, 10);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${y}-${m}-${d}`;
    }
    return null;
  }

  return null;
}

export function normalizePortalOpNumber(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed || IGNORED_OP_NUMBERS.has(trimmed.toLowerCase())) return null;
  return trimmed.slice(0, 80);
}

export function computeEffectivePaidAmountBani(inv: InvoiceRecord): bigint {
  const paid = stringToBani(inv.paidAmountBani);
  const suma = stringToBani(inv.sumaBani);
  if (paid > 0n) return paid;
  if (suma > 0n) return suma;
  return 0n;
}

export function matchesPortalHistoryScope(
  issueDate: string,
  scope: PortalHistoryScope,
  now: Date
): boolean {
  if (scope === 'all') return true;
  if (scope === 'current_year') {
    return issueDate.startsWith(`${now.getFullYear()}-`);
  }
  // 'last_12_months': 12 calendar months inclusive (current month + 11 prior months)
  const cutoffDate = new Date(now.getFullYear(), now.getMonth() - 11, 1);
  const cutoffYm = `${cutoffDate.getFullYear()}-${String(cutoffDate.getMonth() + 1).padStart(2, '0')}`;
  return /^\d{4}-\d{2}/.test(issueDate) && issueDate.slice(0, 7) >= cutoffYm;
}

function compareInvoicesNewestFirst(a: InvoiceRecord, b: InvoiceRecord): number {
  const dateDiff = (b.issueDate || '').localeCompare(a.issueDate || '');
  if (dateDiff !== 0) return dateDiff;
  const locDiff = a.locationName.localeCompare(b.locationName, 'ro');
  if (locDiff !== 0) return locDiff;
  return b.invoiceNumber.localeCompare(a.invoiceNumber, 'ro');
}

function canUpgradeWithLocalPdf(
  existing: PaymentTransfer,
  inv: InvoiceRecord
): { eligible: boolean; blobId: string } {
  if (existing.status !== 'COMPLETED' || existing.proofSource !== 'portal_existing') {
    return { eligible: false, blobId: '' };
  }
  const hasLocalFile = Boolean(existing.archivedPdfPath && existsSync(existing.archivedPdfPath));
  if (hasLocalFile) {
    return { eligible: false, blobId: '' };
  }
  const blobId = existing.portalBlobId?.trim() || inv.documentsBlobId?.trim() || '';
  return { eligible: blobId.length > 0, blobId };
}

export class PortalHistoryImporter {
  private readonly deps: PortalHistoryImporterDeps;
  private readonly now: () => Date;
  private readonly throttleMs: number;

  constructor(deps: PortalHistoryImporterDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => new Date());
    this.throttleMs = deps.throttleMs ?? 200;
  }

  private getEligibleInvoices(
    scope: PortalHistoryScope,
    portalAccountId?: string | null
  ): InvoiceRecord[] {
    const now = this.now();
    return this.deps.ledger
      .listInvoices(portalAccountId?.trim() || undefined)
      .filter(
        (inv) =>
          inv.isPaid &&
          !inv.isHidden &&
          computeEffectivePaidAmountBani(inv) > 0n &&
          matchesPortalHistoryScope(inv.issueDate, scope, now)
      )
      .sort(compareInvoicesNewestFirst);
  }

  preview(
    scope: PortalHistoryScope = 'all',
    portalAccountId?: string | null
  ): PortalHistoryImportPreview {
    const eligible = this.getEligibleInvoices(scope, portalAccountId);

    let alreadyInHistoryCount = 0;
    let newToImportCount = 0;
    let withProofBlobCount = 0;
    let withoutProofBlobCount = 0;
    let downloadableMissingLocalCount = 0;
    let totalAmountBani = 0n;
    const churches = new Set<string>();
    let oldestIssueDate: string | null = null;
    let newestIssueDate: string | null = null;

    for (const inv of eligible) {
      const existing = this.deps.ledger.getActiveTransferForInvoice(
        inv.portalAccountId,
        inv.consumptionId,
        inv.invoiceId
      );

      if (existing) {
        alreadyInHistoryCount++;
        if (canUpgradeWithLocalPdf(existing, inv).eligible) {
          downloadableMissingLocalCount++;
        }
        continue;
      }

      newToImportCount++;
      const blobId = inv.documentsBlobId?.trim() || '';
      if (blobId) {
        withProofBlobCount++;
        downloadableMissingLocalCount++;
      } else {
        withoutProofBlobCount++;
      }

      totalAmountBani += computeEffectivePaidAmountBani(inv);
      churches.add(`${inv.portalAccountId}:${inv.consumptionId}`);

      if (/^\d{4}-\d{2}-\d{2}/.test(inv.issueDate)) {
        const d = inv.issueDate.slice(0, 10);
        if (!oldestIssueDate || d < oldestIssueDate) oldestIssueDate = d;
        if (!newestIssueDate || d > newestIssueDate) newestIssueDate = d;
      }
    }

    return {
      scope,
      totalPaidOnPortal: eligible.length,
      alreadyInHistoryCount,
      newToImportCount,
      withProofBlobCount,
      withoutProofBlobCount,
      downloadableMissingLocalCount,
      totalAmountBani: baniToString(totalAmountBani),
      churchesCount: churches.size,
      oldestIssueDate,
      newestIssueDate
    };
  }

  async commit(options: {
    scope?: PortalHistoryScope;
    portalAccountId?: string | null;
    downloadLocalPdfs?: boolean;
    onProgress?: (evt: PortalHistoryImportProgressEvent) => void;
  }): Promise<PortalHistoryImportResult> {
    const scope = options.scope ?? 'all';
    const downloadLocalPdfs = Boolean(options.downloadLocalPdfs);
    const onProgress = options.onProgress;
    const nowIso = this.now().toISOString();
    const eligible = this.getEligibleInvoices(scope, options.portalAccountId);

    onProgress?.({
      stage: 'linking',
      current: 0,
      total: eligible.length,
      downloadedCount: 0,
      failedDownloadCount: 0,
      messageRo: 'Se creează legăturile cu plățile din platformă…'
    });

    const locationMap = new Map(
      this.deps.ledger
        .listLocations()
        .map((loc) => [`${loc.portalAccountId}:${loc.consumptionId}`, loc])
    );

    let importedCount = 0;
    let alreadyExistedCount = 0;
    let skippedDownloadNoBlobCount = 0;
    const downloadQueue: Array<{ transfer: PaymentTransfer; blobId: string }> = [];

    for (const inv of eligible) {
      const existing = this.deps.ledger.getActiveTransferForInvoice(
        inv.portalAccountId,
        inv.consumptionId,
        inv.invoiceId
      );

      if (existing) {
        alreadyExistedCount++;
        if (downloadLocalPdfs) {
          const upgrade = canUpgradeWithLocalPdf(existing, inv);
          if (upgrade.eligible) {
            downloadQueue.push({ transfer: existing, blobId: upgrade.blobId });
          }
        }
        continue;
      }

      const loc = locationMap.get(`${inv.portalAccountId}:${inv.consumptionId}`);
      const effectiveAmountBani = computeEffectivePaidAmountBani(inv);
      const blobId = inv.documentsBlobId?.trim() || null;

      const created = this.deps.ledger.createTransfer({
        id: `tr_portal_${randomUUID()}`,
        batchId: null,
        portalAccountId: inv.portalAccountId,
        consumptionId: inv.consumptionId,
        invoiceId: inv.invoiceId,
        invoiceNumber: inv.invoiceNumber,
        locationName: inv.locationName,
        providerName: inv.providerName,
        issueDate: inv.issueDate,
        amountBani: baniToString(effectiveAmountBani),
        sourceIban: '',
        destinationIban:
          inv.destinationIban?.trim() || loc?.iban?.trim() || MUNTENIA_CONFERENCE_IBAN,
        beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
        paymentReference:
          inv.referintaConferinta?.trim() ||
          `${inv.providerName} / ${inv.invoiceNumber}`.slice(0, 140),
        referenceCompacted: false,
        status: 'COMPLETED',
        proofSource: 'portal_existing',
        proofVerificationMethod: 'portal_existing_verified',
        archivedPdfPath: null,
        portalBlobId: blobId,
        portalVerifiedAt: nowIso,
        bankConfirmedAt: normalizePortalOpDate(inv.opDate),
        bankPrintedReference: normalizePortalOpNumber(inv.opNumber),
        skipWhatsApp: true
      });

      this.deps.ledger.pruneSupersededFailedAttempts?.({
        portalAccountId: inv.portalAccountId,
        consumptionId: inv.consumptionId,
        invoiceId: inv.invoiceId
      });

      importedCount++;

      if (downloadLocalPdfs) {
        if (created.portalBlobId) {
          downloadQueue.push({ transfer: created, blobId: created.portalBlobId });
        } else {
          skippedDownloadNoBlobCount++;
        }
      }
    }

    let downloadedLocalPdfCount = 0;
    let downloadFailedCount = 0;
    const downloadWarnings: string[] = [];

    if (downloadLocalPdfs && downloadQueue.length > 0) {
      const { archiveFs, portalAdapter, vault } = this.deps;
      if (!archiveFs || typeof portalAdapter?.downloadProofBlob !== 'function' || !vault) {
        throw new Error(
          'Descărcarea locală a dovezilor nu este disponibilă în această sesiune.'
        );
      }

      for (let i = 0; i < downloadQueue.length; i++) {
        const item = downloadQueue[i]!;
        onProgress?.({
          stage: 'downloading',
          current: i + 1,
          total: downloadQueue.length,
          downloadedCount: downloadedLocalPdfCount,
          failedDownloadCount: downloadFailedCount,
          messageRo: `Se descarcă dovada ${i + 1} din ${downloadQueue.length}…`
        });

        const portalAccount = this.deps.ledger.getPortalAccount(item.transfer.portalAccountId);
        const password = vault.getPortalPassword(item.transfer.portalAccountId);
        if (!portalAccount || !password) {
          downloadFailedCount++;
          if (downloadWarnings.length < 10) {
            downloadWarnings.push(
              `Fișierul #${i + 1} nu a putut fi descărcat din platformă (lipsește parola contului; legătura a rămas salvată).`
            );
          }
          continue;
        }

        const stagingPath = archiveFs.getStagingPdfPath(item.transfer.id);
        let downloadedPath: string | null = null;
        try {
          archiveFs.ensureStagingDir(item.transfer.id);
          const dl = await portalAdapter.downloadProofBlob(
            portalAccount,
            password,
            item.blobId,
            stagingPath
          );
          downloadedPath = dl.filePath;
          const archived = archiveFs.archiveProofPdf({
            sourceFilePath: dl.filePath,
            issueDate: item.transfer.issueDate,
            locationName: item.transfer.locationName,
            providerName: item.transfer.providerName,
            invoiceNumber: item.transfer.invoiceNumber,
            bankOrderId: null
          });
          this.deps.ledger.transitionTransfer(item.transfer.id, {
            status: 'COMPLETED',
            archivedPdfPath: archived.archivedPath,
            pdfSha256: archived.sha256,
            pdfSizeBytes: archived.sizeBytes,
            portalBlobId: item.blobId,
            portalVerifiedAt: nowIso
          });
          downloadedLocalPdfCount++;
        } catch {
          downloadFailedCount++;
          if (downloadWarnings.length < 10) {
            downloadWarnings.push(
              `Fișierul #${i + 1} nu a putut fi descărcat din platformă (legătura a rămas salvată în istoric).`
            );
          }
        } finally {
          if (downloadedPath) {
            try {
              rmSync(downloadedPath, { force: true });
            } catch {
              // ignore cleanup failure
            }
          }
          try {
            rmSync(dirname(stagingPath), { recursive: true, force: true });
          } catch {
            // ignore cleanup failure
          }
        }

        if (this.throttleMs > 0 && i < downloadQueue.length - 1) {
          await new Promise((r) => setTimeout(r, this.throttleMs));
        }
      }
    }

    onProgress?.({
      stage: 'done',
      current: downloadQueue.length,
      total: downloadQueue.length,
      downloadedCount: downloadedLocalPdfCount,
      failedDownloadCount: downloadFailedCount,
      messageRo: 'Importul din platformă s-a finalizat.'
    });

    this.deps.onAudit?.(
      'info',
      `Import istoric din platformă (${scope}): ${importedCount} legate, ${alreadyExistedCount} existente, ${downloadedLocalPdfCount} PDF local, ${downloadFailedCount} eșuate.`
    );

    return {
      scope,
      importedCount,
      alreadyExistedCount,
      downloadedLocalPdfCount,
      downloadFailedCount,
      skippedDownloadNoBlobCount,
      downloadWarnings
    };
  }
}
