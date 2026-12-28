/**
 * Regression test suite covering all Astra 5517bc9 bank verification, reconciliation,
 * PDF strict verification, date separation, SQLite restart recovery, and UI clarity findings.
 *
 * Strictly synthetic data, in-memory PDF generators, temporary SQLite databases, zero real
 * accounts/IBANs/names, zero external network requests.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { deflateSync } from 'node:zlib';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { BrowserContext, Page } from 'playwright-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MUNTENIA_CONFERENCE_BENEFICIARY, MUNTENIA_CONFERENCE_IBAN } from '../src/shared/iban';
import type { SelectorManifest } from '../src/shared/selector-schema';
import type {
  ChurchLocation,
  InvoiceRecord,
  PaymentTransfer,
  ReconciliationItem
} from '../src/shared/types';
import { BcrGeorgeAdapter } from '../src/main/adapters/bank/bcr-george';
import {
  DiagnosticRedactor,
  PaymentOrchestrator,
  PdfVerifier,
  ReportsService,
  verifyExpandedDrRowForImageReceiptModal,
  verifyOfficialModalDom
} from '../src/main/core';
import { hasOutOfWindowOperationDate } from '../src/main/core/transaction-matcher';
import type {
  IBcrGeorgeAdapter,
  IManualAttachAdapter,
  IPortalAdapter,
  ISelectorManifestService,
  IWhatsAppMessenger
} from '../src/main/interfaces';
import {
  ArchiveFs,
  LedgerStore,
  SecretVault,
  type SafeStorageBackend
} from '../src/main/storage';
import { LATEST_SCHEMA_VERSION } from '../src/main/storage/ledger-schema';
import { ReconcileBanner } from '../src/renderer/src/components/ReconcileBanner';
import { IstoricDoveziScreen } from '../src/renderer/src/screens/IstoricDoveziScreen';

const SYNTH_SOURCE_IBAN = 'RO49AAAA1B31007593840000';
const SYNTH_DEST_IBAN = MUNTENIA_CONFERENCE_IBAN;
const SYNTH_GEORGE_USER = '77441122';
const SYNTH_PORTAL_PASS = 'synth-pass-not-real';
const SYNTH_PHONE = '+40741000999';
const SYNTH_REF = 'FURNIZOR/8801/REC-01';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'um-audit-reg-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// In-memory synthetic PDF builders (spec-compliant PDF 1.6 with exact xref)
// ---------------------------------------------------------------------------

function assemblePdfFromObjects(objects: Array<string | Buffer>): Buffer {
  const header = Buffer.from('%PDF-1.6\n%\xE2\xE3\xCF\xD3\n', 'binary');
  const chunks: Buffer[] = [header];
  const offsets: number[] = [0];
  let byteOffset = header.byteLength;

  for (let i = 0; i < objects.length; i++) {
    offsets.push(byteOffset);
    const objBody = objects[i]!;
    const headBuf = Buffer.from(`${i + 1} 0 obj\n`, 'latin1');
    const bodyBuf = Buffer.isBuffer(objBody) ? objBody : Buffer.from(objBody, 'latin1');
    const tailBuf = Buffer.from('\nendobj\n', 'latin1');
    chunks.push(headBuf, bodyBuf, tailBuf);
    byteOffset += headBuf.byteLength + bodyBuf.byteLength + tailBuf.byteLength;
  }

  const xrefStart = byteOffset;
  const xrefParts = [`xref\n0 ${objects.length + 1}\n`, '0000000000 65535 f \n'];
  for (let i = 1; i <= objects.length; i++) {
    xrefParts.push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  }
  const trailer =
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\n` +
    `startxref\n${xrefStart}\n%%EOF\n`;
  chunks.push(Buffer.from(xrefParts.join('') + trailer, 'latin1'));
  return Buffer.concat(chunks);
}

/**
 * Builds a valid 1-page synthetic raster-only PDF (>= minBytes, real `/Subtype /Image`
 * 300x200 DeviceGray XObject, zero extractable text layer) that opens cleanly in `unpdf`.
 */
function buildSyntheticRasterPdf(minBytes = 12_500): Buffer {
  const padLine = '% synthetic-raster-scanline-0123456789abcdef0123456789abcdef\n';
  const repeatCount = Math.max(1, Math.ceil(minBytes / padLine.length));
  const streamBody = `q\n595 0 0 842 0 0 cm\n/Im1 Do\n${padLine.repeat(repeatCount)}Q\n`;
  const streamLen = Buffer.byteLength(streamBody, 'latin1');
  // Paint 12 deterministic dark ink bars (250px wide) = 3,000 / 60,000 = 5.0% dark pixels on white background
  const pixels = Buffer.alloc(300 * 200, 0xff);
  for (let y = 16; y < 196; y += 15) {
    pixels.fill(0x10, y * 300 + 25, y * 300 + 275);
  }
  const imgData = deflateSync(pixels);
  const imgObj = Buffer.concat([
    Buffer.from(
      `<< /Type /XObject /Subtype /Image /Width 300 /Height 200 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length ${imgData.byteLength} >>\nstream\n`,
      'latin1'
    ),
    imgData,
    Buffer.from('\nendstream', 'latin1')
  ]);
  return assemblePdfFromObjects([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /XObject << /Im1 5 0 R >> >> >>',
    `<< /Length ${streamLen} >>\nstream\n${streamBody}endstream`,
    imgObj
  ]);
}

/** Builds a solid all-white 300x200 image PDF (real `/Subtype /Image`, zero ink contrast — must be rejected). */
function buildBlankWhiteImagePdf(minBytes = 12_500): Buffer {
  const padLine = '% blank-white-image-0123456789abcdef0123456789abcdef\n';
  const repeatCount = Math.max(1, Math.ceil(minBytes / padLine.length));
  const streamBody = `q\n595 0 0 842 0 0 cm\n/Im1 Do\n${padLine.repeat(repeatCount)}Q\n`;
  const streamLen = Buffer.byteLength(streamBody, 'latin1');
  const imgData = deflateSync(Buffer.alloc(300 * 200, 0xff));
  const imgObj = Buffer.concat([
    Buffer.from(
      `<< /Type /XObject /Subtype /Image /Width 300 /Height 200 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length ${imgData.byteLength} >>\nstream\n`,
      'latin1'
    ),
    imgData,
    Buffer.from('\nendstream', 'latin1')
  ]);
  return assemblePdfFromObjects([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /XObject << /Im1 5 0 R >> >> >>',
    `<< /Length ${streamLen} >>\nstream\n${streamBody}endstream`,
    imgObj
  ]);
}

/** Builds a comment-padded blank rectangle-only PDF (NO `/Subtype /Image` XObject). */
function buildFakeBlankRectanglePdf(minBytes = 12_500): Buffer {
  const padLine = '% fake-blank-rectangle-only-0123456789abcdef0123456789abcdef\n';
  const repeatCount = Math.max(1, Math.ceil(minBytes / padLine.length));
  const streamBody = `q\n0 0 0 RG\n0 0 10 10 re S\n${padLine.repeat(repeatCount)}Q\n`;
  const streamLen = Buffer.byteLength(streamBody, 'latin1');
  return assemblePdfFromObjects([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << >> >>',
    `<< /Length ${streamLen} >>\nstream\n${streamBody}endstream`
  ]);
}

function escapePdfLiteralString(input: string): string {
  return input.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

/**
 * Builds a valid 1-page text PDF (>= minBytes) containing an extractable text layer.
 */
function buildSyntheticTextPdf(text: string, minBytes = 12_500, width = 595): Buffer {
  const escaped = escapePdfLiteralString(text);
  const padLine = '% synthetic-text-padding-0123456789abcdef0123456789abcdef\n';
  const repeatCount = Math.max(1, Math.ceil(minBytes / padLine.length));
  const streamBody = `BT\n/F1 12 Tf\n48 760 Td\n(${escaped}) Tj\nET\n${padLine.repeat(repeatCount)}`;
  const streamLen = Buffer.byteLength(streamBody, 'latin1');
  return assemblePdfFromObjects([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>`,
    `<< /Length ${streamLen} >>\nstream\n${streamBody}endstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'
  ]);
}

/** Builds a structurally valid 0-page PDF (rejected because `numPages < 1`). */
function buildZeroPagePdf(minBytes = 12_500): Buffer {
  const padLine = '% empty-zero-page-padding-0123456789abcdef0123456789abcdef\n';
  const repeatCount = Math.max(1, Math.ceil(minBytes / padLine.length));
  return assemblePdfFromObjects([
    `<< /Type /Catalog /Pages 2 0 R >>\n${padLine.repeat(repeatCount)}`,
    '<< /Type /Pages /Kids [] /Count 0 >>'
  ]);
}

/** Builds a space-padded fake PDF with `%PDF-1.6` and `%%EOF` but invalid internal structure. */
function buildCorruptSpacePaddedPdf(sizePad = 12_500): Buffer {
  return Buffer.concat([
    Buffer.from('%PDF-1.6\n'),
    Buffer.alloc(sizePad, 0x20),
    Buffer.from('\n%%EOF\n')
  ]);
}

// ---------------------------------------------------------------------------
// Shared test helpers
// ---------------------------------------------------------------------------

function makeMockVaultBackend(): SafeStorageBackend {
  return {
    isReady: () => true,
    isEncryptionAvailable: () => true,
    encryptString: (plain) => Buffer.from(`SYNTH:${Buffer.from(plain, 'utf8').toString('base64')}`),
    decryptString: (buf) => {
      const s = buf.toString('utf8');
      if (!s.startsWith('SYNTH:')) throw new Error('Corrupt synthetic vault');
      return Buffer.from(s.slice(6), 'base64').toString('utf8');
    }
  };
}

function loadManifestService(): ISelectorManifestService {
  const manifest = JSON.parse(
    readFileSync(resolve(process.cwd(), 'selectors/muntenia-v1.json'), 'utf8')
  ) as SelectorManifest;
  return {
    getManifest: () => manifest,
    getSourceInfo: () => ({ version: manifest.manifestVersion, source: 'bundled' }),
    refreshFromRemote: async () => ({ updated: false, version: manifest.manifestVersion }),
    verifyRawManifest: () => manifest
  };
}

function makeInvoice(
  over: Partial<InvoiceRecord> & Pick<InvoiceRecord, 'consumptionId' | 'invoiceId' | 'invoiceNumber'>
): InvoiceRecord {
  const amount = over.remainingBani ?? over.sumaBani ?? '1791';
  return {
    id: `acct-synth:${over.consumptionId}:${over.invoiceId}`,
    portalAccountId: 'acct-synth',
    locationName: 'Biserica Sintetica',
    providerName: 'FURNIZOR SINTETIC SRL',
    cif: 'RO11223344',
    referintaConferinta: '8801',
    issueDate: '2026-12-22',
    dueDate: '2026-12-28',
    sumaBani: amount,
    paidAmountBani: '0',
    remainingBani: amount,
    currencyId: 'RON',
    paidFlag: false,
    paymentStatus: 0,
    isPaid: false,
    documentsBlobId: null,
    hasAttachment: false,
    opNumber: null,
    opDate: null,
    classification: 'PAYABLE',
    blockingReason: null,
    sharedSiblingLocations: [],
    offsettingPairInvoiceIds: [],
    destinationIban: SYNTH_DEST_IBAN,
    payEnabled: true,
    activeTransferId: null,
    activeTransferStatus: null,
    updatedAt: '2026-12-22T10:00:00.000Z',
    ...over
  };
}

function makeLoc(overrides: Record<string, unknown> = {}) {
  return {
    first: () => makeLoc(overrides),
    nth: () => makeLoc(overrides),
    locator: () => makeLoc(),
    count: async () => 0,
    isVisible: async () => false,
    isDisabled: async () => false,
    waitFor: async () => undefined,
    click: async () => undefined,
    fill: async () => undefined,
    innerText: async () => '',
    getAttribute: async () => null,
    inputValue: async () => '',
    ...overrides
  };
}

function seedBlockedTransferDb(
  dir: string,
  opts?: {
    submittedAt?: string;
    pushExpiresAt?: string;
    status?: PaymentTransfer['status'];
    bankOrderId?: string | null;
    bankConfirmedAt?: string | null;
    bankVerifiedAt?: string | null;
    bankStatusEvidence?: PaymentTransfer['bankStatusEvidence'];
    archivedPdfPath?: string | null;
    pdfSha256?: string | null;
    pdfSizeBytes?: number | null;
  }
) {
  const dbPath = join(dir, 'ledger.sqlite');
  const backupsDir = join(dir, 'backups');
  const store = new LedgerStore({ dbPath, backupsDir });
  store.open();
  store.upsertPortalAccount({
    id: 'acct-synth',
    label: 'District Test',
    email: 'test@example.invalid',
    kind: 'biserici'
  });
  store.upsertLocationFromSync({
    portalAccountId: 'acct-synth',
    consumptionId: 'C1',
    name: 'Biserica Sintetica',
    iban: SYNTH_DEST_IBAN,
    payEnabled: true,
    payOpEnabled: false,
    dashboardBalanceBani: '0',
    computedBalanceBani: '0',
    balanceReconciled: true,
    lastSyncAt: '2026-12-22T10:00:00.000Z'
  });
  store.updateLocationConfig('acct-synth', 'C1', {
    rule: 'BANK_TRANSFER',
    cashierName: 'Casier Test',
    cashierPhoneE164: SYNTH_PHONE,
    formality: 'tu',
    sendReimbursementTemplate: false
  });
  store.replaceInvoicesForAccount('acct-synth', [
    makeInvoice({
      consumptionId: 'C1',
      invoiceId: 'inv-r1',
      invoiceNumber: 'REC-01',
      remainingBani: '1791',
      sumaBani: '1791'
    })
  ]);
  store.createTransfer({
    id: 'tr-blocked-r1',
    batchId: null,
    portalAccountId: 'acct-synth',
    consumptionId: 'C1',
    invoiceId: 'inv-r1',
    invoiceNumber: 'REC-01',
    locationName: 'Biserica Sintetica',
    providerName: 'FURNIZOR SINTETIC SRL',
    issueDate: '2026-12-22',
    amountBani: '1791',
    sourceIban: SYNTH_SOURCE_IBAN,
    destinationIban: SYNTH_DEST_IBAN,
    beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
    paymentReference: SYNTH_REF,
    referenceCompacted: false,
    status: 'INITIATING'
  });

  const targetStatus = opts?.status ?? 'UNKNOWN_PENDING_RECONCILE';
  const submittedAt = opts?.submittedAt ?? '2026-12-24T17:00:00.000Z';
  const pushExpiresAt = opts?.pushExpiresAt ?? '2026-12-24T17:05:00.000Z';

  if (targetStatus === 'UNKNOWN_PENDING_RECONCILE') {
    store.transitionTransfer('tr-blocked-r1', {
      status: 'UNKNOWN_PENDING_RECONCILE',
      submittedAt,
      pushExpiresAt,
      lastErrorCode: 'MODAL_VERIFICATION_FAILED',
      lastErrorMessageRo: 'Verificarea anterioara a esuat.'
    });
  } else {
    store.transitionTransfer('tr-blocked-r1', {
      status: 'AWAITING_BIOMETRIC_PAY',
      submittedAt,
      pushExpiresAt
    });
    store.transitionTransfer('tr-blocked-r1', {
      status: 'GEORGE_CONFIRMED',
      submittedAt,
      pushExpiresAt,
      bankOrderId: opts?.bankOrderId ?? 'DRSYNTH9001',
      bankConfirmedAt: opts?.bankConfirmedAt !== undefined ? opts.bankConfirmedAt : '2026-12-24',
      bankVerifiedAt: opts?.bankVerifiedAt ?? '2026-12-26T12:00:00.000Z',
      bankStatusEvidence: opts?.bankStatusEvidence ?? 'executed',
      proofSource: 'george_cdp'
    });
    if (
      targetStatus === 'PDF_VERIFIED' ||
      targetStatus === 'PARTIAL_FAILED_PORTAL' ||
      targetStatus === 'PORTAL_UPLOADED' ||
      targetStatus === 'COMPLETED'
    ) {
      store.transitionTransfer('tr-blocked-r1', {
        status: 'PDF_VERIFIED',
        proofVerificationMethod: 'official_modal_dom_verified',
        archivedPdfPath: opts?.archivedPdfPath ?? null,
        pdfSha256: opts?.pdfSha256 ?? null,
        pdfSizeBytes: opts?.pdfSizeBytes ?? null
      });
    }
    if (targetStatus === 'PARTIAL_FAILED_PORTAL') {
      store.transitionTransfer('tr-blocked-r1', {
        status: 'PARTIAL_FAILED_PORTAL',
        lastErrorCode: 'PORTAL_TEMP_ERROR',
        lastErrorMessageRo: 'Eroare temporară portal.'
      });
    } else if (targetStatus === 'PORTAL_UPLOADED' || targetStatus === 'COMPLETED') {
      store.transitionTransfer('tr-blocked-r1', {
        status: 'PORTAL_UPLOADED',
        portalBlobId: 'blob-seeded-1',
        portalVerifiedAt: '2026-12-26T12:05:00.000Z'
      });
      if (targetStatus === 'COMPLETED') {
        store.transitionTransfer('tr-blocked-r1', {
          status: 'COMPLETED',
          whatsappMode: 'wa_me_manual'
        });
      }
    }
  }
  store.close();
  return { dbPath, backupsDir };
}

type ChainMode =
  | 'pendingOld'
  | 'timeoutOld'
  | 'realReject'
  | 'pending'
  | 'negative'
  | 'future'
  | 'success'
  | 'noPdf'
  | 'unknown'
  | 'registered'
  | 'negativeLater'
  | 'advisory'
  | 'wrongRef'
  | 'duplicate'
  | 'noPdfNegative'
  | 'timeoutNoReject';

const ALL_CHAIN_MODES: readonly ChainMode[] = [
  'pendingOld',
  'timeoutOld',
  'realReject',
  'pending',
  'negative',
  'future',
  'success',
  'noPdf',
  'unknown',
  'registered',
  'negativeLater',
  'advisory',
  'wrongRef',
  'duplicate',
  'noPdfNegative',
  'timeoutNoReject'
];

const BLOCKED_CHAIN_MODES = new Set<ChainMode>([
  'negative',
  'negativeLater',
  'future',
  'noPdfNegative',
  'pendingOld',
  'timeoutOld',
  'realReject',
  'pending',
  'unknown',
  'wrongRef',
  'duplicate',
  'timeoutNoReject'
]);

const CONFIRMED_UPLOAD_MODES = new Set<ChainMode>(['advisory', 'success', 'registered']);

function buildChainMockPage(
  dir: string,
  mode: ChainMode,
  pdfBuf: Buffer,
  opts?: { modalDate?: string; failedOverride?: string; auditDr?: string }
) {
  const modalDate = opts?.modalDate ?? '24.12.2026';
  const timeout = mode.startsWith('timeout');
  const dr = timeout
    ? []
    : mode === 'duplicate'
      ? ['', '']
      : mode === 'pendingOld'
        ? ['În curs de procesare']
        : [''];
  const failed =
    opts?.failedOverride ??
    (mode === 'pendingOld' || mode === 'timeoutOld' ? 'Respins 23.12.2026' : 'Alte date');

  const statusByMode: Partial<Record<ChainMode, string>> = {
    noPdfNegative: 'Plata nu a fost confirmată',
    pending: 'În curs de procesare',
    realReject: 'Respinsă',
    negative: 'Plata nu a fost confirmată',
    future: 'Plata va fi executată mâine',
    unknown: 'Status indisponibil',
    registered: 'Tranzacția a fost înregistrată',
    negativeLater: 'Tranzacția nu este confirmată',
    advisory: 'Tranzacția a fost înregistrată\nDacă observi o eroare, contactează banca.'
  };
  const st = statusByMode[mode] ?? 'Tranzacția a fost executată';

  const dlPath = join(dir, 'downloaded.pdf');
  writeFileSync(dlPath, pdfBuf);

  const counters = { submits: 0, redos: 0, downloads: 0 };

  const fakePage = {
    url: () => 'https://george.bcr.ro/#/overview',
    isClosed: () => false,
    goto: async () => undefined,
    waitForEvent: async () => ({
      path: async () => (mode.startsWith('noPdf') ? null : dlPath),
      failure: async () => (mode.startsWith('noPdf') ? 'failed' : null)
    }),
    locator: (sel: string) => {
      if (sel.includes('role="dialog"')) {
        return makeLoc({
          count: async () => 1,
          isVisible: async () => true,
          innerText: async () =>
            [
              `Titular: ${SYNTH_SOURCE_IBAN}`,
              `Partener: ${SYNTH_DEST_IBAN}`,
              `Data: ${modalDate}`,
              'Suma: -17,91 RON',
              `Referința: ${mode === 'wrongRef' ? 'WRONG/0002' : SYNTH_REF}`,
              st
            ].join('\n')
        });
      }
      if (sel.includes('download-button')) {
        return makeLoc({
          isVisible: async () => true,
          isDisabled: async () => false,
          innerText: async () => 'Descarcă PDF',
          click: async () => {
            counters.downloads++;
          }
        });
      }
      if (sel.includes('submit-button')) {
        return makeLoc({
          click: async () => {
            counters.submits++;
          }
        });
      }
      if (sel.includes('redo-button')) {
        return makeLoc({
          click: async () => {
            counters.redos++;
          }
        });
      }
      if (sel.includes('overview-card-main-action')) {
        return {
          count: async () => 1,
          nth: () => ({
            getAttribute: async () => '#/payment-form/currentAccount/ACC1/new-transfer'
          })
        };
      }
      if (sel.includes('product-identifier')) {
        return makeLoc({ isVisible: async () => true, innerText: async () => SYNTH_SOURCE_IBAN });
      }
      if (sel.includes('main-amount')) {
        return makeLoc({ isVisible: async () => true, innerText: async () => '500,00 RON' });
      }
      if (sel.includes('transaction-list-item-DR')) {
        return {
          count: async () => dr.length,
          first: () => makeLoc(),
          nth: (i: number) =>
            makeLoc({
              getAttribute: async () => `transaction-list-item-${opts?.auditDr ?? `DR00${i + 1}`}`,
              innerText: async () => `${modalDate} ${dr[i]} -17,91 RON ${SYNTH_REF}`
            })
        };
      }
      if (sel.includes('failed-orders-list')) {
        return {
          first: () => ({
            isVisible: async () => true,
            locator: () => ({
              count: async () => 1,
              nth: () => ({ innerText: async () => `${failed} -17,91 RON ${SYNTH_REF}` })
            })
          })
        };
      }
      return makeLoc();
    }
  } as unknown as Page;

  if (timeout) {
    (fakePage as unknown as { waitForFunction: () => Promise<never> }).waitForFunction =
      async () => {
        throw new Error('Timeout waiting for transaction history');
      };
  }

  return { fakePage, counters };
}

function makeAdapterForFakePage(
  fakePage: Page,
  opts?: { officialPdfPollMs?: number; maxProcessingRechecks?: number }
) {
  const metrics: Array<{ stage: string; outcome: string; code: string; durationMs: number }> = [];
  const adapter = new BcrGeorgeAdapter({
    supervisor: {
      discoverBrowser: () => ({
        found: true,
        browser: 'chrome',
        executablePath: '/chrome',
        channel: 'chrome',
        checkedPaths: []
      }),
      launchProfile: async () => ({
        profile: 'bcr-george',
        context: { addInitScript: async () => undefined } as unknown as BrowserContext,
        page: fakePage,
        browserKind: 'chrome',
        close: async () => undefined
      }),
      closeProfile: async () => undefined,
      closeAll: async () => undefined,
      isProfileActive: () => false
    },
    manifestService: loadManifestService(),
    officialPdfPollMs: opts?.officialPdfPollMs ?? 300,
    maxProcessingRechecks: opts?.maxProcessingRechecks ?? 1,
    settleDelayMs: 5,
    onStageMetric: (m) => metrics.push(m)
  });
  return { adapter, metrics };
}

// ===========================================================================
// 1. Status classification matrix (all 14+ cases + date + amount contradictions)
// ===========================================================================

describe('1. Bank modal status, date, and amount classification matrix (Astra 5517bc9)', () => {
  const expected = {
    sourceIban: SYNTH_SOURCE_IBAN,
    destinationIban: SYNTH_DEST_IBAN,
    amountBani: '10000',
    paymentReference: 'APA/0236/99001122',
    submittedAt: '2026-12-26T17:36:29Z',
    now: '2026-12-26T17:38:19Z'
  };

  const baseLines = [
    `Titular: ${SYNTH_SOURCE_IBAN}`,
    `Partener: ${SYNTH_DEST_IBAN}`,
    'Suma: -100,00 RON',
    'Referința: APA/0236/99001122'
  ].join('\n');

  const verifyCase = (st: string, rest = '', details = baseLines) =>
    verifyOfficialModalDom(
      {
        modalText: `${details}\nData: 26.12.2026\n${st}${rest ? `\n${rest}` : ''}`,
        statusTexts: [st],
        sourceIsolated: true,
        isLoading: false
      },
      expected
    );

  const matrixCases: ReadonlyArray<{
    label: string;
    status: string;
    rest: string;
    expectedOk: boolean;
    expectedEvidence?: 'executed' | 'registered' | null;
  }> = [
    {
      label: 'executed + advisory notice',
      status: 'Plata a fost executată',
      rest: 'Dacă observi o eroare, contactează banca.',
      expectedOk: true,
      expectedEvidence: 'executed'
    },
    {
      label: 'registered + advisory notice',
      status: 'Tranzacția a fost înregistrată',
      rest: 'Dacă observi o eroare, contactează banca.',
      expectedOk: true,
      expectedEvidence: 'registered'
    },
    {
      label: 'rejected',
      status: 'Plata a fost respinsă',
      rest: '',
      expectedOk: false
    },
    {
      label: 'processing',
      status: 'În curs de procesare',
      rest: '',
      expectedOk: false
    },
    {
      label: 'negated confirmation (nu a fost confirmată)',
      status: 'Plata nu a fost confirmată',
      rest: '',
      expectedOk: false
    },
    {
      label: 'negated confirmation (nu este confirmată)',
      status: 'Tranzacția nu este confirmată',
      rest: '',
      expectedOk: false
    },
    {
      label: 'negated with intervening adverb (nu a fost încă executată)',
      status: 'Plata nu a fost încă executată',
      rest: '',
      expectedOk: false
    },
    {
      label: 'future scheduled (urmează să fie procesată)',
      status: 'Plata urmează să fie procesată',
      rest: '',
      expectedOk: false
    },
    {
      label: 'future scheduled (va fi executată mâine)',
      status: 'Plata va fi executată mâine',
      rest: '',
      expectedOk: false
    },
    {
      label: 'unavailable status + Beneficiar înregistrat decoy',
      status: 'Status indisponibil',
      rest: 'Beneficiar înregistrat',
      expectedOk: false
    },
    {
      label: 'unavailable status + Document confirmat decoy',
      status: 'Status indisponibil',
      rest: 'Document confirmat',
      expectedOk: false
    },
    {
      label: 'registered + Respinsă. Contactează banca.',
      status: 'Tranzacția a fost înregistrată',
      rest: 'Respinsă. Contactează banca.',
      expectedOk: false
    },
    {
      label: 'registered + În curs de procesare. Contactează banca.',
      status: 'Tranzacția a fost înregistrată',
      rest: 'În curs de procesare. Contactează banca.',
      expectedOk: false
    },
    {
      label: 'registered + Plata a fost respinsă',
      status: 'Tranzacția a fost înregistrată',
      rest: 'Plata a fost respinsă',
      expectedOk: false
    },
    {
      label: 'processing + Tranzacția a fost înregistrată',
      status: 'În curs de procesare',
      rest: 'Tranzacția a fost înregistrată',
      expectedOk: false
    }
  ];

  for (const tc of matrixCases) {
    it(`classifies "${tc.label}" -> ok=${tc.expectedOk}`, () => {
      const res = verifyCase(tc.status, tc.rest);
      expect(res.ok).toBe(tc.expectedOk);
      if (tc.expectedOk) {
        expect(res.bankStatusEvidence).toBe(tc.expectedEvidence);
        expect(res.extractedBankDateIso).toBe('2026-12-26');
      } else {
        expect(res.bankStatusEvidence).toBeNull();
      }
    });
  }

  it('rejects modal missing date when submittedAt is set', () => {
    const res = verifyOfficialModalDom(`${baseLines}\nPlata a fost executată`, expected);
    expect(res.ok).toBe(false);
    expect(res.mismatches).toContain('date_out_of_window');
  });

  it('rejects contradictory debit amounts (Suma: -300,00 RON + Debit anterior: -100,00 RON)', () => {
    const conflictingDetails = baseLines.replace('100,00', '300,00');
    const res = verifyCase('Plata a fost executată', 'Debit anterior: -100,00 RON', conflictingDetails);
    expect(res.ok).toBe(false);
    expect(res.mismatches).toContain('amount');
  });

  it('accepts non-contradictory Comision: 0,00 RON and Sold: 500,00 RON alongside exact debit amount', () => {
    const res = verifyCase(
      'Plata a fost executată',
      'Comision: 0,00 RON\nSold: 500,00 RON'
    );
    expect(res.ok).toBe(true);
    expect(res.bankStatusEvidence).toBe('executed');
  });

  it('strictly validates official PDFs: rejects dark-bar-only non-text raster PDF, accepts readable OCR raster PDF, rejects unrelated text PDF, 0-page PDF, and corrupt buffer', async () => {
    const dir = makeTempDir('strict-pdf-');
    const verifier = new PdfVerifier();
    const pdfExpected = {
      sourceIban: SYNTH_SOURCE_IBAN,
      destinationIban: SYNTH_DEST_IBAN,
      amountBani: '1791',
      paymentReference: SYNTH_REF,
      invoiceNumber: 'REC-01',
      bankOrderId: 'DR001'
    };

    const rasterPath = join(dir, 'raster.pdf');
    writeFileSync(rasterPath, buildSyntheticRasterPdf(12_500));
    const darkBarsRejected = await verifier.verifyOfficialBankPdfStrict(rasterPath, {
      modalDomVerified: true,
      expected: pdfExpected
    });
    expect(darkBarsRejected.valid).toBe(false);
    expect(darkBarsRejected.manualReviewRequired).toBe(true);

    const ocrVerifier = new PdfVerifier({
      ocrEngine: {
        isAvailable: () => true,
        recognizePng: async () => ({
          ok: true,
          text: `Titular: ION TEST\nCod IBAN ${SYNTH_SOURCE_IBAN}\nPartener: ${MUNTENIA_CONFERENCE_BENEFICIARY}\nCod IBAN ${SYNTH_DEST_IBAN}\n-17,91 RON\nDetaliile platii: ${SYNTH_REF}\nTranzactia a fost inregistrata.`,
          confidence: 95,
          durationMs: 4,
          imageWidth: 300,
          imageHeight: 200,
          lang: 'ron+eng'
        })
      }
    });
    const rasterOk = await ocrVerifier.verifyOfficialBankPdfStrict(rasterPath, {
      modalDomVerified: true,
      expected: pdfExpected
    });
    expect(rasterOk.valid).toBe(true);
    expect(rasterOk.hasTextLayer).toBe(false);
    expect(rasterOk.verificationSource).toBe('local_ocr');

    const unrelatedPath = join(dir, 'unrelated-demo.pdf');
    writeFileSync(unrelatedPath, buildSyntheticTextPdf('DEMO DOCUMENT - TEST ONLY', 12_500));
    const unrelatedRes = await verifier.verifyOfficialBankPdfStrict(unrelatedPath, {
      modalDomVerified: true,
      expected: pdfExpected
    });
    expect(unrelatedRes.valid).toBe(false);
    expect(unrelatedRes.hasTextLayer).toBe(true);
    expect(unrelatedRes.contradictions.length).toBeGreaterThan(0);

    const zeroPagePath = join(dir, 'zero-page.pdf');
    writeFileSync(zeroPagePath, buildZeroPagePdf(12_500));
    const zeroPageRes = await verifier.verifyOfficialBankPdfStrict(zeroPagePath, {
      modalDomVerified: true,
      expected: pdfExpected
    });
    expect(zeroPageRes.valid).toBe(false);

    const corruptPath = join(dir, 'corrupt-padded.pdf');
    writeFileSync(corruptPath, buildCorruptSpacePaddedPdf(12_500));
    const corruptRes = await verifier.verifyOfficialBankPdfStrict(corruptPath, {
      modalDomVerified: true,
      expected: pdfExpected
    });
    expect(corruptRes.valid).toBe(false);
  });
});

// ===========================================================================
// 2. All 16 chain scenarios on BOTH paths (reconcile + post-approval capture)
// ===========================================================================

describe('2. All 16 chain scenarios on BOTH autoReconcileTransfer and tryCaptureOfficialServerPdf', () => {
  const validRasterPdf = buildSyntheticRasterPdf(12_500);
  const unrelatedTextPdf = buildSyntheticTextPdf('DEMO DOCUMENT - TEST ONLY', 12_500);
  const corruptPdf = buildCorruptSpacePaddedPdf(12_500);

  for (const mode of ALL_CHAIN_MODES) {
    it(`mode="${mode}": enforces fail-closed invariants across 2 runs on BOTH paths`, async () => {
      for (let run = 1; run <= 2; run++) {
        // --- Path A: autoReconcileTransfer after SQLite close/reopen ---
        {
          const dir = makeTempDir(`chain-recon-${mode}-r${run}-`);
          const { dbPath, backupsDir } = seedBlockedTransferDb(dir, {
            submittedAt: '2026-12-24T17:00:00.000Z',
            pushExpiresAt: '2026-12-24T17:05:00.000Z'
          });

          const store = new LedgerStore({ dbPath, backupsDir });
          store.open();
          try {
            const archiveFs = new ArchiveFs({
              userDataDir: dir,
              documentsDir: join(dir, 'archive')
            });
            const vault = new SecretVault(join(dir, 'vault.json'), makeMockVaultBackend());
            vault.initAfterAppReady();
            vault.setGeorgeUserId(SYNTH_GEORGE_USER);
            vault.setPortalPassword('acct-synth', SYNTH_PORTAL_PASS);

            const uploadCalls = vi.fn(async () => ({
              verified: true,
              portalBlobId: 'blob-rec-1',
              verifiedAt: '2026-12-26T12:10:00.000Z',
              siblingUpdatedIds: [],
              dashboardDeltaMatched: true
            }));

            const { fakePage, counters } = buildChainMockPage(dir, mode, validRasterPdf);
            const { adapter, metrics } = makeAdapterForFakePage(fakePage);

            const orchestrator = new PaymentOrchestrator({
              ledger: store,
              vault,
              archiveFs,
              pdfVerifier: new PdfVerifier({
                ocrEngine: {
                  isAvailable: () => true,
                  recognizePng: async () => ({
                    ok: true,
                    text: `Titular: ION TEST\nCod IBAN ${SYNTH_SOURCE_IBAN}\nPartener: ${MUNTENIA_CONFERENCE_BENEFICIARY}\nCod IBAN ${SYNTH_DEST_IBAN}\n-17,91 RON\nDetaliile platii: ${SYNTH_REF}\nData decontarii: 24.12.2026\nTranzactia a fost inregistrata.`,
                    confidence: 95,
                    durationMs: 4,
                    imageWidth: 300,
                    imageHeight: 200,
                    lang: 'ron+eng'
                  })
                }
              }),
              portalAdapter: {
                syncAll: async () => {
                  throw new Error('unused');
                },
                getInvoiceLines: async () => [],
                uploadPaymentProof: uploadCalls,
                verifyInvoicePaidWithProof: async () => ({ isPaid: false, documentsBlobId: null })
              } as unknown as IPortalAdapter,
              georgeAdapter: adapter,
              manualAttachAdapter: {} as unknown as IManualAttachAdapter,
              whatsappMessenger: {
                checkWebSession: async () => ({
                  mode: 'wa_me_manual',
                  state: 'connected',
                  messageRo: 'ok'
                }),
                buildWaMeUrl: () => 'https://wa.me/40741000999',
                sendProof: async () => ({
                  kind: 'wa_me_opened',
                  waMeUrl: 'https://wa.me/40741000999',
                  messageText: ''
                })
              } as unknown as IWhatsAppMessenger,
              selectorManifest: loadManifestService(),
              redactor: new DiagnosticRedactor(),
              now: () => new Date('2026-12-26T12:00:00.000Z')
            });

            const recovered = await orchestrator.autoReconcileTransfer('tr-blocked-r1');
            const locked = store.getActiveTransferForInvoice('acct-synth', 'C1', 'inv-r1') !== null;

            expect(counters.submits + counters.redos).toBe(0);
            expect(locked).toBe(true);

            if (BLOCKED_CHAIN_MODES.has(mode)) {
              expect(recovered.status).toBe('UNKNOWN_PENDING_RECONCILE');
              expect(uploadCalls).toHaveBeenCalledTimes(0);
              if (mode === 'timeoutOld' || mode === 'timeoutNoReject') {
                expect(metrics.filter((m) => m.code === 'TX_HISTORY_READY')).toHaveLength(0);
                expect(metrics.some((m) => m.code === 'TX_HISTORY_LOAD_TIMEOUT')).toBe(true);
              }
            } else if (CONFIRMED_UPLOAD_MODES.has(mode)) {
              expect(recovered.status).toBe('PORTAL_UPLOADED');
              expect(uploadCalls).toHaveBeenCalledTimes(1);
              expect(recovered.bankConfirmedAt).toBe('2026-12-24');
              expect(recovered.bankVerifiedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
              expect(recovered.bankVerifiedAt?.slice(0, 10)).not.toBe('2026-12-24');
              expect(recovered.bankStatusEvidence).toBe(mode === 'success' ? 'executed' : 'registered');
            } else {
              // mode === 'noPdf'
              expect(recovered.status).toBe('PARTIAL_FAILED_PDF');
              expect(uploadCalls).toHaveBeenCalledTimes(0);
            }
          } finally {
            store.close();
          }
        }

        // --- Path B: tryCaptureOfficialServerPdf immediately after approval ---
        {
          const dir = makeTempDir(`chain-capture-${mode}-r${run}-`);
          const { fakePage, counters } = buildChainMockPage(dir, mode, validRasterPdf);
          const { adapter } = makeAdapterForFakePage(fakePage, { officialPdfPollMs: 250 });

          type InternalCapture = {
            tryCaptureOfficialServerPdf(
              conn: { page: Page },
              input: {
                accountId: string;
                sourceIban: string;
                destinationIban: string;
                amountBani: string;
                paymentReference: string;
                submittedAt: string;
                preSubmitTxIds: string[];
                stagingPdfPath: string;
              }
            ): Promise<{ kind?: string; pdfPath?: string | null; errorCode?: string } | null>;
          };

          const stagingPath = join(dir, 'capture.pdf');
          const res = await (adapter as unknown as InternalCapture).tryCaptureOfficialServerPdf(
            { page: fakePage },
            {
              accountId: 'ACC1',
              sourceIban: SYNTH_SOURCE_IBAN,
              destinationIban: SYNTH_DEST_IBAN,
              amountBani: '1791',
              paymentReference: SYNTH_REF,
              submittedAt: '2026-12-24T17:00:00.000Z',
              preSubmitTxIds: [],
              stagingPdfPath: stagingPath
            }
          );

          expect(counters.submits + counters.redos).toBe(0);
          if (CONFIRMED_UPLOAD_MODES.has(mode)) {
            expect(res?.kind).toBe('confirmed');
            expect(res?.pdfPath).toBeTruthy();
            expect(existsSync(res!.pdfPath!)).toBe(true);
          } else if (mode === 'noPdf') {
            expect(res?.kind).toBe('confirmed');
            expect(res?.pdfPath ?? null).toBeNull();
          } else {
            expect(res?.kind).not.toBe('confirmed');
          }
        }
      }
    }, 30_000);
  }

  it('rejects unrelated text PDF ("DEMO DOCUMENT - TEST ONLY"), fake blank rectangle PDF, and corrupt/0-page PDFs -> PARTIAL_FAILED_PDF with 0 uploads', async () => {
    const validFieldText = `Titular: ${SYNTH_SOURCE_IBAN} Partener: ${SYNTH_DEST_IBAN} Suma: -17,91 RON Referinta: ${SYNTH_REF} Ordin: DRSYNTH9001`;
    for (const [label, badPdf] of [
      ['unrelated-text', unrelatedTextPdf],
      ['corrupt-padded', corruptPdf],
      ['zero-page', buildZeroPagePdf(12_500)],
      ['fake-blank-rect', buildFakeBlankRectanglePdf(12_500)],
      ['short-respins', buildSyntheticTextPdf('RESPINS', 12_500)],
      ['valid-fields-wrong-dr', buildSyntheticTextPdf(validFieldText.replace('DRSYNTH9001', 'DROTHER99999'), 12_500)],
      ['valid-fields-respins', buildSyntheticTextPdf(`${validFieldText} RESPINS`, 12_500)]
    ] as const) {
      const dir = makeTempDir(`bad-pdf-${label}-`);
      const { dbPath, backupsDir } = seedBlockedTransferDb(dir);
      const store = new LedgerStore({ dbPath, backupsDir });
      store.open();
      try {
        const archiveFs = new ArchiveFs({ userDataDir: dir, documentsDir: join(dir, 'archive') });
        const vault = new SecretVault(join(dir, 'vault.json'), makeMockVaultBackend());
        vault.initAfterAppReady();
        vault.setGeorgeUserId(SYNTH_GEORGE_USER);
        vault.setPortalPassword('acct-synth', SYNTH_PORTAL_PASS);

        const uploadCalls = vi.fn();
        const { fakePage, counters } = buildChainMockPage(dir, 'success', badPdf);
        const { adapter } = makeAdapterForFakePage(fakePage);

        const orchestrator = new PaymentOrchestrator({
          ledger: store,
          vault,
          archiveFs,
          pdfVerifier: new PdfVerifier({
            ocrEngine: {
              isAvailable: () => true,
              recognizePng: async () => ({
                ok: true,
                text: `Titular: ION TEST\nCod IBAN ${SYNTH_SOURCE_IBAN}\nPartener: ${MUNTENIA_CONFERENCE_BENEFICIARY}\nCod IBAN ${SYNTH_DEST_IBAN}\n-17,91 RON\nDetaliile platii: ${SYNTH_REF}\nData decontarii: 24.12.2026\nTranzactia a fost inregistrata.`,
                confidence: 95,
                durationMs: 4,
                imageWidth: 300,
                imageHeight: 200,
                lang: 'ron+eng'
              })
            }
          }),
          portalAdapter: {
            syncAll: async () => {
              throw new Error('unused');
            },
            getInvoiceLines: async () => [],
            uploadPaymentProof: uploadCalls,
            verifyInvoicePaidWithProof: async () => ({ isPaid: false, documentsBlobId: null })
          } as unknown as IPortalAdapter,
          georgeAdapter: adapter,
          manualAttachAdapter: {} as unknown as IManualAttachAdapter,
          whatsappMessenger: {
            checkWebSession: async () => ({ mode: 'wa_me_manual', state: 'connected', messageRo: 'ok' }),
            buildWaMeUrl: () => 'https://wa.me/40741000999',
            sendProof: async () => ({
              kind: 'wa_me_opened',
              waMeUrl: 'https://wa.me/40741000999',
              messageText: ''
            })
          } as unknown as IWhatsAppMessenger,
          selectorManifest: loadManifestService(),
          redactor: new DiagnosticRedactor()
        });

        const recovered = await orchestrator.autoReconcileTransfer('tr-blocked-r1');
        expect(recovered.status).toBe('PARTIAL_FAILED_PDF');
        expect(uploadCalls).toHaveBeenCalledTimes(0);
        expect(counters.submits + counters.redos).toBe(0);
        expect(store.getActiveTransferForInvoice('acct-synth', 'C1', 'inv-r1')).not.toBeNull();
      } finally {
        store.close();
      }
    }
  });

  it('keeps unlinked same-day generic Respins (ref+amount only, no unique attempt ID/timestamp) as still_unknown and locked', async () => {
    const dir = makeTempDir('unlinked-sameday-reject-');
    const { dbPath, backupsDir } = seedBlockedTransferDb(dir, {
      submittedAt: '2026-12-24T17:00:00.000Z',
      pushExpiresAt: '2026-12-24T17:05:00.000Z'
    });
    const store = new LedgerStore({ dbPath, backupsDir });
    store.open();
    try {
      // No DR rows at all, only a generic same-day Respins row without unique attempt timestamp or order ID
      const { fakePage, counters } = buildChainMockPage(dir, 'timeoutNoReject', validRasterPdf, {
        failedOverride: 'Respins 24.12.2026'
      });
      // Remove timeout so history IS ready, testing the unlinked same-day Respins guard specifically
      delete (fakePage as unknown as Record<string, unknown>).waitForFunction;

      const { adapter } = makeAdapterForFakePage(fakePage);
      const recon = await adapter.reconcileOrder({
        georgeUserId: SYNTH_GEORGE_USER,
        sourceIban: SYNTH_SOURCE_IBAN,
        destinationIban: SYNTH_DEST_IBAN,
        beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
        amountBani: '1791',
        paymentReference: SYNTH_REF,
        preSubmitOrderIds: [],
        balanceBeforeBani: '50000',
        submittedAt: '2026-12-24T17:00:00.000Z',
        pushExpiresAt: '2026-12-24T17:05:00.000Z'
      });

      expect(recon.outcome).toBe('still_unknown');
      expect(counters.submits + counters.redos).toBe(0);

      // Also verify full orchestrator path stays locked
      const archiveFs = new ArchiveFs({ userDataDir: dir, documentsDir: join(dir, 'archive') });
      const vault = new SecretVault(join(dir, 'vault.json'), makeMockVaultBackend());
      vault.initAfterAppReady();
      vault.setGeorgeUserId(SYNTH_GEORGE_USER);
      vault.setPortalPassword('acct-synth', SYNTH_PORTAL_PASS);
      const uploadCalls = vi.fn();

      const orchestrator = new PaymentOrchestrator({
        ledger: store,
        vault,
        archiveFs,
        pdfVerifier: new PdfVerifier(),
        portalAdapter: {
          syncAll: async () => {
            throw new Error('unused');
          },
          getInvoiceLines: async () => [],
          uploadPaymentProof: uploadCalls,
          verifyInvoicePaidWithProof: async () => ({ isPaid: false, documentsBlobId: null })
        } as unknown as IPortalAdapter,
        georgeAdapter: adapter,
        manualAttachAdapter: {} as unknown as IManualAttachAdapter,
        whatsappMessenger: {
          checkWebSession: async () => ({ mode: 'wa_me_manual', state: 'connected', messageRo: 'ok' }),
          buildWaMeUrl: () => 'https://wa.me/40741000999',
          sendProof: async () => ({
            kind: 'wa_me_opened',
            waMeUrl: 'https://wa.me/40741000999',
            messageText: ''
          })
        } as unknown as IWhatsAppMessenger,
        selectorManifest: loadManifestService(),
        redactor: new DiagnosticRedactor()
      });

      const after = await orchestrator.autoReconcileTransfer('tr-blocked-r1');
      expect(after.status).toBe('UNKNOWN_PENDING_RECONCILE');
      expect(store.getActiveTransferForInvoice('acct-synth', 'C1', 'inv-r1')).not.toBeNull();
      expect(uploadCalls).toHaveBeenCalledTimes(0);
    } finally {
      store.close();
    }
  });
});

// ===========================================================================
// 3. Date separation test (bankConfirmedAt vs bankVerifiedAt, Reports, WhatsApp, UI)
// ===========================================================================

describe('3. Strict separation of real bank payment date (bankConfirmedAt) from verification date (bankVerifiedAt)', () => {
  it('stores bankConfirmedAt="2026-12-24" and bankVerifiedAt="2026-12-26..." when reconciling a Dec 24 payment on Dec 26, and propagates to ReportsService & WhatsApp', async () => {
    const dir = makeTempDir('date-sep-');
    const { dbPath, backupsDir } = seedBlockedTransferDb(dir, {
      submittedAt: '2026-12-24T17:00:00.000Z',
      pushExpiresAt: '2026-12-24T17:05:00.000Z'
    });
    const store = new LedgerStore({ dbPath, backupsDir });
    store.open();
    try {
      const archiveFs = new ArchiveFs({ userDataDir: dir, documentsDir: join(dir, 'archive') });
      const vault = new SecretVault(join(dir, 'vault.json'), makeMockVaultBackend());
      vault.initAfterAppReady();
      vault.setGeorgeUserId(SYNTH_GEORGE_USER);
      vault.setPortalPassword('acct-synth', SYNTH_PORTAL_PASS);

      const sentMessages: string[] = [];
      const { fakePage } = buildChainMockPage(dir, 'success', buildSyntheticRasterPdf(12_500), {
        modalDate: '24.12.2026'
      });
      const { adapter } = makeAdapterForFakePage(fakePage);

      const orchestrator = new PaymentOrchestrator({
        ledger: store,
        vault,
        archiveFs,
        pdfVerifier: new PdfVerifier({
          ocrEngine: {
            isAvailable: () => true,
            recognizePng: async () => ({
              ok: true,
              text: `Titular: ION TEST\nCod IBAN ${SYNTH_SOURCE_IBAN}\nPartener: ${MUNTENIA_CONFERENCE_BENEFICIARY}\nCod IBAN ${SYNTH_DEST_IBAN}\n-17,91 RON\nDetaliile platii: ${SYNTH_REF}\nData decontarii: 24.12.2026\nTranzactia a fost inregistrata.`,
              confidence: 95,
              durationMs: 4,
              imageWidth: 300,
              imageHeight: 200,
              lang: 'ron+eng'
            })
          }
        }),
        portalAdapter: {
          syncAll: async () => {
            throw new Error('unused');
          },
          getInvoiceLines: async () => [],
          uploadPaymentProof: async () => ({
            verified: true,
            portalBlobId: 'blob-date-1',
            verifiedAt: '2026-12-26T15:30:00.000Z',
            siblingUpdatedIds: [],
            dashboardDeltaMatched: true
          }),
          verifyInvoicePaidWithProof: async () => ({ isPaid: false, documentsBlobId: null })
        } as unknown as IPortalAdapter,
        georgeAdapter: adapter,
        manualAttachAdapter: {} as unknown as IManualAttachAdapter,
        whatsappMessenger: {
          checkWebSession: async () => ({ mode: 'wa_me_manual', state: 'connected', messageRo: 'ok' }),
          buildWaMeUrl: (_phone, msg) => `https://wa.me/40741000999?text=${encodeURIComponent(msg)}`,
          sendProof: async (input) => {
            sentMessages.push(input.messageText);
            return {
              kind: 'wa_me_opened',
              waMeUrl: `https://wa.me/40741000999?text=${encodeURIComponent(input.messageText)}`,
              messageText: input.messageText
            };
          }
        } as unknown as IWhatsAppMessenger,
        selectorManifest: loadManifestService(),
        redactor: new DiagnosticRedactor(),
        now: () => new Date('2026-12-26T15:30:00.000Z')
      });

      const recovered = await orchestrator.autoReconcileTransfer('tr-blocked-r1');
      expect(recovered.status).toBe('PORTAL_UPLOADED');
      expect(recovered.bankConfirmedAt).toBe('2026-12-24');
      expect(recovered.bankVerifiedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(recovered.bankVerifiedAt?.slice(0, 10)).not.toBe('2026-12-24');
      expect(recovered.bankStatusEvidence).toBe('executed');

      // ReportsService (payment_date) places it in 2026-12 with paidAt === '2026-12-24'
      const reports = new ReportsService({
        ledger: store,
        now: () => new Date('2026-12-26T15:35:00.000Z')
      });
      const report = reports.generateReport({ axis: 'payment_date', month: '2026-12' });
      expect(report.rows).toHaveLength(1);
      expect(report.rows[0]!.period).toBe('2026-12');
      expect(report.rows[0]!.paidAt).toBe('2026-12-24');

      // WhatsApp message uses '2026-12-24' (NEVER '2026-12-26')
      await orchestrator.sendWhatsAppForTransfer({
        transferId: 'tr-blocked-r1',
        mode: 'wa_me_manual'
      });
      expect(sentMessages).toHaveLength(1);
      expect(sentMessages[0]).toContain('2026-12-24');
      expect(sentMessages[0]).not.toContain('2026-12-26');
    } finally {
      store.close();
    }
  });

  it('uses "conform dovezii atașate" in WhatsApp and "Data plății necunoscută" in IstoricDoveziScreen when bankConfirmedAt is null', async () => {
    const dir = makeTempDir('date-null-');
    const archiveFs = new ArchiveFs({ userDataDir: dir, documentsDir: join(dir, 'archive') });
    const srcPdf = join(dir, 'src-raster.pdf');
    writeFileSync(srcPdf, buildSyntheticRasterPdf(12_500));
    const archived = archiveFs.archiveProofPdf({
      sourceFilePath: srcPdf,
      issueDate: '2026-12-22',
      locationName: 'Biserica Sintetica',
      providerName: 'FURNIZOR SINTETIC SRL',
      invoiceNumber: 'REC-01',
      bankOrderId: 'DRNULL01'
    });

    const { dbPath, backupsDir } = seedBlockedTransferDb(dir, {
      status: 'PORTAL_UPLOADED',
      bankOrderId: 'DRNULL01',
      bankConfirmedAt: null,
      bankVerifiedAt: '2026-12-26T15:30:00.000Z',
      bankStatusEvidence: 'registered',
      archivedPdfPath: archived.archivedPath,
      pdfSha256: archived.sha256,
      pdfSizeBytes: archived.sizeBytes
    });

    const store = new LedgerStore({ dbPath, backupsDir });
    store.open();
    try {
      const vault = new SecretVault(join(dir, 'vault.json'), makeMockVaultBackend());
      vault.initAfterAppReady();
      vault.setGeorgeUserId(SYNTH_GEORGE_USER);
      vault.setPortalPassword('acct-synth', SYNTH_PORTAL_PASS);

      const sentMessages: string[] = [];
      const orchestrator = new PaymentOrchestrator({
        ledger: store,
        vault,
        archiveFs,
        pdfVerifier: new PdfVerifier(),
        portalAdapter: {} as unknown as IPortalAdapter,
        georgeAdapter: {} as unknown as IBcrGeorgeAdapter,
        manualAttachAdapter: {} as unknown as IManualAttachAdapter,
        whatsappMessenger: {
          checkWebSession: async () => ({ mode: 'wa_me_manual', state: 'connected', messageRo: 'ok' }),
          buildWaMeUrl: (_p, msg) => `https://wa.me/40741000999?text=${encodeURIComponent(msg)}`,
          sendProof: async (input) => {
            sentMessages.push(input.messageText);
            return { kind: 'wa_me_opened', waMeUrl: 'https://wa.me/40741000999', messageText: input.messageText };
          }
        } as unknown as IWhatsAppMessenger,
        selectorManifest: loadManifestService(),
        redactor: new DiagnosticRedactor(),
        now: () => new Date('2026-12-26T15:35:00.000Z')
      });

      const tr = store.getTransfer('tr-blocked-r1')!;
      expect(tr.bankConfirmedAt).toBeNull();
      expect(tr.bankVerifiedAt).toBe('2026-12-26T15:30:00.000Z');

      await orchestrator.sendWhatsAppForTransfer({
        transferId: 'tr-blocked-r1',
        mode: 'wa_me_manual'
      });
      expect(sentMessages).toHaveLength(1);
      expect(sentMessages[0]).toContain('conform dovezii atașate');
      expect(sentMessages[0]).not.toContain('2026-12-26');
      expect(sentMessages[0]).not.toContain('26.12.2026');

      // IstoricDoveziScreen renders "Data plății necunoscută" (never "Plătită: 26.12.2026"!)
      const html = renderToStaticMarkup(
        React.createElement(IstoricDoveziScreen, {
          transfers: [tr],
          locations: store.listLocations(),
          portalAccounts: store.listPortalAccounts(),
          busyTransferId: null,
          onOpenPdf: async () => undefined,
          onRevealPdf: async () => undefined,
          onResumeTransfer: () => undefined,
          onAutoReconcile: () => undefined,
          onDeleteFailedTransfer: async () => undefined,
          onClearFailedTransfers: async () => undefined,
          onSendWhatsAppForTransfer: async () => undefined,
          onMarkCompletedWithoutWhatsApp: async () => undefined,
          onRecoverMissingPdf: () => undefined
        })
      );
      expect(html).toContain('Data plății necunoscută');
      expect(html).not.toContain('Plătită:');
      expect(html).not.toContain('26.12.2026');
      expect(html).toContain('Verificată la:');
    } finally {
      store.close();
    }
  });
});

// ===========================================================================
// 4. Stage-by-stage SQLite restart recovery (0 duplicate bank / portal actions)
// ===========================================================================

describe('4. Stage-by-stage SQLite v8 restart recovery (0 duplicate bank orders, 0 duplicate uploads)', () => {
  it('persists schema v8 (bank_verified_at, bank_status_evidence) and recovers GEORGE_CONFIRMED -> PARTIAL_FAILED_PDF without duplicate bank execution', () => {
    const dir = makeTempDir('restart-george-');
    const { dbPath, backupsDir } = seedBlockedTransferDb(dir, {
      status: 'GEORGE_CONFIRMED',
      bankOrderId: 'DRSTAGE01',
      bankConfirmedAt: '2026-12-24',
      bankVerifiedAt: '2026-12-26T10:00:00.000Z',
      bankStatusEvidence: 'executed'
    });

    const rawDb = new DatabaseSync(dbPath);
    const uv = (rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    rawDb.close();
    expect(uv).toBe(LATEST_SCHEMA_VERSION);

    const store = new LedgerStore({ dbPath, backupsDir });
    store.open();
    try {
      const executeCalls = vi.fn();
      const uploadCalls = vi.fn();
      const orchestrator = new PaymentOrchestrator({
        ledger: store,
        vault: new SecretVault(join(dir, 'vault.json'), makeMockVaultBackend()),
        archiveFs: new ArchiveFs({ userDataDir: dir, documentsDir: join(dir, 'archive') }),
        pdfVerifier: new PdfVerifier(),
        portalAdapter: {
          syncAll: async () => {
            throw new Error('unused');
          },
          getInvoiceLines: async () => [],
          uploadPaymentProof: uploadCalls,
          verifyInvoicePaidWithProof: async () => ({ isPaid: false, documentsBlobId: null })
        } as unknown as IPortalAdapter,
        georgeAdapter: {
          discoverSourceAccounts: async () => [],
          openBankSession: async () => undefined,
          closeBankSession: async () => undefined,
          executeSingleTransfer: executeCalls,
          captureOrderPdf: async () => {
            throw new Error('unused');
          },
          reconcileOrder: async () => {
            throw new Error('unused');
          }
        },
        manualAttachAdapter: {} as unknown as IManualAttachAdapter,
        whatsappMessenger: {} as unknown as IWhatsAppMessenger,
        selectorManifest: loadManifestService(),
        redactor: new DiagnosticRedactor()
      });

      const recovered = orchestrator.recoverStaleInFlightTransfers();
      expect(recovered).toHaveLength(1);
      expect(recovered[0]!.status).toBe('PARTIAL_FAILED_PDF');
      expect(recovered[0]!.bankOrderId).toBe('DRSTAGE01');
      expect(recovered[0]!.bankConfirmedAt).toBe('2026-12-24');
      expect(recovered[0]!.bankVerifiedAt).toBe('2026-12-26T10:00:00.000Z');
      expect(recovered[0]!.bankStatusEvidence).toBe('executed');
      expect(executeCalls).not.toHaveBeenCalled();
      expect(uploadCalls).not.toHaveBeenCalled();
    } finally {
      store.close();
    }
  });

  it('recovers PDF_VERIFIED -> retryPortalUpload -> PORTAL_UPLOADED directly after restart with 0 duplicate bank orders', async () => {
    const dir = makeTempDir('restart-pdf-verified-');
    const archiveFs = new ArchiveFs({ userDataDir: dir, documentsDir: join(dir, 'archive') });
    const srcPdf = join(dir, 'verified.pdf');
    writeFileSync(srcPdf, buildSyntheticRasterPdf(12_500));
    const archived = archiveFs.archiveProofPdf({
      sourceFilePath: srcPdf,
      issueDate: '2026-12-22',
      locationName: 'Biserica Sintetica',
      providerName: 'FURNIZOR SINTETIC SRL',
      invoiceNumber: 'REC-01',
      bankOrderId: 'DRSTAGE02'
    });

    const { dbPath, backupsDir } = seedBlockedTransferDb(dir, {
      status: 'PDF_VERIFIED',
      bankOrderId: 'DRSTAGE02',
      bankConfirmedAt: '2026-12-24',
      bankVerifiedAt: '2026-12-26T10:00:00.000Z',
      bankStatusEvidence: 'registered',
      archivedPdfPath: archived.archivedPath,
      pdfSha256: archived.sha256,
      pdfSizeBytes: archived.sizeBytes
    });

    const store = new LedgerStore({ dbPath, backupsDir });
    store.open();
    try {
      const vault = new SecretVault(join(dir, 'vault.json'), makeMockVaultBackend());
      vault.initAfterAppReady();
      vault.setGeorgeUserId(SYNTH_GEORGE_USER);
      vault.setPortalPassword('acct-synth', SYNTH_PORTAL_PASS);

      const executeCalls = vi.fn();
      const uploadCalls = vi.fn(async () => ({
        verified: true,
        portalBlobId: 'blob-stage-2',
        verifiedAt: '2026-12-26T10:05:00.000Z',
        siblingUpdatedIds: [],
        dashboardDeltaMatched: true
      }));
      const verifyPortalCalls = vi.fn(async () => ({ isPaid: false, documentsBlobId: null }));

      const orchestrator = new PaymentOrchestrator({
        ledger: store,
        vault,
        archiveFs,
        pdfVerifier: new PdfVerifier({
          ocrEngine: {
            isAvailable: () => true,
            recognizePng: async () => ({
              ok: true,
              text: `Titular: ION TEST\nCod IBAN ${SYNTH_SOURCE_IBAN}\nPartener: ${MUNTENIA_CONFERENCE_BENEFICIARY}\nCod IBAN ${SYNTH_DEST_IBAN}\n-17,91 RON\nDetaliile platii: ${SYNTH_REF}\nData decontarii: 24.12.2026\nTranzactia a fost inregistrata.`,
              confidence: 95,
              durationMs: 4,
              imageWidth: 300,
              imageHeight: 200,
              lang: 'ron+eng'
            })
          }
        }),
        portalAdapter: {
          syncAll: async () => {
            throw new Error('unused');
          },
          getInvoiceLines: async () => [],
          uploadPaymentProof: uploadCalls,
          verifyInvoicePaidWithProof: verifyPortalCalls
        } as unknown as IPortalAdapter,
        georgeAdapter: {
          discoverSourceAccounts: async () => [],
          openBankSession: async () => undefined,
          closeBankSession: async () => undefined,
          executeSingleTransfer: executeCalls,
          captureOrderPdf: async () => {
            throw new Error('unused');
          },
          reconcileOrder: async () => {
            throw new Error('unused');
          }
        },
        manualAttachAdapter: {} as unknown as IManualAttachAdapter,
        whatsappMessenger: {} as unknown as IWhatsAppMessenger,
        selectorManifest: loadManifestService(),
        redactor: new DiagnosticRedactor()
      });

      const uploaded = await orchestrator.retryPortalUpload('tr-blocked-r1');
      expect(uploaded.status).toBe('PORTAL_UPLOADED');
      expect(uploaded.portalBlobId).toBe('blob-stage-2');
      expect(uploaded.bankConfirmedAt).toBe('2026-12-24');
      expect(uploaded.bankVerifiedAt).toBe('2026-12-26T10:00:00.000Z');
      expect(executeCalls).not.toHaveBeenCalled();
      expect(verifyPortalCalls).toHaveBeenCalledTimes(1);
      expect(uploadCalls).toHaveBeenCalledTimes(1);
    } finally {
      store.close();
    }
  });

  it('recovers PARTIAL_FAILED_PORTAL -> retryPortalUpload -> PORTAL_UPLOADED with 0 duplicate uploads when verifyInvoicePaidWithProof confirms already uploaded', async () => {
    const dir = makeTempDir('restart-partial-portal-');
    const archiveFs = new ArchiveFs({ userDataDir: dir, documentsDir: join(dir, 'archive') });
    const srcPdf = join(dir, 'verified.pdf');
    writeFileSync(srcPdf, buildSyntheticRasterPdf(12_500));
    const archived = archiveFs.archiveProofPdf({
      sourceFilePath: srcPdf,
      issueDate: '2026-12-22',
      locationName: 'Biserica Sintetica',
      providerName: 'FURNIZOR SINTETIC SRL',
      invoiceNumber: 'REC-01',
      bankOrderId: 'DRSTAGE03'
    });

    const { dbPath, backupsDir } = seedBlockedTransferDb(dir, {
      status: 'PARTIAL_FAILED_PORTAL',
      bankOrderId: 'DRSTAGE03',
      bankConfirmedAt: '2026-12-24',
      bankVerifiedAt: '2026-12-26T10:00:00.000Z',
      bankStatusEvidence: 'executed',
      archivedPdfPath: archived.archivedPath,
      pdfSha256: archived.sha256,
      pdfSizeBytes: archived.sizeBytes
    });

    const store = new LedgerStore({ dbPath, backupsDir });
    store.open();
    try {
      const vault = new SecretVault(join(dir, 'vault.json'), makeMockVaultBackend());
      vault.initAfterAppReady();
      vault.setGeorgeUserId(SYNTH_GEORGE_USER);
      vault.setPortalPassword('acct-synth', SYNTH_PORTAL_PASS);

      const executeCalls = vi.fn();
      const uploadCalls = vi.fn();
      const verifyPortalCalls = vi.fn(async () => ({
        isPaid: true,
        documentsBlobId: 'blob-already-on-portal'
      }));

      const orchestrator = new PaymentOrchestrator({
        ledger: store,
        vault,
        archiveFs,
        pdfVerifier: new PdfVerifier({
          ocrEngine: {
            isAvailable: () => true,
            recognizePng: async () => ({
              ok: true,
              text: `Titular: ION TEST\nCod IBAN ${SYNTH_SOURCE_IBAN}\nPartener: ${MUNTENIA_CONFERENCE_BENEFICIARY}\nCod IBAN ${SYNTH_DEST_IBAN}\n-17,91 RON\nDetaliile platii: ${SYNTH_REF}\nData decontarii: 24.12.2026\nTranzactia a fost inregistrata.`,
              confidence: 95,
              durationMs: 4,
              imageWidth: 300,
              imageHeight: 200,
              lang: 'ron+eng'
            })
          }
        }),
        portalAdapter: {
          syncAll: async () => {
            throw new Error('unused');
          },
          getInvoiceLines: async () => [],
          uploadPaymentProof: uploadCalls,
          verifyInvoicePaidWithProof: verifyPortalCalls
        } as unknown as IPortalAdapter,
        georgeAdapter: {
          discoverSourceAccounts: async () => [],
          openBankSession: async () => undefined,
          closeBankSession: async () => undefined,
          executeSingleTransfer: executeCalls,
          captureOrderPdf: async () => {
            throw new Error('unused');
          },
          reconcileOrder: async () => {
            throw new Error('unused');
          }
        },
        manualAttachAdapter: {} as unknown as IManualAttachAdapter,
        whatsappMessenger: {} as unknown as IWhatsAppMessenger,
        selectorManifest: loadManifestService(),
        redactor: new DiagnosticRedactor()
      });

      const uploaded = await orchestrator.retryPortalUpload('tr-blocked-r1');
      expect(uploaded.status).toBe('PORTAL_UPLOADED');
      expect(uploaded.portalBlobId).toBe('blob-already-on-portal');
      expect(executeCalls).not.toHaveBeenCalled();
      expect(verifyPortalCalls).toHaveBeenCalledTimes(1);
      expect(uploadCalls).not.toHaveBeenCalled();
    } finally {
      store.close();
    }
  });
});

// ===========================================================================
// 5. React SSR / static render checks for ReconcileBanner & IstoricDoveziScreen
// ===========================================================================

describe('5. ReconcileBanner & IstoricDoveziScreen SSR and manual-outcome safety checks', () => {
  it('ReconcileBanner explains that "Verifică starea" downloads PDF & uploads to portal (read-only) and defaults manualOutcome to null', () => {
    const item: ReconciliationItem = {
      transferId: 'tr-ui-1',
      portalAccountId: 'acct-synth',
      consumptionId: 'C1',
      invoiceId: 'inv-ui-1',
      invoiceNumber: 'UI-01',
      locationName: 'Biserica Sintetica',
      providerName: 'FURNIZOR SINTETIC SRL',
      amountBani: '1791',
      status: 'UNKNOWN_PENDING_RECONCILE',
      submittedAt: '2026-12-24T17:00:00.000Z',
      pushExpiresAt: '2026-12-24T17:05:00.000Z',
      secondsRemaining: 0,
      canManualResolve: true,
      bankOrderId: null,
      archivedPdfPath: null,
      lastErrorMessageRo: null
    };

    const html = renderToStaticMarkup(
      React.createElement(ReconcileBanner, {
        items: [item],
        busyTransferId: null,
        onAutoReconcile: () => undefined,
        onResumePartial: () => undefined,
        onManualResolve: async () => undefined,
        onPickProofFile: async () => null,
        isDemoMode: true
      })
    );

    expect(html).toContain('Verifică starea');
    expect(html).toContain('descarcă');
    expect(html).toContain('PDF');
    expect(html).toContain('portal');
    expect(html).toContain('fără plată nouă');
    expect(html).toContain('Am verificat în George Mobile');

    // Verify manualOutcome starts null, resets to null on open, and gates "Confirmă starea"
    const bannerSrc = readFileSync(
      resolve(process.cwd(), 'src/renderer/src/components/ReconcileBanner.tsx'),
      'utf8'
    );
    expect(bannerSrc).toMatch(
      /useState<'not_executed'\s*\|\s*'executed_with_pdf'\s*\|\s*null>\(\s*null\s*\)/
    );
    expect(bannerSrc).toContain('setManualOutcome(null)');
    expect(bannerSrc).toMatch(/manualOutcome\s*===\s*null/);
    expect(bannerSrc).not.toMatch(/useState<'not_executed'\s*\|\s*'executed_with_pdf'>\(\s*'not_executed'\s*\)/);
  });

  it('IstoricDoveziScreen renders proven bankConfirmedAt separately from bankVerifiedAt and explains Verifică starea on UNKNOWN rows', () => {
    const loc: ChurchLocation = {
      portalAccountId: 'acct-synth',
      consumptionId: 'C1',
      name: 'Biserica Sintetica',
      iban: SYNTH_DEST_IBAN,
      payEnabled: true,
      payOpEnabled: false,
      rule: 'BANK_TRANSFER',
      cashierName: 'Casier Test',
      cashierPhoneE164: SYNTH_PHONE,
      formality: 'tu',
      sendReimbursementTemplate: false,
      dashboardBalanceBani: '0',
      computedBalanceBani: '0',
      balanceReconciled: true,
      lastSyncAt: '2026-12-26T10:00:00.000Z',
      updatedAt: '2026-12-26T10:00:00.000Z'
    };

    const baseTransfer: PaymentTransfer = {
      id: 'tr-hist-1',
      batchId: null,
      portalAccountId: 'acct-synth',
      consumptionId: 'C1',
      invoiceId: 'inv-1',
      invoiceNumber: 'HIST-01',
      locationName: 'Biserica Sintetica',
      providerName: 'FURNIZOR SINTETIC SRL',
      issueDate: '2026-12-22',
      amountBani: '1791',
      currency: 'RON',
      sourceIban: SYNTH_SOURCE_IBAN,
      destinationIban: SYNTH_DEST_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: SYNTH_REF,
      referenceCompacted: false,
      status: 'PORTAL_UPLOADED',
      bankOrderId: 'DRHIST01',
      balanceBeforeBani: null,
      balanceAfterBani: null,
      preSubmitOrderIds: [],
      proofSource: 'george_cdp',
      proofVerificationMethod: 'official_modal_dom_verified',
      stagingPdfPath: null,
      archivedPdfPath: null,
      pdfSha256: null,
      pdfSizeBytes: null,
      portalBlobId: 'blob-1',
      portalVerifiedAt: '2026-12-26T15:30:00.000Z',
      whatsappMode: null,
      whatsappAckAt: null,
      bankConfirmedAt: '2026-12-24',
      bankVerifiedAt: '2026-12-26T15:30:00.000Z',
      bankStatusEvidence: 'executed',
      submittedAt: '2026-12-24T17:00:00.000Z',
      pushExpiresAt: '2026-12-24T17:05:00.000Z',
      lastErrorCode: null,
      lastErrorMessageRo: null,
      lastErrorTechnical: null,
      createdAt: '2026-12-24T17:00:00.000Z',
      updatedAt: '2026-12-26T15:30:00.000Z'
    };

    const unknownTransfer: PaymentTransfer = {
      ...baseTransfer,
      id: 'tr-hist-unk',
      invoiceId: 'inv-2',
      invoiceNumber: 'HIST-UNK',
      status: 'UNKNOWN_PENDING_RECONCILE',
      bankOrderId: null,
      bankConfirmedAt: null,
      bankVerifiedAt: null,
      bankStatusEvidence: null
    };

    const html = renderToStaticMarkup(
      React.createElement(IstoricDoveziScreen, {
        transfers: [baseTransfer, unknownTransfer],
        locations: [loc],
        portalAccounts: [],
        busyTransferId: null,
        onOpenPdf: async () => undefined,
        onRevealPdf: async () => undefined,
        onResumeTransfer: () => undefined,
        onAutoReconcile: () => undefined,
        onDeleteFailedTransfer: async () => undefined,
        onClearFailedTransfers: async () => undefined,
        onSendWhatsAppForTransfer: async () => undefined,
        onMarkCompletedWithoutWhatsApp: async () => undefined,
        onRecoverMissingPdf: () => undefined
      })
    );

    expect(html).toContain('Plătită:');
    expect(html).toContain('24 dec. 2026');
    expect(html).toContain('Verificată la:');
    expect(html).toContain('Verifică starea');
    expect(html).toContain('descarcă dovada PDF și o încarcă automat pe portal');
  });
});

// ===========================================================================
// 6. Mode B (image_receipt): BCR George single-printing-modal with raster <img>
// ===========================================================================

describe('6. Mode B (image_receipt) strict isolated DR-row verifier', () => {
  const expected = {
    sourceIban: SYNTH_SOURCE_IBAN,
    destinationIban: SYNTH_DEST_IBAN,
    amountBani: '1000',
    paymentReference: 'ELECTRICA TEST/0001/T-1001',
    submittedAt: '2026-12-26T19:00:00.000Z',
    now: '2026-12-26T19:25:00.000Z'
  };

  const validInput = {
    accountHeaderText: SYNTH_SOURCE_IBAN,
    collapsedRowText: '26. dec ELECTRICA TEST -10,00 RON',
    expandedRowText: [
      '26. dec ELECTRICA TEST',
      `Cod IBAN: ${SYNTH_DEST_IBAN}`,
      'Info: ELECTRICA TEST/0001/T-1001',
      'Data decontarii: 26.12.2026',
      'Comision: 0,00 RON',
      'Sold disponibil: 1.234,56 RON'
    ].join('\n'),
    modalShellText:
      'Descarca si printeaza\nUneori trebuie sa fie negru pe alb: descarca doar ceea ce este necesar ca fisier PDF si tipareste ca ultima optiune.'
  };

  it('verifies valid BCR single-printing-modal image receipt strictly from account header + collapsed + expanded DR row', () => {
    const res = verifyExpandedDrRowForImageReceiptModal(validInput, expected);
    expect(res.ok).toBe(true);
    expect(res.mismatches).toEqual([]);
    expect(res.detailedStatus).toBe('registered');
    expect(res.diagnosticCode).toBe('MODAL_IMAGE_RECEIPT_VERIFIED');
    expect(res.bankStatusEvidence).toBe('registered');
    expect(res.extractedBankDateIso).toBe('2026-12-26');
  });

  const negativeCases: Array<{
    label: string;
    override: Partial<typeof validInput>;
    expectedCode?: string;
  }> = [
    {
      label: 'wrong source IBAN in header and expanded row',
      override: { accountHeaderText: 'RO11BTRL0000000000009999' }
    },
    {
      label: 'wrong destination IBAN in expanded row',
      override: {
        expandedRowText: validInput.expandedRowText.replace(
          SYNTH_DEST_IBAN,
          'RO11BTRL0000000000009999'
        )
      }
    },
    {
      label: 'wrong amount on collapsed row',
      override: { collapsedRowText: '26. dec ELECTRICA TEST -20,00 RON' }
    },
    {
      label: 'contradicting primary amount label in expanded row',
      override: { expandedRowText: validInput.expandedRowText + '\nSuma transferata: -25,00 RON' }
    },
    {
      label: 'wrong reference in expanded row',
      override: {
        expandedRowText: validInput.expandedRowText.replace(
          'ELECTRICA TEST/0001/T-1001',
          'OTHER/9999/Z-0001'
        )
      }
    },
    {
      label: 'missing date when submittedAt is set',
      override: {
        collapsedRowText: 'ELECTRICA TEST -10,00 RON',
        expandedRowText: validInput.expandedRowText
          .replace('26. dec ', '')
          .replace('Data decontarii: 26.12.2026', '')
      },
      expectedCode: 'MODAL_DATE_MISSING'
    },
    {
      label: 'old out-of-window date',
      override: {
        collapsedRowText: 'ELECTRICA TEST -10,00 RON',
        expandedRowText: validInput.expandedRowText
          .replace('26. dec ', '')
          .replace('26.12.2026', '10.12.2026')
      }
    },
    {
      label: 'processing status on collapsed row',
      override: { collapsedRowText: '26. dec În curs de procesare -10,00 RON' },
      expectedCode: 'MODAL_STATUS_PROCESSING'
    },
    {
      label: 'rejected status on expanded row',
      override: { expandedRowText: validInput.expandedRowText + '\nRespinsă' },
      expectedCode: 'MODAL_STATUS_REJECTED'
    },
    {
      label: 'negated confirmation in expanded row',
      override: { expandedRowText: validInput.expandedRowText + '\nPlata nu a fost confirmată' },
      expectedCode: 'MODAL_STATUS_REJECTED'
    },
    {
      label: 'future scheduled status in expanded row',
      override: { expandedRowText: validInput.expandedRowText + '\nPlata va fi executată mâine' },
      expectedCode: 'MODAL_STATUS_PROCESSING'
    },
    {
      label: 'rejection wording in modal shell text',
      override: { modalShellText: 'Plata a fost respinsă. Contactează banca.' },
      expectedCode: 'MODAL_STATUS_REJECTED'
    }
  ];

  for (const nc of negativeCases) {
    it(`fails closed on ${nc.label}`, () => {
      const res = verifyExpandedDrRowForImageReceiptModal({ ...validInput, ...nc.override }, expected);
      expect(res.ok).toBe(false);
      expect(res.bankStatusEvidence).toBeNull();
      if (nc.expectedCode) {
        expect(res.diagnosticCode).toBe(nc.expectedCode);
      }
    });
  }

  it('passes real-shape BCR expanded row containing non-debit metadata (Max. 7MB, date, fee, balance)', () => {
    const res = verifyExpandedDrRowForImageReceiptModal(
      {
        ...validInput,
        expandedRowText: [
          '26. dec ELECTRICA TEST',
          `Cod IBAN: ${SYNTH_DEST_IBAN}`,
          'Info: ELECTRICA TEST/0001/T-1001',
          'Data decontarii: 26.12.2026',
          'Adauga fisier (Max. 7MB)',
          'Comision: 0,00 RON',
          'Sold disponibil: 1.234,56 RON',
          'Sold curent: -100,00 RON'
        ].join('\n')
      },
      expected
    );
    expect(res.ok).toBe(true);
    expect(res.mismatches).toEqual([]);
    expect(res.bankStatusEvidence).toBe('registered');
    expect(res.extractedBankDateIso).toBe('2026-12-26');
  });

  it('rejects unlabeled differing negative debit amounts and foreign currency negative debit tokens in expandedRowText', () => {
    const diffDebit = verifyExpandedDrRowForImageReceiptModal(
      {
        ...validInput,
        expandedRowText: validInput.expandedRowText + '\n-25,00 RON'
      },
      expected
    );
    expect(diffDebit.ok).toBe(false);
    expect(diffDebit.mismatches).toContain('amount');
    expect(diffDebit.bankStatusEvidence).toBeNull();

    const foreignSameAmt = verifyExpandedDrRowForImageReceiptModal(
      {
        ...validInput,
        expandedRowText: validInput.expandedRowText + '\n-10,00 EUR'
      },
      expected
    );
    expect(foreignSameAmt.ok).toBe(false);
    expect(foreignSameAmt.mismatches).toContain('currency');
    expect(foreignSameAmt.bankStatusEvidence).toBeNull();

    const foreignDiffAmt = verifyExpandedDrRowForImageReceiptModal(
      {
        ...validInput,
        expandedRowText: validInput.expandedRowText + '\n-15,00 USD'
      },
      expected
    );
    expect(foreignDiffAmt.ok).toBe(false);
    expect(foreignDiffAmt.mismatches).toContain('currency');
    expect(foreignDiffAmt.mismatches).toContain('amount');
    expect(foreignDiffAmt.bankStatusEvidence).toBeNull();
  });

  const holdCases: ReadonlyArray<{
    label: string;
    field: 'collapsedRowText' | 'expandedRowText' | 'modalShellText';
    text: string;
    expectedMismatch: 'status_processing' | 'status_rejected';
    expectedCode: 'MODAL_STATUS_PROCESSING' | 'MODAL_STATUS_REJECTED';
  }> = [
    {
      label: 'retinuta in expanded row -> status_processing',
      field: 'expandedRowText',
      text: '\nSumă reținută. Contactează banca.',
      expectedMismatch: 'status_processing',
      expectedCode: 'MODAL_STATUS_PROCESSING'
    },
    {
      label: 'in analiza in collapsed row -> status_processing',
      field: 'collapsedRowText',
      text: ' în analiză',
      expectedMismatch: 'status_processing',
      expectedCode: 'MODAL_STATUS_PROCESSING'
    },
    {
      label: 'blocata in expanded row -> status_rejected',
      field: 'expandedRowText',
      text: '\nTranzacție blocată. Contactează banca.',
      expectedMismatch: 'status_rejected',
      expectedCode: 'MODAL_STATUS_REJECTED'
    },
    {
      label: 'neautorizata in modal shell -> status_rejected',
      field: 'modalShellText',
      text: '\nPlată neautorizată',
      expectedMismatch: 'status_rejected',
      expectedCode: 'MODAL_STATUS_REJECTED'
    },
    {
      label: 'suspendat in expanded row -> status_rejected',
      field: 'expandedRowText',
      text: '\nOrdin suspendat',
      expectedMismatch: 'status_rejected',
      expectedCode: 'MODAL_STATUS_REJECTED'
    }
  ];

  for (const hc of holdCases) {
    it(`fails closed on ${hc.label}`, () => {
      const res = verifyExpandedDrRowForImageReceiptModal(
        { ...validInput, [hc.field]: validInput[hc.field] + hc.text },
        expected
      );
      expect(res.ok).toBe(false);
      expect(res.mismatches).toContain(hc.expectedMismatch);
      expect(res.diagnosticCode).toBe(hc.expectedCode);
      expect(res.bankStatusEvidence).toBeNull();
    });
  }

  it('ignores hold keywords when inside paymentReference or pure advisory clause', () => {
    const refWithKeyword = 'ELECTRICA TEST/BLOCAT/T-1002';
    const refRes = verifyExpandedDrRowForImageReceiptModal(
      {
        ...validInput,
        expandedRowText: validInput.expandedRowText.replace(
          'ELECTRICA TEST/0001/T-1001',
          refWithKeyword
        )
      },
      { ...expected, paymentReference: refWithKeyword }
    );
    expect(refRes.ok).toBe(true);
    expect(refRes.bankStatusEvidence).toBe('registered');

    const advisoryRes = verifyExpandedDrRowForImageReceiptModal(
      {
        ...validInput,
        modalShellText:
          validInput.modalShellText +
          '\nDacă observi o eroare sau tranzacția pare blocată, contactează banca.'
      },
      expected
    );
    expect(advisoryRes.ok).toBe(true);
    expect(advisoryRes.hasAdvisoryNotice).toBe(true);
    expect(advisoryRes.bankStatusEvidence).toBe('registered');
  });

  it('enforces Astra 2026-12-26 P1 guards (authorization wait, return/storno, explicit unknown label, date conflicts, explicit Titular IBAN)', () => {
    // 1. În așteptarea autorizării -> status_processing
    const authWait = verifyExpandedDrRowForImageReceiptModal(
      { ...validInput, expandedRowText: validInput.expandedRowText + '\nÎn așteptarea autorizării' },
      expected
    );
    expect(authWait.ok).toBe(false);
    expect(authWait.mismatches).toContain('status_processing');
    expect(authWait.diagnosticCode).toBe('MODAL_STATUS_PROCESSING');

    // 2. Returnată & Stornată & Revocată -> status_rejected
    for (const word of ['Returnată', 'Stornată', 'Revocată']) {
      const rej = verifyExpandedDrRowForImageReceiptModal(
        { ...validInput, expandedRowText: validInput.expandedRowText + `\n${word}` },
        expected
      );
      expect(rej.ok).toBe(false);
      expect(rej.mismatches).toContain('status_rejected');
      expect(rej.diagnosticCode).toBe('MODAL_STATUS_REJECTED');
    }

    // 3. Explicit unknown status label -> status_unknown
    const unknownLabel = verifyExpandedDrRowForImageReceiptModal(
      { ...validInput, expandedRowText: validInput.expandedRowText + '\nStare: Verificare manuală' },
      expected
    );
    expect(unknownLabel.ok).toBe(false);
    expect(unknownLabel.mismatches).toContain('status_unknown');
    expect(unknownLabel.diagnosticCode).toBe('MODAL_STATUS_UNKNOWN');
    expect(unknownLabel.bankStatusEvidence).toBeNull();

    // 4. Summary date OK + Data decontarii >1 year old -> date_out_of_window (never falls back!)
    const staleSettlement = verifyExpandedDrRowForImageReceiptModal(
      {
        ...validInput,
        collapsedRowText: '26. dec ELECTRICA TEST -10,00 RON',
        expandedRowText: validInput.expandedRowText.replace('26.12.2026', '26.12.2025')
      },
      expected
    );
    expect(staleSettlement.ok).toBe(false);
    expect(staleSettlement.mismatches).toContain('date_out_of_window');

    // 5. Unlabeled old date in expanded row must NOT fall back to in-window collapsed date
    const unlabeledOldExpanded = verifyExpandedDrRowForImageReceiptModal(
      {
        ...validInput,
        collapsedRowText: '26. dec ELECTRICA TEST -10,00 RON',
        expandedRowText: validInput.expandedRowText
          .replace('26. dec ', '10.12.2025 ')
          .replace('Data decontarii: 26.12.2026', '')
      },
      expected
    );
    expect(unlabeledOldExpanded.ok).toBe(false);
    expect(unlabeledOldExpanded.mismatches).toContain('date_out_of_window');

    // 6. Tiparit la old date is ignored; normal Data valutei (+3 days) still passes; >30d Data valutei fails
    const printAndValuteOk = verifyExpandedDrRowForImageReceiptModal(
      {
        ...validInput,
        expandedRowText:
          validInput.expandedRowText + '\nTiparit la: 01.01.2020\nData valutei: 29.12.2026'
      },
      expected
    );
    expect(printAndValuteOk.ok).toBe(true);
    expect(printAndValuteOk.extractedBankDateIso).toBe('2026-12-26');

    const valuteTooOld = verifyExpandedDrRowForImageReceiptModal(
      {
        ...validInput,
        expandedRowText: validInput.expandedRowText + '\nData valutei: 01.01.2025'
      },
      expected
    );
    expect(valuteTooOld.ok).toBe(false);
    expect(valuteTooOld.mismatches).toContain('date_out_of_window');

    // 7. Account header matches expSource, BUT explicit Titular carries a DIFFERENT IBAN -> source_iban!
    const contradictingTitular = verifyExpandedDrRowForImageReceiptModal(
      {
        ...validInput,
        accountHeaderText: SYNTH_SOURCE_IBAN,
        expandedRowText: validInput.expandedRowText + '\nTitular: RO11BTRL0000000000009999'
      },
      expected
    );
    expect(contradictingTitular.ok).toBe(false);
    expect(contradictingTitular.mismatches).toContain('source_iban');
    expect(contradictingTitular.bankStatusEvidence).toBeNull();
  });

  it('Audit655 date: rejects stale Data decontarii across colon, space, and newline DOM separators', () => {
    for (const sep of [': ', ' ', '\n']) {
      const res = verifyExpandedDrRowForImageReceiptModal(
        {
          ...validInput,
          expandedRowText: validInput.expandedRowText.replace(
            'Data decontarii: 26.12.2026',
            `Data decontarii${sep}01.01.2020`
          )
        },
        expected
      );
      expect(res.ok).toBe(false);
      expect(res.mismatches).toContain('date_out_of_window');
      expect(res.bankStatusEvidence).toBeNull();
    }

    // Single-line / two-column PDF regressions (#310)
    const dateOpts = { submittedAt: expected.submittedAt, now: expected.now };
    expect(
      hasOutOfWindowOperationDate('Tiparit la 26.12.2026 Data decontarii 01.01.2020', dateOpts)
    ).toBe(true);
    expect(
      hasOutOfWindowOperationDate('Data decontarii 01.01.2020   Data tiparirii 26.12.2026', dateOpts)
    ).toBe(true);
    expect(
      hasOutOfWindowOperationDate('Tiparit la 26.12.2026 12:30 Data decontarii 26.12.2026', dateOpts)
    ).toBe(false);
  });
});

// ===========================================================================
// 7. Audit655 PDF end-to-end matrix (blank-white, swapped, old-date, mixed-dr, wrong-dr, positive, valid-ink-raster)
// ===========================================================================

describe('7. Audit655 PDF end-to-end matrix (blank-white, swapped, old-date, mixed-dr, wrong-dr, positive)', () => {
  const baseText = (parts: string[]) => parts.join(' ');
  const cases: ReadonlyArray<{
    name: string;
    build: () => Buffer;
    expectedOk: boolean;
  }> = [
    {
      name: 'blank-white-image',
      build: () => buildBlankWhiteImagePdf(12_500),
      expectedOk: false
    },
    {
      name: 'swapped',
      build: () =>
        buildSyntheticTextPdf(
          baseText([
            `Titular: ${SYNTH_DEST_IBAN}`,
            `Partener: ${SYNTH_SOURCE_IBAN}`,
            'Suma: -17,91 RON',
            `Referinta: ${SYNTH_REF}`,
            'Data decontarii: 24.12.2026',
            'Ordin: DRSYNTH9001'
          ]),
          12_500,
          1400
        ),
      expectedOk: false
    },
    {
      name: 'old-date',
      build: () =>
        buildSyntheticTextPdf(
          baseText([
            `Titular: ${SYNTH_SOURCE_IBAN}`,
            `Partener: ${SYNTH_DEST_IBAN}`,
            'Suma: -17,91 RON',
            `Referinta: ${SYNTH_REF}`,
            'Data decontarii: 01.01.2020',
            'Ordin: DRSYNTH9001'
          ]),
          12_500,
          1400
        ),
      expectedOk: false
    },
    {
      name: 'mixed-dr',
      build: () =>
        buildSyntheticTextPdf(
          baseText([
            `Titular: ${SYNTH_SOURCE_IBAN}`,
            `Partener: ${SYNTH_DEST_IBAN}`,
            'Suma: -17,91 RON',
            `Referinta: ${SYNTH_REF}`,
            'Data decontarii: 24.12.2026',
            'Ordin: DRSYNTH9001',
            'Alt ordin: DROTHER9999'
          ]),
          12_500,
          1600
        ),
      expectedOk: false
    },
    {
      name: 'wrong-dr',
      build: () =>
        buildSyntheticTextPdf(
          baseText([
            `Titular: ${SYNTH_SOURCE_IBAN}`,
            `Partener: ${SYNTH_DEST_IBAN}`,
            'Suma: -17,91 RON',
            `Referinta: ${SYNTH_REF}`,
            'Data decontarii: 24.12.2026',
            'Ordin: DROTHER9999'
          ]),
          12_500,
          1400
        ),
      expectedOk: false
    },
    {
      name: 'positive',
      build: () =>
        buildSyntheticTextPdf(
          baseText([
            `Titular: ${SYNTH_SOURCE_IBAN}`,
            `Partener: ${MUNTENIA_CONFERENCE_BENEFICIARY} ${SYNTH_DEST_IBAN}`,
            'Suma: -17,91 RON',
            `Referinta: ${SYNTH_REF}`,
            'Data decontarii: 24.12.2026',
            'Ordin: DRSYNTH9001',
            'Tranzactia a fost inregistrata.'
          ]),
          12_500,
          1600
        ),
      expectedOk: true
    },
    {
      name: 'valid-ink-raster',
      build: () => buildSyntheticRasterPdf(12_500),
      expectedOk: true
    }
  ];

  for (const tc of cases) {
    it(`Audit655 PDF "${tc.name}" -> ok=${tc.expectedOk}`, async () => {
      const dir = makeTempDir(`audit655-${tc.name}-`);
      const { dbPath, backupsDir } = seedBlockedTransferDb(dir, {
        submittedAt: '2026-12-24T17:00:00.000Z',
        pushExpiresAt: '2026-12-24T17:05:00.000Z'
      });
      const store = new LedgerStore({ dbPath, backupsDir });
      store.open();
      try {
        const archiveFs = new ArchiveFs({ userDataDir: dir, documentsDir: join(dir, 'archive') });
        const vault = new SecretVault(join(dir, 'vault.json'), makeMockVaultBackend());
        vault.initAfterAppReady();
        vault.setGeorgeUserId(SYNTH_GEORGE_USER);
        vault.setPortalPassword('acct-synth', SYNTH_PORTAL_PASS);

        const uploadCalls = vi.fn(async () => ({
          verified: true,
          portalBlobId: 'blob-audit655',
          verifiedAt: '2026-12-26T12:10:00.000Z',
          siblingUpdatedIds: [],
          dashboardDeltaMatched: true
        }));
        const { fakePage, counters } = buildChainMockPage(dir, 'success', tc.build(), {
          auditDr: 'DRSYNTH9001'
        });
        const { adapter } = makeAdapterForFakePage(fakePage);

        const orchestrator = new PaymentOrchestrator({
          ledger: store,
          vault,
          archiveFs,
          pdfVerifier: new PdfVerifier({
            ocrEngine: {
              isAvailable: () => true,
              recognizePng: async () => ({
                ok: true,
                text: `Titular: ION TEST\nCod IBAN ${SYNTH_SOURCE_IBAN}\nPartener: ${MUNTENIA_CONFERENCE_BENEFICIARY}\nCod IBAN ${SYNTH_DEST_IBAN}\n-17,91 RON\nDetaliile platii: ${SYNTH_REF}\nData decontarii: 24.12.2026\nTranzactia a fost inregistrata.`,
                confidence: 95,
                durationMs: 4,
                imageWidth: 300,
                imageHeight: 200,
                lang: 'ron+eng'
              })
            }
          }),
          portalAdapter: {
            syncAll: async () => {
              throw new Error('unused');
            },
            getInvoiceLines: async () => [],
            uploadPaymentProof: uploadCalls,
            verifyInvoicePaidWithProof: async () => ({ isPaid: false, documentsBlobId: null })
          } as unknown as IPortalAdapter,
          georgeAdapter: adapter,
          manualAttachAdapter: {} as unknown as IManualAttachAdapter,
          whatsappMessenger: {
            checkWebSession: async () => ({ mode: 'wa_me_manual', state: 'connected', messageRo: 'ok' }),
            buildWaMeUrl: () => 'https://wa.me/40741000999',
            sendProof: async () => ({
              kind: 'wa_me_opened',
              waMeUrl: 'https://wa.me/40741000999',
              messageText: ''
            })
          } as unknown as IWhatsAppMessenger,
          selectorManifest: loadManifestService(),
          redactor: new DiagnosticRedactor()
        });

        const recovered = await orchestrator.autoReconcileTransfer('tr-blocked-r1');
        expect(counters.submits + counters.redos).toBe(0);
        expect(store.getActiveTransferForInvoice('acct-synth', 'C1', 'inv-r1')).not.toBeNull();
        if (tc.expectedOk) {
          expect(recovered.status).toBe('PORTAL_UPLOADED');
          expect(uploadCalls).toHaveBeenCalledTimes(1);
        } else {
          expect(recovered.status).toBe('PARTIAL_FAILED_PDF');
          expect(uploadCalls).toHaveBeenCalledTimes(0);
        }
      } finally {
        store.close();
      }
    });
  }
});
