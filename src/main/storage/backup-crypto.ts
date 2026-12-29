/**
 * Encrypted settings, ledger & proof-document backup (`.muntenia-backup`).
 * - Supports decrypting BOTH legacy `MUNTENIA_BACKUP_V1` (JSON UTF-8 + AES-256-GCM)
 *   and new `MUNTENIA_BACKUP_V2` (gzip + AES-256-GCM + scrypt KDF).
 * - Strictly EXCLUDES portal passwords, George User ID, cookies, sessions, private keys,
 *   `customBrowserPath`, URL tokens, and local absolute paths.
 * - On restore:
 *   1) Decrypts & verifies envelope + every embedded document SHA-256 & portable path.
 *   2) Stages all valid docs into `<backupsDir>/restore-staging-<stamp>-<rand>/` and
 *      re-verifies staged SHA-256 BEFORE touching SQLite or `Dovezi/`.
 *   3) Takes mandatory WAL-safe SQLite snapshot `pre-restore-<stamp>.sqlite`.
 *   4) Restores staged docs atomically into `archiveFs` (tracking newly created paths).
 *   5) Merges ledger inside one atomic transaction with `postRestoreSyncRequired: true`.
 *   6) On any failure in step 4 or 5, deletes newly created dest files (leaving pre-existing
 *      files untouched), keeps `safetySnapshotPath`, cleans staging dir, and rethrows.
 */

import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { join, posix } from 'node:path';
import type {
  BackupAdvanceDocumentEntry,
  BackupDocumentEntry,
  BackupExportResult,
  BackupImportPreview,
  BackupImportSummary,
  BackupMode
} from '../../shared/types';
import type {
  BackupPayload,
  BackupPayloadV2,
  IArchiveFs,
  IBackupCrypto,
  ILedgerStore
} from '../interfaces';
import {
  computeSha256Hex,
  decodeBackupEnvelope,
  detectSourcePlatform,
  encodeBackupEnvelope,
  guessBackupDocMimeType,
  isSafePortableRelPath,
  isValidSha256Hex,
  normalizePortableRelPath,
  sanitizeBackupSettings,
  sanitizeBackupTransferForExport,
  writeBackupFileAtomic
} from './backup-format';
import { LATEST_SCHEMA_VERSION } from './ledger-schema';

const POST_RESTORE_SYNC_REASON_RO =
  'Datele au fost restaurate dintr-un backup. Sincronizați portalul și verificați eventualele dovezi lipsă înainte de a iniția plăți noi.';

interface ValidatedEmbeddedDocument {
  transferId: string;
  portableRelPath: string;
  fileName: string;
  mimeType: string;
  sha256: string;
  sizeBytes: number;
  bytes: Buffer;
}

interface EmbeddedDocumentValidationResult {
  validDocs: ValidatedEmbeddedDocument[];
  validByTransferId: Map<string, ValidatedEmbeddedDocument>;
  corruptedTransferIds: Set<string>;
  missingTransferIds: Set<string>;
  warnings: string[];
}

function validateEmbeddedDocuments(payload: BackupPayload): EmbeddedDocumentValidationResult {
  const validDocs: ValidatedEmbeddedDocument[] = [];
  const validByTransferId = new Map<string, ValidatedEmbeddedDocument>();
  const corruptedTransferIds = new Set<string>(
    payload.formatVersion === 2 ? (payload.corruptedDocumentTransferIds ?? []) : []
  );
  const missingTransferIds = new Set<string>(
    payload.formatVersion === 2 ? (payload.missingDocumentTransferIds ?? []) : []
  );
  const warnings: string[] = [];

  if (payload.formatVersion === 2) {
    for (const rawDoc of payload.documents) {
      const transferId = typeof rawDoc?.transferId === 'string' ? rawDoc.transferId : '';
      if (!transferId) {
        warnings.push('Document înglobat fără transferId valid a fost ignorat.');
        continue;
      }

      if (validByTransferId.has(transferId)) {
        warnings.push(`Document duplicat pentru transferul ${transferId} a fost ignorat.`);
        continue;
      }

      const normalizedPath = normalizePortableRelPath(rawDoc.portableRelPath);
      if (!normalizedPath) {
        corruptedTransferIds.add(transferId);
        warnings.push(
          `Documentul pentru transferul ${transferId} are o cale neportabilă/nesigură și a fost ignorat.`
        );
        continue;
      }

      if (!isValidSha256Hex(rawDoc.sha256)) {
        corruptedTransferIds.add(transferId);
        warnings.push(
          `Documentul pentru transferul ${transferId} are un hash SHA-256 invalid și a fost ignorat.`
        );
        continue;
      }

      if (typeof rawDoc.contentB64 !== 'string' || rawDoc.contentB64.length === 0) {
        corruptedTransferIds.add(transferId);
        warnings.push(
          `Documentul pentru transferul ${transferId} nu are conținut valid și a fost ignorat.`
        );
        continue;
      }

      let bytes: Buffer;
      try {
        bytes = Buffer.from(rawDoc.contentB64, 'base64');
      } catch {
        corruptedTransferIds.add(transferId);
        warnings.push(
          `Documentul pentru transferul ${transferId} nu a putut fi decodat din Base64 și a fost ignorat.`
        );
        continue;
      }

      if (
        bytes.byteLength === 0 ||
        (typeof rawDoc.sizeBytes === 'number' &&
          rawDoc.sizeBytes >= 0 &&
          bytes.byteLength !== rawDoc.sizeBytes)
      ) {
        corruptedTransferIds.add(transferId);
        warnings.push(
          `Documentul pentru transferul ${transferId} are dimensiunea coruptă și a fost ignorat.`
        );
        continue;
      }

      const actualSha = computeSha256Hex(bytes);
      const expectedSha = rawDoc.sha256.toLowerCase();
      if (actualSha !== expectedSha) {
        corruptedTransferIds.add(transferId);
        warnings.push(
          `Documentul pentru transferul ${transferId} nu trece verificarea SHA-256 și a fost ignorat.`
        );
        continue;
      }

      const validated: ValidatedEmbeddedDocument = {
        transferId,
        portableRelPath: normalizedPath,
        fileName: posix.basename(normalizedPath),
        mimeType: rawDoc.mimeType || guessBackupDocMimeType(normalizedPath),
        sha256: actualSha,
        sizeBytes: bytes.byteLength,
        bytes
      };
      validDocs.push(validated);
      validByTransferId.set(transferId, validated);
      missingTransferIds.delete(transferId);
      corruptedTransferIds.delete(transferId);
    }
  }

  for (const transfer of payload.transfers) {
    if (!transfer.pdfSha256) continue;
    if (validByTransferId.has(transfer.id)) continue;
    if (corruptedTransferIds.has(transfer.id)) continue;
    missingTransferIds.add(transfer.id);
  }

  return {
    validDocs,
    validByTransferId,
    corruptedTransferIds,
    missingTransferIds,
    warnings
  };
}

export class BackupCrypto implements IBackupCrypto {
  private readonly backupsDir: string;
  private readonly archiveFs?: IArchiveFs;

  constructor(backupsDir: string, archiveFs?: IArchiveFs) {
    this.backupsDir = backupsDir;
    this.archiveFs = archiveFs;
  }

  encryptToFile(payload: BackupPayload, passphrase: string, targetPath: string): void {
    const envelope = encodeBackupEnvelope(payload, passphrase);
    writeBackupFileAtomic(targetPath, JSON.stringify(envelope));
  }

  decryptFromFile(sourcePath: string, passphrase: string): BackupPayload {
    const raw = readFileSync(sourcePath, 'utf8');
    return decodeBackupEnvelope(raw, passphrase);
  }

  exportEncrypted(
    ledger: ILedgerStore,
    passphrase: string,
    targetPath: string,
    options?: { mode?: BackupMode; archiveFs?: IArchiveFs; appVersion?: string }
  ): BackupExportResult {
    const mode: BackupMode = options?.mode ?? 'full';
    const archiveFs = options?.archiveFs ?? this.archiveFs;

    const basePayload = ledger.exportBackupPayload({ formatVersion: 2, mode });
    const liveTransfers = ledger.listTransfers();
    const liveById = new Map(liveTransfers.map((t) => [t.id, t]));

    const documents: BackupDocumentEntry[] = [];
    const advanceDocuments: BackupAdvanceDocumentEntry[] = [];
    const missingDocumentTransferIds: string[] = [];
    const corruptedDocumentTransferIds: string[] = [];
    const warnings: string[] = [];

    if (mode === 'full') {
      for (const transfer of basePayload.transfers) {
        const live = liveById.get(transfer.id);
        const archivedPath = live?.archivedPdfPath ?? null;
        if (!archivedPath) continue;

        if (!archiveFs) {
          missingDocumentTransferIds.push(transfer.id);
          warnings.push(
            `Arhiva de documente nu a fost furnizată; dovada pentru factura ${transfer.invoiceNumber} nu a fost inclusă.`
          );
          continue;
        }

        if (!existsSync(archivedPath)) {
          missingDocumentTransferIds.push(transfer.id);
          warnings.push(
            `Dovada lipsă de pe disc pentru factura ${transfer.invoiceNumber} (${transfer.id}).`
          );
          continue;
        }

        const portableRelPath = archiveFs.toPortableRelativePath?.(archivedPath) ?? null;
        if (!portableRelPath || !isSafePortableRelPath(portableRelPath)) {
          corruptedDocumentTransferIds.push(transfer.id);
          warnings.push(
            `Calea dovezii pentru factura ${transfer.invoiceNumber} este în afara arhivei sau neportabilă; fișierul nu a fost inclus.`
          );
          continue;
        }

        let bytes: Buffer;
        try {
          bytes = readFileSync(archivedPath);
        } catch (err) {
          missingDocumentTransferIds.push(transfer.id);
          warnings.push(
            `Nu s-a putut citi dovada pentru factura ${transfer.invoiceNumber}: ${err instanceof Error ? err.message : String(err)}`
          );
          continue;
        }

        const liveSha256 = computeSha256Hex(bytes);
        if (live?.pdfSha256 && liveSha256.toLowerCase() !== live.pdfSha256.toLowerCase()) {
          corruptedDocumentTransferIds.push(transfer.id);
          warnings.push(
            `Integritate compromisă (SHA-256 diferit) pentru dovada facturii ${transfer.invoiceNumber}; fișierul nu a fost inclus.`
          );
          continue;
        }

        documents.push({
          transferId: transfer.id,
          portableRelPath,
          fileName: posix.basename(portableRelPath),
          mimeType: guessBackupDocMimeType(portableRelPath),
          sha256: liveSha256,
          sizeBytes: bytes.byteLength,
          contentB64: bytes.toString('base64'),
          verifiedAtExport: true
        });
      }

      const advanceRecons =
        basePayload.formatVersion === 2 && Array.isArray(basePayload.advanceReconciliations)
          ? basePayload.advanceReconciliations
          : [];
      for (const recon of advanceRecons) {
        if (!recon.documentRelPath || !archiveFs) continue;
        const normalizedRel = normalizePortableRelPath(recon.documentRelPath);
        if (!normalizedRel) {
          warnings.push(
            `Calea documentului de avans (${recon.id}) este neportabilă și nu a fost inclusă.`
          );
          continue;
        }
        const resolvedPath =
          archiveFs.resolvePortableRelativePath?.(normalizedRel) ?? null;
        if (!resolvedPath || !existsSync(resolvedPath)) {
          warnings.push(
            `Documentul atașat la reperul de avans ${recon.effectiveDate} lipsește de pe disc.`
          );
          continue;
        }
        try {
          const bytes = readFileSync(resolvedPath);
          const liveSha256 = computeSha256Hex(bytes);
          if (
            recon.documentSha256 &&
            liveSha256.toLowerCase() !== recon.documentSha256.toLowerCase()
          ) {
            warnings.push(
              `Integritate compromisă (SHA-256 diferit) pentru documentul de avans ${recon.documentFileName}.`
            );
            continue;
          }
          advanceDocuments.push({
            reconciliationId: recon.id,
            portableRelPath: normalizedRel,
            fileName: posix.basename(normalizedRel),
            mimeType: guessBackupDocMimeType(normalizedRel),
            sha256: liveSha256,
            sizeBytes: bytes.byteLength,
            contentB64: bytes.toString('base64'),
            verifiedAtExport: true
          });
        } catch (err) {
          warnings.push(
            `Nu s-a putut citi documentul de avans ${recon.documentFileName}: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }
    }

    const payloadV2: BackupPayloadV2 = {
      formatVersion: 2,
      schemaVersion:
        basePayload.formatVersion === 2 ? basePayload.schemaVersion : LATEST_SCHEMA_VERSION,
      appVersion:
        options?.appVersion ?? (basePayload.formatVersion === 2 ? basePayload.appVersion : undefined),
      sourcePlatform: detectSourcePlatform(),
      mode,
      exportedAt: basePayload.exportedAt,
      settings: sanitizeBackupSettings(basePayload.settings),
      portalAccounts:
        basePayload.formatVersion === 2 ? basePayload.portalAccounts : undefined,
      locations: basePayload.locations,
      transfers: basePayload.transfers.map(sanitizeBackupTransferForExport),
      documents,
      missingDocumentTransferIds,
      corruptedDocumentTransferIds,
      cashierRequests:
        basePayload.formatVersion === 2 ? basePayload.cashierRequests : undefined,
      cashierSettlements:
        basePayload.formatVersion === 2 ? basePayload.cashierSettlements : undefined,
      importedStatementEntries:
        basePayload.formatVersion === 2 ? basePayload.importedStatementEntries : undefined,
      hiddenInvoices:
        basePayload.formatVersion === 2 ? basePayload.hiddenInvoices : undefined,
      advanceSources:
        basePayload.formatVersion === 2 ? basePayload.advanceSources : undefined,
      advanceAllocations:
        basePayload.formatVersion === 2 ? basePayload.advanceAllocations : undefined,
      advanceReconciliations:
        basePayload.formatVersion === 2 ? basePayload.advanceReconciliations : undefined,
      advanceDocuments: advanceDocuments.length > 0 ? advanceDocuments : undefined
    };

    this.encryptToFile(payloadV2, passphrase, targetPath);

    return {
      exported: true,
      filePath: targetPath,
      recordCount: payloadV2.transfers.length,
      locationCount: payloadV2.locations.length,
      formatVersion: 2,
      mode,
      documentsIncluded: documents.length,
      documentsMissing: missingDocumentTransferIds.length,
      documentsCorrupted: corruptedDocumentTransferIds.length,
      warnings
    };
  }

  /**
   * Strictly READ-ONLY dry run preview: decrypts, validates embedded documents,
   * and computes merge stats/conflicts without mutating SQLite or `Dovezi/`.
   */
  previewImport(
    ledger: ILedgerStore,
    passphrase: string,
    sourcePath: string,
    _options?: { archiveFs?: IArchiveFs }
  ): BackupImportPreview {
    const payload = this.decryptFromFile(sourcePath, passphrase);
    const docValidation = validateEmbeddedDocuments(payload);
    const warnings = [...docValidation.warnings];

    const mergeStats = ledger.previewBackupMerge
      ? ledger.previewBackupMerge(payload)
      : {
          transfersToInsert: payload.transfers.length,
          transfersToUpdate: 0,
          transfersProtectedLocal: 0,
          conflicts: [],
          isOlderThanLocalHistory: false,
          isFreshDevice: ledger.listTransfers().length === 0 && ledger.listLocations().length === 0
        };

    if (docValidation.corruptedTransferIds.size > 0) {
      warnings.push(
        `${docValidation.corruptedTransferIds.size} document(e) din backup sunt corupte sau au căi nesigure și vor fi omise.`
      );
    }
    if (docValidation.missingTransferIds.size > 0) {
      warnings.push(
        `${docValidation.missingTransferIds.size} transfer(e) nu au dovada inclusă în backup și vor necesita recuperare/resincronizare.`
      );
    }
    if (mergeStats.isOlderThanLocalHistory) {
      warnings.push(
        'Backup-ul pare mai vechi decât istoricul local; înregistrările mai noi sau protejate nu vor fi regresate.'
      );
    }

    const hasBlockingConflicts = mergeStats.conflicts.some(
      (c) => c.reason === 'cashier_settlement_divergent'
    );
    if (hasBlockingConflicts) {
      const blockingDetails = mergeStats.conflicts
        .filter((c) => c.reason === 'cashier_settlement_divergent')
        .map((c) => c.detailRo);
      warnings.push(
        'Există conflicte divergente la decontările cu casierul. Restaurarea va fi blocată pentru a preveni dublarea încasărilor.',
        ...blockingDetails
      );
    }

    const requiresPostRestoreSync = payload.transfers.length > 0 || payload.locations.length > 0;

    return {
      formatVersion: payload.formatVersion,
      exportedAt: payload.exportedAt,
      schemaVersion: payload.formatVersion === 2 ? payload.schemaVersion : 1,
      sourcePlatform: payload.formatVersion === 2 ? (payload.sourcePlatform ?? 'unknown') : 'unknown',
      locationsCount: payload.locations.length,
      transfersCount: payload.transfers.length,
      documentsCount: payload.formatVersion === 2 ? payload.documents.length : 0,
      documentsValidCount: docValidation.validDocs.length,
      documentsCorruptedCount: docValidation.corruptedTransferIds.size,
      documentsMissingRefCount: docValidation.missingTransferIds.size,
      transfersToInsert: mergeStats.transfersToInsert,
      transfersToUpdate: mergeStats.transfersToUpdate,
      transfersProtectedLocal: mergeStats.transfersProtectedLocal,
      conflicts: mergeStats.conflicts,
      isOlderThanLocalHistory: mergeStats.isOlderThanLocalHistory,
      isFreshDevice: mergeStats.isFreshDevice,
      requiresPostRestoreSync,
      hasBlockingConflicts,
      warnings
    };
  }

  importEncryptedMerge(
    ledger: ILedgerStore,
    passphrase: string,
    sourcePath: string,
    options?: { archiveFs?: IArchiveFs }
  ): BackupImportSummary {
    const archiveFs = options?.archiveFs ?? this.archiveFs;

    // 1) Decrypt & validate envelope + all embedded documents upfront
    const payload = this.decryptFromFile(sourcePath, passphrase);
    const docValidation = validateEmbeddedDocuments(payload);
    const warnings = [...docValidation.warnings];

    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const rand = randomBytes(6).toString('hex');
    const stagingDir = join(this.backupsDir, `restore-staging-${stamp}-${rand}`);
    let safetySnapshotPath: string | null = null;
    const createdDestPaths: string[] = [];

    const canRestoreDocs =
      (docValidation.validDocs.length > 0 ||
        (payload.formatVersion === 2 &&
          Array.isArray(payload.advanceDocuments) &&
          payload.advanceDocuments.length > 0)) &&
      Boolean(archiveFs && typeof archiveFs.restoreDocumentFromStaging === 'function');

    const validAdvanceDocs: Array<{
      reconciliationId: string;
      portableRelPath: string;
      fileName: string;
      sha256: string;
      bytes: Buffer;
    }> = [];
    if (payload.formatVersion === 2 && Array.isArray(payload.advanceDocuments)) {
      for (const rawDoc of payload.advanceDocuments) {
        const normalizedRel = normalizePortableRelPath(rawDoc?.portableRelPath ?? '');
        if (!rawDoc?.reconciliationId || !normalizedRel || !isValidSha256Hex(rawDoc.sha256)) {
          warnings.push('Document de avans invalid sau cu cale nesigură a fost ignorat.');
          continue;
        }
        try {
          const bytes = Buffer.from(rawDoc.contentB64 ?? '', 'base64');
          const actualSha = computeSha256Hex(bytes);
          if (bytes.byteLength === 0 || actualSha !== rawDoc.sha256.toLowerCase()) {
            warnings.push(
              `Documentul de avans ${rawDoc.fileName || rawDoc.reconciliationId} nu a trecut verificarea SHA-256 și a fost ignorat.`
            );
            continue;
          }
          validAdvanceDocs.push({
            reconciliationId: rawDoc.reconciliationId,
            portableRelPath: normalizedRel,
            fileName: posix.basename(normalizedRel),
            sha256: actualSha,
            bytes
          });
        } catch {
          warnings.push(
            `Documentul de avans ${rawDoc.fileName || rawDoc.reconciliationId} nu a putut fi decodat și a fost ignorat.`
          );
        }
      }
    }

    if (docValidation.validDocs.length > 0 && !canRestoreDocs) {
      warnings.push(
        'Arhiva locală nu este disponibilă pentru restaurarea documentelor; transferurile vor fi marcate fără fișier local.'
      );
      for (const d of docValidation.validDocs) {
        docValidation.missingTransferIds.add(d.transferId);
      }
    }

    try {
      // 2) Stage ALL valid documents first & re-verify SHA-256 on disk (catches ENOSPC early)
      const stagedDocs: Array<{ doc: ValidatedEmbeddedDocument; stagedFilePath: string }> = [];
      const stagedAdvanceDocs: Array<{
        doc: (typeof validAdvanceDocs)[number];
        stagedFilePath: string;
      }> = [];
      if (canRestoreDocs) {
        mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
        for (const doc of docValidation.validDocs) {
          const stagedFilePath = join(stagingDir, `${randomBytes(8).toString('hex')}-${doc.fileName}`);
          try {
            writeFileSync(stagedFilePath, doc.bytes, { mode: 0o600 });
            const stagedBytes = readFileSync(stagedFilePath);
            const stagedSha = computeSha256Hex(stagedBytes);
            if (stagedSha !== doc.sha256) {
              throw new Error(
                `Integritate eșuată în staging pentru transferul ${doc.transferId} (SHA-256 diferit).`
              );
            }
          } catch (err) {
            throw new Error(
              `Nu s-au putut pregăti documentele pentru restaurare (verificați spațiul liber pe disc): ${err instanceof Error ? err.message : String(err)}`
            );
          }
          stagedDocs.push({ doc, stagedFilePath });
        }
        for (const doc of validAdvanceDocs) {
          const stagedFilePath = join(stagingDir, `${randomBytes(8).toString('hex')}-${doc.fileName}`);
          try {
            writeFileSync(stagedFilePath, doc.bytes, { mode: 0o600 });
            const stagedSha = computeSha256Hex(readFileSync(stagedFilePath));
            if (stagedSha !== doc.sha256) {
              throw new Error(
                `Integritate eșuată în staging pentru documentul de avans ${doc.fileName}.`
              );
            }
          } catch (err) {
            throw new Error(
              `Nu s-au putut pregăti documentele de avans pentru restaurare: ${err instanceof Error ? err.message : String(err)}`
            );
          }
          stagedAdvanceDocs.push({ doc, stagedFilePath });
        }
      }

      // 3) Mandatory WAL-safe pre-restore SQLite snapshot
      mkdirSync(this.backupsDir, { recursive: true });
      safetySnapshotPath = join(this.backupsDir, `pre-restore-${stamp}.sqlite`);
      ledger.createWalSnapshot(safetySnapshotPath);

      // 4) Restore staged documents into archiveFs + 5) Merge ledger atomically
      const restoredPathByTransferId = new Map<string, string>();
      let documentsRestored = 0;
      let documentsAlreadyPresent = 0;

      try {
        if (canRestoreDocs && archiveFs?.restoreDocumentFromStaging) {
          for (const { doc, stagedFilePath } of stagedDocs) {
            const restored = archiveFs.restoreDocumentFromStaging({
              stagedFilePath,
              portableRelPath: doc.portableRelPath,
              expectedSha256: doc.sha256
            });
            if (restored.alreadyExisted) {
              documentsAlreadyPresent++;
            } else {
              documentsRestored++;
              createdDestPaths.push(restored.archivedPath);
            }
            restoredPathByTransferId.set(doc.transferId, restored.archivedPath);
          }
          for (const { doc, stagedFilePath } of stagedAdvanceDocs) {
            const restored = archiveFs.restoreDocumentFromStaging({
              stagedFilePath,
              portableRelPath: doc.portableRelPath,
              expectedSha256: doc.sha256
            });
            if (restored.alreadyExisted) {
              documentsAlreadyPresent++;
            } else {
              documentsRestored++;
              createdDestPaths.push(restored.archivedPath);
            }
          }
        }

        const mergeResult = ledger.mergeBackupPayload(payload, {
          restoredPathByTransferId,
          markPostRestoreSyncRequired: true,
          postRestoreSyncReasonRo: POST_RESTORE_SYNC_REASON_RO
        });

        const combinedWarnings = [...warnings, ...mergeResult.warnings];

        return {
          imported: true,
          safetySnapshotPath,
          locationsMerged: mergeResult.locationsMerged,
          transfersInserted: mergeResult.transfersInserted,
          transfersUpdated: mergeResult.transfersUpdated,
          transfersProtectedKept: mergeResult.transfersProtectedKept,
          warnings: combinedWarnings,
          formatVersion: payload.formatVersion,
          documentsRestored,
          documentsAlreadyPresent,
          documentsMissing: docValidation.missingTransferIds.size,
          documentsCorrupted: docValidation.corruptedTransferIds.size,
          conflicts: mergeResult.conflicts ?? [],
          requiresPostRestoreSync: true,
          postRestoreSyncReasonRo: POST_RESTORE_SYNC_REASON_RO
        };
      } catch (err) {
        // 6) Roll back every NEWLY created destination file (never touch pre-existing files)
        for (const destPath of createdDestPaths) {
          try {
            rmSync(destPath, { force: true });
          } catch {
            // Best-effort cleanup of newly created destination files
          }
        }
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(
          `Restaurarea backup-ului a eșuat și modificările au fost anulate (snapshot de siguranță păstrat la ${safetySnapshotPath}): ${detail}`
        );
      }
    } finally {
      // 7) Always clean staging dir
      try {
        rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of restore staging directory
      }
    }
  }
}
