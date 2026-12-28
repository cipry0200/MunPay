/**
 * Independent Offline Local OCR & Proof Verification Test Suite.
 *
 * Strictly offline, synthetic data only, temporary SQLite DBs, zero network calls,
 * zero real banking data, zero live portal/George/WhatsApp access.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  DiagnosticRedactor,
  LocalTesseractOcrEngine,
  PaymentOrchestrator,
  PdfVerifier,
  extractBankPrintedReference,
  extractSourceAccountHolder,
  type IPdfOcrEngine
} from '../src/main/core';
import { ArchiveFs, LedgerStore } from '../src/main/storage';
import { LATEST_SCHEMA_VERSION, SCHEMA_V1_DDL } from '../src/main/storage/ledger-schema';
import type {
  IBcrGeorgeAdapter,
  IManualAttachAdapter,
  IPortalAdapter,
  ISecretVault,
  ISelectorManifestService,
  IWhatsAppMessenger,
  PdfVerifyExpectation
} from '../src/main/interfaces';
import { MUNTENIA_CONFERENCE_BENEFICIARY, MUNTENIA_CONFERENCE_IBAN } from '../src/shared/iban';
import { buildPaymentReference } from '../src/shared/templates';
import {
  buildBlankWhiteRasterPdf,
  buildDarkBarsOnlyRasterPdf,
  buildSyntheticRasterReceiptPdf,
  disposeSyntheticReceiptRenderer
} from './helpers/synthetic-raster-receipt';

const SYNTH_SOURCE_IBAN = 'RO49AAAA1B31007593840000';
const SYNTH_DEST_IBAN = MUNTENIA_CONFERENCE_IBAN;
const SYNTH_BEN_NAME = 'BISERICA ADVENTISTA TEST CM';
const SYNTH_HOLDER_NAME = 'ION TEST POPESCU';
const SYNTH_INVOICE_NO = 'SYNTH-1001';
const SYNTH_LOC_CODE = '0236';
const SYNTH_PAY_REF = `ENGIE TEST SA/${SYNTH_LOC_CODE}/${SYNTH_INVOICE_NO}`;
const SYNTH_AMOUNT_BANI = '12550'; // 125,50 RON
const SYNTH_PRINTED_REF = '261226A999000111';
const SYNTH_DR_ID = 'DR00009999888877';
const SYNTH_SUBMITTED_AT = '2026-12-26T10:00:00.000Z';
const SYNTH_NOW = '2026-12-26T10:05:00.000Z';

const BASE_EXPECTED: PdfVerifyExpectation = {
  sourceIban: SYNTH_SOURCE_IBAN,
  destinationIban: SYNTH_DEST_IBAN,
  beneficiaryName: SYNTH_BEN_NAME,
  sourceHolderName: SYNTH_HOLDER_NAME,
  amountBani: SYNTH_AMOUNT_BANI,
  paymentReference: SYNTH_PAY_REF,
  invoiceNumber: SYNTH_INVOICE_NO,
  locationCode: SYNTH_LOC_CODE,
  bankOrderId: SYNTH_DR_ID,
  bankPrintedReference: SYNTH_PRINTED_REF,
  expectedSettlementDateIso: '2026-12-26',
  submittedAt: SYNTH_SUBMITTED_AT,
  now: SYNTH_NOW
};

const tempDirs: string[] = [];
function makeTempDir(prefix = 'um-ocr-test-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

const sharedOcrEngine = new LocalTesseractOcrEngine({
  lang: 'ron+eng',
  modelVariant: '4.0.0_best_int',
  timeoutMs: 30_000
});

afterEach(() => {
  vi.useRealTimers();
});

afterAll(async () => {
  await sharedOcrEngine.dispose();
  await disposeSyntheticReceiptRenderer();
  for (const d of tempDirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  }
}, 30_000);

function buildMinimalZeroPagePdf(): Buffer {
  return Buffer.from(
    '%PDF-1.4\n' +
      '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n' +
      '2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n' +
      'xref\n0 3\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n' +
      'trailer\n<< /Size 3 /Root 1 0 R >>\nstartxref\n110\n%%EOF\n',
    'latin1'
  );
}

function buildBlankRectPdf(padBytes = 12_500): Buffer {
  const stream = `q 0 0 100 100 re f Q\n${' '.repeat(padBytes)}`;
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`
  ];
  let doc = '%PDF-1.6\n';
  const offsets: number[] = [];
  for (let i = 0; i < objs.length; i++) {
    offsets.push(doc.length);
    doc += `${i + 1} 0 obj\n${objs[i]}\nendobj\n`;
  }
  const xrefPos = doc.length;
  doc += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) doc += `${String(off).padStart(10, '0')} 00000 n \n`;
  doc += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(doc, 'ascii');
}

function buildValidOnePageNativePdf(padBytes = 12_500): Buffer {
  const stream = `q Q\n${' '.repeat(padBytes)}`;
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`
  ];
  let doc = '%PDF-1.6\n';
  const offsets: number[] = [];
  for (let i = 0; i < objs.length; i++) {
    offsets.push(doc.length);
    doc += `${i + 1} 0 obj\n${objs[i]}\nendobj\n`;
  }
  const xrefPos = doc.length;
  doc += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) doc += `${String(off).padStart(10, '0')} 00000 n \n`;
  doc += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(doc, 'ascii');
}

function buildOrchestratorFixture(options?: {
  pdfVerifier?: PdfVerifier;
  georgeOverrides?: Partial<IBcrGeorgeAdapter>;
  portalOverrides?: Partial<IPortalAdapter>;
  manualOverrides?: Partial<IManualAttachAdapter>;
}) {
  const dir = makeTempDir('um-ocr-orch-');
  const dbPath = join(dir, 'ledger.sqlite');
  const userDataDir = join(dir, 'userData');
  const documentsDir = join(dir, 'docs');
  mkdirSync(userDataDir, { recursive: true });
  mkdirSync(documentsDir, { recursive: true });

  const ledger = new LedgerStore({ dbPath, backupsDir: join(userDataDir, 'backups') });
  ledger.open();
  ledger.upsertPortalAccount({
    id: 'acc_test',
    label: 'Cont Test',
    email: 'test@local.invalid',
    kind: 'biserici'
  });
  ledger.upsertLocationFromSync({
    portalAccountId: 'acc_test',
    consumptionId: 'loc_1',
    name: 'Biserica Test',
    iban: SYNTH_DEST_IBAN,
    payEnabled: true,
    payOpEnabled: true,
    dashboardBalanceBani: SYNTH_AMOUNT_BANI,
    computedBalanceBani: SYNTH_AMOUNT_BANI,
    balanceReconciled: true,
    lastSyncAt: SYNTH_SUBMITTED_AT,
    rule: 'BANK_TRANSFER'
  });
  ledger.updateSettings({
    defaultSourceIban: SYNTH_SOURCE_IBAN,
    allowedConferenceIbans: [SYNTH_DEST_IBAN],
    amountWarningBani: '5000000',
    amountHardBlockBani: '10000000',
    whatsappMode: 'wa_me_manual'
  });
  ledger.replaceInvoicesForAccount('acc_test', [
    {
      id: 'acc_test:loc_1:inv_1',
      portalAccountId: 'acc_test',
      consumptionId: 'loc_1',
      invoiceId: 'inv_1',
      locationName: 'Biserica Test',
      providerName: 'ENGIE TEST SA',
      cif: 'RO123456',
      invoiceNumber: SYNTH_INVOICE_NO,
      referintaConferinta: SYNTH_LOC_CODE,
      issueDate: '2026-12-20',
      dueDate: '2027-01-20',
      sumaBani: SYNTH_AMOUNT_BANI,
      paidAmountBani: '0',
      remainingBani: SYNTH_AMOUNT_BANI,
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
      updatedAt: SYNTH_SUBMITTED_AT
    }
  ]);

  const archiveFs = new ArchiveFs({ userDataDir, documentsDir });
  const redactor = new DiagnosticRedactor();
  const uploadCalls: string[] = [];
  let executeCalls = 0;

  const vault: ISecretVault = {
    initAfterAppReady: () => {},
    isAvailable: () => true,
    needsReauth: () => false,
    getGeorgeUserId: () => 'GEORGE-TEST-ID',
    setGeorgeUserId: () => {},
    deleteGeorgeUserId: () => {},
    getPortalPassword: () => 'secret-pw',
    setPortalPassword: () => {},
    deletePortalPassword: () => {},
    getPortalCookies: () => null,
    setPortalCookies: () => {},
    deletePortalCookies: () => {},
    clearAll: () => {}
  };

  const portalAdapter: IPortalAdapter = {
    loginAndSync: async () => {
      throw new Error('unused');
    },
    fetchInvoiceDetails: async () => [],
    uploadPaymentProof: async (input) => {
      uploadCalls.push(input.proofFilePath);
      return {
        portalBlobId: 'blob_test_1',
        verified: true,
        verifiedAt: SYNTH_NOW,
        siblingUpdatedIds: []
      };
    },
    verifyInvoicePaidWithProof: async () => ({
      isPaid: false,
      documentsBlobId: null,
      found: true,
      remainingBani: SYNTH_AMOUNT_BANI,
      destinationIban: SYNTH_DEST_IBAN,
      currencyId: 'RON',
      paymentStatus: 0
    }),
    ...options?.portalOverrides
  };

  const georgeAdapter: IBcrGeorgeAdapter = {
    discoverSourceAccounts: async () => [],
    openBankSession: async () => {},
    closeBankSession: async () => {},
    executeSingleTransfer: async () => {
      executeCalls++;
      return {
        kind: 'aborted',
        errorCode: 'UNUSED',
        messageRo: 'unused'
      };
    },
    captureOrderPdf: async () => {
      executeCalls++;
      throw new Error('unused');
    },
    reconcileOrder: async () => ({
      outcome: 'still_unknown',
      messageRo: 'unused'
    }),
    ...options?.georgeOverrides
  };

  const manualAttachAdapter: IManualAttachAdapter = {
    inspectPdfOrImage: async () => ({
      sourcePath: '',
      sizeBytes: 0,
      mimeType: 'application/pdf',
      isImage: false,
      wasDownscaled: false,
      downscaledPath: null,
      hasTextLayer: false,
      extractedTextSample: '',
      matchesAmount: null,
      matchesInvoiceNumber: null,
      matchesIban: null,
      detectedAmountHint: null,
      contradictions: [],
      previewDataUrl: null,
      requiresVisualConfirmation: true
    }),
    copyAndPrepareProof: (_inv, fp) => {
      const buf = readFileSync(fp);
      const sha256 = createHash('sha256').update(buf).digest('hex');
      return { archivedPath: fp, sha256, sizeBytes: buf.length, wasDownscaled: false };
    },
    ...options?.manualOverrides
  };

  const whatsappMessenger: IWhatsAppMessenger = {
    checkWebSession: async () => 'logged_out',
    buildWaMeUrl: () => 'https://wa.me/40700000000',
    sendProof: async () => ({ kind: 'wa_me_opened', waMeUrl: 'https://wa.me/40700000000', messageText: '' })
  };

  const selectorManifest = {
    getManifest: () => ({
      george: {
        referenceMaxLen: 140,
        bannedActionTexts: [],
        bannedSelectors: []
      }
    })
  } as unknown as ISelectorManifestService;

  const pdfVerifier = options?.pdfVerifier ?? new PdfVerifier({ ocrEngine: sharedOcrEngine });
  const orchestrator = new PaymentOrchestrator({
    ledger,
    vault,
    archiveFs,
    pdfVerifier,
    portalAdapter,
    georgeAdapter,
    manualAttachAdapter,
    whatsappMessenger,
    selectorManifest,
    redactor,
    now: () => new Date(SYNTH_NOW)
  });

  const paymentRef = buildPaymentReference('ENGIE TEST SA', SYNTH_LOC_CODE, SYNTH_INVOICE_NO).reference;

  return {
    dir,
    dbPath,
    ledger,
    archiveFs,
    redactor,
    orchestrator,
    uploadCalls,
    getExecuteCalls: () => executeCalls,
    paymentRef
  };
}

describe('extractBankPrintedReference & extractSourceAccountHolder', () => {
  it('distinguishes printed bank reference from internal DR ID, IBAN, and invoice payment reference', () => {
    const sample = [
      'Titular: ION TEST POPESCU',
      'Referinta',
      '261226A999000111',
      'Detaliile platii: ENGIE TEST SA/0236/SYNTH-1001',
      'Ordin intern: DR00009999888877'
    ].join('\n');

    expect(extractBankPrintedReference(sample, SYNTH_PAY_REF, SYNTH_INVOICE_NO)).toBe(
      '261226A999000111'
    );
    expect(extractBankPrintedReference('Referinta: DR00009999888877', SYNTH_PAY_REF)).toBeNull();
    expect(extractBankPrintedReference(`Referinta: ${SYNTH_INVOICE_NO}`, SYNTH_PAY_REF, SYNTH_INVOICE_NO)).toBeNull();
    expect(extractBankPrintedReference(`Referinta: ${SYNTH_DEST_IBAN}`, SYNTH_PAY_REF)).toBeNull();
    expect(extractBankPrintedReference('Referinta tranzactiei nu exista', SYNTH_PAY_REF)).toBeNull();
  });

  it('extracts payer holder name from explicit Titular label or clean account header line', () => {
    expect(extractSourceAccountHolder('Contul meu\nRO49AAAA1B31007593840000\n7 851,08 RON', 'Titular\nIon Test Popescu\nCod IBAN')).toBe(
      'Ion Test Popescu'
    );
    expect(extractSourceAccountHolder('Ion Test Popescu\nContul meu\nRO49AAAA1B31007593840000', '')).toBe(
      'Ion Test Popescu'
    );
    expect(extractSourceAccountHolder('Contul meu\nRO49AAAA1B31007593840000', '')).toBeNull();
  });

  it('rejects UI button captions like Copiaza IBAN and non-payer Titular labels while extracting clean holder name', () => {
    expect(
      extractSourceAccountHolder('RO49AAAA1B31007593840000\nCopiaza IBAN', '')
    ).toBeNull();
    expect(
      extractSourceAccountHolder(
        'Ion Test Popescu\nContul meu\nRO49AAAA1B31007593840000\nCopiaza IBAN',
        ''
      )
    ).toBe('Ion Test Popescu');
    expect(
      extractSourceAccountHolder('', 'Titular beneficiar: Alta Persoana Fictiva')
    ).toBeNull();
    // NFD-decomposed Romanian diacritics in explicit Titular line must preserve clean NFC slice
    expect(
      extractSourceAccountHolder('', `Titular: ${'Ștefan Țăranu'.normalize('NFD')}`)
    ).toBe('Ștefan Țăranu');
  });
});

describe('Independent Offline Local OCR (real Tesseract ron+eng)', () => {
  it('verifies a synthetic readable raster BCR-style PDF strictly offline with honest null DR when omitted', async () => {
    const dir = makeTempDir();
    const pdfPath = join(dir, 'receipt-valid.pdf');
    writeFileSync(pdfPath, await buildSyntheticRasterReceiptPdf());

    const verifier = new PdfVerifier({ ocrEngine: sharedOcrEngine });
    const res = await verifier.verifyOfficialBankPdfStrict(pdfPath, {
      modalDomVerified: true,
      expected: BASE_EXPECTED
    });

    expect(res.valid).toBe(true);
    expect(res.outcome).toBe('verified');
    expect(res.reasonCode).toBe('PDF_VERIFIED_OCR');
    expect(res.verificationSource).toBe('local_ocr');
    expect(res.hasTextLayer).toBe(false);
    expect(res.manualReviewRequired).toBe(false);
    expect((res.ocrConfidence ?? 0) >= 60).toBe(true);
    expect(res.matchesStatus).toBe(true);
    expect(res.matchesAmount).toBe(true);
    expect(res.matchesSourceIban).toBe(true);
    expect(res.matchesDestinationIban).toBe(true);
    expect(res.matchesIbanRoles).toBe(true);
    expect(res.matchesBeneficiaryName).toBe(true);
    expect(res.matchesSourceHolder).toBe(true);
    expect(res.matchesInvoiceNumber).toBe(true);
    expect(res.matchesReference).toBe(true);
    expect(res.matchesLocationCode).toBe(true);
    expect(res.matchesBankPrintedReference).toBe(true);
    expect(res.matchesSettlementDate).toBe(true);
    // DR... is not printed on BCR receipts -> honest null (never required, never claimed matched!)
    expect(res.matchesOrderId).toBeNull();
    // Privacy: zero raw OCR text exposed in extractedTextSample
    expect(res.extractedTextSample).toBe('');

    // When bankPrintedReference is not supplied in expectations, flag stays honest null
    const withoutPrintedRef = await verifier.verifyOfficialBankPdfStrict(pdfPath, {
      modalDomVerified: true,
      expected: { ...BASE_EXPECTED, bankPrintedReference: null }
    });
    expect(withoutPrintedRef.valid).toBe(true);
    expect(withoutPrintedRef.matchesBankPrintedReference).toBeNull();
  }, 30_000);

  it('uses native text verification directly without invoking OCR when text layer is complete', async () => {
    const dir = makeTempDir();
    const pdfPath = join(dir, 'native-ok.pdf');
    writeFileSync(pdfPath, buildValidOnePageNativePdf());

    const recognizeSpy = vi.fn(async () => {
      throw new Error('OCR must not be called for complete native-text PDFs');
    });
    const spyOcr: IPdfOcrEngine = {
      isAvailable: () => true,
      recognizePng: recognizeSpy
    };

    const verifier = new PdfVerifier({
      ocrEngine: spyOcr,
      extractTextFn: async () =>
        [
          SYNTH_BEN_NAME,
          `-125,50 RON`,
          `Titular: ${SYNTH_HOLDER_NAME}`,
          `Cod IBAN ${SYNTH_SOURCE_IBAN}`,
          `Partener: ${SYNTH_BEN_NAME}`,
          `Cod IBAN ${SYNTH_DEST_IBAN}`,
          `Detaliile platii: ${SYNTH_PAY_REF}`,
          `Data decontarii: 26.12.2026`,
          `Referinta: ${SYNTH_PRINTED_REF}`,
          'Tranzactia a fost inregistrata.'
        ].join('\n')
    });

    const res = await verifier.verifyOfficialBankPdfStrict(pdfPath, {
      modalDomVerified: true,
      expected: BASE_EXPECTED
    });

    expect(res.valid).toBe(true);
    expect(res.verificationSource).toBe('native_text');
    expect(res.reasonCode).toBe('PDF_VERIFIED_TEXT');
    expect(res.matchesBankPrintedReference).toBe(true);
    expect(res.matchesSourceHolder).toBe(true);
    expect(res.matchesBeneficiaryName).toBe(true);
    expect(res.matchesLocationCode).toBe(true);
    expect(res.matchesSettlementDate).toBe(true);
    expect(recognizeSpy).not.toHaveBeenCalled();
  });

  it('blocks wrong invoice at same amount, swapped IBANs, wrong printed ref, stale date, wrong amount/credit/EUR, wrong status, wrong location code, wrong beneficiary, and contradicting DR via real OCR', async () => {
    const dir = makeTempDir();
    const verifier = new PdfVerifier({ ocrEngine: sharedOcrEngine });

    const cases: Array<{
      name: string;
      pdf: Buffer;
      expectOutcome: 'contradiction' | 'manual_review_required';
      assert?: (r: Awaited<ReturnType<PdfVerifier['verifyOfficialBankPdfStrict']>>) => void;
    }> = [
      {
        name: 'different invoice number same amount',
        pdf: await buildSyntheticRasterReceiptPdf({
          paymentSummaryLine: 'ENGIE TEST SA/0236/SYNTH-9999',
          paymentDetailsLine: 'ENGIE TEST SA/0236/SYNTH-9999'
        }),
        expectOutcome: 'contradiction',
        assert: (r) => expect(r.matchesInvoiceNumber).toBe(false)
      },
      {
        name: 'swapped payer/payee IBANs',
        pdf: await buildSyntheticRasterReceiptPdf({
          sourceIban: SYNTH_DEST_IBAN,
          destinationIban: SYNTH_SOURCE_IBAN
        }),
        expectOutcome: 'contradiction',
        assert: (r) => expect(r.matchesIbanRoles).toBe(false)
      },
      {
        name: 'wrong printed bank reference',
        pdf: await buildSyntheticRasterReceiptPdf({
          printedBankRef: '261226B111222333'
        }),
        expectOutcome: 'contradiction',
        assert: (r) => expect(r.matchesBankPrintedReference).toBe(false)
      },
      {
        name: 'stale settlement date with current Tiparit la',
        pdf: await buildSyntheticRasterReceiptPdf({
          settlementDate: '20.11.2026',
          valueDate: '20.11.2026',
          printedAtLine: 'TIPARIT LA: 26.12.2026'
        }),
        expectOutcome: 'contradiction',
        assert: (r) => expect(r.matchesSettlementDate).toBe(false)
      },
      {
        name: 'wrong debit amount',
        pdf: await buildSyntheticRasterReceiptPdf({
          amountLine: '-125,51 RON'
        }),
        expectOutcome: 'contradiction',
        assert: (r) => expect(r.matchesAmount).toBe(false)
      },
      {
        name: 'credit direction (+) instead of debit (-)',
        pdf: await buildSyntheticRasterReceiptPdf({
          amountLine: '+125,50 RON'
        }),
        expectOutcome: 'contradiction',
        assert: (r) => expect(r.matchesAmount).toBe(false)
      },
      {
        name: 'foreign currency EUR instead of RON',
        pdf: await buildSyntheticRasterReceiptPdf({
          amountLine: '-125,50 EUR'
        }),
        expectOutcome: 'contradiction',
        assert: (r) => expect(r.matchesAmount).toBe(false)
      },
      {
        name: 'rejected bank status',
        pdf: await buildSyntheticRasterReceiptPdf({
          statusLine: 'Tranzactia a fost respinsa.'
        }),
        expectOutcome: 'contradiction',
        assert: (r) => expect(r.matchesStatus).toBe(false)
      },
      {
        name: 'processing bank status',
        pdf: await buildSyntheticRasterReceiptPdf({
          statusLine: 'In curs de procesare.'
        }),
        expectOutcome: 'contradiction',
        assert: (r) => expect(r.matchesStatus).toBe(false)
      },
      {
        name: 'missing bank status requires manual review',
        pdf: await buildSyntheticRasterReceiptPdf({
          statusLine: null
        }),
        expectOutcome: 'manual_review_required',
        assert: (r) => {
          expect(r.matchesStatus).toBeNull();
          expect(r.missingEssentialFields).toContain('status');
        }
      },
      {
        name: 'wrong location code',
        pdf: await buildSyntheticRasterReceiptPdf({
          paymentSummaryLine: 'ENGIE TEST SA/0999/SYNTH-1001',
          paymentDetailsLine: 'ENGIE TEST SA/0999/SYNTH-1001'
        }),
        expectOutcome: 'contradiction',
        assert: (r) => expect(r.matchesLocationCode).toBe(false)
      },
      {
        name: 'wrong beneficiary name',
        pdf: await buildSyntheticRasterReceiptPdf({
          headerBeneficiary: 'ALTA PERSOANA FICTIVA SRL',
          partenerName: 'ALTA PERSOANA FICTIVA SRL'
        }),
        expectOutcome: 'contradiction',
        assert: (r) => expect(r.matchesBeneficiaryName).toBe(false)
      },
      {
        name: 'wrong source holder name',
        pdf: await buildSyntheticRasterReceiptPdf({
          titularName: 'ALT TITULAR FICTIV'
        }),
        expectOutcome: 'contradiction',
        assert: (r) => expect(r.matchesSourceHolder).toBe(false)
      },
      {
        name: 'contradicting internal DR ID printed on receipt',
        pdf: await buildSyntheticRasterReceiptPdf({
          internalDrLine: 'DR99999999999999'
        }),
        expectOutcome: 'contradiction',
        assert: (r) => expect(r.matchesOrderId).toBe(false)
      }
    ];

    for (const tc of cases) {
      const fp = join(dir, `${tc.name.replace(/[^a-z0-9]+/gi, '-')}.pdf`);
      writeFileSync(fp, tc.pdf);
      const res = await verifier.verifyOfficialBankPdfStrict(fp, {
        modalDomVerified: true,
        expected: BASE_EXPECTED
      });
      expect(res.valid, `Case "${tc.name}" must be rejected`).toBe(false);
      expect(
        res.outcome,
        `Case "${tc.name}" outcome (reasonCode=${res.reasonCode}; contradictions=${res.contradictions.join(' | ')}; missing=${res.missingEssentialFields.join(',')})`
      ).toBe(tc.expectOutcome);
      expect(res.extractedTextSample, `Case "${tc.name}" must not leak raw OCR text`).toBe('');
      tc.assert?.(res);
    }
  }, 60_000);

  it('rejects blank white images, dark-bars-only non-text images, rect-only PDFs, 0-page PDFs, and corrupt/truncated PDFs', async () => {
    const dir = makeTempDir();
    const verifier = new PdfVerifier({ ocrEngine: sharedOcrEngine });

    const whitePath = join(dir, 'white.pdf');
    writeFileSync(whitePath, buildBlankWhiteRasterPdf());
    const whiteRes = await verifier.verifyOfficialBankPdfStrict(whitePath, {
      modalDomVerified: true,
      expected: BASE_EXPECTED
    });
    expect(whiteRes.valid).toBe(false);
    expect(whiteRes.reasonCode).toBe('PDF_BLANK_OR_CORRUPT');

    // Pixel contrast alone (dark bars with zero readable receipt text) must NEVER be accepted!
    const barsPath = join(dir, 'bars.pdf');
    writeFileSync(barsPath, buildDarkBarsOnlyRasterPdf());
    const barsRes = await verifier.verifyOfficialBankPdfStrict(barsPath, {
      modalDomVerified: true,
      expected: BASE_EXPECTED
    });
    expect(barsRes.valid).toBe(false);
    expect(barsRes.manualReviewRequired).toBe(true);
    expect(barsRes.matchesAmount).toBeNull();
    expect(barsRes.matchesDestinationIban).toBeNull();

    const rectPath = join(dir, 'rect.pdf');
    writeFileSync(rectPath, buildBlankRectPdf());
    const rectRes = await verifier.verifyOfficialBankPdfStrict(rectPath, {
      modalDomVerified: true,
      expected: BASE_EXPECTED
    });
    expect(rectRes.valid).toBe(false);
    expect(rectRes.reasonCode).toBe('PDF_BLANK_OR_CORRUPT');

    const zeroPagePath = join(dir, 'zero-page.pdf');
    writeFileSync(zeroPagePath, buildMinimalZeroPagePdf());
    const zeroRes = await verifier.verifyOfficialBankPdfStrict(zeroPagePath, {
      modalDomVerified: true,
      expected: BASE_EXPECTED
    });
    expect(zeroRes.valid).toBe(false);
    expect(zeroRes.reasonCode).toBe('PDF_BLANK_OR_CORRUPT');

    const corruptPath = join(dir, 'corrupt.pdf');
    writeFileSync(corruptPath, Buffer.from('%PDF-1.6 garbage\n%%EOF\n'));
    const corruptRes = await verifier.verifyOfficialBankPdfStrict(corruptPath, {
      modalDomVerified: true,
      expected: BASE_EXPECTED
    });
    expect(corruptRes.valid).toBe(false);
    expect(corruptRes.reasonCode).toBe('PDF_BLANK_OR_CORRUPT');
  }, 30_000);

  it('handles uncertain OCR, unavailable OCR, timeout, and engine error as manual_review_required with null unread fields', async () => {
    const dir = makeTempDir();
    const pdfPath = join(dir, 'receipt.pdf');
    writeFileSync(pdfPath, await buildSyntheticRasterReceiptPdf());

    // 1. Low OCR confidence (< 60)
    const lowConfVerifier = new PdfVerifier({
      minOcrConfidence: 60,
      ocrEngine: {
        isAvailable: () => true,
        recognizePng: async () => ({
          ok: true,
          text: [
            SYNTH_BEN_NAME,
            '-125,50 RON',
            `TITULAR ${SYNTH_HOLDER_NAME}`,
            `COD IBAN ${SYNTH_SOURCE_IBAN}`,
            `PARTENER ${SYNTH_BEN_NAME}`,
            `COD IBAN ${SYNTH_DEST_IBAN}`,
            `DETALIILE PLATII ${SYNTH_PAY_REF}`,
            'DATA DECONTARII 26.12.2026',
            `REFERINTA ${SYNTH_PRINTED_REF}`,
            'TRANZACTIA A FOST INREGISTRATA.'
          ].join('\n'),
          confidence: 42,
          durationMs: 12,
          imageWidth: 1280,
          imageHeight: 900,
          lang: 'ron+eng'
        })
      }
    });
    const lowRes = await lowConfVerifier.verifyOfficialBankPdfStrict(pdfPath, {
      modalDomVerified: true,
      expected: BASE_EXPECTED
    });
    expect(lowRes.valid).toBe(false);
    expect(lowRes.outcome).toBe('manual_review_required');
    expect(lowRes.reasonCode).toBe('PDF_OCR_UNCERTAIN');

    // 2. OCR unavailable (explicit null)
    const unavailVerifier = new PdfVerifier({ ocrEngine: null });
    const unavailRes = await unavailVerifier.verifyOfficialBankPdfStrict(pdfPath, {
      modalDomVerified: true,
      expected: BASE_EXPECTED
    });
    expect(unavailRes.valid).toBe(false);
    expect(unavailRes.outcome).toBe('manual_review_required');
    expect(unavailRes.reasonCode).toBe('PDF_OCR_UNAVAILABLE');
    expect(unavailRes.matchesAmount).toBeNull();
    expect(unavailRes.matchesDestinationIban).toBeNull();

    // 3. OCR timeout
    const timeoutVerifier = new PdfVerifier({
      ocrEngine: {
        isAvailable: () => true,
        recognizePng: async () => ({
          ok: false,
          errorCode: 'PDF_OCR_TIMEOUT',
          reasonRo: 'Timeout OCR test.',
          durationMs: 30_000
        })
      }
    });
    const timeoutRes = await timeoutVerifier.verifyOfficialBankPdfStrict(pdfPath, {
      modalDomVerified: true,
      expected: BASE_EXPECTED
    });
    expect(timeoutRes.valid).toBe(false);
    expect(timeoutRes.outcome).toBe('manual_review_required');
    expect(timeoutRes.reasonCode).toBe('PDF_OCR_TIMEOUT');
    expect(timeoutRes.matchesAmount).toBeNull();

    // 4. OCR runtime failure
    const failVerifier = new PdfVerifier({
      ocrEngine: {
        isAvailable: () => true,
        recognizePng: async () => ({
          ok: false,
          errorCode: 'PDF_OCR_FAILED',
          reasonRo: 'Eroare OCR test.',
          durationMs: 50
        })
      }
    });
    const failRes = await failVerifier.verifyOfficialBankPdfStrict(pdfPath, {
      modalDomVerified: true,
      expected: BASE_EXPECTED
    });
    expect(failRes.valid).toBe(false);
    expect(failRes.outcome).toBe('manual_review_required');
    expect(failRes.reasonCode).toBe('PDF_OCR_FAILED');
    expect(failRes.matchesDestinationIban).toBeNull();
  });

  it('verifies printed bank reference with letter S surrounded by digits (261226S999000111) via real offline OCR & blind isolated-glyph re-read', async () => {
    const dir = makeTempDir();
    const pdfPath = join(dir, 'receipt-printed-ref-S.pdf');
    writeFileSync(
      pdfPath,
      await buildSyntheticRasterReceiptPdf({
        printedBankRef: '261226S999000111'
      })
    );

    const verifier = new PdfVerifier({ ocrEngine: sharedOcrEngine });
    const res = await verifier.verifyOfficialBankPdfStrict(pdfPath, {
      modalDomVerified: true,
      expected: {
        ...BASE_EXPECTED,
        bankPrintedReference: '261226S999000111'
      }
    });

    expect(res.valid).toBe(true);
    expect(res.outcome).toBe('verified');
    expect(res.reasonCode).toBe('PDF_VERIFIED_OCR');
    expect(res.verificationSource).toBe('local_ocr');
    expect(res.matchesBankPrintedReference).toBe(true);
    expect(res.extractedTextSample).toBe('');
  }, 30_000);

  it('rejects literal digit 5 (2612265999000111) when expected printed ref has letter S (261226S999000111) — proves ZERO S<->5 guessing', async () => {
    const dir = makeTempDir();
    const pdfPath = join(dir, 'receipt-printed-ref-5.pdf');
    writeFileSync(
      pdfPath,
      await buildSyntheticRasterReceiptPdf({
        printedBankRef: '2612265999000111'
      })
    );

    const verifier = new PdfVerifier({ ocrEngine: sharedOcrEngine });
    const res = await verifier.verifyOfficialBankPdfStrict(pdfPath, {
      modalDomVerified: true,
      expected: {
        ...BASE_EXPECTED,
        bankPrintedReference: '261226S999000111'
      }
    });

    expect(res.valid).toBe(false);
    expect(res.outcome).toBe('contradiction');
    expect(res.reasonCode).toBe('PDF_CONTENT_CONTRADICTION');
    expect(res.matchesBankPrintedReference).toBe(false);
    expect(res.extractedTextSample).toBe('');
  }, 30_000);
});

describe('Orchestrator OCR integration, retryPortalUpload re-verification, migration v9, and zero re-pay', () => {
  it('blocks Phase A upload on OCR contradiction, keeps bank transfer locked in PARTIAL_FAILED_PDF, and persists pdf_ocr_verified on valid capture', async () => {
    const dir = makeTempDir();
    const wrongPdf = join(dir, 'wrong-inv.pdf');
    writeFileSync(
      wrongPdf,
      await buildSyntheticRasterReceiptPdf({
        paymentSummaryLine: 'ENGIE TEST SA/0236/SYNTH-8888',
        paymentDetailsLine: 'ENGIE TEST SA/0236/SYNTH-8888'
      })
    );

    const badFixture = buildOrchestratorFixture({
      georgeOverrides: {
        executeSingleTransfer: async (input) => {
          await input.onBeforeSubmit?.({
            sourceIban: SYNTH_SOURCE_IBAN,
            preSubmitOrderIds: [],
            balanceBeforeBani: '100000',
            submittedAt: SYNTH_SUBMITTED_AT,
            pushExpiresAt: '2026-12-26T10:05:00.000Z'
          });
          return {
            kind: 'confirmed',
            bankOrderId: SYNTH_DR_ID,
            bankPrintedReference: SYNTH_PRINTED_REF,
            sourceHolderName: SYNTH_HOLDER_NAME,
            balanceBeforeBani: '100000',
            balanceAfterBani: '87450',
            preSubmitOrderIds: [],
            pdfCapturedPath: wrongPdf,
            proofCaptureMethod: 'official_bcr_server_pdf',
            modalDomVerified: true,
            bankTransactionDate: '2026-12-26',
            bankVerifiedAt: SYNTH_NOW,
            bankStatusEvidence: 'registered',
            submittedAt: SYNTH_SUBMITTED_AT,
            pushExpiresAt: '2026-12-26T10:05:00.000Z'
          };
        }
      }
    });

    const badBatch = await badFixture.orchestrator.startBatch({
      invoiceRecordIds: ['acc_test:loc_1:inv_1'],
      sourceIban: SYNTH_SOURCE_IBAN,
      confirmedWarnings: true,
      skipWhatsAppInvoiceIds: ['acc_test:loc_1:inv_1'],
      expectedPreviews: [
        {
          invoiceRecordId: 'acc_test:loc_1:inv_1',
          amountBani: SYNTH_AMOUNT_BANI,
          destinationIban: SYNTH_DEST_IBAN,
          paymentReference: badFixture.paymentRef
        }
      ]
    });

    expect(badBatch.phase).toBe('halted');
    expect(badBatch.items[0]?.status).toBe('PARTIAL_FAILED_PDF');
    expect(badBatch.items[0]?.errorCode).toBe('PDF_CONTENT_CONTRADICTION');
    expect(badFixture.uploadCalls).toHaveLength(0);
    const savedBad = badFixture.ledger.listTransfers()[0]!;
    expect(savedBad.bankPrintedReference).toBe(SYNTH_PRINTED_REF);
    // Audit log privacy: never store raw OCR text or IBANs
    const rawAudit = new DatabaseSync(badFixture.dbPath, { readOnly: true });
    const auditRows = rawAudit.prepare('SELECT message FROM audit_events').all();
    rawAudit.close();
    const diagText = JSON.stringify(auditRows);
    expect(diagText).not.toContain('SYNTH-8888');
    expect(diagText).not.toContain(SYNTH_SOURCE_IBAN);
    expect(diagText).not.toContain(SYNTH_DEST_IBAN);
    expect(diagText).not.toContain(SYNTH_PRINTED_REF);
    badFixture.ledger.close();

    // Valid OCR capture completes cleanly and persists `pdf_ocr_verified`
    const validPdf = join(dir, 'valid.pdf');
    writeFileSync(
      validPdf,
      await buildSyntheticRasterReceiptPdf({
        headerBeneficiary: MUNTENIA_CONFERENCE_BENEFICIARY,
        partenerName: MUNTENIA_CONFERENCE_BENEFICIARY
      })
    );
    const okFixture = buildOrchestratorFixture({
      georgeOverrides: {
        executeSingleTransfer: async (input) => {
          await input.onBeforeSubmit?.({
            sourceIban: SYNTH_SOURCE_IBAN,
            preSubmitOrderIds: [],
            balanceBeforeBani: '100000',
            submittedAt: SYNTH_SUBMITTED_AT,
            pushExpiresAt: '2026-12-26T10:05:00.000Z'
          });
          return {
            kind: 'confirmed',
            bankOrderId: SYNTH_DR_ID,
            bankPrintedReference: SYNTH_PRINTED_REF,
            sourceHolderName: SYNTH_HOLDER_NAME,
            balanceBeforeBani: '100000',
            balanceAfterBani: '87450',
            preSubmitOrderIds: [],
            pdfCapturedPath: validPdf,
            proofCaptureMethod: 'official_bcr_server_pdf',
            modalDomVerified: true,
            bankTransactionDate: '2026-12-26',
            bankVerifiedAt: SYNTH_NOW,
            bankStatusEvidence: 'registered',
            submittedAt: SYNTH_SUBMITTED_AT,
            pushExpiresAt: '2026-12-26T10:05:00.000Z'
          };
        }
      }
    });

    const okBatch = await okFixture.orchestrator.startBatch({
      invoiceRecordIds: ['acc_test:loc_1:inv_1'],
      sourceIban: SYNTH_SOURCE_IBAN,
      confirmedWarnings: true,
      skipWhatsAppInvoiceIds: ['acc_test:loc_1:inv_1'],
      expectedPreviews: [
        {
          invoiceRecordId: 'acc_test:loc_1:inv_1',
          amountBani: SYNTH_AMOUNT_BANI,
          destinationIban: SYNTH_DEST_IBAN,
          paymentReference: okFixture.paymentRef
        }
      ]
    });

    expect(okBatch.phase).toBe('completed');
    expect(okFixture.uploadCalls).toHaveLength(1);
    const savedOk = okFixture.ledger.listTransfers()[0]!;
    expect(savedOk.proofVerificationMethod).toBe('pdf_ocr_verified');
    expect(savedOk.bankPrintedReference).toBe(SYNTH_PRINTED_REF);
    okFixture.ledger.close();
  }, 45_000);

  it('re-verifies the ACTUAL PDF on retryPortalUpload (blocking wrong/legacy PDF with 0 uploads and 0 re-pay)', async () => {
    const fx = buildOrchestratorFixture();
    const wrongPdfPath = join(fx.dir, 'legacy-wrong.pdf');
    const wrongBuf = await buildSyntheticRasterReceiptPdf({
      paymentSummaryLine: 'ENGIE TEST SA/0236/SYNTH-7777',
      paymentDetailsLine: 'ENGIE TEST SA/0236/SYNTH-7777'
    });
    writeFileSync(wrongPdfPath, wrongBuf);
    const wrongSha = createHash('sha256').update(wrongBuf).digest('hex');

    // Simulate a legacy row whose SHA-256 matches the wrong PDF and was previously marked `official_modal_dom_verified`
    fx.ledger.createTransfer({
      id: 'tr_legacy_retry',
      batchId: null,
      portalAccountId: 'acc_test',
      consumptionId: 'loc_1',
      invoiceId: 'inv_1',
      invoiceNumber: SYNTH_INVOICE_NO,
      locationName: 'Biserica Test',
      providerName: 'ENGIE TEST SA',
      issueDate: '2026-12-20',
      amountBani: SYNTH_AMOUNT_BANI,
      sourceIban: SYNTH_SOURCE_IBAN,
      destinationIban: SYNTH_DEST_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: fx.paymentRef,
      referenceCompacted: false,
      status: 'PARTIAL_FAILED_PORTAL',
      proofSource: 'george_cdp',
      proofVerificationMethod: 'official_modal_dom_verified',
      archivedPdfPath: wrongPdfPath,
      pdfSha256: wrongSha,
      pdfSizeBytes: wrongBuf.length,
      bankConfirmedAt: '2026-12-26'
    });
    fx.ledger.transitionTransfer('tr_legacy_retry', {
      status: 'PARTIAL_FAILED_PORTAL',
      bankOrderId: SYNTH_DR_ID,
      bankPrintedReference: SYNTH_PRINTED_REF,
      submittedAt: SYNTH_SUBMITTED_AT
    });

    await expect(fx.orchestrator.retryPortalUpload('tr_legacy_retry')).rejects.toThrow(/nu corespunde/i);
    expect(fx.uploadCalls).toHaveLength(0);
    expect(fx.getExecuteCalls()).toBe(0);
    const after = fx.ledger.getTransfer('tr_legacy_retry')!;
    expect(after.status).toBe('PARTIAL_FAILED_PORTAL');
    expect(after.lastErrorCode).toBe('PDF_CONTENT_CONTRADICTION');
    fx.ledger.close();
  }, 30_000);

  it('allows safe manual visual recovery from PARTIAL_FAILED_PDF without re-paying George and preserves approval on retryPortalUpload', async () => {
    const fx = buildOrchestratorFixture();
    const barsPath = join(fx.dir, 'manual-recovery.pdf');
    writeFileSync(barsPath, buildDarkBarsOnlyRasterPdf());

    fx.ledger.createTransfer({
      id: 'tr_manual_from_pdf_fail',
      batchId: null,
      portalAccountId: 'acc_test',
      consumptionId: 'loc_1',
      invoiceId: 'inv_1',
      invoiceNumber: SYNTH_INVOICE_NO,
      locationName: 'Biserica Test',
      providerName: 'ENGIE TEST SA',
      issueDate: '2026-12-20',
      amountBani: SYNTH_AMOUNT_BANI,
      sourceIban: SYNTH_SOURCE_IBAN,
      destinationIban: SYNTH_DEST_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: fx.paymentRef,
      referenceCompacted: false,
      status: 'PARTIAL_FAILED_PDF',
      proofSource: 'george_cdp',
      skipWhatsApp: true,
      bankConfirmedAt: '2026-12-26'
    });

    const recovered = await fx.orchestrator.recoverMissingArchivedPdf({
      transferId: 'tr_manual_from_pdf_fail',
      filePath: barsPath,
      visualConfirmed: true
    });
    expect(recovered.status).toBe('COMPLETED');
    expect(recovered.proofSource).toBe('manual_attach');
    expect(recovered.proofVerificationMethod).toBe('manual_visual_confirmed');
    expect(fx.uploadCalls).toHaveLength(1);
    expect(fx.getExecuteCalls()).toBe(0);
    fx.ledger.close();
  });

  it('migrates SQLite schema v8 -> v9 adding bank_printed_reference cleanly', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'v8.sqlite');
    const raw = new DatabaseSync(dbPath);
    raw.exec(SCHEMA_V1_DDL.replace('bank_printed_reference TEXT,\n', ''));
    raw.exec('PRAGMA user_version = 8;');
    raw.close();

    const store = new LedgerStore({ dbPath, backupsDir: join(dir, 'backups') });
    store.open();
    const check = new DatabaseSync(dbPath, { readOnly: true });
    const ver = check.prepare('PRAGMA user_version').get() as { user_version: number };
    const cols = check.prepare('PRAGMA table_info(payment_transfers)').all() as Array<{ name: string }>;
    check.close();
    store.close();

    expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(9);
    expect(ver.user_version).toBe(LATEST_SCHEMA_VERSION);
    expect(cols.some((c) => c.name === 'bank_printed_reference')).toBe(true);
  });

  it('preserves bankPrintedReference and pdf_ocr_verified across backup export & restore', () => {
    const fxA = buildOrchestratorFixture();
    fxA.ledger.createTransfer({
      id: 'tr_backup_ocr',
      batchId: null,
      portalAccountId: 'acc_test',
      consumptionId: 'loc_1',
      invoiceId: 'inv_1',
      invoiceNumber: SYNTH_INVOICE_NO,
      locationName: 'Biserica Test',
      providerName: 'ENGIE TEST SA',
      issueDate: '2026-12-20',
      amountBani: SYNTH_AMOUNT_BANI,
      sourceIban: SYNTH_SOURCE_IBAN,
      destinationIban: SYNTH_DEST_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: fxA.paymentRef,
      referenceCompacted: false,
      status: 'COMPLETED',
      proofSource: 'george_cdp',
      proofVerificationMethod: 'pdf_ocr_verified',
      bankPrintedReference: SYNTH_PRINTED_REF,
      bankConfirmedAt: '2026-12-26'
    });
    const backup = fxA.ledger.exportBackupPayload({ formatVersion: 2, mode: 'metadata_only' });
    fxA.ledger.close();

    const fxB = buildOrchestratorFixture();
    fxB.ledger.mergeBackupPayload(backup);
    const restored = fxB.ledger.getTransfer('tr_backup_ocr')!;
    expect(restored.bankPrintedReference).toBe(SYNTH_PRINTED_REF);
    expect(restored.proofVerificationMethod).toBe('pdf_ocr_verified');
    fxB.ledger.close();
  });

  it('verifies autoReconcileTransfer rejects contradicting OCR PDF and lands in PARTIAL_FAILED_PDF without re-pay', async () => {
    const dir = makeTempDir();
    const badPdf = join(dir, 'reconcile-bad.pdf');
    writeFileSync(
      badPdf,
      await buildSyntheticRasterReceiptPdf({
        paymentSummaryLine: 'ENGIE TEST SA/0236/SYNTH-5555',
        paymentDetailsLine: 'ENGIE TEST SA/0236/SYNTH-5555'
      })
    );

    const fx = buildOrchestratorFixture({
      georgeOverrides: {
        reconcileOrder: async () => ({
          outcome: 'found_transmis',
          bankOrderId: SYNTH_DR_ID,
          bankPrintedReference: SYNTH_PRINTED_REF,
          sourceHolderName: SYNTH_HOLDER_NAME,
          bankTransactionDate: '2026-12-26',
          bankVerifiedAt: SYNTH_NOW,
          bankStatusEvidence: 'registered',
          pdfCapturedPath: badPdf,
          proofCaptureMethod: 'official_bcr_server_pdf',
          modalDomVerified: true,
          messageRo: 'Found'
        })
      }
    });

    fx.ledger.createTransfer({
      id: 'tr_reconcile_bad_ocr',
      batchId: null,
      portalAccountId: 'acc_test',
      consumptionId: 'loc_1',
      invoiceId: 'inv_1',
      invoiceNumber: SYNTH_INVOICE_NO,
      locationName: 'Biserica Test',
      providerName: 'ENGIE TEST SA',
      issueDate: '2026-12-20',
      amountBani: SYNTH_AMOUNT_BANI,
      sourceIban: SYNTH_SOURCE_IBAN,
      destinationIban: SYNTH_DEST_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: fx.paymentRef,
      referenceCompacted: false,
      status: 'UNKNOWN_PENDING_RECONCILE',
      bankConfirmedAt: null
    });

    const reconciled = await fx.orchestrator.autoReconcileTransfer('tr_reconcile_bad_ocr');
    expect(reconciled.status).toBe('PARTIAL_FAILED_PDF');
    expect(reconciled.lastErrorCode).toBe('PDF_CONTENT_CONTRADICTION');
    expect(reconciled.bankPrintedReference).toBe(SYNTH_PRINTED_REF);
    expect(fx.uploadCalls).toHaveLength(0);
    expect(fx.getExecuteCalls()).toBe(0);
    fx.ledger.close();
  }, 30_000);
});

describe('Exact settlement date equality, date-category separation & review regression guards', () => {
  it('rejects 1-day settlement date mismatch (26.12.2026 vs expectedSettlementDateIso 2026-12-25) via real OCR', async () => {
    const dir = makeTempDir();
    const pdfPath = join(dir, 'date-off-by-one.pdf');
    writeFileSync(
      pdfPath,
      await buildSyntheticRasterReceiptPdf({
        settlementDate: '26.12.2026',
        valueDate: '26.12.2026'
      })
    );
    const verifier = new PdfVerifier({ ocrEngine: sharedOcrEngine });
    const res = await verifier.verifyOfficialBankPdfStrict(pdfPath, {
      modalDomVerified: true,
      expected: {
        ...BASE_EXPECTED,
        expectedSettlementDateIso: '2026-12-25'
      }
    });
    expect(res.valid).toBe(false);
    expect(res.outcome).toBe('contradiction');
    expect(res.reasonCode).toBe('PDF_CONTENT_CONTRADICTION');
    expect(res.matchesSettlementDate).toBe(false);
  }, 30_000);

  it('requires manual review when PDF has only Tiparit la (no Data decontarii / Data valutei) via real OCR', async () => {
    const dir = makeTempDir();
    const pdfPath = join(dir, 'only-print-date.pdf');
    writeFileSync(
      pdfPath,
      await buildSyntheticRasterReceiptPdf({
        settlementDate: null,
        valueDate: null,
        printedAtLine: 'Tiparit la: 26.12.2026'
      })
    );
    const verifier = new PdfVerifier({ ocrEngine: sharedOcrEngine });
    const res = await verifier.verifyOfficialBankPdfStrict(pdfPath, {
      modalDomVerified: true,
      expected: BASE_EXPECTED
    });
    expect(res.valid).toBe(false);
    expect(res.outcome).toBe('manual_review_required');
    expect(res.reasonCode).toBe('PDF_MISSING_ESSENTIAL_FIELDS');
    expect(res.matchesSettlementDate).toBeNull();
    expect(res.missingEssentialFields).toContain('settlementDate');
  }, 30_000);

  it('never confuses initiation or verification dates with settlement date', async () => {
    const dir = makeTempDir();
    const pdfPath = join(dir, 'only-init-verify.pdf');
    writeFileSync(pdfPath, buildValidOnePageNativePdf());

    const verifier = new PdfVerifier({
      ocrEngine: null,
      extractTextFn: async () =>
        [
          SYNTH_BEN_NAME,
          '-125,50 RON',
          `Titular: ${SYNTH_HOLDER_NAME}`,
          `Cod IBAN ${SYNTH_SOURCE_IBAN}`,
          `Partener: ${SYNTH_BEN_NAME}`,
          `Cod IBAN ${SYNTH_DEST_IBAN}`,
          `Detaliile platii: ${SYNTH_PAY_REF}`,
          'Data initierii: 26.12.2026',
          'Data verificarii: 26.12.2026',
          'Data emiterii: 20.12.2026',
          'Data scadentei: 20.01.2027',
          `Referinta: ${SYNTH_PRINTED_REF}`,
          'Tranzactia a fost inregistrata.'
        ].join('\n')
    });
    const res = await verifier.verifyOfficialBankPdfStrict(pdfPath, {
      modalDomVerified: true,
      expected: BASE_EXPECTED
    });
    expect(res.valid).toBe(false);
    expect(res.outcome).toBe('manual_review_required');
    expect(res.reasonCode).toBe('PDF_MISSING_ESSENTIAL_FIELDS');
    expect(res.matchesSettlementDate).toBeNull();
  });

  it('accepts settlement on next calendar day after Bucharest midnight initiation when no explicit bank date is given', async () => {
    const dir = makeTempDir();
    const pdfPath = join(dir, 'midnight-settlement.pdf');
    writeFileSync(pdfPath, buildValidOnePageNativePdf());

    const verifier = new PdfVerifier({
      ocrEngine: null,
      extractTextFn: async () =>
        [
          SYNTH_BEN_NAME,
          '-125,50 RON',
          `Titular: ${SYNTH_HOLDER_NAME}`,
          `Cod IBAN ${SYNTH_SOURCE_IBAN}`,
          `Partener: ${SYNTH_BEN_NAME}`,
          `Cod IBAN ${SYNTH_DEST_IBAN}`,
          `Detaliile platii: ${SYNTH_PAY_REF}`,
          'Data decontarii: 26.12.2026',
          `Referinta: ${SYNTH_PRINTED_REF}`,
          'Tranzactia a fost inregistrata.'
        ].join('\n')
    });
    const res = await verifier.verifyOfficialBankPdfStrict(pdfPath, {
      modalDomVerified: true,
      expected: {
        ...BASE_EXPECTED,
        expectedSettlementDateIso: null,
        submittedAt: '2026-12-25T21:55:00.000Z', // 23:55 Europe/Bucharest
        now: '2026-12-26T08:00:00.000Z'
      }
    });
    expect(res.valid).toBe(true);
    expect(res.matchesSettlementDate).toBe(true);
  });

  it('accepts exact settlement date match even when printed/verified on the following day', async () => {
    const dir = makeTempDir();
    const pdfPath = join(dir, 'printed-next-day.pdf');
    writeFileSync(pdfPath, buildValidOnePageNativePdf());

    const verifier = new PdfVerifier({
      ocrEngine: null,
      extractTextFn: async () =>
        [
          SYNTH_BEN_NAME,
          '-125,50 RON',
          `Titular: ${SYNTH_HOLDER_NAME}`,
          `Cod IBAN ${SYNTH_SOURCE_IBAN}`,
          `Partener: ${SYNTH_BEN_NAME}`,
          `Cod IBAN ${SYNTH_DEST_IBAN}`,
          `Detaliile platii: ${SYNTH_PAY_REF}`,
          'Data decontarii: 26.12.2026',
          'Tiparit la: 27.12.2026',
          'Data verificarii: 27.12.2026',
          `Referinta: ${SYNTH_PRINTED_REF}`,
          'Tranzactia a fost inregistrata.'
        ].join('\n')
    });
    const res = await verifier.verifyOfficialBankPdfStrict(pdfPath, {
      modalDomVerified: true,
      expected: {
        ...BASE_EXPECTED,
        expectedSettlementDateIso: '2026-12-26',
        submittedAt: '2026-12-26T10:00:00.000Z',
        now: '2026-12-27T01:00:00.000Z'
      }
    });
    expect(res.valid).toBe(true);
    expect(res.matchesSettlementDate).toBe(true);
  });

  it('rejects beneficiary matching only a 20-char generic prefix (no weak prefix fallback)', async () => {
    const dir = makeTempDir();
    const pdfPath = join(dir, 'prefix-only-ben.pdf');
    writeFileSync(pdfPath, buildValidOnePageNativePdf());

    const verifier = new PdfVerifier({
      ocrEngine: null,
      extractTextFn: async () =>
        [
          'BISERICA ADVENTISTA ALTA PAROHIE XYZ',
          '-125,50 RON',
          `Titular: ${SYNTH_HOLDER_NAME}`,
          `Cod IBAN ${SYNTH_SOURCE_IBAN}`,
          'Partener: BISERICA ADVENTISTA ALTA PAROHIE XYZ',
          `Cod IBAN ${SYNTH_DEST_IBAN}`,
          `Detaliile platii: ${SYNTH_PAY_REF}`,
          'Data decontarii: 26.12.2026',
          `Referinta: ${SYNTH_PRINTED_REF}`,
          'Tranzactia a fost inregistrata.'
        ].join('\n')
    });
    const res = await verifier.verifyOfficialBankPdfStrict(pdfPath, {
      modalDomVerified: true,
      expected: {
        ...BASE_EXPECTED,
        beneficiaryName: 'BISERICA ADVENTISTA ZIUA SAPTEA CM'
      }
    });
    expect(res.valid).toBe(false);
    expect(res.outcome).toBe('contradiction');
    expect(res.matchesBeneficiaryName).toBe(false);
  });

  it('requires explicit visual confirmation in recoverMissingArchivedPdf when local invoice is absent', async () => {
    const fx = buildOrchestratorFixture();
    const pdfPath = join(fx.dir, 'recover-no-inv.pdf');
    writeFileSync(pdfPath, buildValidOnePageNativePdf());

    fx.ledger.createTransfer({
      id: 'tr_recover_no_inv',
      batchId: null,
      portalAccountId: 'acc_other',
      consumptionId: 'loc_missing',
      invoiceId: 'inv_missing',
      invoiceNumber: SYNTH_INVOICE_NO,
      locationName: 'Biserica Lipsa',
      providerName: 'ENGIE TEST SA',
      issueDate: '2026-12-20',
      amountBani: SYNTH_AMOUNT_BANI,
      sourceIban: SYNTH_SOURCE_IBAN,
      destinationIban: SYNTH_DEST_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: fx.paymentRef,
      referenceCompacted: false,
      status: 'PARTIAL_FAILED_PDF',
      proofSource: 'george_cdp',
      skipWhatsApp: true,
      bankConfirmedAt: '2026-12-26'
    });

    await expect(
      fx.orchestrator.recoverMissingArchivedPdf({
        transferId: 'tr_recover_no_inv',
        filePath: pdfPath,
        visualConfirmed: false
      })
    ).rejects.toThrow(/Confirmați vizual/i);
    expect(fx.uploadCalls).toHaveLength(0);
    expect(fx.getExecuteCalls()).toBe(0);
    fx.ledger.close();
  });

  it('does not fabricate bankConfirmedAt as current time when bankTransactionDate is absent', async () => {
    const fx = buildOrchestratorFixture({
      georgeOverrides: {
        executeSingleTransfer: async (input) => {
          await input.onBeforeSubmit?.({
            sourceIban: SYNTH_SOURCE_IBAN,
            preSubmitOrderIds: [],
            balanceBeforeBani: '100000',
            submittedAt: SYNTH_SUBMITTED_AT,
            pushExpiresAt: '2026-12-26T10:05:00.000Z'
          });
          return {
            kind: 'confirmed',
            bankOrderId: SYNTH_DR_ID,
            bankPrintedReference: null,
            sourceHolderName: null,
            balanceBeforeBani: '100000',
            balanceAfterBani: '87450',
            preSubmitOrderIds: [],
            pdfCapturedPath: null,
            proofCaptureMethod: 'official_bcr_server_pdf',
            modalDomVerified: true,
            bankConfirmedAt: null,
            bankTransactionDate: null,
            bankVerifiedAt: SYNTH_NOW,
            bankStatusEvidence: 'registered',
            submittedAt: SYNTH_SUBMITTED_AT,
            pushExpiresAt: '2026-12-26T10:05:00.000Z'
          };
        }
      }
    });

    const batch = await fx.orchestrator.startBatch({
      invoiceRecordIds: ['acc_test:loc_1:inv_1'],
      sourceIban: SYNTH_SOURCE_IBAN,
      confirmedWarnings: true,
      skipWhatsAppInvoiceIds: ['acc_test:loc_1:inv_1'],
      expectedPreviews: [
        {
          invoiceRecordId: 'acc_test:loc_1:inv_1',
          amountBani: SYNTH_AMOUNT_BANI,
          destinationIban: SYNTH_DEST_IBAN,
          paymentReference: fx.paymentRef
        }
      ]
    });
    expect(batch.phase).toBe('halted');
    const saved = fx.ledger.listTransfers()[0]!;
    expect(saved.bankConfirmedAt).toBeNull();
    expect(saved.bankVerifiedAt).toBe(SYNTH_NOW);
    fx.ledger.close();
  });
});
