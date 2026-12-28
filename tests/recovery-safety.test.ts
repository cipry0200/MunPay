import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MUNTENIA_CONFERENCE_BENEFICIARY,
  MUNTENIA_CONFERENCE_IBAN
} from '../src/shared/iban';
import { formatRon } from '../src/shared/money';
import type { SelectorManifest } from '../src/shared/selector-schema';
import type { InvoiceRecord, PreparedPaymentPreview } from '../src/shared/types';
import {
  DiagnosticRedactor,
  PaymentOrchestrator,
  PdfVerifier
} from '../src/main/core';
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

const SYNTHETIC_SOURCE_IBAN = 'RO49AAAA1B31007593840000';
const SYNTHETIC_GEORGE_USER = '77441122';
const SYNTHETIC_PORTAL_PASS = 'synth-pass-not-real';
const SYNTHETIC_PHONE = '+40741000999';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'um-recovery-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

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

function makeFakeManifestService(): ISelectorManifestService {
  const manifest = JSON.parse(
    readFileSync(join(process.cwd(), 'selectors/muntenia-v1.json'), 'utf8')
  ) as SelectorManifest;
  return {
    getManifest: () => manifest,
    getSourceInfo: () => ({ version: manifest.manifestVersion, source: 'bundled' }),
    refreshFromRemote: async () => ({ updated: false, version: manifest.manifestVersion }),
    verifyRawManifest: () => manifest
  };
}

function buildValidRasterPdf(sizePad = 12_000): Buffer {
  const w = 300;
  const h = 200;
  const rowBytes = Math.ceil(w / 8);
  const imgBytes = Buffer.alloc(rowBytes * h, 0xff);
  for (let y = 20; y < 30; y++) {
    for (let x = 0; x < rowBytes; x++) imgBytes[y * rowBytes + x] = 0x00;
  }
  const padLen = Math.max(0, sizePad - imgBytes.length);
  const content = `q 300 0 0 200 0 0 cm /Im1 Do Q\n${' '.repeat(padLen)}`;
  const objs: Buffer[] = [
    Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'ascii'),
    Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'ascii'),
    Buffer.from(
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /XObject << /Im1 5 0 R >> >> /Contents 4 0 R >>',
      'ascii'
    ),
    Buffer.from(`<< /Length ${content.length} >>\nstream\n${content}endstream`, 'ascii'),
    Buffer.concat([
      Buffer.from(
        `<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceGray /BitsPerComponent 1 /Length ${imgBytes.length} >>\nstream\n`,
        'ascii'
      ),
      imgBytes,
      Buffer.from('\nendstream', 'ascii')
    ])
  ];
  const parts: Buffer[] = [Buffer.from('%PDF-1.6\n', 'ascii')];
  const offsets: number[] = [];
  let pos = parts[0]!.length;
  for (let i = 0; i < objs.length; i++) {
    offsets.push(pos);
    const chunk = Buffer.concat([
      Buffer.from(`${i + 1} 0 obj\n`, 'ascii'),
      objs[i]!,
      Buffer.from('\nendobj\n', 'ascii')
    ]);
    parts.push(chunk);
    pos += chunk.length;
  }
  const xrefPos = pos;
  let trailer = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) {
    trailer += `${String(off).padStart(10, '0')} 00000 n \n`;
  }
  trailer += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  parts.push(Buffer.from(trailer, 'ascii'));
  return Buffer.concat(parts);
}

function makeValidPdfBuffer(sizePad = 12_000): Buffer {
  return buildValidRasterPdf(sizePad);
}

function makeInvoice(
  over: Partial<InvoiceRecord> & Pick<InvoiceRecord, 'consumptionId' | 'invoiceId' | 'invoiceNumber'>
): InvoiceRecord {
  const amount = over.remainingBani ?? over.sumaBani ?? '42000';
  return {
    id: `acct-synth:${over.consumptionId}:${over.invoiceId}`,
    portalAccountId: 'acct-synth',
    locationName: 'Biserica Alfa (Test)',
    providerName: 'FURNIZOR SINTETIC SRL',
    cif: 'RO11223344',
    referintaConferinta: '8801',
    issueDate: '2026-12-10',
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
    destinationIban: MUNTENIA_CONFERENCE_IBAN,
    payEnabled: true,
    activeTransferId: null,
    activeTransferStatus: null,
    updatedAt: '2026-12-10T10:00:00.000Z',
    ...over
  };
}

function toExpectedPreviews(previews: PreparedPaymentPreview[]) {
  return previews.map((p) => ({
    invoiceRecordId: p.invoiceRecordId,
    amountBani: p.amountBani,
    destinationIban: p.destinationIban,
    paymentReference: p.paymentReference,
    beneficiaryName: p.beneficiaryName,
    issueDate: p.issueDate
  }));
}

interface HarnessOptions {
  fixedNow?: Date;
  pdfTextFn?: (data: Uint8Array) => Promise<string>;
}

function createHarness(options?: HarnessOptions) {
  const dir = makeTempDir();
  const dbPath = join(dir, 'ledger.sqlite');
  const backupsDir = join(dir, 'backups');
  const ledger = new LedgerStore({ dbPath, backupsDir });
  ledger.open();

  const vault = new SecretVault(dir, makeMockVaultBackend());
  vault.initAfterAppReady();
  vault.setGeorgeUserId(SYNTHETIC_GEORGE_USER);
  vault.setPortalPassword('acct-synth', SYNTHETIC_PORTAL_PASS);

  ledger.upsertPortalAccount({
    id: 'acct-synth',
    label: 'Cont Sintetic',
    email: 'test@example.invalid',
    kind: 'biserici'
  });

  ledger.updateSettings({
    defaultSourceIban: SYNTHETIC_SOURCE_IBAN,
    defaultSourceLabel: 'Cont Sintetic RON',
    amountWarningBani: '100000',
    amountHardBlockBani: '2000000',
    whatsappMode: 'web_cdp_auto',
    whatsappAutoSendTosAccepted: true
  });

  for (const loc of [
    { id: 'loc-a', name: 'Biserica Alfa (Test)', bal: '-42000' },
    { id: 'loc-b', name: 'Biserica Beta (Test)', bal: '-13500' }
  ]) {
    ledger.upsertLocationFromSync({
      portalAccountId: 'acct-synth',
      consumptionId: loc.id,
      name: loc.name,
      iban: MUNTENIA_CONFERENCE_IBAN,
      payEnabled: true,
      payOpEnabled: false,
      dashboardBalanceBani: loc.bal,
      computedBalanceBani: loc.bal,
      balanceReconciled: true,
      lastSyncAt: '2026-12-10T10:00:00.000Z',
      rule: 'BANK_TRANSFER'
    });
    ledger.updateLocationConfig('acct-synth', loc.id, {
      rule: 'BANK_TRANSFER',
      cashierName: 'Casier Test',
      cashierPhoneE164: SYNTHETIC_PHONE,
      formality: 'dumneavoastra',
      sendReimbursementTemplate: false
    });
  }

  const archiveFs = new ArchiveFs({
    userDataDir: join(dir, 'userData'),
    documentsDir: join(dir, 'Docs')
  });

  // Real PdfVerifier (with deterministic synthetic text extractor when non-official PDFs are checked)
  const pdfVerifier = new PdfVerifier({
    extractTextFn:
      options?.pdfTextFn ??
      (async () =>
        `Confirmare ${MUNTENIA_CONFERENCE_IBAN} ${SYNTHETIC_SOURCE_IBAN} 420,00 RON FURNIZOR SINTETIC SRL/8801/FS-101 ORD-SYNTH-1`)
  });

  const redactor = new DiagnosticRedactor();

  const openBankSession = vi.fn<IBcrGeorgeAdapter['openBankSession']>(async () => {});
  const closeBankSession = vi.fn<IBcrGeorgeAdapter['closeBankSession']>(async () => {});
  const executeSingleTransfer = vi.fn<IBcrGeorgeAdapter['executeSingleTransfer']>();
  const captureOrderPdf = vi.fn<IBcrGeorgeAdapter['captureOrderPdf']>(async ({ stagingPdfPath }) => {
    writeFileSync(stagingPdfPath, makeValidPdfBuffer());
    return {
      pdfPath: stagingPdfPath,
      sizeBytes: 12_016,
      proofCaptureMethod: 'official_bcr_server_pdf',
      modalDomVerified: true
    };
  });
  const reconcileOrder = vi.fn<IBcrGeorgeAdapter['reconcileOrder']>(async () => ({
    outcome: 'still_unknown',
    messageRo: 'Încă în așteptare.'
  }));

  const georgeAdapter: IBcrGeorgeAdapter = {
    discoverSourceAccounts: async () => [],
    openBankSession,
    closeBankSession,
    executeSingleTransfer,
    captureOrderPdf,
    reconcileOrder
  };

  const uploadPaymentProof = vi.fn<IPortalAdapter['uploadPaymentProof']>(async () => ({
    verified: true,
    portalBlobId: 'blob-synth-ok',
    verifiedAt: '2026-12-18T14:30:00.000Z',
    siblingUpdatedIds: [],
    dashboardDeltaMatched: true
  }));

  const verifyInvoicePaidWithProof = vi.fn<IPortalAdapter['verifyInvoicePaidWithProof']>(
    async (_acct, _pwd, consumptionId, invoiceId) => {
      const inv = ledger.getInvoiceByRecordId(`acct-synth:${consumptionId}:${invoiceId}`);
      return {
        isPaid: false,
        documentsBlobId: null,
        found: true,
        remainingBani: inv?.remainingBani ?? '42000',
        destinationIban: MUNTENIA_CONFERENCE_IBAN,
        currencyId: 'RON',
        paymentStatus: 0
      };
    }
  );

  const portalAdapter: IPortalAdapter = {
    syncAll: async () => {
      throw new Error('syncAll not used');
    },
    getInvoiceLines: async () => [],
    uploadPaymentProof,
    verifyInvoicePaidWithProof
  };

  const sendProof = vi.fn<IWhatsAppMessenger['sendProof']>(async () => ({
    kind: 'auto_sent_acked',
    ackAt: '2026-12-18T14:31:00.000Z'
  }));

  const whatsappMessenger: IWhatsAppMessenger = {
    checkWebSession: async () => ({
      mode: 'web_cdp_auto',
      state: 'connected',
      messageRo: 'Conectat'
    }),
    buildWaMeUrl: (phone, msg) =>
      `https://wa.me/${phone.replace('+', '')}?text=${encodeURIComponent(msg)}`,
    sendProof
  };

  // Real PdfVerifier-backed manualAttachAdapter
  const manualAttachAdapter: IManualAttachAdapter = {
    inspectPdfOrImage: async (invoice, filePath) =>
      pdfVerifier.inspectManualProof(filePath, {
        destinationIban: invoice.destinationIban,
        amountBani: invoice.remainingBani,
        invoiceNumber: invoice.invoiceNumber
      }),
    copyAndPrepareProof: (invoice, filePath) => {
      const res = archiveFs.archiveProofPdf({
        sourceFilePath: filePath,
        issueDate: invoice.issueDate,
        locationName: invoice.locationName,
        providerName: invoice.providerName,
        invoiceNumber: invoice.invoiceNumber
      });
      return { ...res, wasDownscaled: false };
    }
  };

  const orchestrator = new PaymentOrchestrator({
    ledger,
    vault,
    archiveFs,
    pdfVerifier,
    portalAdapter,
    georgeAdapter,
    manualAttachAdapter,
    whatsappMessenger,
    selectorManifest: makeFakeManifestService(),
    redactor,
    now: options?.fixedNow ? () => options.fixedNow! : () => new Date('2026-12-18T14:20:00.000Z')
  });

  return {
    dir,
    dbPath,
    backupsDir,
    ledger,
    archiveFs,
    pdfVerifier,
    orchestrator,
    openBankSession,
    closeBankSession,
    executeSingleTransfer,
    captureOrderPdf,
    reconcileOrder,
    uploadPaymentProof,
    verifyInvoicePaidWithProof,
    sendProof
  };
}

// ---------------------------------------------------------------------------
// 1. Post-submit BANK_PUSH_REJECTED (and rejected_pre_submit) AFTER onBeforeSubmit
// ---------------------------------------------------------------------------

describe('1. Post-submit rejection safety (never illegal AWAITING_BIOMETRIC_PAY -> ABORTED)', () => {
  it('transitions AWAITING_BIOMETRIC_PAY -> UNKNOWN_PENDING_RECONCILE and keeps snapshot & lock when BANK_PUSH_REJECTED (aborted) fires after onBeforeSubmit', async () => {
    const h = createHarness();
    const inv = makeInvoice({
      consumptionId: 'loc-a',
      invoiceId: 'INV-101',
      invoiceNumber: 'FS-101',
      sumaBani: '42000',
      remainingBani: '42000'
    });
    h.ledger.replaceInvoicesForAccount('acct-synth', [inv]);

    const submittedAt = '2026-12-18T14:20:00.000Z';
    const pushExpiresAt = '2026-12-18T14:25:00.000Z';
    const preSubmitOrderIds = ['PRE-A1', 'PRE-A2'];
    const balanceBeforeBani = '945000';

    h.executeSingleTransfer.mockImplementationOnce(async ({ onBeforeSubmit }) => {
      await onBeforeSubmit?.({
        sourceIban: SYNTHETIC_SOURCE_IBAN,
        preSubmitOrderIds,
        balanceBeforeBani,
        submittedAt,
        pushExpiresAt
      });
      return {
        kind: 'aborted',
        errorCode: 'BANK_PUSH_REJECTED',
        messageRo: 'Notificarea push George ID a fost respinsă după trimitere.'
      };
    });

    const previews = h.orchestrator.prepareBatch([inv.id]);
    const batch = await h.orchestrator.startBatch({
      invoiceRecordIds: [inv.id],
      sourceIban: SYNTHETIC_SOURCE_IBAN,
      confirmedWarnings: true,
      expectedPreviews: toExpectedPreviews(previews)
    });

    expect(batch.phase).toBe('halted');
    expect(batch.items[0]!.status).toBe('UNKNOWN_PENDING_RECONCILE');

    const transfer = h.ledger.getTransfer(batch.items[0]!.transferId)!;
    expect(transfer.status).toBe('UNKNOWN_PENDING_RECONCILE');
    expect(transfer.lastErrorCode).toBe('BANK_PUSH_REJECTED');
    expect(transfer.preSubmitOrderIds).toEqual(preSubmitOrderIds);
    expect(transfer.balanceBeforeBani).toBe(balanceBeforeBani);
    expect(transfer.submittedAt).toBe(submittedAt);
    expect(transfer.pushExpiresAt).toBe(pushExpiresAt);

    // Invoice stays locked in SQLite
    const active = h.ledger.getActiveTransferForInvoice('acct-synth', 'loc-a', 'INV-101');
    expect(active?.id).toBe(transfer.id);
    const recheck = h.orchestrator.prepareBatch([inv.id]);
    expect(recheck[0]!.hardBlocks.length).toBeGreaterThan(0);

    h.ledger.close();
  });

  it('transitions AWAITING_BIOMETRIC_PAY -> UNKNOWN_PENDING_RECONCILE when rejected_pre_submit arrives AFTER onBeforeSubmit', async () => {
    const h = createHarness();
    const inv = makeInvoice({
      consumptionId: 'loc-a',
      invoiceId: 'INV-102',
      invoiceNumber: 'FS-102',
      sumaBani: '13500',
      remainingBani: '13500'
    });
    h.ledger.replaceInvoicesForAccount('acct-synth', [inv]);

    const submittedAt = '2026-12-18T14:21:00.000Z';
    const pushExpiresAt = '2026-12-18T14:26:00.000Z';
    const preSubmitOrderIds = ['PRE-B1'];
    const balanceBeforeBani = '512000';

    h.executeSingleTransfer.mockImplementationOnce(async ({ onBeforeSubmit }) => {
      await onBeforeSubmit?.({
        sourceIban: SYNTHETIC_SOURCE_IBAN,
        preSubmitOrderIds,
        balanceBeforeBani,
        submittedAt,
        pushExpiresAt
      });
      return {
        kind: 'rejected_pre_submit',
        errorCode: 'BANK_PUSH_REJECTED',
        messageRo: 'Răspuns întârziat după trimitere.'
      };
    });

    const previews = h.orchestrator.prepareBatch([inv.id]);
    const batch = await h.orchestrator.startBatch({
      invoiceRecordIds: [inv.id],
      sourceIban: SYNTHETIC_SOURCE_IBAN,
      confirmedWarnings: true,
      expectedPreviews: toExpectedPreviews(previews)
    });

    const transfer = h.ledger.getTransfer(batch.items[0]!.transferId)!;
    expect(transfer.status).toBe('UNKNOWN_PENDING_RECONCILE');
    expect(transfer.preSubmitOrderIds).toEqual(preSubmitOrderIds);
    expect(transfer.balanceBeforeBani).toBe(balanceBeforeBani);
    expect(transfer.submittedAt).toBe(submittedAt);
    expect(transfer.pushExpiresAt).toBe(pushExpiresAt);
    expect(h.ledger.getActiveTransferForInvoice('acct-synth', 'loc-a', 'INV-102')?.id).toBe(
      transfer.id
    );

    h.ledger.close();
  });

  it('allows REJECTED_PRE_SUBMIT and unlocks invoice when rejected BEFORE onBeforeSubmit fires', async () => {
    const h = createHarness();
    const inv = makeInvoice({
      consumptionId: 'loc-a',
      invoiceId: 'INV-103',
      invoiceNumber: 'FS-103',
      sumaBani: '8800',
      remainingBani: '8800'
    });
    h.ledger.replaceInvoicesForAccount('acct-synth', [inv]);

    h.executeSingleTransfer.mockResolvedValueOnce({
      kind: 'rejected_pre_submit',
      errorCode: 'FORM_VALIDATION_FAILED',
      messageRo: 'Eroare validare formular înainte de trimitere.'
    });

    const previews = h.orchestrator.prepareBatch([inv.id]);
    const batch = await h.orchestrator.startBatch({
      invoiceRecordIds: [inv.id],
      sourceIban: SYNTHETIC_SOURCE_IBAN,
      confirmedWarnings: true,
      expectedPreviews: toExpectedPreviews(previews)
    });

    expect(batch.items[0]!.status).toBe('REJECTED_PRE_SUBMIT');
    expect(h.ledger.getActiveTransferForInvoice('acct-synth', 'loc-a', 'INV-103')).toBeNull();

    h.ledger.close();
  });
});

// ---------------------------------------------------------------------------
// 2. Post-submit thrown exception AFTER onBeforeSubmit preserves snapshot
// ---------------------------------------------------------------------------

describe('2. Post-submit thrown exception preserves durable intent snapshot', () => {
  it('preserves preSubmitOrderIds, balanceBeforeBani, submittedAt, and pushExpiresAt intact', async () => {
    const h = createHarness();
    const inv = makeInvoice({
      consumptionId: 'loc-a',
      invoiceId: 'INV-201',
      invoiceNumber: 'FS-201',
      sumaBani: '21700',
      remainingBani: '21700'
    });
    h.ledger.replaceInvoicesForAccount('acct-synth', [inv]);

    const submittedAt = '2026-12-18T14:22:10.000Z';
    const pushExpiresAt = '2026-12-18T14:27:10.000Z';
    const preSubmitOrderIds = ['PRE-EXC-1', 'PRE-EXC-2'];
    const balanceBeforeBani = '834500';

    h.executeSingleTransfer.mockImplementationOnce(async ({ onBeforeSubmit }) => {
      await onBeforeSubmit?.({
        sourceIban: SYNTHETIC_SOURCE_IBAN,
        preSubmitOrderIds,
        balanceBeforeBani,
        submittedAt,
        pushExpiresAt
      });
      throw new Error('Playwright target closed after submit click');
    });

    const previews = h.orchestrator.prepareBatch([inv.id]);
    const batch = await h.orchestrator.startBatch({
      invoiceRecordIds: [inv.id],
      sourceIban: SYNTHETIC_SOURCE_IBAN,
      confirmedWarnings: true,
      expectedPreviews: toExpectedPreviews(previews)
    });

    const transfer = h.ledger.getTransfer(batch.items[0]!.transferId)!;
    expect(transfer.status).toBe('UNKNOWN_PENDING_RECONCILE');
    expect(transfer.lastErrorCode).toBe('UNEXPECTED_BANK_ERROR');
    expect(transfer.preSubmitOrderIds).toEqual(preSubmitOrderIds);
    expect(transfer.balanceBeforeBani).toBe(balanceBeforeBani);
    expect(transfer.submittedAt).toBe(submittedAt);
    expect(transfer.pushExpiresAt).toBe(pushExpiresAt);
    expect(h.closeBankSession).toHaveBeenCalledTimes(1);

    h.ledger.close();
  });
});

// ---------------------------------------------------------------------------
// 3. Collective invoices across TWO separate batches
// ---------------------------------------------------------------------------

describe('3. Collective invoices across separate batches', () => {
  function seedCollective(h: ReturnType<typeof createHarness>) {
    const invA = makeInvoice({
      consumptionId: 'loc-a',
      locationName: 'Biserica Alfa (Test)',
      invoiceId: 'COLL-701',
      invoiceNumber: 'FC-701',
      sumaBani: '13500',
      remainingBani: '13500',
      sharedSiblingLocations: ['loc-b']
    });
    const invB = makeInvoice({
      consumptionId: 'loc-b',
      locationName: 'Biserica Beta (Test)',
      invoiceId: 'COLL-701',
      invoiceNumber: 'FC-701',
      sumaBani: '13500',
      remainingBani: '13500',
      sharedSiblingLocations: ['loc-a']
    });
    h.ledger.replaceInvoicesForAccount('acct-synth', [invA, invB]);
    return { invA, invB };
  }

  it.each(['UNKNOWN_PENDING_RECONCILE', 'PARTIAL_FAILED_PORTAL'] as const)(
    'hard-blocks Location B when Location A is in %s',
    async (statusA) => {
      const h = createHarness();
      const { invB } = seedCollective(h);

      h.ledger.createTransfer({
        id: `tr-coll-${statusA}`,
        batchId: 'batch-1',
        portalAccountId: 'acct-synth',
        consumptionId: 'loc-a',
        invoiceId: 'COLL-701',
        invoiceNumber: 'FC-701',
        locationName: 'Biserica Alfa (Test)',
        providerName: 'FURNIZOR SINTETIC SRL',
        issueDate: '2026-12-10',
        amountBani: '13500',
        sourceIban: SYNTHETIC_SOURCE_IBAN,
        destinationIban: MUNTENIA_CONFERENCE_IBAN,
        beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
        paymentReference: 'FURNIZOR/8801/FC-701',
        referenceCompacted: false,
        status: statusA
      });

      const [previewB] = h.orchestrator.prepareBatch([invB.id]);
      expect(previewB!.hardBlocks.some((b) => b.includes('FC-701') || b.includes('Biserica Alfa'))).toBe(true);

      await expect(
        h.orchestrator.startBatch({
          invoiceRecordIds: [invB.id],
          sourceIban: SYNTHETIC_SOURCE_IBAN,
          confirmedWarnings: true,
          expectedPreviews: toExpectedPreviews([previewB!])
        })
      ).rejects.toThrow(/blocat|nefinalizată/i);
      expect(h.openBankSession).not.toHaveBeenCalled();

      h.ledger.close();
    }
  );

  it('warns on Location B after Location A completed upload, stops before George if live portal shows paid', async () => {
    const h = createHarness();
    const { invB } = seedCollective(h);

    h.ledger.createTransfer({
      id: 'tr-coll-done',
      batchId: 'batch-1',
      portalAccountId: 'acct-synth',
      consumptionId: 'loc-a',
      invoiceId: 'COLL-701',
      invoiceNumber: 'FC-701',
      locationName: 'Biserica Alfa (Test)',
      providerName: 'FURNIZOR SINTETIC SRL',
      issueDate: '2026-12-10',
      amountBani: '13500',
      sourceIban: SYNTHETIC_SOURCE_IBAN,
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: 'FURNIZOR/8801/FC-701',
      referenceCompacted: false,
      status: 'PORTAL_UPLOADED',
      portalBlobId: 'blob-loc-a',
      portalVerifiedAt: '2026-12-18T14:00:00.000Z'
    });

    const [previewB] = h.orchestrator.prepareBatch([invB.id]);
    expect(previewB!.hardBlocks).toEqual([]);
    expect(previewB!.warnings.some((w) => w.includes('Factură comună'))).toBe(true);

    // Must require confirmedWarnings: true
    await expect(
      h.orchestrator.startBatch({
        invoiceRecordIds: [invB.id],
        sourceIban: SYNTHETIC_SOURCE_IBAN,
        confirmedWarnings: false,
        expectedPreviews: toExpectedPreviews([previewB!])
      })
    ).rejects.toThrow(/avertisment/i);
    expect(h.openBankSession).not.toHaveBeenCalled();

    // (a) Live portal shows Location B already paid -> stops BEFORE opening George
    h.verifyInvoicePaidWithProof.mockResolvedValueOnce({
      isPaid: true,
      documentsBlobId: 'blob-loc-b-auto',
      found: true,
      remainingBani: '0',
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      currencyId: 'RON',
      paymentStatus: 1
    });

    await expect(
      h.orchestrator.startBatch({
        invoiceRecordIds: [invB.id],
        sourceIban: SYNTHETIC_SOURCE_IBAN,
        confirmedWarnings: true,
        expectedPreviews: toExpectedPreviews([previewB!])
      })
    ).rejects.toThrow(/achitată/i);
    expect(h.openBankSession).not.toHaveBeenCalled();
    expect(h.executeSingleTransfer).not.toHaveBeenCalled();

    h.ledger.close();
  });

  it('proceeds safely on Location B after Location A completed upload when live portal confirms Location B still unpaid', async () => {
    const h = createHarness({
      pdfTextFn: async () =>
        `Titular: ION TEST\nCod IBAN ${SYNTHETIC_SOURCE_IBAN}\nPartener: ${MUNTENIA_CONFERENCE_BENEFICIARY}\nCod IBAN ${MUNTENIA_CONFERENCE_IBAN}\n-135,00 RON\nFURNIZOR SINTETIC SRL/8801/FC-701\nORD-COLL-B\nData decontarii: 18.12.2026\nTranzactia a fost inregistrata.`
    });
    const { invB } = seedCollective(h);

    h.ledger.createTransfer({
      id: 'tr-coll-uploaded-a',
      batchId: 'batch-1',
      portalAccountId: 'acct-synth',
      consumptionId: 'loc-a',
      invoiceId: 'COLL-701',
      invoiceNumber: 'FC-701',
      locationName: 'Biserica Alfa (Test)',
      providerName: 'FURNIZOR SINTETIC SRL',
      issueDate: '2026-12-10',
      amountBani: '13500',
      sourceIban: SYNTHETIC_SOURCE_IBAN,
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: 'FURNIZOR/8801/FC-701',
      referenceCompacted: false,
      status: 'COMPLETED',
      portalBlobId: 'blob-loc-a',
      portalVerifiedAt: '2026-12-18T14:00:00.000Z'
    });

    const [previewB] = h.orchestrator.prepareBatch([invB.id]);
    expect(previewB!.warnings.some((w) => w.includes('Factură comună'))).toBe(true);

    h.executeSingleTransfer.mockImplementationOnce(async ({ stagingPdfPath, onBeforeSubmit }) => {
      await onBeforeSubmit?.({
        sourceIban: SYNTHETIC_SOURCE_IBAN,
        preSubmitOrderIds: [],
        balanceBeforeBani: '600000',
        submittedAt: '2026-12-18T14:20:00.000Z',
        pushExpiresAt: '2026-12-18T14:25:00.000Z'
      });
      writeFileSync(stagingPdfPath, makeValidPdfBuffer());
      return {
        kind: 'confirmed',
        bankOrderId: 'ORD-COLL-B',
        balanceBeforeBani: '600000',
        balanceAfterBani: '586500',
        preSubmitOrderIds: [],
        pdfCapturedPath: stagingPdfPath,
        proofCaptureMethod: 'official_bcr_server_pdf',
        modalDomVerified: true,
        bankConfirmedAt: '2026-12-18T14:20:45.000Z'
      };
    });

    const batch = await h.orchestrator.startBatch({
      invoiceRecordIds: [invB.id],
      sourceIban: SYNTHETIC_SOURCE_IBAN,
      confirmedWarnings: true,
      expectedPreviews: toExpectedPreviews([previewB!])
    });

    expect(batch.phase).toBe('completed');
    expect(batch.items[0]!.status).toBe('COMPLETED');
    expect(h.executeSingleTransfer).toHaveBeenCalledTimes(1);
    expect(h.uploadPaymentProof).toHaveBeenCalledTimes(1);

    h.ledger.close();
  });
});

// ---------------------------------------------------------------------------
// 4. B08: idempotent retryPortalUpload adopts existing paid+blob without re-upload or George
// ---------------------------------------------------------------------------

describe('4. B08 idempotent portal upload adoption', () => {
  it('adopts PORTAL_UPLOADED with blob-b08 when verifyInvoicePaidWithProof returns isPaid=true + blob', async () => {
    const h = createHarness();
    const inv = makeInvoice({
      consumptionId: 'loc-a',
      invoiceId: 'INV-401',
      invoiceNumber: 'FS-401',
      sumaBani: '8800',
      remainingBani: '8800'
    });
    h.ledger.replaceInvoicesForAccount('acct-synth', [inv]);

    const srcPdf = join(h.dir, 'b08-src.pdf');
    writeFileSync(srcPdf, makeValidPdfBuffer());
    const archived = h.archiveFs.archiveProofPdf({
      sourceFilePath: srcPdf,
      issueDate: inv.issueDate,
      locationName: inv.locationName,
      providerName: inv.providerName,
      invoiceNumber: inv.invoiceNumber,
      bankOrderId: 'ORD-B08'
    });

    h.ledger.createTransfer({
      id: 'tr-b08',
      batchId: null,
      portalAccountId: 'acct-synth',
      consumptionId: 'loc-a',
      invoiceId: 'INV-401',
      invoiceNumber: 'FS-401',
      locationName: inv.locationName,
      providerName: inv.providerName,
      issueDate: inv.issueDate,
      amountBani: '8800',
      sourceIban: SYNTHETIC_SOURCE_IBAN,
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: 'FURNIZOR/8801/FS-401',
      referenceCompacted: false,
      status: 'PARTIAL_FAILED_PORTAL',
      archivedPdfPath: archived.archivedPath,
      pdfSha256: archived.sha256,
      pdfSizeBytes: archived.sizeBytes
    });

    h.verifyInvoicePaidWithProof.mockResolvedValueOnce({
      isPaid: true,
      documentsBlobId: 'blob-b08',
      found: true,
      remainingBani: '0',
      paymentStatus: 1
    });

    const result = await h.orchestrator.retryPortalUpload('tr-b08');
    expect(result.status).toBe('PORTAL_UPLOADED');
    expect(result.portalBlobId).toBe('blob-b08');
    expect(result.lastErrorCode).toBeNull();
    expect(h.uploadPaymentProof).not.toHaveBeenCalled();
    expect(h.openBankSession).not.toHaveBeenCalled();
    expect(h.executeSingleTransfer).not.toHaveBeenCalled();
    expect(h.captureOrderPdf).not.toHaveBeenCalled();

    const updatedInv = h.ledger.getInvoiceByRecordId(inv.id)!;
    expect(updatedInv.isPaid).toBe(true);
    expect(updatedInv.documentsBlobId).toBe('blob-b08');

    h.ledger.close();
  });
});

// ---------------------------------------------------------------------------
// 5. B12: ENOSPC / disk full safety
// ---------------------------------------------------------------------------

describe('5. B12 disk full (ENOSPC) safety', () => {
  it('stops safely with 0 bank submit clicks when ENOSPC is thrown inside onBeforeSubmit', async () => {
    const h = createHarness();
    const inv = makeInvoice({
      consumptionId: 'loc-a',
      invoiceId: 'INV-501',
      invoiceNumber: 'FS-501',
      sumaBani: '6400',
      remainingBani: '6400'
    });
    h.ledger.replaceInvoicesForAccount('acct-synth', [inv]);

    let bankSubmitClicks = 0;
    const origTransition = h.ledger.transitionTransfer.bind(h.ledger);
    const spyTransition = vi
      .spyOn(h.ledger, 'transitionTransfer')
      .mockImplementation((id, patch) => {
        if (patch.status === 'AWAITING_BIOMETRIC_PAY') {
          const err = Object.assign(new Error('ENOSPC: no space left on device'), {
            code: 'ENOSPC'
          });
          throw err;
        }
        return origTransition(id, patch);
      });

    h.executeSingleTransfer.mockImplementationOnce(async ({ onBeforeSubmit }) => {
      await onBeforeSubmit?.({
        sourceIban: SYNTHETIC_SOURCE_IBAN,
        preSubmitOrderIds: ['PRE-ENOSPC'],
        balanceBeforeBani: '700000',
        submittedAt: '2026-12-18T14:20:00.000Z',
        pushExpiresAt: '2026-12-18T14:25:00.000Z'
      });
      // Must never be reached if onBeforeSubmit threw ENOSPC
      bankSubmitClicks += 1;
      return {
        kind: 'confirmed',
        bankOrderId: 'ORD-NEVER',
        balanceBeforeBani: '700000',
        balanceAfterBani: '693600',
        preSubmitOrderIds: ['PRE-ENOSPC'],
        pdfCapturedPath: null
      };
    });

    const previews = h.orchestrator.prepareBatch([inv.id]);
    const batch = await h.orchestrator.startBatch({
      invoiceRecordIds: [inv.id],
      sourceIban: SYNTHETIC_SOURCE_IBAN,
      confirmedWarnings: true,
      expectedPreviews: toExpectedPreviews(previews)
    });

    expect(bankSubmitClicks).toBe(0);
    expect(batch.phase).toBe('halted');
    expect(batch.items[0]!.status).toBe('UNKNOWN_PENDING_RECONCILE');
    expect(h.closeBankSession).toHaveBeenCalledTimes(1);

    spyTransition.mockRestore();
    h.ledger.close();
  });

  it('preserves bankOrderId and lands safely in PARTIAL_FAILED_PDF when archiveFs.archiveProofPdf throws ENOSPC after bank confirmation', async () => {
    const h = createHarness();
    const inv = makeInvoice({
      consumptionId: 'loc-a',
      invoiceId: 'INV-502',
      invoiceNumber: 'FS-502',
      sumaBani: '19300',
      remainingBani: '19300'
    });
    h.ledger.replaceInvoicesForAccount('acct-synth', [inv]);

    vi.spyOn(h.archiveFs, 'archiveProofPdf').mockImplementationOnce(() => {
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    });

    h.executeSingleTransfer.mockImplementationOnce(async ({ stagingPdfPath, onBeforeSubmit }) => {
      await onBeforeSubmit?.({
        sourceIban: SYNTHETIC_SOURCE_IBAN,
        preSubmitOrderIds: ['PRE-502'],
        balanceBeforeBani: '700000',
        submittedAt: '2026-12-18T14:20:00.000Z',
        pushExpiresAt: '2026-12-18T14:25:00.000Z'
      });
      writeFileSync(stagingPdfPath, makeValidPdfBuffer());
      return {
        kind: 'confirmed',
        bankOrderId: 'ORD-ENOSPC-502',
        balanceBeforeBani: '700000',
        balanceAfterBani: '680700',
        preSubmitOrderIds: ['PRE-502'],
        pdfCapturedPath: stagingPdfPath,
        proofCaptureMethod: 'official_bcr_server_pdf',
        modalDomVerified: true,
        bankConfirmedAt: '2026-12-18T14:20:50.000Z'
      };
    });

    const previews = h.orchestrator.prepareBatch([inv.id]);
    const batch = await h.orchestrator.startBatch({
      invoiceRecordIds: [inv.id],
      sourceIban: SYNTHETIC_SOURCE_IBAN,
      confirmedWarnings: true,
      expectedPreviews: toExpectedPreviews(previews)
    });

    expect(batch.phase).toBe('halted');
    expect(batch.items[0]!.status).toBe('PARTIAL_FAILED_PDF');

    const stored = h.ledger.getTransfer(batch.items[0]!.transferId)!;
    expect(stored.status).toBe('PARTIAL_FAILED_PDF');
    expect(stored.bankOrderId).toBe('ORD-ENOSPC-502');
    expect(h.closeBankSession).toHaveBeenCalledTimes(1);
    expect(h.executeSingleTransfer).toHaveBeenCalledTimes(1);

    // Invoice stays locked so it can never be re-debited
    const [recheck] = h.orchestrator.prepareBatch([inv.id]);
    expect(recheck!.hardBlocks.length).toBeGreaterThan(0);

    h.ledger.close();
  });
});

// ---------------------------------------------------------------------------
// 6. C06: Portal session expired mid-batch
// ---------------------------------------------------------------------------

describe('6. C06 portal session expired mid-batch', () => {
  it('completes invoice 1 and halts invoice 2 before calling executeSingleTransfer', async () => {
    const h = createHarness({
      pdfTextFn: async () =>
        `Titular: ION TEST\nCod IBAN ${SYNTHETIC_SOURCE_IBAN}\nPartener: ${MUNTENIA_CONFERENCE_BENEFICIARY}\nCod IBAN ${MUNTENIA_CONFERENCE_IBAN}\n-420,00 RON\nFURNIZOR SINTETIC SRL/8801/FS-601\nORD-C06-1\nData decontarii: 18.12.2026\nTranzactia a fost inregistrata.`
    });
    const inv1 = makeInvoice({
      consumptionId: 'loc-a',
      invoiceId: 'INV-601',
      invoiceNumber: 'FS-601',
      sumaBani: '42000',
      remainingBani: '42000'
    });
    const inv2 = makeInvoice({
      consumptionId: 'loc-b',
      locationName: 'Biserica Beta (Test)',
      invoiceId: 'INV-602',
      invoiceNumber: 'FS-602',
      sumaBani: '13500',
      remainingBani: '13500'
    });
    h.ledger.replaceInvoicesForAccount('acct-synth', [inv1, inv2]);

    let inv2CheckCount = 0;
    h.verifyInvoicePaidWithProof.mockImplementation(async (_acct, _pwd, consumptionId, invoiceId) => {
      if (invoiceId === 'INV-602') {
        inv2CheckCount += 1;
        // First check (pre-George) succeeds; second check (right before executing inv2) expires session
        if (inv2CheckCount >= 2) {
          throw new Error('Sesiunea portalului a expirat (HTTP 401)');
        }
      }
      const inv = h.ledger.getInvoiceByRecordId(`acct-synth:${consumptionId}:${invoiceId}`);
      return {
        isPaid: false,
        documentsBlobId: null,
        found: true,
        remainingBani: inv?.remainingBani ?? '42000',
        destinationIban: MUNTENIA_CONFERENCE_IBAN,
        currencyId: 'RON',
        paymentStatus: 0
      };
    });

    h.executeSingleTransfer.mockImplementationOnce(async ({ stagingPdfPath, onBeforeSubmit }) => {
      await onBeforeSubmit?.({
        sourceIban: SYNTHETIC_SOURCE_IBAN,
        preSubmitOrderIds: [],
        balanceBeforeBani: '900000',
        submittedAt: '2026-12-18T14:20:00.000Z',
        pushExpiresAt: '2026-12-18T14:25:00.000Z'
      });
      writeFileSync(stagingPdfPath, makeValidPdfBuffer());
      return {
        kind: 'confirmed',
        bankOrderId: 'ORD-C06-1',
        balanceBeforeBani: '900000',
        balanceAfterBani: '858000',
        preSubmitOrderIds: [],
        pdfCapturedPath: stagingPdfPath,
        proofCaptureMethod: 'official_bcr_server_pdf',
        modalDomVerified: true,
        bankConfirmedAt: '2026-12-18T14:20:30.000Z'
      };
    });

    const previews = h.orchestrator.prepareBatch([inv1.id, inv2.id]);
    const batch = await h.orchestrator.startBatch({
      invoiceRecordIds: [inv1.id, inv2.id],
      sourceIban: SYNTHETIC_SOURCE_IBAN,
      confirmedWarnings: true,
      expectedPreviews: toExpectedPreviews(previews)
    });

    expect(h.executeSingleTransfer).toHaveBeenCalledTimes(1);
    expect(batch.phase).toBe('halted');
    expect(batch.items[0]!.status).toBe('COMPLETED');
    expect(batch.items[1]!.step).toBe('failed_pre_submit');
    expect(batch.items[1]!.errorCode).toBe('LIVE_PORTAL_PRECHECK_FAILED');
    expect(h.ledger.getActiveTransferForInvoice('acct-synth', 'loc-b', 'INV-602')).toBeNull();

    h.ledger.close();
  });
});

// ---------------------------------------------------------------------------
// 7. D05: Archived PDF deleted on disk + recoverMissingArchivedPdf
// ---------------------------------------------------------------------------

describe('7. D05 missing archived PDF recovery', () => {
  it('fails retryPortalUpload safely with MISSING_LOCAL_PDF, rejects invalid file, and recovers with valid PDF without touching George', async () => {
    const h = createHarness({
      pdfTextFn: async () =>
        [
          MUNTENIA_CONFERENCE_BENEFICIARY,
          '-88,00 RON',
          `Titular: ION TEST`,
          `Cod IBAN ${SYNTHETIC_SOURCE_IBAN}`,
          `Partener: ${MUNTENIA_CONFERENCE_BENEFICIARY}`,
          `Cod IBAN ${MUNTENIA_CONFERENCE_IBAN}`,
          'Detaliile platii: FURNIZOR/8801/FS-705',
          'Ordin: ORD-D05',
          'Data decontarii: 26.12.2026',
          'Tranzactia a fost inregistrata.'
        ].join('\n')
    });
    const inv = makeInvoice({
      consumptionId: 'loc-a',
      invoiceId: 'INV-705',
      invoiceNumber: 'FS-705',
      sumaBani: '8800',
      remainingBani: '8800'
    });
    h.ledger.replaceInvoicesForAccount('acct-synth', [inv]);

    const origPdf = join(h.dir, 'd05-orig.pdf');
    writeFileSync(origPdf, makeValidPdfBuffer());
    const archived = h.archiveFs.archiveProofPdf({
      sourceFilePath: origPdf,
      issueDate: inv.issueDate,
      locationName: inv.locationName,
      providerName: inv.providerName,
      invoiceNumber: inv.invoiceNumber,
      bankOrderId: 'ORD-D05'
    });

    h.ledger.createTransfer({
      id: 'tr-d05',
      batchId: null,
      portalAccountId: 'acct-synth',
      consumptionId: 'loc-a',
      invoiceId: 'INV-705',
      invoiceNumber: 'FS-705',
      locationName: inv.locationName,
      providerName: inv.providerName,
      issueDate: inv.issueDate,
      amountBani: '8800',
      sourceIban: SYNTHETIC_SOURCE_IBAN,
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: 'FURNIZOR/8801/FS-705',
      referenceCompacted: false,
      status: 'PARTIAL_FAILED_PORTAL',
      archivedPdfPath: archived.archivedPath,
      pdfSha256: archived.sha256,
      pdfSizeBytes: archived.sizeBytes
    });

    // Simulate user deleting archived proof PDF on disk
    unlinkSync(archived.archivedPath);
    expect(existsSync(archived.archivedPath)).toBe(false);

    await expect(h.orchestrator.retryPortalUpload('tr-d05')).rejects.toThrow(/Lipsește/i);
    expect(h.ledger.getTransfer('tr-d05')!.lastErrorCode).toBe('MISSING_LOCAL_PDF');
    expect(h.uploadPaymentProof).not.toHaveBeenCalled();

    // Invalid / non-PDF file must be rejected
    const invalidFile = join(h.dir, 'not-a-pdf.pdf');
    writeFileSync(invalidFile, '<html>fake download</html>');
    await expect(
      h.orchestrator.recoverMissingArchivedPdf({
        transferId: 'tr-d05',
        filePath: invalidFile,
        visualConfirmed: true
      })
    ).rejects.toThrow(/PDF valid|nu poate fi acceptată/i);
    expect(h.uploadPaymentProof).not.toHaveBeenCalled();
    expect(h.openBankSession).not.toHaveBeenCalled();

    // Valid replacement PDF re-archives and completes portal upload with 0 George calls
    const validReplacement = join(h.dir, 'd05-replacement.pdf');
    writeFileSync(validReplacement, makeValidPdfBuffer(12_500));

    const recovered = await h.orchestrator.recoverMissingArchivedPdf({
      transferId: 'tr-d05',
      filePath: validReplacement,
      visualConfirmed: true
    });

    expect(recovered.status).toBe('PORTAL_UPLOADED');
    expect(recovered.archivedPdfPath).toBeTruthy();
    expect(existsSync(recovered.archivedPdfPath!)).toBe(true);
    expect(h.uploadPaymentProof).toHaveBeenCalledTimes(1);
    expect(h.openBankSession).not.toHaveBeenCalled();
    expect(h.executeSingleTransfer).not.toHaveBeenCalled();
    expect(h.captureOrderPdf).not.toHaveBeenCalled();

    h.ledger.close();
  });
});

// ---------------------------------------------------------------------------
// 8. B09 & D10: WhatsApp uncertain_delivery refuses blind resend
// ---------------------------------------------------------------------------

describe('8. B09 & D10 WhatsApp uncertain_delivery protection', () => {
  it('stores WHATSAPP_DELIVERY_UNCERTAIN and refuses blind retry without forceResendAfterDedupWarning', async () => {
    const h = createHarness();
    const inv = makeInvoice({
      consumptionId: 'loc-a',
      invoiceId: 'INV-801',
      invoiceNumber: 'FS-801',
      sumaBani: '13500',
      remainingBani: '13500'
    });
    h.ledger.replaceInvoicesForAccount('acct-synth', [inv]);

    const pdf = join(h.dir, 'wa-proof.pdf');
    writeFileSync(pdf, makeValidPdfBuffer());
    const archived = h.archiveFs.archiveProofPdf({
      sourceFilePath: pdf,
      issueDate: inv.issueDate,
      locationName: inv.locationName,
      providerName: inv.providerName,
      invoiceNumber: inv.invoiceNumber,
      bankOrderId: 'ORD-WA-801'
    });

    h.ledger.createTransfer({
      id: 'tr-wa-801',
      batchId: null,
      portalAccountId: 'acct-synth',
      consumptionId: 'loc-a',
      invoiceId: 'INV-801',
      invoiceNumber: 'FS-801',
      locationName: inv.locationName,
      providerName: inv.providerName,
      issueDate: inv.issueDate,
      amountBani: '13500',
      sourceIban: SYNTHETIC_SOURCE_IBAN,
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: 'FURNIZOR/8801/FS-801',
      referenceCompacted: false,
      status: 'PORTAL_UPLOADED',
      archivedPdfPath: archived.archivedPath,
      pdfSha256: archived.sha256,
      pdfSizeBytes: archived.sizeBytes,
      bankConfirmedAt: '2026-12-18T11:00:00.000Z'
    });

    h.sendProof.mockResolvedValueOnce({
      kind: 'uncertain_delivery',
      messageRo: 'Click trimitere efectuat, dar confirmarea WhatsApp Web lipsește.',
      technical: 'ack timeout'
    });

    const first = await h.orchestrator.sendWhatsAppForTransfer({
      transferId: 'tr-wa-801',
      mode: 'web_cdp_auto'
    });
    expect(first.status).toBe('PARTIAL_FAILED_WHATSAPP');
    expect(first.lastErrorCode).toBe('WHATSAPP_DELIVERY_UNCERTAIN');
    expect(h.sendProof).toHaveBeenCalledTimes(1);

    // Retry without forceResendAfterDedupWarning must REFUSE to call sendProof again
    const blockedRetry = await h.orchestrator.sendWhatsAppForTransfer({
      transferId: 'tr-wa-801',
      mode: 'web_cdp_auto'
    });
    expect(blockedRetry.status).toBe('PARTIAL_FAILED_WHATSAPP');
    expect(blockedRetry.lastErrorCode).toBe('WHATSAPP_DELIVERY_UNCERTAIN');
    expect(h.sendProof).toHaveBeenCalledTimes(1);

    // Explicit user override allows resend
    h.sendProof.mockResolvedValueOnce({
      kind: 'auto_sent_acked',
      ackAt: '2026-12-18T14:40:00.000Z'
    });
    const forced = await h.orchestrator.sendWhatsAppForTransfer({
      transferId: 'tr-wa-801',
      mode: 'web_cdp_auto',
      forceResendAfterDedupWarning: true
    });
    expect(forced.status).toBe('COMPLETED');
    expect(h.sendProof).toHaveBeenCalledTimes(2);

    h.ledger.close();
  });
});

// ---------------------------------------------------------------------------
// 9. Mandatory complete unique expectedPreviews + real payment date (bankConfirmedAt)
// ---------------------------------------------------------------------------

describe('9. Mandatory expectedPreviews & proven bankConfirmedAt date', () => {
  it('rejects omitted, empty, wrong-length, duplicate invoiceRecordId, or drifted beneficiaryName/issueDate', async () => {
    const h = createHarness();
    const inv1 = makeInvoice({
      consumptionId: 'loc-a',
      invoiceId: 'INV-901',
      invoiceNumber: 'FS-901',
      sumaBani: '42000',
      remainingBani: '42000'
    });
    const inv2 = makeInvoice({
      consumptionId: 'loc-b',
      locationName: 'Biserica Beta (Test)',
      invoiceId: 'INV-902',
      invoiceNumber: 'FS-902',
      sumaBani: '13500',
      remainingBani: '13500'
    });
    h.ledger.replaceInvoicesForAccount('acct-synth', [inv1, inv2]);

    const previews = h.orchestrator.prepareBatch([inv1.id, inv2.id]);
    const valid = toExpectedPreviews(previews);

    // Omitted
    await expect(
      h.orchestrator.startBatch({
        invoiceRecordIds: [inv1.id, inv2.id],
        sourceIban: SYNTHETIC_SOURCE_IBAN,
        confirmedWarnings: true,
        expectedPreviews: undefined as unknown as typeof valid
      })
    ).rejects.toThrow(/previzualiz/i);

    // Empty
    await expect(
      h.orchestrator.startBatch({
        invoiceRecordIds: [inv1.id, inv2.id],
        sourceIban: SYNTHETIC_SOURCE_IBAN,
        confirmedWarnings: true,
        expectedPreviews: []
      })
    ).rejects.toThrow(/previzualiz/i);

    // Wrong length
    await expect(
      h.orchestrator.startBatch({
        invoiceRecordIds: [inv1.id, inv2.id],
        sourceIban: SYNTHETIC_SOURCE_IBAN,
        confirmedWarnings: true,
        expectedPreviews: [valid[0]!]
      })
    ).rejects.toThrow(/numărului|corespunde/i);

    // Duplicate invoiceRecordId
    await expect(
      h.orchestrator.startBatch({
        invoiceRecordIds: [inv1.id, inv2.id],
        sourceIban: SYNTHETIC_SOURCE_IBAN,
        confirmedWarnings: true,
        expectedPreviews: [valid[0]!, valid[0]!]
      })
    ).rejects.toThrow(/duplicate/i);

    // Drifted beneficiaryName
    await expect(
      h.orchestrator.startBatch({
        invoiceRecordIds: [inv1.id, inv2.id],
        sourceIban: SYNTHETIC_SOURCE_IBAN,
        confirmedWarnings: true,
        expectedPreviews: [
          { ...valid[0]!, beneficiaryName: 'ALT BENEFICIAR SRL' },
          valid[1]!
        ]
      })
    ).rejects.toThrow(/modificat/i);

    // Drifted issueDate
    await expect(
      h.orchestrator.startBatch({
        invoiceRecordIds: [inv1.id, inv2.id],
        sourceIban: SYNTHETIC_SOURCE_IBAN,
        confirmedWarnings: true,
        expectedPreviews: [
          valid[0]!,
          { ...valid[1]!, issueDate: '2026-11-01' }
        ]
      })
    ).rejects.toThrow(/modificat/i);

    expect(h.openBankSession).not.toHaveBeenCalled();
    h.ledger.close();
  });

  it('uses bankConfirmedAt in WhatsApp message when present, and falls back to "conform dovezii atașate" when null', async () => {
    const h = createHarness();
    const inv1 = makeInvoice({
      consumptionId: 'loc-a',
      invoiceId: 'INV-910',
      invoiceNumber: 'FS-910',
      sumaBani: '42000',
      remainingBani: '42000'
    });
    const inv2 = makeInvoice({
      consumptionId: 'loc-b',
      locationName: 'Biserica Beta (Test)',
      invoiceId: 'INV-911',
      invoiceNumber: 'FS-911',
      sumaBani: '13500',
      remainingBani: '13500'
    });
    h.ledger.replaceInvoicesForAccount('acct-synth', [inv1, inv2]);

    const pdf = join(h.dir, 'date-proof.pdf');
    writeFileSync(pdf, makeValidPdfBuffer());
    const archived1 = h.archiveFs.archiveProofPdf({
      sourceFilePath: pdf,
      issueDate: inv1.issueDate,
      locationName: inv1.locationName,
      providerName: inv1.providerName,
      invoiceNumber: inv1.invoiceNumber,
      bankOrderId: 'ORD-910'
    });
    const archived2 = h.archiveFs.archiveProofPdf({
      sourceFilePath: pdf,
      issueDate: inv2.issueDate,
      locationName: inv2.locationName,
      providerName: inv2.providerName,
      invoiceNumber: inv2.invoiceNumber,
      bankOrderId: 'ORD-911'
    });

    // Transfer WITH bankConfirmedAt distinct from submittedAt and portalVerifiedAt
    h.ledger.createTransfer({
      id: 'tr-date-confirmed',
      batchId: null,
      portalAccountId: 'acct-synth',
      consumptionId: 'loc-a',
      invoiceId: 'INV-910',
      invoiceNumber: 'FS-910',
      locationName: inv1.locationName,
      providerName: inv1.providerName,
      issueDate: inv1.issueDate,
      amountBani: '42000',
      sourceIban: SYNTHETIC_SOURCE_IBAN,
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: 'FURNIZOR/8801/FS-910',
      referenceCompacted: false,
      status: 'PORTAL_UPLOADED',
      archivedPdfPath: archived1.archivedPath,
      pdfSha256: archived1.sha256,
      pdfSizeBytes: archived1.sizeBytes,
      bankConfirmedAt: '2026-12-16T09:15:00.000Z',
      portalVerifiedAt: '2026-12-19T08:00:00.000Z'
    });
    h.ledger.transitionTransfer('tr-date-confirmed', {
      status: 'PORTAL_UPLOADED',
      submittedAt: '2026-12-15T23:55:00.000Z'
    });

    // Transfer WITHOUT bankConfirmedAt (null), only submittedAt & portalVerifiedAt
    h.ledger.createTransfer({
      id: 'tr-date-null',
      batchId: null,
      portalAccountId: 'acct-synth',
      consumptionId: 'loc-b',
      invoiceId: 'INV-911',
      invoiceNumber: 'FS-911',
      locationName: inv2.locationName,
      providerName: inv2.providerName,
      issueDate: inv2.issueDate,
      amountBani: '13500',
      sourceIban: SYNTHETIC_SOURCE_IBAN,
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: 'FURNIZOR/8801/FS-911',
      referenceCompacted: false,
      status: 'PORTAL_UPLOADED',
      archivedPdfPath: archived2.archivedPath,
      pdfSha256: archived2.sha256,
      pdfSizeBytes: archived2.sizeBytes,
      bankConfirmedAt: null,
      portalVerifiedAt: '2026-12-19T08:00:00.000Z'
    });
    h.ledger.transitionTransfer('tr-date-null', {
      status: 'PORTAL_UPLOADED',
      submittedAt: '2026-12-15T23:55:00.000Z'
    });

    await h.orchestrator.sendWhatsAppForTransfer({
      transferId: 'tr-date-confirmed',
      mode: 'web_cdp_auto'
    });
    await h.orchestrator.sendWhatsAppForTransfer({
      transferId: 'tr-date-null',
      mode: 'web_cdp_auto'
    });

    const msgWithDate = h.sendProof.mock.calls[0]![0].messageText;
    expect(msgWithDate).toContain('2026-12-16');
    expect(msgWithDate).not.toContain('2026-12-15');
    expect(msgWithDate).not.toContain('2026-12-19');
    expect(msgWithDate).toContain(formatRon('42000'));

    const msgNullDate = h.sendProof.mock.calls[1]![0].messageText;
    expect(msgNullDate).toContain('conform dovezii atașate');
    expect(msgNullDate).not.toContain('2026-12-15');
    expect(msgNullDate).not.toContain('2026-12-19');

    h.ledger.close();
  });
});

// ---------------------------------------------------------------------------
// 10. SQLite v1 -> v3 and v2 -> v3 migrations
// ---------------------------------------------------------------------------

describe('10. SQLite migrations v1 -> v3 and v2 -> v3', () => {
  function seedBaseLegacyDb(dbPath: string, version: 1 | 2) {
    const db = new DatabaseSync(dbPath);
    const extraCol = version === 2 ? 'proof_verification_method TEXT,' : '';
    db.exec(`
      CREATE TABLE portal_accounts (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        email TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('biserici', 'personal')),
        last_sync_at TEXT,
        last_anaf_sync_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE church_locations (
        portal_account_id TEXT NOT NULL,
        consumption_id TEXT NOT NULL,
        name TEXT NOT NULL,
        iban TEXT NOT NULL DEFAULT '',
        pay_enabled INTEGER NOT NULL DEFAULT 1,
        pay_op_enabled INTEGER NOT NULL DEFAULT 0,
        rule TEXT NOT NULL DEFAULT 'BANK_TRANSFER',
        cashier_name TEXT NOT NULL DEFAULT '',
        cashier_phone_e164 TEXT NOT NULL DEFAULT '',
        formality TEXT NOT NULL DEFAULT 'dumneavoastra',
        send_reimbursement_template INTEGER NOT NULL DEFAULT 0,
        dashboard_balance_bani INTEGER NOT NULL DEFAULT 0,
        computed_balance_bani INTEGER NOT NULL DEFAULT 0,
        balance_reconciled INTEGER NOT NULL DEFAULT 1,
        last_sync_at TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (portal_account_id, consumption_id)
      );
      CREATE TABLE invoices_cache (
        id TEXT PRIMARY KEY,
        portal_account_id TEXT NOT NULL,
        consumption_id TEXT NOT NULL,
        invoice_id TEXT NOT NULL,
        location_name TEXT NOT NULL,
        provider_name TEXT NOT NULL,
        cif TEXT NOT NULL DEFAULT '',
        invoice_number TEXT NOT NULL,
        referinta_conferinta TEXT NOT NULL DEFAULT '',
        issue_date TEXT NOT NULL,
        due_date TEXT,
        suma_bani INTEGER NOT NULL,
        paid_amount_bani INTEGER NOT NULL DEFAULT 0,
        remaining_bani INTEGER NOT NULL,
        currency_id TEXT NOT NULL DEFAULT '',
        paid_flag INTEGER NOT NULL DEFAULT 0,
        payment_status INTEGER NOT NULL DEFAULT 0,
        is_paid INTEGER NOT NULL DEFAULT 0,
        documents_blob_id TEXT,
        has_attachment INTEGER NOT NULL DEFAULT 0,
        op_number TEXT,
        op_date TEXT,
        classification TEXT NOT NULL,
        blocking_reason TEXT,
        shared_sibling_locations_json TEXT NOT NULL DEFAULT '[]',
        offsetting_pair_invoice_ids_json TEXT NOT NULL DEFAULT '[]',
        destination_iban TEXT NOT NULL DEFAULT '',
        pay_enabled INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE payment_transfers (
        id TEXT PRIMARY KEY,
        batch_id TEXT,
        portal_account_id TEXT NOT NULL,
        consumption_id TEXT NOT NULL,
        invoice_id TEXT NOT NULL,
        invoice_number TEXT NOT NULL,
        location_name TEXT NOT NULL,
        provider_name TEXT NOT NULL,
        issue_date TEXT NOT NULL,
        amount_bani INTEGER NOT NULL,
        currency TEXT NOT NULL DEFAULT 'RON',
        source_iban TEXT NOT NULL,
        destination_iban TEXT NOT NULL,
        beneficiary_name TEXT NOT NULL,
        payment_reference TEXT NOT NULL,
        reference_compacted INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        bank_order_id TEXT,
        balance_before_bani INTEGER,
        balance_after_bani INTEGER,
        pre_submit_order_ids_json TEXT NOT NULL DEFAULT '[]',
        proof_source TEXT,
        ${extraCol}
        staging_pdf_path TEXT,
        archived_pdf_path TEXT,
        pdf_sha256 TEXT,
        pdf_size_bytes INTEGER,
        portal_blob_id TEXT,
        portal_verified_at TEXT,
        whatsapp_mode TEXT,
        whatsapp_ack_at TEXT,
        submitted_at TEXT,
        push_expires_at TEXT,
        last_error_code TEXT,
        last_error_message_ro TEXT,
        last_error_technical TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE audit_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at TEXT NOT NULL,
        scope TEXT NOT NULL,
        level TEXT NOT NULL,
        entity_id TEXT,
        message TEXT NOT NULL
      );
      CREATE TABLE app_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      PRAGMA user_version = ${version};
    `);

    if (version === 2) {
      db.prepare(
        `INSERT INTO payment_transfers (
           id, portal_account_id, consumption_id, invoice_id, invoice_number,
           location_name, provider_name, issue_date, amount_bani, source_iban,
           destination_iban, beneficiary_name, payment_reference, status,
           proof_verification_method, created_at, updated_at
         ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).run(
        'tr-legacy-v2',
        'acct-synth',
        'loc-a',
        'INV-V2',
        'FS-V2',
        'Biserica Alfa (Test)',
        'FURNIZOR SINTETIC SRL',
        '2026-12-01',
        8800,
        SYNTHETIC_SOURCE_IBAN,
        MUNTENIA_CONFERENCE_IBAN,
        MUNTENIA_CONFERENCE_BENEFICIARY,
        'FURNIZOR/8801/FS-V2',
        'COMPLETED',
        'pdf_text_verified',
        '2026-12-01T10:00:00.000Z',
        '2026-12-01T10:05:00.000Z'
      );
    } else {
      db.prepare(
        `INSERT INTO payment_transfers (
           id, portal_account_id, consumption_id, invoice_id, invoice_number,
           location_name, provider_name, issue_date, amount_bani, source_iban,
           destination_iban, beneficiary_name, payment_reference, status,
           created_at, updated_at
         ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).run(
        'tr-legacy-v1',
        'acct-synth',
        'loc-a',
        'INV-V1',
        'FS-V1',
        'Biserica Alfa (Test)',
        'FURNIZOR SINTETIC SRL',
        '2026-12-01',
        6400,
        SYNTHETIC_SOURCE_IBAN,
        MUNTENIA_CONFERENCE_IBAN,
        MUNTENIA_CONFERENCE_BENEFICIARY,
        'FURNIZOR/8801/FS-V1',
        'COMPLETED',
        '2026-12-01T10:00:00.000Z',
        '2026-12-01T10:05:00.000Z'
      );
    }
    db.close();
  }

  it('migrates v1 -> v3, creates pre-migration-v1 snapshot, adds both columns, preserves existing row', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'legacy-v1.sqlite');
    const backupsDir = join(dir, 'backups');
    seedBaseLegacyDb(dbPath, 1);

    const store = new LedgerStore({ dbPath, backupsDir });
    store.open();

    const row = store.getTransfer('tr-legacy-v1')!;
    expect(row.amountBani).toBe('6400');
    expect(row.proofVerificationMethod).toBeNull();
    expect(row.bankConfirmedAt).toBeNull();
    store.close();

    const checkDb = new DatabaseSync(dbPath);
    const uv = (checkDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    const cols = (checkDb.prepare('PRAGMA table_info(payment_transfers)').all() as Array<{ name: string }>).map(
      (c) => c.name
    );
    checkDb.close();

    expect(uv).toBe(LATEST_SCHEMA_VERSION);
    expect(cols).toContain('proof_verification_method');
    expect(cols).toContain('bank_confirmed_at');
    expect(cols).toContain('bank_verified_at');
    expect(cols).toContain('bank_status_evidence');
    expect(cols).toContain('bank_printed_reference');

    const snaps = readdirSync(backupsDir).filter((f) => f.startsWith('pre-migration-v1-') && f.endsWith('.sqlite'));
    expect(snaps.length).toBe(1);
    const snapDb = new DatabaseSync(join(backupsDir, snaps[0]!));
    const snapUv = (snapDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    snapDb.close();
    expect(snapUv).toBe(1);
  });

  it('migrates v2 -> v3, creates pre-migration-v2 snapshot, adds bank_confirmed_at, preserves proof_verification_method', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'legacy-v2.sqlite');
    const backupsDir = join(dir, 'backups');
    seedBaseLegacyDb(dbPath, 2);

    const store = new LedgerStore({ dbPath, backupsDir });
    store.open();

    const row = store.getTransfer('tr-legacy-v2')!;
    expect(row.amountBani).toBe('8800');
    expect(row.proofVerificationMethod).toBe('pdf_text_verified');
    expect(row.bankConfirmedAt).toBeNull();
    store.close();

    const checkDb = new DatabaseSync(dbPath);
    const uv = (checkDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    const cols = (checkDb.prepare('PRAGMA table_info(payment_transfers)').all() as Array<{ name: string }>).map(
      (c) => c.name
    );
    checkDb.close();

    expect(uv).toBe(LATEST_SCHEMA_VERSION);
    expect(cols).toContain('proof_verification_method');
    expect(cols).toContain('bank_confirmed_at');
    expect(cols).toContain('bank_verified_at');
    expect(cols).toContain('bank_status_evidence');
    expect(cols).toContain('bank_printed_reference');

    const snaps = readdirSync(backupsDir).filter((f) => f.startsWith('pre-migration-v2-') && f.endsWith('.sqlite'));
    expect(snaps.length).toBe(1);
    const snapDb = new DatabaseSync(join(backupsDir, snaps[0]!));
    const snapUv = (snapDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    snapDb.close();
    expect(snapUv).toBe(2);
  });
});

describe('Istoric read-only recovery after restart & truthful UI labels (write-first)', () => {
  it('recovers blocked UNKNOWN_PENDING_RECONCILE after DB reopen without re-submit, retrieves PDF & uploads to portal, and separates failures', async () => {
    const dir = makeTempDir('restart-reconcile-');
    const dbPath = join(dir, 'ledger.sqlite');
    const archiveDir = join(dir, 'archive');
    const pdfBuf = makeValidPdfBuffer(12_500);

    // Seed blocked UNKNOWN_PENDING_RECONCILE transfer, then close DB (simulating restart)
    let store = new LedgerStore({ dbPath, backupsDir: join(dir, 'backups') });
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
      iban: MUNTENIA_CONFERENCE_IBAN,
      payEnabled: true,
      payOpEnabled: false,
      dashboardBalanceBani: '0',
      computedBalanceBani: '0',
      balanceReconciled: true,
      lastSyncAt: '2026-12-20T10:00:00.000Z'
    });
    store.updateLocationConfig('acct-synth', 'C1', {
      rule: 'BANK_TRANSFER',
      cashierName: 'Casier Test',
      cashierPhoneE164: SYNTHETIC_PHONE,
      formality: 'tu',
      sendReimbursementTemplate: false
    });
    store.replaceInvoicesForAccount('acct-synth', [
      makeInvoice({ consumptionId: 'C1', invoiceId: 'inv-r1', invoiceNumber: 'REC-01', remainingBani: '1791', sumaBani: '1791' })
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
      sourceIban: SYNTHETIC_SOURCE_IBAN,
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: 'FURNIZOR/8801/REC-01',
      referenceCompacted: false,
      status: 'INITIATING'
    });
    store.transitionTransfer('tr-blocked-r1', {
      status: 'UNKNOWN_PENDING_RECONCILE',
      submittedAt: '2026-12-26T17:00:00.000Z',
      pushExpiresAt: '2026-12-26T17:05:00.000Z',
      lastErrorCode: 'MODAL_VERIFICATION_FAILED',
      lastErrorMessageRo: 'Verificarea anterioara a esuat.'
    });
    store.close();

    // Reopen DB after restart
    store = new LedgerStore({ dbPath, backupsDir: join(dir, 'backups') });
    store.open();
    const archiveFs = new ArchiveFs({ userDataDir: dir, documentsDir: archiveDir });
    const vault = new SecretVault(join(dir, 'vault.json'), makeMockVaultBackend());
    vault.initAfterAppReady();
    vault.setGeorgeUserId(SYNTHETIC_GEORGE_USER);
    vault.setPortalPassword('acct-synth', SYNTHETIC_PORTAL_PASS);

    const executeCalls = vi.fn();
    const uploadCalls = vi.fn(async () => ({
      verified: true,
      portalBlobId: 'blob-rec-1',
      verifiedAt: '2026-12-26T17:10:00.000Z',
      siblingUpdatedIds: [],
      dashboardDeltaMatched: true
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
            text: `Titular: ION TEST\nCod IBAN ${SYNTHETIC_SOURCE_IBAN}\nPartener: ${MUNTENIA_CONFERENCE_BENEFICIARY}\nCod IBAN ${MUNTENIA_CONFERENCE_IBAN}\n-17,91 RON\nDetaliile platii: FURNIZOR/8801/REC-01\nData decontarii: 26.12.2026\nTranzactia a fost inregistrata.`,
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
      georgeAdapter: {
        discoverSourceAccounts: async () => [],
        openBankSession: async () => undefined,
        closeBankSession: async () => undefined,
        executeSingleTransfer: executeCalls,
        captureOrderPdf: async () => {
          throw new Error('should capture in same reconcile session');
        },
        reconcileOrder: async (inp: { stagingPdfPath?: string }) => {
          if (inp.stagingPdfPath) {
            writeFileSync(inp.stagingPdfPath, pdfBuf);
          }
          return {
            outcome: 'found_transmis' as const,
            bankOrderId: 'DRSYNTH99',
            bankConfirmedAt: '2026-12-26T17:02:00.000Z',
            pdfCapturedPath: inp.stagingPdfPath ?? null,
            proofCaptureMethod: 'official_bcr_server_pdf' as const,
            modalDomVerified: true,
            messageRo: 'Confirmat.'
          };
        }
      } as unknown as IBcrGeorgeAdapter,
      manualAttachAdapter: {} as unknown as IManualAttachAdapter,
      whatsappMessenger: {
        checkWebSession: async () => ({ mode: 'wa_me_manual', state: 'connected', messageRo: 'ok' }),
        buildWaMeUrl: () => 'https://wa.me/40741000999',
        sendProof: async () => ({ kind: 'wa_me_opened', waMeUrl: 'https://wa.me/40741000999', messageText: '' })
      } as unknown as IWhatsAppMessenger,
      selectorManifest: makeFakeManifestService(),
      redactor: new DiagnosticRedactor()
    });

    const recovered = await orchestrator.autoReconcileTransfer('tr-blocked-r1');
    expect(executeCalls).not.toHaveBeenCalled();
    expect(uploadCalls).toHaveBeenCalledTimes(1);
    expect(recovered.status).toBe('PORTAL_UPLOADED');
    expect(recovered.bankOrderId).toBe('DRSYNTH99');
    expect(recovered.archivedPdfPath && existsSync(recovered.archivedPdfPath)).toBe(true);

    // Repeated call on already-recovered transfer is idempotent (0 extra calls)
    const repeat = await orchestrator.autoReconcileTransfer('tr-blocked-r1');
    expect(repeat.status).toBe('PORTAL_UPLOADED');
    expect(executeCalls).not.toHaveBeenCalled();
    expect(uploadCalls).toHaveBeenCalledTimes(1);

    store.close();
  });

  it('uses "Verifică starea" consistently in IstoricDoveziScreen & ReconcileBanner and maps post-approval errors to Step 2 in BatchStepper', async () => {
    const React = await import('react');
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { IstoricDoveziScreen } = await import('../src/renderer/src/screens/IstoricDoveziScreen');
    const { ReconcileBanner } = await import('../src/renderer/src/components/ReconcileBanner');
    const { BatchStepper } = await import('../src/renderer/src/components/BatchStepper');

    const histHtml = renderToStaticMarkup(
      React.createElement(IstoricDoveziScreen, {
        transfers: [
          {
            id: 'tr-u1',
            batchId: null,
            portalAccountId: 'a1',
            consumptionId: 'c1',
            invoiceId: 'i1',
            invoiceNumber: 'SYN-1',
            locationName: 'Biserica Test',
            providerName: 'Furnizor Test',
            issueDate: '2026-12-20',
            amountBani: '1000',
            currency: 'RON',
            sourceIban: SYNTHETIC_SOURCE_IBAN,
            destinationIban: MUNTENIA_CONFERENCE_IBAN,
            beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
            paymentReference: 'REF-SYN-1',
            referenceCompacted: false,
            status: 'UNKNOWN_PENDING_RECONCILE',
            bankOrderId: null,
            balanceBeforeBani: null,
            balanceAfterBani: null,
            preSubmitOrderIds: [],
            proofSource: null,
            proofVerificationMethod: null,
            stagingPdfPath: null,
            archivedPdfPath: null,
            pdfSha256: null,
            pdfSizeBytes: null,
            portalBlobId: null,
            portalVerifiedAt: null,
            whatsappMode: null,
            whatsappAckAt: null,
            bankConfirmedAt: null,
            submittedAt: '2026-12-26T10:00:00.000Z',
            pushExpiresAt: '2026-12-26T10:05:00.000Z',
            lastErrorCode: 'MODAL_VERIFICATION_FAILED',
            lastErrorMessageRo: 'Verificare necesară',
            lastErrorTechnical: null,
            createdAt: '2026-12-26T10:00:00.000Z',
            updatedAt: '2026-12-26T10:00:00.000Z'
          }
        ],
        locations: [],
        busyTransferId: null,
        onOpenPdf: vi.fn(),
        onRevealPdf: vi.fn(),
        onResumeTransfer: vi.fn(),
        onAutoReconcile: vi.fn(),
        onDeleteFailedTransfer: vi.fn(),
        onClearFailedTransfers: vi.fn(),
        onSendWhatsAppForTransfer: vi.fn(),
        onMarkCompletedWithoutWhatsApp: vi.fn(),
        onRecoverMissingPdf: vi.fn()
      })
    );
    expect(histHtml).toContain('Verifică starea');
    expect(histHtml).not.toContain('>Reconciliază<');

    const bannerHtml = renderToStaticMarkup(
      React.createElement(ReconcileBanner, {
        items: [
          {
            transferId: 'tr-u1',
            portalAccountId: 'a1',
            consumptionId: 'c1',
            invoiceId: 'i1',
            invoiceNumber: 'SYN-1',
            locationName: 'Biserica Test',
            providerName: 'Furnizor Test',
            amountBani: '1000',
            status: 'UNKNOWN_PENDING_RECONCILE',
            submittedAt: '2026-12-26T10:00:00.000Z',
            pushExpiresAt: '2026-12-26T10:05:00.000Z',
            secondsRemaining: 0,
            canManualResolve: true,
            bankOrderId: null,
            archivedPdfPath: null,
            lastErrorMessageRo: 'Verificare necesară'
          }
        ],
        busyTransferId: null,
        onAutoReconcile: vi.fn(),
        onResumePartial: vi.fn(),
        onManualResolve: vi.fn(),
        onPickProofFile: vi.fn(),
        isDemoMode: true
      })
    );
    expect(bannerHtml).toContain('Verifică starea');
    expect(bannerHtml).not.toContain('Verifică automat în George');

    const stepperHtml = renderToStaticMarkup(
      React.createElement(BatchStepper, {
        progress: {
          batchId: 'b1',
          phase: 'halted',
          activeIndex: 0,
          totalCount: 1,
          stopAfterCurrentRequested: false,
          headlineRo: 'Lot oprit',
          detailRo: 'Verificare modal eșuată',
          updatedAt: '2026-12-26T10:00:00.000Z',
          items: [
            {
              transferId: 'tr-u1',
              invoiceRecordId: 'a1:c1:i1',
              invoiceNumber: 'SYN-1',
              locationName: 'Biserica Test',
              providerName: 'Furnizor Test',
              amountBani: '1000',
              status: 'UNKNOWN_PENDING_RECONCILE',
              step: 'needs_attention',
              messageRo: 'Verificare modal eșuată',
              archivedPdfPath: null,
              errorCode: 'MODAL_VERIFICATION_FAILED'
            }
          ]
        },
        onStopAfterCurrent: vi.fn()
      })
    );
    // Step 1 ("Aprobare George ID pe telefon") must be DONE, Step 2 must be ERROR!
    expect(stepperHtml).toContain('Verificare confirmare bancară și dovadă PDF');
    expect(stepperHtml).toMatch(/class="step-row done"[\s\S]*?Aprobare George ID pe telefon/);
    expect(stepperHtml).toMatch(/class="step-row error"[\s\S]*?Verificare confirmare bancară și dovadă PDF/);
  });
});
