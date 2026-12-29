/**
 * Cross-OS portable backup format helpers:
 * - Strict POSIX relative path validation/normalization (macOS + Windows safe)
 * - Deep secret & local-path sanitization before serialization
 * - Envelope encode/decode supporting both legacy `MUNTENIA_BACKUP_V1` (AES-256-GCM)
 *   and new `MUNTENIA_BACKUP_V2` (gzip + AES-256-GCM + scrypt KDF)
 * - Atomic `.tmp` -> rename writes
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, posix, win32 } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import type {
  AppSettings,
  BackupSourcePlatform,
  PaymentTransfer
} from '../../shared/types';
import type { BackupPayload, BackupPayloadV1, BackupPayloadV2 } from '../interfaces';

export const BACKUP_MAGIC_V1 = 'MUNTENIA_BACKUP_V1';
export const BACKUP_MAGIC_V2 = 'MUNTENIA_BACKUP_V2';

const SALT_BYTES = 16;
const IV_BYTES = 12;
const KEY_BYTES = 32;
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 } as const;
const MAX_DECOMPRESSED_BYTES = 256 * 1024 * 1024; // 256 MiB bomb guard

export const ALLOWED_BACKUP_DOC_EXTENSIONS: ReadonlySet<string> = new Set([
  '.pdf',
  '.jpg',
  '.jpeg',
  '.png',
  '.bmp',
  '.tiff',
  '.tif',
  '.xlsx',
  '.xls',
  '.csv'
]);

const WINDOWS_RESERVED_BASENAMES = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  'COM1',
  'COM2',
  'COM3',
  'COM4',
  'COM5',
  'COM6',
  'COM7',
  'COM8',
  'COM9',
  'LPT1',
  'LPT2',
  'LPT3',
  'LPT4',
  'LPT5',
  'LPT6',
  'LPT7',
  'LPT8',
  'LPT9'
]);

const WINDOWS_FORBIDDEN_CHARS_RE = /[<>:"|?*]/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const DRIVE_LETTER_RE = /^[a-zA-Z]:/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;

const SECRET_KEY_RE =
  /password|passwd|passphrase|secret|token|cookie|session|private.?key|privkey|vault|george.?user|api.?key|auth.?header|authorization|bearer|credential|stored.?george/i;

const SAFE_SETTINGS_KEYS = new Set<keyof AppSettings>([
  'defaultSourceIban',
  'defaultSourceLabel',
  'allowedConferenceIbans',
  'amountWarningBani',
  'amountHardBlockBani',
  'whatsappMode',
  'proofTemplateTu',
  'proofTemplatePolite',
  'reimbursementTemplateTu',
  'reimbursementTemplatePolite',
  'advanceRequestTemplateTu',
  'advanceRequestTemplatePolite',
  'remoteManifestEnabled',
  'remoteManifestUrl',
  'localProofRetentionDays',
  'activePortalAccountId',
  'sourceIbanByAccountId',
  'invoicesGroupBy',
  'locationOrderByAccount'
]);

export interface EncryptedBackupEnvelopeV1 {
  magic: typeof BACKUP_MAGIC_V1;
  kdf: 'scrypt';
  saltB64: string;
  ivB64: string;
  tagB64: string;
  ciphertextB64: string;
}

export interface EncryptedBackupEnvelopeV2 {
  magic: typeof BACKUP_MAGIC_V2;
  formatVersion: 2;
  kdf: 'scrypt';
  compression: 'gzip';
  cipher: 'aes-256-gcm';
  saltB64: string;
  ivB64: string;
  tagB64: string;
  ciphertextB64: string;
}

export type EncryptedBackupEnvelope = EncryptedBackupEnvelopeV1 | EncryptedBackupEnvelopeV2;

export function detectSourcePlatform(platform: NodeJS.Platform = process.platform): BackupSourcePlatform {
  if (platform === 'darwin') return 'macos';
  if (platform === 'win32') return 'windows';
  if (platform === 'linux') return 'linux';
  return 'unknown';
}

export function isValidSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && SHA256_HEX_RE.test(value);
}

export function computeSha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

export function guessBackupDocMimeType(filePathOrExt: string): string {
  const lower = filePathOrExt.toLowerCase();
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.bmp')) return 'image/bmp';
  if (lower.endsWith('.tiff') || lower.endsWith('.tif')) return 'image/tiff';
  if (lower.endsWith('.xlsx')) {
    return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  }
  if (lower.endsWith('.xls')) return 'application/vnd.ms-excel';
  if (lower.endsWith('.csv')) return 'text/csv';
  return 'application/octet-stream';
}

/**
 * Pure cross-OS validator & normalizer for POSIX relative document paths stored in backups.
 * Returns normalized NFC POSIX path if strictly safe, otherwise `null`.
 */
export function normalizePortableRelPath(rawPath: string): string | null {
  if (typeof rawPath !== 'string' || rawPath.length === 0) return null;
  if (CONTROL_CHARS_RE.test(rawPath)) return null;
  if (rawPath.includes('\\')) return null;
  if (rawPath.startsWith('/')) return null;
  if (DRIVE_LETTER_RE.test(rawPath)) return null;

  const nfc = rawPath.normalize('NFC');
  const rawSegments = nfc.split('/');
  if (rawSegments.length === 0) return null;

  for (const seg of rawSegments) {
    if (seg.length === 0) return null; // rejects leading, trailing, or double slashes
    if (seg === '.' || seg === '..') return null;
    if (WINDOWS_FORBIDDEN_CHARS_RE.test(seg)) return null;
    if (seg.endsWith('.') || seg.endsWith(' ')) return null; // invalid on Windows

    const dotIdx = seg.indexOf('.');
    const baseWithoutExt = (dotIdx === -1 ? seg : seg.slice(0, dotIdx)).toUpperCase();
    if (WINDOWS_RESERVED_BASENAMES.has(baseWithoutExt)) return null;
  }

  const fileName = rawSegments[rawSegments.length - 1]!;
  const lastDot = fileName.lastIndexOf('.');
  if (lastDot <= 0 || lastDot === fileName.length - 1) return null;
  const ext = fileName.slice(lastDot).toLowerCase();
  if (!ALLOWED_BACKUP_DOC_EXTENSIONS.has(ext)) return null;

  return rawSegments.join('/');
}

export function isSafePortableRelPath(rawPath: string): boolean {
  return normalizePortableRelPath(rawPath) !== null;
}

/**
 * Strips credentials, query strings, and fragments from a remote manifest URL so
 * bearer tokens or signed query parameters never enter backup plaintext.
 */
function sanitizeManifestUrl(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return '';
  }
}

function scrubSecretsDeep<T>(value: T): T {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    return value.map((item) => scrubSecretsDeep(item)) as unknown as T;
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY_RE.test(key)) continue;
      if (key === 'customBrowserPath') continue;
      out[key] = scrubSecretsDeep(val);
    }
    return out as T;
  }
  return value;
}

/**
 * Produces a strictly allowlisted, secret-free settings object for backup export.
 */
export function sanitizeBackupSettings(settings: Partial<AppSettings>): Partial<AppSettings> {
  const clean: Record<string, unknown> = {};
  const input = settings as Record<string, unknown>;

  for (const key of SAFE_SETTINGS_KEYS) {
    if (!(key in input) || input[key] === undefined) continue;
    if (key === 'remoteManifestUrl') {
      clean[key] = sanitizeManifestUrl(input[key]);
      continue;
    }
    clean[key] = scrubSecretsDeep(input[key]);
  }

  return scrubSecretsDeep(clean) as Partial<AppSettings>;
}

/**
 * Strips all local absolute paths and any unexpected secret-shaped keys from a transfer
 * before embedding it in backup plaintext.
 */
export function sanitizeBackupTransferForExport(transfer: PaymentTransfer): PaymentTransfer {
  const scrubbed = scrubSecretsDeep({ ...transfer }) as PaymentTransfer;
  scrubbed.archivedPdfPath = null;
  scrubbed.stagingPdfPath = null;
  return scrubbed;
}

function sanitizeFileNameOnly(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return posix.basename(win32.basename(raw.trim()));
}

export function sanitizeBackupPayload(payload: BackupPayload): BackupPayload {
  const cleanSettings = sanitizeBackupSettings(payload.settings ?? {});
  const cleanLocations = payload.locations.map((loc) => scrubSecretsDeep({ ...loc }));
  const cleanTransfers = payload.transfers.map((t) => sanitizeBackupTransferForExport(t));

  if (payload.formatVersion === 2) {
    const cleanV2: BackupPayloadV2 = {
      formatVersion: 2,
      schemaVersion: payload.schemaVersion,
      appVersion: payload.appVersion,
      sourcePlatform: payload.sourcePlatform ?? 'unknown',
      mode: payload.mode,
      exportedAt: payload.exportedAt,
      settings: cleanSettings,
      portalAccounts: Array.isArray(payload.portalAccounts)
        ? payload.portalAccounts.map((a) => ({
            id: String(a.id),
            label: String(a.label),
            kind: a.kind === 'personal' ? 'personal' : 'biserici'
          }))
        : undefined,
      locations: cleanLocations,
      transfers: cleanTransfers,
      documents: payload.documents.map((d) => ({ ...d })),
      missingDocumentTransferIds: payload.missingDocumentTransferIds
        ? [...payload.missingDocumentTransferIds]
        : undefined,
      corruptedDocumentTransferIds: payload.corruptedDocumentTransferIds
        ? [...payload.corruptedDocumentTransferIds]
        : undefined,
      cashierRequests: Array.isArray(payload.cashierRequests)
        ? payload.cashierRequests.map((r) => scrubSecretsDeep({ ...r }))
        : undefined,
      cashierSettlements: Array.isArray(payload.cashierSettlements)
        ? payload.cashierSettlements.map((s) => ({
            ...scrubSecretsDeep({ ...s }),
            allocations: Array.isArray(s.allocations)
              ? s.allocations.map((a) => scrubSecretsDeep({ ...a }))
              : []
          }))
        : undefined,
      importedStatementEntries: Array.isArray(payload.importedStatementEntries)
        ? payload.importedStatementEntries.map((e) => ({
            ...scrubSecretsDeep({ ...e }),
            sourceFileName: sanitizeFileNameOnly(e.sourceFileName)
          }))
        : undefined,
      hiddenInvoices: Array.isArray(payload.hiddenInvoices)
        ? payload.hiddenInvoices.map((h) => scrubSecretsDeep({ ...h }))
        : undefined,
      advanceSources: Array.isArray(payload.advanceSources)
        ? payload.advanceSources.map((s) => scrubSecretsDeep({ ...s }))
        : undefined,
      advanceAllocations: Array.isArray(payload.advanceAllocations)
        ? payload.advanceAllocations.map((a) => scrubSecretsDeep({ ...a }))
        : undefined,
      advanceReconciliations: Array.isArray(payload.advanceReconciliations)
        ? payload.advanceReconciliations.map((r) => {
            const cleaned = scrubSecretsDeep({ ...r });
            return {
              ...cleaned,
              documentRelPath:
                cleaned.documentRelPath && typeof cleaned.documentRelPath === 'string'
                  ? normalizePortableRelPath(cleaned.documentRelPath)
                  : null,
              documentFileName: sanitizeFileNameOnly(cleaned.documentFileName ?? '')
            };
          })
        : undefined,
      advanceDocuments: Array.isArray(payload.advanceDocuments)
        ? payload.advanceDocuments.map((d) => ({ ...d }))
        : undefined
    };
    return cleanV2;
  }

  const cleanV1: BackupPayloadV1 = {
    formatVersion: 1,
    exportedAt: payload.exportedAt,
    settings: cleanSettings,
    locations: cleanLocations,
    transfers: cleanTransfers
  };
  return cleanV1;
}

export function assertBackupPassphrase(passphrase: string): void {
  if (typeof passphrase !== 'string' || passphrase.length < 8) {
    throw new Error('Parola pentru backup trebuie să aibă cel puțin 8 caractere.');
  }
}

export function encodeBackupEnvelope(
  payload: BackupPayload,
  passphrase: string
): EncryptedBackupEnvelope {
  assertBackupPassphrase(passphrase);

  const cleanPayload = sanitizeBackupPayload(payload);
  const jsonBytes = Buffer.from(JSON.stringify(cleanPayload), 'utf8');

  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const key = scryptSync(passphrase, salt, KEY_BYTES, SCRYPT_PARAMS);

  const cipher = createCipheriv('aes-256-gcm', key, iv);

  if (cleanPayload.formatVersion === 2) {
    const compressed = gzipSync(jsonBytes);
    const ciphertext = Buffer.concat([cipher.update(compressed), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      magic: BACKUP_MAGIC_V2,
      formatVersion: 2,
      kdf: 'scrypt',
      compression: 'gzip',
      cipher: 'aes-256-gcm',
      saltB64: salt.toString('base64'),
      ivB64: iv.toString('base64'),
      tagB64: tag.toString('base64'),
      ciphertextB64: ciphertext.toString('base64')
    };
  }

  const ciphertext = Buffer.concat([cipher.update(jsonBytes), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    magic: BACKUP_MAGIC_V1,
    kdf: 'scrypt',
    saltB64: salt.toString('base64'),
    ivB64: iv.toString('base64'),
    tagB64: tag.toString('base64'),
    ciphertextB64: ciphertext.toString('base64')
  };
}

export function decodeBackupEnvelope(raw: string, passphrase: string): BackupPayload {
  assertBackupPassphrase(passphrase);

  let envelope: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not an object');
    }
    envelope = parsed as Record<string, unknown>;
  } catch {
    throw new Error('Fișierul de backup nu este într-un format valid.');
  }

  const isV1 = envelope.magic === BACKUP_MAGIC_V1;
  const isV2 = envelope.magic === BACKUP_MAGIC_V2;
  if ((!isV1 && !isV2) || envelope.kdf !== 'scrypt') {
    throw new Error('Fișierul selectat nu este un backup MunPay compatibil.');
  }
  const saltB64 = envelope.saltB64;
  const ivB64 = envelope.ivB64;
  const tagB64 = envelope.tagB64;
  const ciphertextB64 = envelope.ciphertextB64;
  if (
    typeof saltB64 !== 'string' ||
    typeof ivB64 !== 'string' ||
    typeof tagB64 !== 'string' ||
    typeof ciphertextB64 !== 'string'
  ) {
    throw new Error('Fișierul de backup este incomplet sau corupt.');
  }
  if (isV2 && envelope.compression !== undefined && envelope.compression !== 'gzip') {
    throw new Error('Metoda de compresie a backup-ului nu este suportată.');
  }
  if (isV2 && envelope.cipher !== undefined && envelope.cipher !== 'aes-256-gcm') {
    throw new Error('Algoritmul de criptare al backup-ului nu este suportat.');
  }

  const salt = Buffer.from(saltB64, 'base64');
  const iv = Buffer.from(ivB64, 'base64');
  const tag = Buffer.from(tagB64, 'base64');
  const ciphertext = Buffer.from(ciphertextB64, 'base64');
  const key = scryptSync(passphrase, salt, KEY_BYTES, SCRYPT_PARAMS);

  let decrypted: Buffer;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new Error('Parola introdusă este incorectă sau fișierul de backup a fost modificat.');
  }

  let plaintext: string;
  if (isV2) {
    try {
      plaintext = gunzipSync(decrypted, { maxOutputLength: MAX_DECOMPRESSED_BYTES }).toString('utf8');
    } catch {
      throw new Error('Conținutul comprimat al backup-ului este corupt sau depășește limita de siguranță.');
    }
  } else {
    plaintext = decrypted.toString('utf8');
  }

  let payload: BackupPayload;
  try {
    payload = JSON.parse(plaintext) as BackupPayload;
  } catch {
    throw new Error('Conținutul backup-ului nu este JSON valid.');
  }

  if (
    !payload ||
    typeof payload !== 'object' ||
    !Array.isArray(payload.locations) ||
    !Array.isArray(payload.transfers)
  ) {
    throw new Error('Conținutul backup-ului este invalid.');
  }

  if (isV1 && payload.formatVersion !== 1) {
    throw new Error('Versiunea internă a backup-ului V1 este invalidă.');
  }
  if (isV2 && (payload.formatVersion !== 2 || !Array.isArray(payload.documents))) {
    throw new Error('Conținutul backup-ului V2 este invalid.');
  }
  if (isV2 && payload.formatVersion === 2) {
    if (payload.cashierRequests !== undefined && !Array.isArray(payload.cashierRequests)) {
      throw new Error('Secțiunea cashierRequests din backup-ul V2 este invalidă.');
    }
    if (payload.cashierSettlements !== undefined && !Array.isArray(payload.cashierSettlements)) {
      throw new Error('Secțiunea cashierSettlements din backup-ul V2 este invalidă.');
    }
    if (Array.isArray(payload.cashierSettlements)) {
      for (const s of payload.cashierSettlements) {
        if (!s || typeof s !== 'object' || (s.allocations !== undefined && !Array.isArray(s.allocations))) {
          throw new Error('O decontare din backup-ul V2 are o structură invalidă.');
        }
      }
    }
    if (
      payload.importedStatementEntries !== undefined &&
      !Array.isArray(payload.importedStatementEntries)
    ) {
      throw new Error('Secțiunea importedStatementEntries din backup-ul V2 este invalidă.');
    }
    if (payload.hiddenInvoices !== undefined && !Array.isArray(payload.hiddenInvoices)) {
      throw new Error('Secțiunea hiddenInvoices din backup-ul V2 este invalidă.');
    }
    if (payload.advanceSources !== undefined && !Array.isArray(payload.advanceSources)) {
      throw new Error('Secțiunea advanceSources din backup-ul V2 este invalidă.');
    }
    if (payload.advanceAllocations !== undefined && !Array.isArray(payload.advanceAllocations)) {
      throw new Error('Secțiunea advanceAllocations din backup-ul V2 este invalidă.');
    }
    if (
      payload.advanceReconciliations !== undefined &&
      !Array.isArray(payload.advanceReconciliations)
    ) {
      throw new Error('Secțiunea advanceReconciliations din backup-ul V2 este invalidă.');
    }
    if (payload.advanceDocuments !== undefined && !Array.isArray(payload.advanceDocuments)) {
      throw new Error('Secțiunea advanceDocuments din backup-ul V2 este invalidă.');
    }
  }

  return payload;
}

export function writeBackupFileAtomic(targetPath: string, content: string): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp`;
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Best-effort cleanup of temp file
    }
    throw err;
  }
}
