/**
 * Local filesystem manager for staging PDFs and the permanent proof archive:
 * - Staging: `<userData>/staging/<transferId>/proof.pdf` (`0700`)
 * - Archive: `<Documents>/UtilitatiMuntenia/Dovezi/<An>/<Biserica>/...`
 * - Atomic copy (`.tmp` -> rename) + SHA-256 hashing.
 * - TTL staging cleanup NEVER deletes directories belonging to protected
 *   (`PARTIAL_FAILED_*` or `UNKNOWN_PENDING_RECONCILE`) transfers.
 */

import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync
} from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { IArchiveFs } from '../interfaces';
import {
  ALLOWED_BACKUP_DOC_EXTENSIONS,
  isValidSha256Hex,
  normalizePortableRelPath
} from './backup-format';

const ARCHIVE_MONTH_NAMES_RO: Record<string, string> = {
  '01': '01 Ianuarie',
  '02': '02 Februarie',
  '03': '03 Martie',
  '04': '04 Aprilie',
  '05': '05 Mai',
  '06': '06 Iunie',
  '07': '07 Iulie',
  '08': '08 August',
  '09': '09 Septembrie',
  '10': '10 Octombrie',
  '11': '11 Noiembrie',
  '12': '12 Decembrie'
};

const PROVIDER_LEGAL_TOKENS = new Set([
  'SA',
  'SRL',
  'SC',
  'SN',
  'SNC',
  'SCS',
  'SCA',
  'PFA',
  'II',
  'IF',
  'RA'
]);

const PROVIDER_GENERIC_SUFFIXES = new Set([
  'ROMANIA',
  'FURNIZARE',
  'DISTRIBUTIE'
]);

export function formatArchiveMonthFolder(issueDate: string): string {
  const match = /^\d{4}-(\d{2})(?:-\d{2})?/.exec((issueDate ?? '').trim());
  const monthKey = match?.[1] ?? '';
  return ARCHIVE_MONTH_NAMES_RO[monthKey] ?? '00 Necunoscuta';
}

export function formatShortProviderForFilename(providerName: string): string {
  const folded = (providerName ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    // Normalize dotted abbreviations like S.A., S.R.L., S.C., S.N.
    .replace(/\b([A-Za-z])\.(?=[A-Za-z]\.|\s|$)/g, '$1')
    .replace(/\./g, ' ');

  const rawTokens = folded
    .split(/[^A-Za-z0-9]+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);

  if (rawTokens.length === 0) return 'Furnizor';

  // Drop legal entity tokens (SA, SRL, SC, SN, ...) only if brand tokens remain
  const withoutLegal = rawTokens.filter((t) => !PROVIDER_LEGAL_TOKENS.has(t.toUpperCase()));
  const baseTokens = withoutLegal.length > 0 ? withoutLegal : rawTokens;

  // Drop trailing generic words (ROMANIA, FURNIZARE, DISTRIBUTIE) only if >= 1 brand token remains
  const trimmed = [...baseTokens];
  while (trimmed.length > 1 && PROVIDER_GENERIC_SUFFIXES.has(trimmed[trimmed.length - 1]!.toUpperCase())) {
    trimmed.pop();
  }

  const formatted = trimmed.map((tok) => {
    if (/^[A-Z0-9]+$/.test(tok)) {
      if (tok.length <= 3 && (!/[AEIOU]/.test(tok) || /^(?:EON|PPC)$/i.test(tok))) {
        return tok;
      }
      return tok.charAt(0).toUpperCase() + tok.slice(1).toLowerCase();
    }
    return tok.charAt(0).toUpperCase() + tok.slice(1);
  });

  let joined = '';
  for (const tok of formatted) {
    if (!joined) {
      joined = tok.slice(0, 22).replace(/_+$/g, '');
    } else if (joined.length + 1 + tok.length <= 22) {
      joined = `${joined}_${tok}`;
    } else {
      break;
    }
  }
  return joined.length > 0 ? joined : 'Furnizor';
}

export function sanitizeFsSegment(input: string, fallback = 'Necunoscut'): string {
  const normalized = input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9._ -]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+|\.+$/g, '')
    .slice(0, 64);

  return normalized.length > 0 ? normalized : fallback;
}

export class ArchiveFs implements IArchiveFs {
  private readonly stagingRoot: string;
  private readonly archiveRoot: string;
  private readonly backupsDir: string;
  private readonly proofCacheDir: string;

  constructor(options: { userDataDir: string; documentsDir: string }) {
    this.stagingRoot = join(options.userDataDir, 'staging');
    this.archiveRoot = join(options.documentsDir, 'UtilitatiMuntenia', 'Dovezi');
    this.backupsDir = join(options.userDataDir, 'backups');
    this.proofCacheDir = join(options.userDataDir, 'proof-cache');
  }

  getStagingPdfPath(transferId: string): string {
    return join(this.stagingRoot, sanitizeFsSegment(transferId, 'transfer'), 'proof.pdf');
  }

  ensureStagingDir(transferId: string): string {
    const dir = join(this.stagingRoot, sanitizeFsSegment(transferId, 'transfer'));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  getBackupsDir(): string {
    mkdirSync(this.backupsDir, { recursive: true, mode: 0o700 });
    return this.backupsDir;
  }

  getArchiveRoot(): string {
    return this.archiveRoot;
  }

  computeFileSha256(filePath: string): { sha256: string; sizeBytes: number } {
    const data = readFileSync(filePath);
    const sha256 = createHash('sha256').update(data).digest('hex');
    return { sha256, sizeBytes: data.byteLength };
  }

  /**
   * Derives a validated POSIX relative path inside `archiveRoot` from an absolute
   * archived path. Returns `null` if the path escapes `archiveRoot` or fails
   * cross-OS portability checks.
   */
  toPortableRelativePath(archivedPath: string): string | null {
    if (typeof archivedPath !== 'string' || archivedPath.length === 0) return null;
    if (archivedPath.includes('\0')) return null;

    const rootResolved = resolve(this.archiveRoot);
    const targetResolved = resolve(archivedPath);
    const rel = relative(rootResolved, targetResolved);
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      return null;
    }

    const posixRel = rel.split(sep).join('/');
    return normalizePortableRelPath(posixRel);
  }

  /**
   * Atomically restores a verified staged document into `archiveRoot` using its
   * validated POSIX relative path.
   * - Rejects unsafe paths or SHA-256 mismatches before writing anything.
   * - If destination already exists with identical SHA-256 -> returns `alreadyExisted: true`.
   * - If destination name collides with different content -> appends `_<shortHash>` before ext.
   */
  restoreDocumentFromStaging(input: {
    stagedFilePath: string;
    portableRelPath: string;
    expectedSha256: string;
  }): { archivedPath: string; sha256: string; sizeBytes: number; alreadyExisted: boolean } {
    const normalizedRel = normalizePortableRelPath(input.portableRelPath);
    if (!normalizedRel) {
      throw new Error(`Cale de document nesigură sau neportabilă: ${input.portableRelPath}`);
    }

    if (!isValidSha256Hex(input.expectedSha256)) {
      throw new Error('Hash-ul SHA-256 așteptat pentru document este invalid.');
    }

    if (!existsSync(input.stagedFilePath)) {
      throw new Error('Fișierul temporar din staging lipsește.');
    }

    const { sha256, sizeBytes } = this.computeFileSha256(input.stagedFilePath);
    const expectedLower = input.expectedSha256.toLowerCase();
    if (sha256.toLowerCase() !== expectedLower) {
      throw new Error(
        `Verificarea integrității SHA-256 a eșuat pentru documentul ${normalizedRel}.`
      );
    }

    const rootResolved = resolve(this.archiveRoot);
    const segments = normalizedRel.split('/');

    const assertContained = (candidate: string): string => {
      const resolvedCandidate = resolve(candidate);
      const relCheck = relative(rootResolved, resolvedCandidate);
      if (!relCheck || relCheck === '..' || relCheck.startsWith(`..${sep}`) || isAbsolute(relCheck)) {
        throw new Error(`Calea țintă iese din directorul arhivei: ${normalizedRel}`);
      }
      return resolvedCandidate;
    };

    let targetPath = assertContained(join(rootResolved, ...segments));
    const targetDir = dirname(targetPath);
    mkdirSync(targetDir, { recursive: true });

    if (existsSync(targetPath)) {
      const existing = this.computeFileSha256(targetPath);
      if (existing.sha256.toLowerCase() === expectedLower) {
        return { archivedPath: targetPath, sha256, sizeBytes, alreadyExisted: true };
      }

      const ext = extname(targetPath);
      const base = targetPath.slice(0, targetPath.length - ext.length);
      const candidate8 = assertContained(`${base}_${expectedLower.slice(0, 8)}${ext}`);
      if (existsSync(candidate8)) {
        const existing8 = this.computeFileSha256(candidate8);
        if (existing8.sha256.toLowerCase() === expectedLower) {
          return { archivedPath: candidate8, sha256, sizeBytes, alreadyExisted: true };
        }
        targetPath = assertContained(`${base}_${expectedLower.slice(0, 16)}${ext}`);
        if (existsSync(targetPath)) {
          const existing16 = this.computeFileSha256(targetPath);
          if (existing16.sha256.toLowerCase() === expectedLower) {
            return { archivedPath: targetPath, sha256, sizeBytes, alreadyExisted: true };
          }
          targetPath = assertContained(`${base}_${expectedLower}${ext}`);
        }
      } else {
        targetPath = candidate8;
      }
    }

    const tmpPath = `${targetPath}.tmp`;
    try {
      copyFileSync(input.stagedFilePath, tmpPath);
      renameSync(tmpPath, targetPath);
    } catch (err) {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // Best-effort cleanup of temp file
      }
      throw err;
    }

    return { archivedPath: targetPath, sha256, sizeBytes, alreadyExisted: false };
  }

  archiveProofPdf(input: {
    sourceFilePath: string;
    issueDate: string;
    locationName: string;
    providerName: string;
    invoiceNumber: string;
    bankOrderId?: string | null;
  }): { archivedPath: string; sha256: string; sizeBytes: number } {
    const year = /^\d{4}/.test(input.issueDate)
      ? input.issueDate.slice(0, 4)
      : String(new Date().getFullYear());
    const churchFolder = sanitizeFsSegment(input.locationName, 'Biserica');
    const monthFolder = formatArchiveMonthFolder(input.issueDate);
    const targetDir = join(this.archiveRoot, year, churchFolder, monthFolder);
    mkdirSync(targetDir, { recursive: true });

    const ext = extname(input.sourceFilePath).toLowerCase() || '.pdf';
    const providerPart = formatShortProviderForFilename(input.providerName);
    const invoicePart = sanitizeFsSegment(input.invoiceNumber, 'Factura').replace(/\s+/g, '_');

    let fileName = `${providerPart}_${invoicePart}${ext}`;
    let targetPath = join(targetDir, fileName);

    const { sha256, sizeBytes } = this.computeFileSha256(input.sourceFilePath);

    // Avoid silently clobbering a different archived file with the same name
    if (existsSync(targetPath)) {
      const existing = this.computeFileSha256(targetPath);
      if (existing.sha256 !== sha256) {
        const shortHash = sha256.slice(0, 8);
        fileName = `${providerPart}_${invoicePart}_${shortHash}${ext}`;
        targetPath = join(targetDir, fileName);
      } else {
        return { archivedPath: targetPath, sha256, sizeBytes };
      }
    }

    const tmpPath = `${targetPath}.tmp`;
    copyFileSync(input.sourceFilePath, tmpPath);
    renameSync(tmpPath, targetPath);

    return { archivedPath: targetPath, sha256, sizeBytes };
  }

  /**
   * Resolves a validated portable POSIX relative path strictly inside `archiveRoot`.
   * Returns `null` if invalid or escaping `archiveRoot`.
   */
  resolvePortableRelativePath(portableRelPath: string): string | null {
    const normalizedRel = normalizePortableRelPath(portableRelPath);
    if (!normalizedRel) return null;
    const rootResolved = resolve(this.archiveRoot);
    const candidate = resolve(join(rootResolved, ...normalizedRel.split('/')));
    const rel = relative(rootResolved, candidate);
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      return null;
    }
    return candidate;
  }

  /**
   * Archives a Conference accounting reconciliation table or advance document
   * inside `Dovezi/Avansuri/<Year>/<Location>/` with atomic `.tmp` -> rename.
   */
  archiveAdvanceDocument(input: {
    sourceFilePath: string;
    effectiveDate: string;
    locationName: string;
    providerName?: string;
  }): {
    archivedPath: string;
    portableRelPath: string;
    fileName: string;
    sha256: string;
    sizeBytes: number;
  } {
    if (!existsSync(input.sourceFilePath)) {
      throw new Error('Fișierul atașat nu mai există la locația indicată.');
    }
    const ext = extname(input.sourceFilePath).toLowerCase();
    if (!ALLOWED_BACKUP_DOC_EXTENSIONS.has(ext)) {
      throw new Error(
        'Format de fișier nesuportat pentru tabelul contabilității. Acceptăm PDF, Excel (.xlsx, .xls), CSV sau imagini (JPG, PNG).'
      );
    }
    const stats = statSync(input.sourceFilePath);
    if (stats.size <= 0) {
      throw new Error('Fișierul selectat este gol.');
    }
    if (stats.size > 16 * 1024 * 1024) {
      throw new Error('Fișierul atașat depășește limita maximă de 16 MB.');
    }

    const year = /^\d{4}/.test(input.effectiveDate)
      ? input.effectiveDate.slice(0, 4)
      : String(new Date().getFullYear());
    const datePrefix = /^\d{4}-\d{2}-\d{2}$/.test(input.effectiveDate)
      ? input.effectiveDate
      : new Date().toISOString().slice(0, 10);
    const churchFolder = sanitizeFsSegment(input.locationName, 'Biserica');
    const targetDir = join(this.archiveRoot, 'Avansuri', year, churchFolder);
    mkdirSync(targetDir, { recursive: true });

    const origBase = basename(input.sourceFilePath, ext);
    const safeBase = sanitizeFsSegment(
      origBase || (input.providerName ? `Tabel_${input.providerName}` : 'Tabel_contabilitate'),
      'Tabel_contabilitate'
    ).replace(/\s+/g, '_');

    const { sha256, sizeBytes } = this.computeFileSha256(input.sourceFilePath);
    let fileName = `${datePrefix}_${safeBase}${ext}`;
    let targetPath = join(targetDir, fileName);

    if (existsSync(targetPath)) {
      const existing = this.computeFileSha256(targetPath);
      if (existing.sha256.toLowerCase() !== sha256.toLowerCase()) {
        fileName = `${datePrefix}_${safeBase}_${sha256.slice(0, 8)}${ext}`;
        targetPath = join(targetDir, fileName);
      } else {
        const portableRelPath = this.toPortableRelativePath(targetPath);
        if (!portableRelPath) {
          throw new Error('Calea documentului arhivat nu a putut fi validată.');
        }
        return { archivedPath: targetPath, portableRelPath, fileName, sha256, sizeBytes };
      }
    }

    const tmpPath = `${targetPath}.tmp`;
    copyFileSync(input.sourceFilePath, tmpPath);
    renameSync(tmpPath, targetPath);

    const portableRelPath = this.toPortableRelativePath(targetPath);
    if (!portableRelPath) {
      throw new Error('Calea documentului arhivat nu a putut fi validată.');
    }
    return { archivedPath: targetPath, portableRelPath, fileName, sha256, sizeBytes };
  }

  /**
   * Removes expired staging directories older than `ttlHours` (default 72h),
   * strictly skipping any transfer ID in `activeProtectedTransferIds`
   * (`PARTIAL_FAILED_*`, `UNKNOWN_PENDING_RECONCILE`, or in-flight transfers).
   */
  cleanupExpiredStaging(activeProtectedTransferIds: Set<string>, ttlHours = 72): number {
    if (!existsSync(this.stagingRoot)) return 0;

    const protectedSanitized = new Set(
      Array.from(activeProtectedTransferIds, (id) => sanitizeFsSegment(id, 'transfer'))
    );
    const cutoffMs = Date.now() - ttlHours * 60 * 60 * 1000;
    let removed = 0;

    for (const entry of readdirSync(this.stagingRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (protectedSanitized.has(entry.name)) continue;

      const fullPath = join(this.stagingRoot, entry.name);
      try {
        const stats = statSync(fullPath);
        if (stats.mtimeMs < cutoffMs) {
          rmSync(fullPath, { recursive: true, force: true });
          removed++;
        }
      } catch {
        // Ignore transient FS errors during cleanup
      }
    }
    return removed;
  }

  getProofCacheDir(): string {
    mkdirSync(this.proofCacheDir, { recursive: true, mode: 0o700 });
    return this.proofCacheDir;
  }

  getCachedProofPath(blobId: string, ext = '.pdf'): string {
    const safeBlob = sanitizeFsSegment(blobId, 'proof');
    const rawExt = ext.trim().toLowerCase();
    const withDot = rawExt.startsWith('.') ? rawExt : `.${rawExt}`;
    const allowed = new Set(['.pdf', '.jpg', '.jpeg', '.png']);
    const normalizedExt = allowed.has(withDot) ? withDot : '.pdf';
    return join(this.getProofCacheDir(), `${safeBlob}${normalizedExt}`);
  }

  cleanupProofCache(maxAgeMs = 86_400_000): number {
    if (!existsSync(this.proofCacheDir)) return 0;

    const removeAll = maxAgeMs <= 0;
    const cutoffMs = Date.now() - maxAgeMs;
    let removed = 0;

    for (const entry of readdirSync(this.proofCacheDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const fullPath = join(this.proofCacheDir, entry.name);
      try {
        const stats = statSync(fullPath);
        if (removeAll || stats.mtimeMs < cutoffMs) {
          rmSync(fullPath, { force: true });
          removed++;
        }
      } catch {
        // Ignore transient FS errors during cache cleanup
      }
    }
    return removed;
  }

  deleteArchivedProofIfContained(archivedPath: string): { deleted: boolean; freedBytes: number } {
    const rel = this.toPortableRelativePath(archivedPath);
    if (!rel) return { deleted: false, freedBytes: 0 };

    const rootResolved = resolve(this.archiveRoot);
    const targetResolved = resolve(archivedPath);
    if (!existsSync(targetResolved)) return { deleted: false, freedBytes: 0 };

    let freedBytes = 0;
    try {
      const stats = statSync(targetResolved);
      if (!stats.isFile()) return { deleted: false, freedBytes: 0 };
      freedBytes = stats.size;
      rmSync(targetResolved, { force: false });
    } catch {
      return { deleted: false, freedBytes: 0 };
    }

    // Prune empty parent directories walking up to (never deleting) archiveRoot
    let currentDir = dirname(targetResolved);
    while (currentDir !== rootResolved) {
      const relDir = relative(rootResolved, currentDir);
      if (!relDir || relDir === '..' || relDir.startsWith(`..${sep}`) || isAbsolute(relDir)) {
        break;
      }
      try {
        const remaining = readdirSync(currentDir);
        if (remaining.length > 0) break;
        rmdirSync(currentDir);
      } catch {
        break;
      }
      currentDir = dirname(currentDir);
    }

    return { deleted: true, freedBytes };
  }

  getArchiveDiskStats(): { fileCount: number; totalBytes: number } {
    if (!existsSync(this.archiveRoot)) return { fileCount: 0, totalBytes: 0 };

    let fileCount = 0;
    let totalBytes = 0;

    const walk = (dir: string): void => {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const fullPath = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(fullPath);
        } else if (entry.isFile()) {
          try {
            totalBytes += statSync(fullPath).size;
            fileCount++;
          } catch {
            // Skip unreadable or concurrently deleted file
          }
        }
      }
    };

    walk(this.archiveRoot);
    return { fileCount, totalBytes };
  }
}
