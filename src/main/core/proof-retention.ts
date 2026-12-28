/**
 * Automated local proof retention cleanup & on-demand portal re-download cache.
 *
 * Guarantees:
 * - Only deletes local archived proofs for `COMPLETED` transfers whose proof is verified
 *   on the portal (`portalBlobId` + `portalVerifiedAt` present) and older than retention window.
 * - Never clears `archived_pdf_path` if containment check refused deletion and file still exists.
 * - `ensureLocalProofForTransfer` prefers local archive, falls back to valid `proof-cache`,
 *   and downloads on demand from e-utilitati portal using `portalAdapter.downloadProofBlob`.
 */

import { existsSync, openSync, readSync, closeSync, statSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import type {
  LocalProofCleanupResult,
  LocalProofStorageStats,
  OpenTransferProofResult,
  PaymentTransfer
} from '../../shared/types';
import type { IArchiveFs, ILedgerStore, IPortalAdapter, ISecretVault } from '../interfaces';
import {
  formatArchiveMonthFolder,
  formatShortProviderForFilename,
  sanitizeFsSegment
} from '../storage/archive-fs';

export interface ProofRetentionServiceDeps {
  ledger: ILedgerStore & {
    listCleanupEligibleTransfers?: (retentionDays: number, now?: Date) => PaymentTransfer[];
    clearTransferLocalPdfAfterCleanup?: (transferId: string) => void;
    updateTransferArchivedPdfPath?: (transferId: string, archivedPdfPath: string) => void;
  };
  archiveFs: IArchiveFs;
  portalAdapter: IPortalAdapter;
  vault: ISecretVault;
  onAudit?: (level: 'info' | 'warn' | 'error', message: string, entityId?: string | null) => void;
}

const CACHE_EXT_CANDIDATES = ['.pdf', '.jpg', '.jpeg', '.png'] as const;
const IN_FLIGHT_REORGANIZE_SKIP = new Set([
  'DISCOVERED',
  'USER_CONFIRMED',
  'INITIATING',
  'AWAITING_BIOMETRIC_PAY'
]);

function hasValidProofMagicBytes(filePath: string): boolean {
  let fd: number | null = null;
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size <= 0) return false;
    const header = Buffer.alloc(Math.min(8, st.size));
    fd = openSync(filePath, 'r');
    const bytesRead = readSync(fd, header, 0, header.length, 0);
    if (bytesRead < 3) return false;
    // PDF: %PDF-
    if (
      bytesRead >= 5 &&
      header[0] === 0x25 &&
      header[1] === 0x50 &&
      header[2] === 0x44 &&
      header[3] === 0x46 &&
      header[4] === 0x2d
    ) {
      return true;
    }
    // JPEG: FF D8 FF
    if (header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
      return true;
    }
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (
      bytesRead >= 8 &&
      header[0] === 0x89 &&
      header[1] === 0x50 &&
      header[2] === 0x4e &&
      header[3] === 0x47
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}

export class ProofRetentionService {
  private readonly deps: ProofRetentionServiceDeps;

  constructor(deps: ProofRetentionServiceDeps) {
    this.deps = deps;
  }

  private getEligible(retentionDays: number, now: Date): PaymentTransfer[] {
    if (!Number.isFinite(retentionDays) || retentionDays <= 0) return [];
    if (typeof this.deps.ledger.listCleanupEligibleTransfers === 'function') {
      return this.deps.ledger.listCleanupEligibleTransfers(retentionDays, now);
    }
    return [];
  }

  getStats(now: Date = new Date()): LocalProofStorageStats {
    const retentionDays = this.deps.ledger.getSettings().localProofRetentionDays ?? 30;
    const disk = this.deps.archiveFs.getArchiveDiskStats();
    const eligible = this.getEligible(retentionDays, now);
    return {
      fileCount: disk.fileCount,
      totalBytes: disk.totalBytes,
      eligibleForCleanupCount: eligible.length,
      retentionDays
    };
  }

  reorganizeLegacyArchivedProofs(): { movedCount: number; skippedCount: number } {
    const toPortable = this.deps.archiveFs.toPortableRelativePath?.bind(this.deps.archiveFs);
    const updatePath = this.deps.ledger.updateTransferArchivedPdfPath?.bind(this.deps.ledger);
    if (!toPortable || !updatePath) {
      return { movedCount: 0, skippedCount: 0 };
    }

    let movedCount = 0;
    let skippedCount = 0;

    for (const tr of this.deps.ledger.listTransfers()) {
      const oldPath = tr.archivedPdfPath;
      if (!oldPath || !oldPath.trim()) continue;

      if (IN_FLIGHT_REORGANIZE_SKIP.has(tr.status)) {
        skippedCount++;
        continue;
      }

      const rel = toPortable(oldPath);
      if (!rel || !existsSync(oldPath)) {
        skippedCount++;
        continue;
      }

      try {
        const currentHash = this.deps.archiveFs.computeFileSha256(oldPath).sha256.toLowerCase();
        if (tr.pdfSha256 && tr.pdfSha256.trim() && currentHash !== tr.pdfSha256.trim().toLowerCase()) {
          skippedCount++;
          continue;
        }

        const expectedYear = /^\d{4}/.test(tr.issueDate)
          ? tr.issueDate.slice(0, 4)
          : String(new Date().getFullYear());
        const expectedChurch = sanitizeFsSegment(tr.locationName, 'Biserica');
        const expectedMonth = formatArchiveMonthFolder(tr.issueDate);
        const expectedProvider = formatShortProviderForFilename(tr.providerName);
        const expectedInvoice = sanitizeFsSegment(tr.invoiceNumber, 'Factura').replace(/\s+/g, '_');
        const ext = extname(oldPath).toLowerCase() || '.pdf';
        const canonicalRel = `${expectedYear}/${expectedChurch}/${expectedMonth}/${expectedProvider}_${expectedInvoice}${ext}`;
        const canonicalHashRel = `${expectedYear}/${expectedChurch}/${expectedMonth}/${expectedProvider}_${expectedInvoice}_${currentHash.slice(0, 8)}${ext}`;

        if (rel === canonicalRel || rel === canonicalHashRel) {
          skippedCount++;
          continue;
        }

        const archived = this.deps.archiveFs.archiveProofPdf({
          sourceFilePath: oldPath,
          issueDate: tr.issueDate,
          locationName: tr.locationName,
          providerName: tr.providerName,
          invoiceNumber: tr.invoiceNumber,
          bankOrderId: tr.bankOrderId
        });

        if (resolve(archived.archivedPath) === resolve(oldPath)) {
          skippedCount++;
          continue;
        }

        if (!existsSync(archived.archivedPath)) {
          skippedCount++;
          continue;
        }

        const destHash = this.deps.archiveFs.computeFileSha256(archived.archivedPath).sha256.toLowerCase();
        if (destHash !== currentHash) {
          skippedCount++;
          continue;
        }

        // Update SQLite strictly before deleting the legacy file
        updatePath(tr.id, archived.archivedPath);
        this.deps.archiveFs.deleteArchivedProofIfContained(oldPath);
        movedCount++;
      } catch {
        skippedCount++;
      }
    }

    if (movedCount > 0) {
      this.deps.onAudit?.(
        'info',
        `Reorganizare automată dovezi locale: ${movedCount} fișiere mutate în structura lunară.`
      );
    }

    return { movedCount, skippedCount };
  }

  cleanupExpiredLocalProofs(options?: {
    now?: Date;
    forceRetentionDays?: number;
  }): LocalProofCleanupResult {
    const now = options?.now ?? new Date();
    const retentionDays =
      options?.forceRetentionDays ?? this.deps.ledger.getSettings().localProofRetentionDays ?? 30;
    const eligible = this.getEligible(retentionDays, now);
    const eligibleIds = new Set(eligible.map((t) => t.id));

    let skippedProtectedCount = 0;
    for (const tr of this.deps.ledger.listTransfers()) {
      if (tr.archivedPdfPath && tr.archivedPdfPath.trim() && !eligibleIds.has(tr.id)) {
        skippedProtectedCount++;
      }
    }

    let deletedCount = 0;
    let freedBytes = 0;

    for (const tr of eligible) {
      const localPath = tr.archivedPdfPath;
      if (!localPath) continue;

      if (!existsSync(localPath)) {
        this.deps.ledger.clearTransferLocalPdfAfterCleanup?.(tr.id);
        deletedCount++;
        continue;
      }

      const res = this.deps.archiveFs.deleteArchivedProofIfContained(localPath);
      if (res.deleted || !existsSync(localPath)) {
        this.deps.ledger.clearTransferLocalPdfAfterCleanup?.(tr.id);
        deletedCount++;
        freedBytes += res.freedBytes;
      } else {
        skippedProtectedCount++;
      }
    }

    if (deletedCount > 0) {
      const mb = (freedBytes / (1024 * 1024)).toFixed(2);
      this.deps.onAudit?.(
        'info',
        `Curățare locală dovezi: ${deletedCount} fișiere eliminate (${mb} MB eliberați).`
      );
    }

    const remaining = this.deps.archiveFs.getArchiveDiskStats();
    return {
      deletedCount,
      freedBytes,
      skippedProtectedCount,
      remainingFileCount: remaining.fileCount,
      remainingBytes: remaining.totalBytes
    };
  }

  async ensureLocalProofForTransfer(transferId: string): Promise<OpenTransferProofResult> {
    const tr = this.deps.ledger.getTransfer(transferId);
    if (!tr) {
      throw new Error('Transferul solicitat nu a fost găsit.');
    }

    if (tr.archivedPdfPath && existsSync(tr.archivedPdfPath)) {
      return { filePath: tr.archivedPdfPath, source: 'local' };
    }

    const linkedInvoice = this.deps.ledger.getInvoiceByRecordId(
      `${tr.portalAccountId}:${tr.consumptionId}:${tr.invoiceId}`
    );
    const blobId = (tr.portalBlobId?.trim() || linkedInvoice?.documentsBlobId?.trim() || '');
    if (!blobId) {
      throw new Error('Dovada nu este disponibilă nici local, nici pe portalul e-utilitati.');
    }

    for (const ext of CACHE_EXT_CANDIDATES) {
      const candidate = this.deps.archiveFs.getCachedProofPath(blobId, ext);
      if (existsSync(candidate) && hasValidProofMagicBytes(candidate)) {
        return { filePath: candidate, source: 'portal_cache' };
      }
    }

    if (typeof this.deps.portalAdapter.downloadProofBlob !== 'function') {
      throw new Error('Descărcarea dovezii de pe portal nu este disponibilă în această versiune.');
    }

    const portalAccount = this.deps.ledger.getPortalAccount(tr.portalAccountId);
    if (!portalAccount) {
      throw new Error('Contul portalului asociat acestui transfer nu a fost găsit.');
    }

    const password = this.deps.vault.getPortalPassword(tr.portalAccountId);
    if (!password) {
      throw new Error(
        'Parola contului e-utilitati lipsește. Reconectați contul din Setări pentru a descărca dovada.'
      );
    }

    const destPath = this.deps.archiveFs.getCachedProofPath(blobId, '.pdf');
    const downloaded = await this.deps.portalAdapter.downloadProofBlob(
      portalAccount,
      password,
      blobId,
      destPath
    );

    return {
      filePath: downloaded.filePath,
      source: 'portal_cache'
    };
  }
}
