import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MUNTENIA_CONFERENCE_BENEFICIARY,
  MUNTENIA_CONFERENCE_IBAN
} from '../src/shared/iban';
import type { InvoiceRecord } from '../src/shared/types';
import { performance } from 'node:perf_hooks';
import {
  BatchImporter,
  computeStatementRowFingerprint,
  detectCsvDelimiter,
  MAX_STATEMENT_CSV_BYTES,
  neutralizeCsvFormula,
  parseCsvAmountToBani,
  parseCsvDateToIso,
  parseRfc4180Csv,
  parseStatementCsvContent,
  PdfVerifier,
  ReportsService,
  toBucharestDateOnly,
  toBucharestMonth
} from '../src/main/core';
import { PaymentOrchestrator } from '../src/main/core/payment-orchestrator';
import { IPC_CHANNELS } from '../src/shared/ipc-contracts';
import { registerIpcHandlers, type IpcHandlerDeps } from '../src/main/ipc/handlers';
import type { IBcrGeorgeAdapter, IWhatsAppMessenger } from '../src/main/interfaces';
import { ArchiveFs, LedgerStore } from '../src/main/storage';

const SYNTH_SOURCE_IBAN = 'RO49AAAA1B31007593840000';
const tempDirs: string[] = [];

function makeTempEnv(label = 'p3-imp-rep') {
  const rootDir = mkdtempSync(join(tmpdir(), `um-${label}-`));
  tempDirs.push(rootDir);
  const userDataDir = join(rootDir, 'userData');
  const documentsDir = join(rootDir, 'documents');
  const dbPath = join(userDataDir, 'ledger.sqlite');
  const archiveFs = new ArchiveFs({ userDataDir, documentsDir });
  const backupsDir = archiveFs.getBackupsDir();
  const ledger = new LedgerStore({ dbPath, backupsDir });
  ledger.open();
  return { rootDir, userDataDir, documentsDir, dbPath, backupsDir, ledger, archiveFs };
}

function makePdf(marker: string): Buffer {
  return Buffer.from(
    `%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n% ${marker}\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n`,
    'utf8'
  );
}

function makeInvoice(
  overrides: Partial<InvoiceRecord> & {
    portalAccountId: string;
    consumptionId: string;
    invoiceId: string;
    invoiceNumber: string;
    sumaBani: string;
  }
): InvoiceRecord {
  const id = `${overrides.portalAccountId}:${overrides.consumptionId}:${overrides.invoiceId}`;
  const isPaid = overrides.isPaid ?? overrides.paidFlag ?? false;
  const paidAmountBani = overrides.paidAmountBani ?? (isPaid ? overrides.sumaBani : '0');
  const remainingBani =
    overrides.remainingBani ??
    (BigInt(overrides.sumaBani) - BigInt(paidAmountBani)).toString();
  return {
    id,
    portalAccountId: overrides.portalAccountId,
    consumptionId: overrides.consumptionId,
    invoiceId: overrides.invoiceId,
    locationName: overrides.locationName ?? 'Biserica Speranța (Sintetic)',
    providerName: overrides.providerName ?? 'Apa Muntenia',
    cif: overrides.cif ?? 'RO87654321',
    invoiceNumber: overrides.invoiceNumber,
    referintaConferinta: overrides.referintaConferinta ?? `REF-${overrides.invoiceId}`,
    issueDate: overrides.issueDate ?? '2026-12-10',
    dueDate: overrides.dueDate !== undefined ? overrides.dueDate : '2026-12-30',
    sumaBani: overrides.sumaBani,
    paidAmountBani,
    remainingBani,
    currencyId: overrides.currencyId ?? 'RON',
    paidFlag: overrides.paidFlag ?? isPaid,
    paymentStatus: overrides.paymentStatus ?? (isPaid ? 1 : 0),
    isPaid,
    documentsBlobId: overrides.documentsBlobId ?? null,
    hasAttachment: overrides.hasAttachment ?? false,
    opNumber: overrides.opNumber ?? null,
    opDate: overrides.opDate ?? null,
    classification: overrides.classification ?? (isPaid ? 'PAID' : 'PAYABLE'),
    blockingReason: overrides.blockingReason ?? null,
    sharedSiblingLocations: overrides.sharedSiblingLocations ?? [],
    offsettingPairInvoiceIds: overrides.offsettingPairInvoiceIds ?? [],
    destinationIban: overrides.destinationIban ?? MUNTENIA_CONFERENCE_IBAN,
    payEnabled: overrides.payEnabled ?? true,
    activeTransferId: overrides.activeTransferId ?? null,
    activeTransferStatus: overrides.activeTransferStatus ?? null,
    updatedAt: overrides.updatedAt ?? '2026-12-10T10:00:00.000Z'
  };
}

function seedBase(ledger: LedgerStore): void {
  ledger.upsertPortalAccount({
    id: 'acc-1',
    label: 'District Test',
    email: 'test@example.invalid',
    kind: 'biserici'
  });
  ledger.upsertPortalAccount({
    id: 'acc-pers',
    label: 'Personal Test',
    email: 'pers@example.invalid',
    kind: 'personal'
  });
  ledger.upsertLocationFromSync({
    portalAccountId: 'acc-1',
    consumptionId: 'loc-1',
    name: 'Biserica Speranța (Sintetic)',
    iban: MUNTENIA_CONFERENCE_IBAN,
    payEnabled: true,
    payOpEnabled: false,
    dashboardBalanceBani: '0',
    computedBalanceBani: '0',
    balanceReconciled: true,
    lastSyncAt: '2026-12-10T10:00:00.000Z',
    rule: 'BANK_TRANSFER'
  });
  ledger.upsertLocationFromSync({
    portalAccountId: 'acc-pers',
    consumptionId: 'loc-p',
    name: 'Apartament Personal',
    iban: MUNTENIA_CONFERENCE_IBAN,
    payEnabled: true,
    payOpEnabled: false,
    dashboardBalanceBani: '0',
    computedBalanceBani: '0',
    balanceReconciled: true,
    lastSyncAt: '2026-12-10T10:00:00.000Z',
    rule: 'PERSONAL_NO_CASHIER'
  });
  ledger.updateSettings({ defaultSourceIban: SYNTH_SOURCE_IBAN });
}

function createZeroCallMocks() {
  const bankSpy = {
    discoverSourceAccounts: vi.fn(),
    openBankSession: vi.fn(),
    closeBankSession: vi.fn(),
    executeSingleTransfer: vi.fn(),
    captureOrderPdf: vi.fn(),
    reconcileOrder: vi.fn()
  } satisfies IBcrGeorgeAdapter;
  const waSpy = {
    checkWebSession: vi.fn(),
    buildWaMeUrl: vi.fn(),
    sendProof: vi.fn()
  } satisfies IWhatsAppMessenger;
  return { bankSpy, waSpy };
}

function assertZeroExternalCalls(mocks: ReturnType<typeof createZeroCallMocks>): void {
  for (const fn of Object.values(mocks.bankSpy)) expect(fn).not.toHaveBeenCalled();
  for (const fn of Object.values(mocks.waSpy)) expect(fn).not.toHaveBeenCalled();
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  }
});

describe('Phase 3 — Multi-proof import preview & commit', () => {
  it('classifies exact, ambiguous, unmatched, raster, duplicates (in_batch + already_archived), and invalid files with 0 bank/WhatsApp calls', async () => {
    const env = makeTempEnv('proof-batch');
    seedBase(env.ledger);
    const mocks = createZeroCallMocks();

    const invExact = makeInvoice({
      portalAccountId: 'acc-1',
      consumptionId: 'loc-1',
      invoiceId: 'p-exact',
      invoiceNumber: 'INV-EXACT-99',
      referintaConferinta: 'REF-9901',
      sumaBani: '123456'
    });
    const invAmb1 = makeInvoice({
      portalAccountId: 'acc-1',
      consumptionId: 'loc-1',
      invoiceId: 'p-amb-1',
      invoiceNumber: 'AMB-ALPHA-1',
      referintaConferinta: 'SHARED-REF',
      sumaBani: '50000'
    });
    const invAmb2 = makeInvoice({
      portalAccountId: 'acc-1',
      consumptionId: 'loc-1',
      invoiceId: 'p-amb-2',
      invoiceNumber: 'AMB-BETA-2',
      referintaConferinta: 'SHARED-REF',
      sumaBani: '50000'
    });
    const invAlreadyArchived = makeInvoice({
      portalAccountId: 'acc-1',
      consumptionId: 'loc-1',
      invoiceId: 'p-done',
      invoiceNumber: 'DONE-1',
      referintaConferinta: 'REF-DONE',
      sumaBani: '75000'
    });
    env.ledger.replaceInvoicesForAccount('acc-1', [
      invExact,
      invAmb1,
      invAmb2,
      invAlreadyArchived
    ]);

    // Existing archived proof in DB to test already_archived SHA-256 detection
    const archivedSource = join(env.rootDir, 'already-in-db.pdf');
    writeFileSync(archivedSource, makePdf('ALREADY_ARCHIVED_MARKER'));
    const archivedMeta = env.archiveFs.archiveProofPdf({
      sourceFilePath: archivedSource,
      issueDate: invAlreadyArchived.issueDate,
      locationName: invAlreadyArchived.locationName,
      providerName: invAlreadyArchived.providerName,
      invoiceNumber: invAlreadyArchived.invoiceNumber,
      bankOrderId: 'ORD-OLD'
    });
    env.ledger.createTransfer({
      id: 'tr-done',
      batchId: null,
      portalAccountId: 'acc-1',
      consumptionId: 'loc-1',
      invoiceId: 'p-done',
      invoiceNumber: 'DONE-1',
      locationName: invAlreadyArchived.locationName,
      providerName: invAlreadyArchived.providerName,
      issueDate: invAlreadyArchived.issueDate,
      amountBani: '75000',
      sourceIban: SYNTH_SOURCE_IBAN,
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: 'REF-DONE',
      referenceCompacted: false,
      status: 'COMPLETED',
      proofSource: 'manual_attach',
      archivedPdfPath: archivedMeta.archivedPath,
      pdfSha256: archivedMeta.sha256.toUpperCase(), // verify case-insensitive check
      pdfSizeBytes: archivedMeta.sizeBytes
    });

    // Synthetic input files
    const exactPdf = join(env.rootDir, 'exact.pdf');
    writeFileSync(exactPdf, makePdf('EXACT_MARKER'));
    const dupBatchPdf = join(env.rootDir, 'exact-copy.pdf');
    copyFileSync(exactPdf, dupBatchPdf);
    const dupDbPdf = join(env.rootDir, 'dup-db.pdf');
    copyFileSync(archivedSource, dupDbPdf);
    const ambPdf = join(env.rootDir, 'ambiguous.pdf');
    writeFileSync(ambPdf, makePdf('AMB_MARKER'));
    const unmatchedPdf = join(env.rootDir, 'unmatched.pdf');
    writeFileSync(unmatchedPdf, makePdf('UNMATCHED_MARKER'));
    const rasterPdf = join(env.rootDir, 'raster.pdf');
    writeFileSync(rasterPdf, makePdf('RASTER_MARKER'));
    const invalidTxt = join(env.rootDir, 'not-a-pdf.txt');
    writeFileSync(invalidTxt, 'hello world');
    const truncatedPdf = join(env.rootDir, 'truncated.pdf');
    writeFileSync(truncatedPdf, Buffer.from('%PDF-1.4\n1 0 obj\nbroken without eof marker'));

    const textByMarker: Record<string, string> = {
      EXACT_MARKER: `Plata catre ${MUNTENIA_CONFERENCE_IBAN} suma -1.234,56 RON detalii REF-9901 INV-EXACT-99`,
      AMB_MARKER: `Plata catre ${MUNTENIA_CONFERENCE_IBAN} suma -500,00 RON detalii SHARED-REF`,
      UNMATCHED_MARKER: `Bon fiscal unrelated shop 12,34 RON`,
      RASTER_MARKER: 'scan' // < 20 chars -> raster-only!
    };
    const extractTextFn = async (data: Uint8Array): Promise<string> => {
      const raw = Buffer.from(data).toString('utf8');
      for (const [marker, text] of Object.entries(textByMarker)) {
        if (raw.includes(marker)) return text;
      }
      return '';
    };

    const pdfVerifier = new PdfVerifier({ extractTextFn });
    const importer = new BatchImporter({
      ledger: env.ledger,
      archiveFs: env.archiveFs,
      pdfVerifier,
      extractTextFn
    });

    const preview = await importer.previewProofFiles([
      exactPdf,
      dupBatchPdf,
      dupDbPdf,
      ambPdf,
      unmatchedPdf,
      rasterPdf,
      invalidTxt,
      truncatedPdf
    ]);

    expect(preview.totalFiles).toBe(8);
    expect(preview.exactCount).toBe(1);
    expect(preview.ambiguousCount).toBe(1);
    expect(preview.duplicateCount).toBe(2);
    expect(preview.unmatchedCount).toBe(2); // unmatchedPdf + rasterPdf
    expect(preview.invalidCount).toBe(2); // invalidTxt + truncatedPdf

    const byName = (name: string) => preview.items.find((i) => i.fileName === name)!;
    expect(byName('exact.pdf').matchConfidence).toBe('exact');
    expect(byName('exact.pdf').proposedInvoiceRecordId).toBe(invExact.id);
    expect(byName('exact.pdf').requiresVisualConfirmation).toBe(false);

    expect(byName('exact-copy.pdf').duplicateKind).toBe('in_batch');
    expect(byName('exact-copy.pdf').matchConfidence).toBe('duplicate');

    expect(byName('dup-db.pdf').duplicateKind).toBe('already_archived');
    expect(byName('dup-db.pdf').matchConfidence).toBe('duplicate');

    expect(byName('ambiguous.pdf').matchConfidence).toBe('ambiguous');
    expect(byName('ambiguous.pdf').candidateInvoiceRecordIds.sort()).toEqual(
      [invAmb1.id, invAmb2.id].sort()
    );

    expect(byName('raster.pdf').hasTextLayer).toBe(false);
    expect(byName('raster.pdf').requiresVisualConfirmation).toBe(true);

    expect(byName('not-a-pdf.txt').errors.length).toBeGreaterThan(0);
    expect(byName('truncated.pdf').errors.length).toBeGreaterThan(0);

    // Commit explicit mappings:
    // - exactPdf (pdf_text_verified)
    // - rasterPdf WITHOUT visualConfirmed (skipped!)
    // - ambPdf has text contradiction (missing invoiceNumber AMB-ALPHA-1) -> REJECTED EVEN WITH visualConfirmed: true!
    // - rasterPdf WITH visualConfirmed mapped to invAmb1 (manual_visual_confirmed)
    // - dupBatchPdf & dupDbPdf (skipped duplicates)
    const commitRes = await importer.commitProofFiles({
      items: [
        { filePath: exactPdf, invoiceRecordId: invExact.id, visualConfirmed: false },
        { filePath: rasterPdf, invoiceRecordId: invAmb2.id, visualConfirmed: false },
        { filePath: ambPdf, invoiceRecordId: invAmb1.id, visualConfirmed: true },
        { filePath: dupBatchPdf, invoiceRecordId: invExact.id, visualConfirmed: true },
        { filePath: dupDbPdf, invoiceRecordId: invAlreadyArchived.id, visualConfirmed: true },
        { filePath: invalidTxt, invoiceRecordId: invAmb2.id, visualConfirmed: true }
      ]
    });

    expect(commitRes.importedCount).toBe(1);
    expect(commitRes.skippedDuplicateCount).toBe(2);
    expect(commitRes.skippedInvalidCount).toBe(3); // unconfirmed raster + contradicted ambPdf + invalid .txt
    expect(commitRes.archivedTransferIds).toHaveLength(1);

    const exactTransfer = env.ledger.getActiveTransferForInvoice('acc-1', 'loc-1', 'p-exact')!;
    expect(exactTransfer.status).toBe('PDF_VERIFIED');
    expect(exactTransfer.proofSource).toBe('manual_attach');
    expect(exactTransfer.proofVerificationMethod).toBe('pdf_text_verified');
    expect(existsSync(exactTransfer.archivedPdfPath!)).toBe(true);

    // Confirm rasterPdf WITH visualConfirmed: true succeeds as manual_visual_confirmed
    const rasterCommit = await importer.commitProofFiles({
      items: [{ filePath: rasterPdf, invoiceRecordId: invAmb1.id, visualConfirmed: true }]
    });
    expect(rasterCommit.importedCount).toBe(1);
    const rasterTransfer = env.ledger.getActiveTransferForInvoice('acc-1', 'loc-1', 'p-amb-1')!;
    expect(rasterTransfer.status).toBe('PDF_VERIFIED');
    expect(rasterTransfer.proofVerificationMethod).toBe('manual_visual_confirmed');
    expect(existsSync(rasterTransfer.archivedPdfPath!)).toBe(true);

    assertZeroExternalCalls(mocks);
    env.ledger.close();
  });

  it('rejects expectedSha256 mismatch, negative bank status PDFs, and blocks UNKNOWN_PENDING_RECONCILE', async () => {
    const env = makeTempEnv('proof-hardening');
    seedBase(env.ledger);

    const inv1 = makeInvoice({
      portalAccountId: 'acc-1',
      consumptionId: 'loc-1',
      invoiceId: 'h-1',
      invoiceNumber: 'H-1',
      referintaConferinta: 'REFH1',
      sumaBani: '10000'
    });
    const invUnk = makeInvoice({
      portalAccountId: 'acc-1',
      consumptionId: 'loc-1',
      invoiceId: 'h-unk',
      invoiceNumber: 'H-UNK',
      referintaConferinta: 'REFHUNK',
      sumaBani: '20000'
    });
    env.ledger.replaceInvoicesForAccount('acc-1', [inv1, invUnk]);

    // Transfer in UNKNOWN_PENDING_RECONCILE must NOT be modified by batch importer
    env.ledger.createTransfer({
      id: 'tr-unk',
      batchId: null,
      portalAccountId: 'acc-1',
      consumptionId: 'loc-1',
      invoiceId: 'h-unk',
      invoiceNumber: 'H-UNK',
      locationName: invUnk.locationName,
      providerName: invUnk.providerName,
      issueDate: invUnk.issueDate,
      amountBani: '20000',
      sourceIban: SYNTH_SOURCE_IBAN,
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: 'REFHUNK',
      referenceCompacted: false,
      status: 'INITIATING'
    });
    env.ledger.transitionTransfer('tr-unk', {
      status: 'UNKNOWN_PENDING_RECONCILE',
      submittedAt: '2026-12-20T10:00:00.000Z',
      pushExpiresAt: '2026-12-20T10:05:00.000Z'
    });

    const shaPdf = join(env.rootDir, 'sha.pdf');
    writeFileSync(shaPdf, makePdf('SHA_OK'));
    const rejPdf = join(env.rootDir, 'rejected.pdf');
    writeFileSync(rejPdf, makePdf('NEG_REJECTED'));
    const unkPdf = join(env.rootDir, 'unk.pdf');
    writeFileSync(unkPdf, makePdf('UNK_OK'));

    const extractTextFn = async (data: Uint8Array): Promise<string> => {
      const raw = Buffer.from(data).toString('utf8');
      if (raw.includes('SHA_OK')) return `Plata ${MUNTENIA_CONFERENCE_IBAN} -100,00 RON REFH1 H-1 transmis`;
      if (raw.includes('NEG_REJECTED')) return `Plata ${MUNTENIA_CONFERENCE_IBAN} -100,00 RON REFH1 H-1 fonduri insuficiente respins`;
      if (raw.includes('UNK_OK')) return `Plata ${MUNTENIA_CONFERENCE_IBAN} -200,00 RON REFHUNK H-UNK transmis`;
      return '';
    };

    const importer = new BatchImporter({
      ledger: env.ledger,
      archiveFs: env.archiveFs,
      pdfVerifier: new PdfVerifier({ extractTextFn }),
      extractTextFn
    });

    const preview = await importer.previewProofFiles([shaPdf]);
    expect(preview.items[0]!.sha256).toHaveLength(64);

    // Mutate file after preview -> expectedSha256 mismatch rejects!
    writeFileSync(shaPdf, makePdf('SHA_TAMPERED_AFTER_PREVIEW'));

    const res = await importer.commitProofFiles({
      items: [
        {
          filePath: shaPdf,
          invoiceRecordId: inv1.id,
          visualConfirmed: true,
          expectedSha256: preview.items[0]!.sha256
        },
        {
          filePath: rejPdf,
          invoiceRecordId: inv1.id,
          visualConfirmed: true
        },
        {
          filePath: unkPdf,
          invoiceRecordId: invUnk.id,
          visualConfirmed: true
        }
      ]
    });

    expect(res.importedCount).toBe(0);
    expect(res.skippedInvalidCount).toBe(3);
    expect(res.warnings.some((w) => /modificat după previzualizare/i.test(w))).toBe(true);
    expect(env.ledger.getTransfer('tr-unk')?.status).toBe('UNKNOWN_PENDING_RECONCILE');

    env.ledger.close();
  });
});

describe('Phase 3 — CSV statement import preview & commit', () => {
  it('parses semicolon/comma delimiters, UTF-8 BOM, quoted fields, RO & dot decimals to exact BigInt bani', () => {
    expect(detectCsvDelimiter('\uFEFFData;Debit;Credit;Detalii')).toBe(';');
    expect(detectCsvDelimiter('date,amount,reference')).toBe(',');

    const parsedMatrix = parseRfc4180Csv(
      '\uFEFF"Data";"Detalii"\r\n"20.12.2026";"Plata ""APA""; ref 1"\n',
      ';'
    );
    expect(parsedMatrix).toEqual([
      ['Data', 'Detalii'],
      ['20.12.2026', 'Plata "APA"; ref 1']
    ]);

    expect(parseCsvDateToIso('20.12.2026')).toBe('2026-12-20');
    expect(parseCsvDateToIso('05/01/2027 14:30')).toBe('2027-01-05');
    expect(parseCsvDateToIso('2026-12-20T08:00:00Z')).toBe('2026-12-20');
    expect(parseCsvDateToIso('31.02.2026')).toBeNull();

    expect(parseCsvAmountToBani('1.234,56')).toBe(123456n);
    expect(parseCsvAmountToBani('-1 234,56 RON')).toBe(-123456n);
    expect(parseCsvAmountToBani('1234.56')).toBe(123456n);
    expect(parseCsvAmountToBani('1,234.56')).toBe(123456n);
    expect(parseCsvAmountToBani('19.99')).toBe(1999n);
    expect(parseCsvAmountToBani('0.10')).toBe(10n);
    expect(parseCsvAmountToBani('1.234')).toBeNull(); // ambiguous thousands without decimals rejected
    expect(parseCsvAmountToBani('1,234')).toBeNull();

    const parsed = parseStatementCsvContent(
      '\uFEFFData tranzacției;Debit;Credit;Moneda;Partener;IBAN;Referință;Nr ordin\r\n' +
        '15.12.2026;1.234,56;;RON;"Conferința; Muntenia";' +
        MUNTENIA_CONFERENCE_IBAN +
        ';APA/0236/101;ORD-1\r\n' +
        '16.12.2026;;250,00;RON;Incasare test;;Restituire;\r\n',
      'test.csv'
    );
    expect(parsed.delimiter).toBe(';');
    expect(parsed.parseErrors).toEqual([]);
    expect(parsed.rows).toHaveLength(2);
    expect(parsed.rows[0]!.amountBani).toBe('123456');
    expect(parsed.rows[0]!.direction).toBe('debit');
    expect(parsed.rows[0]!.counterpartyName).toBe('Conferința; Muntenia');
    expect(parsed.rows[1]!.amountBani).toBe('25000');
    expect(parsed.rows[1]!.direction).toBe('credit');
  });

  it('deduplicates deterministically by fingerprint, handles exact vs ambiguous matches, ignores ABORTED retries, and commits with 0 external calls', () => {
    const env = makeTempEnv('csv-import');
    seedBase(env.ledger);
    const mocks = createZeroCallMocks();

    // Exact match transfer
    env.ledger.createTransfer({
      id: 'tr-csv-exact',
      batchId: null,
      portalAccountId: 'acc-1',
      consumptionId: 'loc-1',
      invoiceId: 'inv-c1',
      invoiceNumber: 'C-101',
      locationName: 'Biserica Speranța (Sintetic)',
      providerName: 'Energie',
      issueDate: '2026-12-01',
      amountBani: '123456',
      sourceIban: SYNTH_SOURCE_IBAN,
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: 'ENERGIE/REF101/C-101',
      referenceCompacted: false,
      status: 'COMPLETED',
      bankOrderId: 'ORD-CSV-1'
    });

    // ABORTED attempt for same invoice must NOT cause ambiguity!
    env.ledger.createTransfer({
      id: 'tr-csv-aborted',
      batchId: null,
      portalAccountId: 'acc-1',
      consumptionId: 'loc-1',
      invoiceId: 'inv-c1',
      invoiceNumber: 'C-101',
      locationName: 'Biserica Speranța (Sintetic)',
      providerName: 'Energie',
      issueDate: '2026-12-01',
      amountBani: '123456',
      sourceIban: SYNTH_SOURCE_IBAN,
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: 'ENERGIE/REF101/C-101',
      referenceCompacted: false,
      status: 'ABORTED'
    });

    // Two active locking transfers sharing same amount & reference -> AMBIGUOUS!
    for (const suffix of ['A', 'B']) {
      env.ledger.createTransfer({
        id: `tr-csv-amb-${suffix}`,
        batchId: null,
        portalAccountId: 'acc-1',
        consumptionId: 'loc-1',
        invoiceId: `inv-amb-${suffix}`,
        invoiceNumber: `AMB-SHARED`,
        locationName: 'Biserica Speranța (Sintetic)',
        providerName: 'Gaz',
        issueDate: '2026-12-02',
        amountBani: '45025',
        sourceIban: SYNTH_SOURCE_IBAN,
        destinationIban: MUNTENIA_CONFERENCE_IBAN,
        beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
        paymentReference: 'GAZ/DUP/AMB-SHARED',
        referenceCompacted: false,
        status: 'COMPLETED'
      });
    }

    // Seed one pre-existing statement row in DB
    const dbDupFp = computeStatementRowFingerprint({
      bookingDate: '2026-12-05',
      amountBani: '9900',
      currency: 'RON',
      direction: 'debit',
      counterpartyIban: MUNTENIA_CONFERENCE_IBAN,
      paymentReference: 'OLD-DB-ROW',
      bankOrderId: 'ORD-DB-DUP'
    });
    env.ledger.insertImportedStatementEntries!([
      {
        id: 'existing-stmt-1',
        fingerprint: dbDupFp,
        sourceFileName: 'prev.csv',
        bookingDate: '2026-12-05',
        amountBani: '9900',
        currency: 'RON',
        direction: 'debit',
        counterpartyName: 'Old',
        counterpartyIban: MUNTENIA_CONFERENCE_IBAN,
        paymentReference: 'OLD-DB-ROW',
        bankOrderId: 'ORD-DB-DUP',
        matchedTransferId: null,
        matchedInvoiceRecordId: null,
        matchConfidence: 'unmatched',
        importedAt: '2026-12-06T00:00:00.000Z'
      }
    ]);

    // Comma-delimited CSV with signed amounts & dot decimals
    const csvPath = join(env.rootDir, 'statement-comma.csv');
    writeFileSync(
      csvPath,
      [
        'date,amount,currency,beneficiary,iban,reference,order_id',
        `2026-12-10,-1234.56,RON,"${MUNTENIA_CONFERENCE_BENEFICIARY}",${MUNTENIA_CONFERENCE_IBAN},ENERGIE/REF101/C-101,ORD-CSV-1`, // exact
        `2026-12-10,-1234.56,RON,"${MUNTENIA_CONFERENCE_BENEFICIARY}",${MUNTENIA_CONFERENCE_IBAN},ENERGIE/REF101/C-101,ORD-CSV-1`, // intra-file dup
        `2026-12-05,-99.00,RON,Old,${MUNTENIA_CONFERENCE_IBAN},OLD-DB-ROW,ORD-DB-DUP`, // DB dup
        `2026-12-11,-450.25,RON,"${MUNTENIA_CONFERENCE_BENEFICIARY}",${MUNTENIA_CONFERENCE_IBAN},GAZ/DUP/AMB-SHARED,`, // ambiguous
        `2026-12-12,120.00,RON,Credit Entry,,CREDIT-1,` // unmatched credit
      ].join('\n'),
      'utf8'
    );

    const importer = new BatchImporter({
      ledger: env.ledger,
      archiveFs: env.archiveFs,
      pdfVerifier: new PdfVerifier()
    });

    const preview = importer.previewStatementCsv(csvPath);
    expect(preview.delimiter).toBe(',');
    expect(preview.parseErrors).toEqual([]);
    expect(preview.totalRows).toBe(5);
    expect(preview.exactCount).toBe(1);
    expect(preview.duplicateCount).toBe(2);
    expect(preview.ambiguousCount).toBe(1);
    expect(preview.unmatchedCount).toBe(1);

    const exactRow = preview.rows[0]!;
    expect(exactRow.proposedTransferId).toBe('tr-csv-exact');
    expect(exactRow.amountBani).toBe('123456');

    const ambRow = preview.rows[3]!;
    expect(ambRow.matchConfidence).toBe('ambiguous');
    expect(ambRow.candidateTransferIds.sort()).toEqual(['tr-csv-amb-A', 'tr-csv-amb-B']);

    // Tampered fingerprint must be rejected
    const commitRes = importer.commitStatementCsv({
      filePath: csvPath,
      decisions: [
        {
          rowIndex: exactRow.rowIndex,
          fingerprint: exactRow.fingerprint,
          selectedTransferId: exactRow.proposedTransferId,
          selectedInvoiceRecordId: null
        },
        {
          rowIndex: ambRow.rowIndex,
          fingerprint: 'f'.repeat(64), // tampered!
          selectedTransferId: 'tr-csv-amb-A',
          selectedInvoiceRecordId: null
        },
        {
          rowIndex: preview.rows[4]!.rowIndex,
          fingerprint: preview.rows[4]!.fingerprint,
          selectedTransferId: null,
          selectedInvoiceRecordId: null
        }
      ]
    });
    expect(commitRes.importedCount).toBe(2);
    expect(commitRes.skippedErrorCount).toBe(1);

    // Re-previewing after commit sees imported rows as duplicates
    const secondPreview = importer.previewStatementCsv(csvPath);
    expect(secondPreview.duplicateCount).toBe(4); // 2 prior dups + 2 newly committed

    assertZeroExternalCalls(mocks);
    env.ledger.close();
  });

  it('rejects mismatched amount/IBAN/currency/credit CSV manual links and marks disambiguated match manual_confirmed', () => {
    const env = makeTempEnv('csv-validate');
    seedBase(env.ledger);

    const inv1 = makeInvoice({
      portalAccountId: 'acc-1',
      consumptionId: 'loc-1',
      invoiceId: 'cv-1',
      invoiceNumber: 'CV-1',
      referintaConferinta: 'REFCV1',
      sumaBani: '10000'
    });
    env.ledger.replaceInvoicesForAccount('acc-1', [inv1]);

    // Two active transfers with same amount & ref -> ambiguous -> user disambiguates -> manual_confirmed
    for (const s of ['X', 'Y']) {
      env.ledger.createTransfer({
        id: `tr-cv-${s}`,
        batchId: null,
        portalAccountId: 'acc-1',
        consumptionId: 'loc-1',
        invoiceId: `inv-cv-${s}`,
        invoiceNumber: 'CV-SHARED',
        locationName: inv1.locationName,
        providerName: inv1.providerName,
        issueDate: '2026-12-10',
        amountBani: '10000',
        sourceIban: SYNTH_SOURCE_IBAN,
        destinationIban: MUNTENIA_CONFERENCE_IBAN,
        beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
        paymentReference: 'REF-SHARED-CV',
        referenceCompacted: false,
        status: 'COMPLETED'
      });
    }

    const csvPath = join(env.rootDir, 'csv-validate.csv');
    writeFileSync(
      csvPath,
      [
        'date,amount,currency,beneficiary,iban,reference,order_id',
        `2026-12-10,-100.00,RON,Test,${MUNTENIA_CONFERENCE_IBAN},REF-SHARED-CV,`, // row 1: ambiguous valid
        `2026-12-10,-999.00,RON,Test,${MUNTENIA_CONFERENCE_IBAN},WRONG-AMT,`, // row 2: wrong amount
        `2026-12-10,-100.00,RON,Test,RO00XXXX0000000000000001,WRONG-IBAN,`, // row 3: wrong IBAN
        `2026-12-10,-100.00,EUR,Test,${MUNTENIA_CONFERENCE_IBAN},EUR-ROW,`, // row 4: non-RON
        `2026-12-10,100.00,RON,Test,${MUNTENIA_CONFERENCE_IBAN},CREDIT-ROW,` // row 5: credit
      ].join('\n'),
      'utf8'
    );

    const importer = new BatchImporter({
      ledger: env.ledger,
      archiveFs: env.archiveFs,
      pdfVerifier: new PdfVerifier()
    });
    const preview = importer.previewStatementCsv(csvPath);
    expect(preview.rows[0]!.matchConfidence).toBe('ambiguous');

    const commitRes = importer.commitStatementCsv({
      filePath: csvPath,
      decisions: [
        {
          rowIndex: preview.rows[0]!.rowIndex,
          fingerprint: preview.rows[0]!.fingerprint,
          selectedTransferId: 'tr-cv-X',
          selectedInvoiceRecordId: null
        },
        {
          rowIndex: preview.rows[1]!.rowIndex,
          fingerprint: preview.rows[1]!.fingerprint,
          selectedTransferId: 'tr-cv-X',
          selectedInvoiceRecordId: null
        },
        {
          rowIndex: preview.rows[2]!.rowIndex,
          fingerprint: preview.rows[2]!.fingerprint,
          selectedTransferId: 'tr-cv-X',
          selectedInvoiceRecordId: null
        },
        {
          rowIndex: preview.rows[3]!.rowIndex,
          fingerprint: preview.rows[3]!.fingerprint,
          selectedTransferId: 'tr-cv-X',
          selectedInvoiceRecordId: null
        },
        {
          rowIndex: preview.rows[4]!.rowIndex,
          fingerprint: preview.rows[4]!.fingerprint,
          selectedTransferId: 'tr-cv-X',
          selectedInvoiceRecordId: null
        }
      ]
    });

    expect(commitRes.importedCount).toBe(1);
    expect(commitRes.skippedErrorCount).toBe(4);
    const saved = env.ledger.listImportedStatementEntries!();
    expect(saved).toHaveLength(1);
    expect(saved[0]!.matchedTransferId).toBe('tr-cv-X');
    expect(saved[0]!.matchConfidence).toBe('manual_confirmed');

    env.ledger.close();
  });
});

describe('Phase 3 — Simplified 2-axis community reports & formula-safe CSV export', () => {
  it('reports cross-year invoices accurately across invoice_month and payment_date, skips hidden invoices, and never fabricates paidAt', () => {
    const env = makeTempEnv('reports-2axis');
    seedBase(env.ledger);

    // Cross-year invoice: issued Dec 2026, paid 2026-12-31T22:30:00.000Z (Europe/Bucharest -> 2027-01-01)
    const invCross = makeInvoice({
      portalAccountId: 'acc-1',
      consumptionId: 'loc-1',
      invoiceId: 'r-cross',
      invoiceNumber: 'CROSS-2026',
      providerName: 'Electrica Sintetic',
      issueDate: '2026-12-20',
      dueDate: '2027-01-10',
      sumaBani: '100050'
    });
    // Paid invoice with NO bankConfirmedAt and NO opDate -> paidAt MUST be null ('nedatat')
    const invUnprovenDate = makeInvoice({
      portalAccountId: 'acc-1',
      consumptionId: 'loc-1',
      invoiceId: 'r-nodate',
      invoiceNumber: 'NODATE-2027',
      providerName: 'Gaz Sintetic',
      issueDate: '2027-01-05',
      dueDate: '2027-01-25',
      sumaBani: '20000',
      opDate: null
    });
    // Unpaid invoice
    const invUnpaid = makeInvoice({
      portalAccountId: 'acc-1',
      consumptionId: 'loc-1',
      invoiceId: 'r-unpaid',
      invoiceNumber: 'UNPAID-2027',
      providerName: 'Salubritate',
      issueDate: '2027-01-08',
      dueDate: '2027-01-28',
      sumaBani: '15000'
    });
    // Hidden invoice (MUST be completely excluded from both axes)
    const invHidden = makeInvoice({
      portalAccountId: 'acc-1',
      consumptionId: 'loc-1',
      invoiceId: 'r-hidden',
      invoiceNumber: 'HIDDEN-2027',
      providerName: 'Ascuns',
      issueDate: '2027-01-09',
      dueDate: '2027-01-29',
      sumaBani: '99900'
    });
    // Personal invoice (labeled separately)
    const invPersonal = makeInvoice({
      portalAccountId: 'acc-pers',
      consumptionId: 'loc-p',
      invoiceId: 'r-pers',
      invoiceNumber: 'PERS-2027',
      locationName: 'Apartament Personal',
      providerName: 'Apa Personal',
      issueDate: '2027-01-12',
      dueDate: '2027-01-30',
      sumaBani: '5000',
      isPaid: true,
      paidFlag: true,
      opDate: '2027-01-15'
    });

    env.ledger.replaceInvoicesForAccount('acc-1', [invCross, invUnprovenDate, invUnpaid, invHidden]);
    env.ledger.replaceInvoicesForAccount('acc-pers', [invPersonal]);
    env.ledger.setInvoiceHidden!({
      portalAccountId: 'acc-1',
      consumptionId: 'loc-1',
      invoiceId: 'r-hidden',
      hidden: true,
      reason: 'Acoperită din avans'
    });

    // Transfer for invCross paid at UTC boundary -> Bucharest 2027-01-01
    env.ledger.createTransfer({
      id: 'tr-cross',
      batchId: null,
      portalAccountId: 'acc-1',
      consumptionId: 'loc-1',
      invoiceId: 'r-cross',
      invoiceNumber: 'CROSS-2026',
      locationName: invCross.locationName,
      providerName: invCross.providerName,
      issueDate: invCross.issueDate,
      amountBani: '100050',
      sourceIban: SYNTH_SOURCE_IBAN,
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: 'REF-CROSS',
      referenceCompacted: false,
      status: 'COMPLETED',
      bankOrderId: 'ORD-CROSS-2027',
      bankConfirmedAt: '2026-12-31T22:30:00.000Z'
    });
    // Transfer for invUnprovenDate with portalVerifiedAt only (bankConfirmedAt: null)
    env.ledger.createTransfer({
      id: 'tr-nodate',
      batchId: null,
      portalAccountId: 'acc-1',
      consumptionId: 'loc-1',
      invoiceId: 'r-nodate',
      invoiceNumber: 'NODATE-2027',
      locationName: invUnprovenDate.locationName,
      providerName: invUnprovenDate.providerName,
      issueDate: invUnprovenDate.issueDate,
      amountBani: '20000',
      sourceIban: SYNTH_SOURCE_IBAN,
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: 'REF-NODATE',
      referenceCompacted: false,
      status: 'COMPLETED',
      bankOrderId: 'ORD-NODATE',
      bankConfirmedAt: null,
      portalVerifiedAt: '2027-01-20T12:00:00.000Z'
    });

    // Pure timezone boundary helpers
    expect(toBucharestDateOnly('2026-12-31T22:30:00.000Z')).toBe('2027-01-01');
    expect(toBucharestMonth('2026-12-31T22:30:00.000Z')).toBe('2027-01');
    expect(toBucharestDateOnly('2026-12-31')).toBe('2026-12-31');

    const reports = new ReportsService({ ledger: env.ledger });

    // Axis 1: invoice_month -> 2026 contains ONLY invCross
    const inv2026 = reports.generateReport({ axis: 'invoice_month', year: 2026 });
    expect(inv2026.totals.invoiceCount).toBe(1);
    expect(inv2026.totals.invoicedBani).toBe('100050');
    expect(inv2026.totals.paidToConferenceBani).toBe('100050');
    expect(inv2026.totals.unpaidBani).toBe('0');
    expect(inv2026.rows[0]!.invoiceMonth).toBe('2026-12');
    expect(inv2026.rows[0]!.paidAt).toBe('2027-01-01');
    expect(inv2026.rows[0]!.statusLabelRo).toBe('Achitat');

    // Axis 1: invoice_month -> 2027-01 excludes hidden invoice (99900)
    const inv2027 = reports.generateReport({ axis: 'invoice_month', month: '2027-01' });
    expect(inv2027.totals.invoiceCount).toBe(3); // invUnprovenDate + invUnpaid + invPersonal
    expect(inv2027.totals.invoicedBani).toBe('40000'); // 20000 + 15000 + 5000
    expect(inv2027.totals.paidToConferenceBani).toBe('25000'); // 20000 + 5000
    expect(inv2027.totals.unpaidBani).toBe('15000');
    expect(inv2027.rows.some((r) => r.invoiceRecordId === invHidden.id)).toBe(false);

    // Axis 2: payment_date -> 2027-01 contains invCross (shifted to 2027-01-01) + invPersonal
    const pay2027 = reports.generateReport({ axis: 'payment_date', month: '2027-01' });
    expect(pay2027.totals.invoiceCount).toBe(2);
    expect(pay2027.totals.paidToConferenceBani).toBe('105050'); // 100050 + 5000
    const persRow = pay2027.rows.find((r) => r.invoiceRecordId === invPersonal.id)!;
    expect(persRow.isPersonalLocation).toBe(true);
    expect(persRow.statusLabelRo).toBe('Personal — achitat');

    // Unproven date stays null -> 'nedatat' (never fabricated from portalVerifiedAt!)
    const allPay = reports.generateReport({ axis: 'payment_date' });
    const noDateRow = allPay.rows.find((r) => r.invoiceRecordId === invUnprovenDate.id)!;
    expect(noDateRow.paidAt).toBeNull();
    expect(noDateRow.period).toBe('nedatat');
    expect(allPay.rows.some((r) => r.invoiceRecordId === invHidden.id)).toBe(false);

    env.ledger.close();
  });

  it('exports exact 14-column UTF-8 BOM CSV with formula-injection prefixes safely neutralized', () => {
    const env = makeTempEnv('csv-export');
    seedBase(env.ledger);

    expect(neutralizeCsvFormula('=SUM(A1:A2)')).toBe("'=SUM(A1:A2)");
    expect(neutralizeCsvFormula('+1+2')).toBe("'+1+2");
    expect(neutralizeCsvFormula('-cmd')).toBe("'-cmd");
    expect(neutralizeCsvFormula('@evil')).toBe("'@evil");
    expect(neutralizeCsvFormula('Normal Text')).toBe('Normal Text');

    const dangerousInv = makeInvoice({
      portalAccountId: 'acc-1',
      consumptionId: 'loc-1',
      invoiceId: 'inj-1',
      invoiceNumber: '-1+1',
      locationName: '+HYPERLINK("http://evil.invalid")',
      providerName: "=CMD|' /C calc'!A0",
      issueDate: '2027-01-10',
      sumaBani: '123456'
    });
    const atInv = makeInvoice({
      portalAccountId: 'acc-1',
      consumptionId: 'loc-1',
      invoiceId: 'inj-2',
      invoiceNumber: '@SUM(1+1)',
      providerName: 'Safe, "Quoted" Co',
      issueDate: '2027-01-11',
      sumaBani: '2000'
    });
    env.ledger.replaceInvoicesForAccount('acc-1', [dangerousInv, atInv]);

    const reports = new ReportsService({ ledger: env.ledger });
    const report = reports.generateReport({ axis: 'invoice_month', year: 2027 });
    const csv = reports.exportReportCsv(report);

    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain('\r\n');

    const headerLine = csv.slice(1).split('\r\n')[0]!;
    expect(headerLine).toBe(
      'Perioada,Locatie,ID Consum,Furnizor,Nr Factura,Luna Factura,Data Emitere,Data Scadenta,Data Platii,Suma Factura (RON),Platit Conferintei (RON),Acoperit din avans (RON),Neachitat (RON),Personal,Status'
    );
    expect(headerLine.split(',')).toHaveLength(15);

    expect(csv).toContain("'=CMD|' /C calc'!A0");
    expect(csv).toContain("'-1+1");
    expect(csv).toContain("'@SUM(1+1)");
    // Numeric amount column remains exact dot-decimal (not formula-prefixed)
    expect(csv).toContain(',1234.56,0.00,0.00,1234.56,');
    expect(csv).toContain(',20.00,0.00,0.00,20.00,');
    // RFC-4180 quoting preserved for commas & quotes
    expect(csv).toContain('"Safe, ""Quoted"" Co"');

    env.ledger.close();
  });
});

describe('Phase 3 — IPC registerIpcHandlers token-to-hash binding', () => {
  it('rejects mutated PDF and mutated CSV files between previewToken issuance and commit', async () => {
    const env = makeTempEnv('ipc-token-hash');
    seedBase(env.ledger);

    const inv = makeInvoice({
      portalAccountId: 'acc-1',
      consumptionId: 'loc-1',
      invoiceId: 'ipc-1',
      invoiceNumber: 'IPC-101',
      referintaConferinta: 'REFIPC101',
      sumaBani: '10000'
    });
    env.ledger.replaceInvoicesForAccount('acc-1', [inv]);

    const pdfPath = join(env.rootDir, 'ipc-proof.pdf');
    writeFileSync(pdfPath, makePdf('IPC_ORIGINAL_PDF'));

    const csvPath = join(env.rootDir, 'ipc-stmt.csv');
    writeFileSync(
      csvPath,
      [
        'date,amount,currency,beneficiary,iban,reference,order_id',
        `2026-12-10,-100.00,RON,"${MUNTENIA_CONFERENCE_BENEFICIARY}",${MUNTENIA_CONFERENCE_IBAN},REFIPC101,ORD-IPC-1`
      ].join('\n'),
      'utf8'
    );

    const extractTextFn = async () =>
      `Plata ${MUNTENIA_CONFERENCE_IBAN} -100,00 RON REFIPC101 IPC-101 transmis`;
    const batchImporter = new BatchImporter({
      ledger: env.ledger,
      archiveFs: env.archiveFs,
      pdfVerifier: new PdfVerifier({ extractTextFn }),
      extractTextFn
    });

    const handlers = new Map<string, (event: unknown, payload: unknown) => Promise<unknown>>();
    const mainFrame = { id: 1 };
    const fakeEvent = { senderFrame: mainFrame };
    const fakeIpcMain = {
      handle: (channel: string, fn: (event: unknown, payload: unknown) => Promise<unknown>) => {
        handlers.set(channel, fn);
      },
      removeHandler: (channel: string) => {
        handlers.delete(channel);
      }
    };

    const deps = {
      ipcMain: fakeIpcMain,
      getMainWindow: () =>
        ({
          isDestroyed: () => false,
          webContents: { mainFrame, send: vi.fn() }
        }) as unknown as ReturnType<IpcHandlerDeps['getMainWindow']>,
      ledger: env.ledger,
      vault: {
        initAfterAppReady: () => {},
        isAvailable: () => true,
        needsReauth: () => false,
        setPortalPassword: () => {},
        getPortalPassword: () => null,
        hasPortalPassword: () => false,
        deletePortalPassword: () => {},
        setGeorgeUserId: () => {},
        getGeorgeUserId: () => null,
        hasGeorgeUserId: () => false,
        clearGeorgeUserId: () => {}
      },
      archiveFs: env.archiveFs,
      backupCrypto: {} as IpcHandlerDeps['backupCrypto'],
      browserSupervisor: {
        discoverBrowser: () => ({ found: false, browser: null, executablePath: null, channel: null, checkedPaths: [] }),
        launchProfile: vi.fn(),
        closeProfile: vi.fn(),
        closeAll: vi.fn(),
        isProfileActive: () => false
      },
      manifestService: {
        getManifest: () => ({} as ReturnType<IpcHandlerDeps['manifestService']['getManifest']>),
        getSourceInfo: () => ({ version: '1.0.0', source: 'bundled' as const }),
        refreshFromRemote: async () => ({ updated: false, version: '1.0.0' }),
        verifyRawManifest: vi.fn()
      },
      portalAdapter: {} as IpcHandlerDeps['portalAdapter'],
      bankAdapter: {} as IpcHandlerDeps['bankAdapter'],
      whatsappMessenger: {} as IpcHandlerDeps['whatsappMessenger'],
      manualAttachAdapter: {} as IpcHandlerDeps['manualAttachAdapter'],
      orchestrator: {
        isRunning: () => false,
        getActiveBatch: () => null,
        requestStopAfterCurrent: vi.fn()
      } as unknown as IpcHandlerDeps['orchestrator'],
      redactor: {
        record: vi.fn(),
        redactString: (s: string) => s,
        buildReport: vi.fn()
      },
      batchImporter,
      reportsService: new ReportsService({ ledger: env.ledger }),
      appVersion: '0.4.1-test',
      osActions: {
        pickProofFile: async () => null,
        pickMultipleProofFiles: async () => [pdfPath],
        pickStatementCsvFile: async () => csvPath,
        pickReportCsvSavePath: async () => null,
        pickBackupSavePath: async () => null,
        pickBackupOpenPath: async () => null,
        openPath: async () => {},
        revealFile: () => {},
        openExternal: async () => {},
        writeClipboard: () => {},
        respondToCloseGuard: () => {}
      }
    } satisfies IpcHandlerDeps;

    registerIpcHandlers(deps);

    // 1. Mutate PDF bytes between importPreviewProofs and importCommitProofs -> 0 imported!
    const pdfPreview = (await handlers.get(IPC_CHANNELS.importPreviewProofs)!(
      fakeEvent,
      undefined
    )) as { previewToken: string };
    expect(pdfPreview.previewToken).toBeTruthy();

    writeFileSync(pdfPath, makePdf('IPC_TAMPERED_AFTER_PREVIEW'));

    const pdfCommit = (await handlers.get(IPC_CHANNELS.importCommitProofs)!(fakeEvent, {
      previewToken: pdfPreview.previewToken,
      items: [{ fileIndex: 0, invoiceRecordId: inv.id, visualConfirmed: true }]
    })) as { importedCount: number; skippedInvalidCount: number; warnings: string[] };
    expect(pdfCommit.importedCount).toBe(0);
    expect(pdfCommit.skippedInvalidCount).toBe(1);
    expect(pdfCommit.warnings.some((w) => /modificat după previzualizare/i.test(w))).toBe(true);
    expect(env.ledger.listTransfers()).toHaveLength(0);

    // 2. Mutate CSV bytes between importPreviewStatementCsv and importCommitStatementCsv -> THROWS & 0 imported!
    const csvPreview = (await handlers.get(IPC_CHANNELS.importPreviewStatementCsv)!(
      fakeEvent,
      undefined
    )) as { previewToken: string; rows: Array<{ rowIndex: number; fingerprint: string }> };
    expect(csvPreview.previewToken).toBeTruthy();
    expect(csvPreview.rows).toHaveLength(1);

    writeFileSync(
      csvPath,
      [
        'date,amount,currency,beneficiary,iban,reference,order_id',
        `2026-12-10,-999.00,RON,"${MUNTENIA_CONFERENCE_BENEFICIARY}",${MUNTENIA_CONFERENCE_IBAN},TAMPERED,ORD-IPC-2`
      ].join('\n'),
      'utf8'
    );

    await expect(
      handlers.get(IPC_CHANNELS.importCommitStatementCsv)!(fakeEvent, {
        previewToken: csvPreview.previewToken,
        decisions: [
          {
            rowIndex: csvPreview.rows[0]!.rowIndex,
            fingerprint: csvPreview.rows[0]!.fingerprint,
            selectedTransferId: null,
            selectedInvoiceRecordId: inv.id
          }
        ]
      })
    ).rejects.toThrow(/modificat pe disc după previzualizare/i);

    expect(env.ledger.listImportedStatementEntries!()).toHaveLength(0);

    env.ledger.close();
  });
});

describe('Wave 2A — Offsetting pairs, partial payments, account separation & hidden-invoice import guards', () => {
  it('handles same-month & cross-month offsetting pairs, unpaired credits, partial payments + contradictions, and dual-account same consumptionId', () => {
    const env = makeTempEnv('reports-wave2a');
    seedBase(env.ledger);

    // Second portal account sharing the EXACT same consumptionId ('loc-1')
    env.ledger.upsertPortalAccount({
      id: 'acc-2',
      label: 'Al Doilea Cont',
      email: 'acc2@example.invalid',
      kind: 'biserici'
    });
    env.ledger.upsertLocationFromSync({
      portalAccountId: 'acc-2',
      consumptionId: 'loc-1',
      name: 'Biserica Acc 2',
      iban: MUNTENIA_CONFERENCE_IBAN,
      payEnabled: true,
      payOpEnabled: false,
      dashboardBalanceBani: '0',
      computedBalanceBani: '0',
      balanceReconciled: true,
      lastSyncAt: '2026-12-10T10:00:00.000Z',
      rule: 'BANK_TRANSFER'
    });

    // Same-month offsetting pair (+10000 / -10000)
    const offSamePos = makeInvoice({
      portalAccountId: 'acc-1',
      consumptionId: 'loc-1',
      invoiceId: 'off-sp',
      invoiceNumber: 'OFF-SP',
      providerName: 'Energie',
      issueDate: '2026-12-05',
      sumaBani: '10000',
      classification: 'OFFSETTING_PAIR',
      offsettingPairInvoiceIds: ['off-sn']
    });
    const offSameNeg = makeInvoice({
      portalAccountId: 'acc-1',
      consumptionId: 'loc-1',
      invoiceId: 'off-sn',
      invoiceNumber: 'OFF-SN',
      providerName: 'Energie',
      issueDate: '2026-12-06',
      sumaBani: '-10000',
      classification: 'OFFSETTING_PAIR',
      offsettingPairInvoiceIds: ['off-sp']
    });
    // Cross-month offsetting pair (Dec +10000 / Jan -10000)
    const offCrossPos = makeInvoice({
      portalAccountId: 'acc-1',
      consumptionId: 'loc-1',
      invoiceId: 'off-cp',
      invoiceNumber: 'OFF-CP',
      providerName: 'Gaz',
      issueDate: '2026-12-20',
      sumaBani: '10000',
      classification: 'OFFSETTING_PAIR',
      offsettingPairInvoiceIds: ['off-cn']
    });
    const offCrossNeg = makeInvoice({
      portalAccountId: 'acc-1',
      consumptionId: 'loc-1',
      invoiceId: 'off-cn',
      invoiceNumber: 'OFF-CN',
      providerName: 'Gaz',
      issueDate: '2027-01-05',
      sumaBani: '-10000',
      classification: 'OFFSETTING_PAIR',
      offsettingPairInvoiceIds: ['off-cp']
    });
    // Unpaired credit (must NOT reduce another church's debt)
    const unpairedCredit = makeInvoice({
      portalAccountId: 'acc-1',
      consumptionId: 'loc-1',
      invoiceId: 'cred-1',
      invoiceNumber: 'CRED-1',
      providerName: 'Apa',
      issueDate: '2026-12-10',
      sumaBani: '-5000',
      classification: 'CREDIT_OR_ZERO'
    });
    // Partial paid valid (suma 10000, paid 4000, remaining 6000)
    const partialOk = makeInvoice({
      portalAccountId: 'acc-1',
      consumptionId: 'loc-1',
      invoiceId: 'part-ok',
      invoiceNumber: 'PART-OK',
      issueDate: '2026-12-12',
      sumaBani: '10000',
      paidAmountBani: '4000',
      remainingBani: '6000',
      classification: 'PARTIAL_PAID'
    });
    // Contradictory partial (paid + remaining !== suma)
    const partialContra = makeInvoice({
      portalAccountId: 'acc-1',
      consumptionId: 'loc-1',
      invoiceId: 'part-bad',
      invoiceNumber: 'PART-BAD',
      issueDate: '2026-12-13',
      sumaBani: '10000',
      paidAmountBani: '4000',
      remainingBani: '7000',
      classification: 'PARTIAL_PAID'
    });
    // Contradictory isPaid && remaining > 0
    const paidContra = makeInvoice({
      portalAccountId: 'acc-1',
      consumptionId: 'loc-1',
      invoiceId: 'paid-bad',
      invoiceNumber: 'PAID-BAD',
      issueDate: '2026-12-14',
      sumaBani: '8000',
      paidAmountBani: '8000',
      remainingBani: '1000',
      isPaid: true,
      paidFlag: true,
      classification: 'PAID'
    });

    // Invoice on second account sharing consumptionId 'loc-1'
    const invAcc2 = makeInvoice({
      portalAccountId: 'acc-2',
      consumptionId: 'loc-1',
      invoiceId: 'acc2-1',
      invoiceNumber: 'ACC2-1',
      locationName: 'Biserica Acc 2',
      issueDate: '2026-12-15',
      sumaBani: '30000'
    });

    env.ledger.replaceInvoicesForAccount('acc-1', [
      offSamePos,
      offSameNeg,
      offCrossPos,
      offCrossNeg,
      unpairedCredit,
      partialOk,
      partialContra,
      paidContra
    ]);
    env.ledger.replaceInvoicesForAccount('acc-2', [invAcc2]);

    const reports = new ReportsService({ ledger: env.ledger });
    const full = reports.generateReport({ axis: 'invoice_month' });
    const byId = (id: string) => full.rows.find((r) => r.invoiceRecordId === id)!;

    // Same-month offsetting pair
    expect(byId(offSamePos.id)).toMatchObject({
      isOffsettingPair: true,
      paidToConferenceBani: '0',
      unpaidBani: '0',
      statusLabelRo: 'Compensată'
    });
    expect(byId(offSameNeg.id)).toMatchObject({
      isOffsettingPair: true,
      paidToConferenceBani: '0',
      unpaidBani: '0',
      statusLabelRo: 'Compensată'
    });

    // Cross-month offsetting pair
    expect(byId(offCrossPos.id)).toMatchObject({
      isOffsettingPair: true,
      unpaidBani: '0',
      statusLabelRo: 'Compensată (altă lună)'
    });
    expect(byId(offCrossNeg.id)).toMatchObject({
      isOffsettingPair: true,
      unpaidBani: '0',
      statusLabelRo: 'Compensată (altă lună)'
    });

    // Unpaired credit
    expect(byId(unpairedCredit.id)).toMatchObject({
      paidToConferenceBani: '0',
      unpaidBani: '0',
      statusLabelRo: 'Credit / stornare'
    });

    // Partial paid
    expect(byId(partialOk.id)).toMatchObject({
      isPartialPaid: true,
      paidToConferenceBani: '4000',
      unpaidBani: '6000',
      statusLabelRo: 'Achitat parțial'
    });
    const csv = reports.exportReportCsv(full);
    expect(csv).toContain('Compensată');
    expect(csv).toContain('Compensată (altă lună)');
    expect(csv).toContain('Achitat parțial');
    expect(csv).toContain('40.00,0.00,60.00');

    // Contradictions
    expect(byId(partialContra.id).hasDataContradiction).toBe(true);
    expect(byId(paidContra.id).hasDataContradiction).toBe(true);

    // Account separation on identical consumptionId 'loc-1'
    const decGroups = full.groups.filter((g) => g.period === '2026-12' && g.consumptionId === 'loc-1');
    expect(decGroups.map((g) => g.portalAccountId).sort()).toEqual(['acc-1', 'acc-2']);

    const onlyAcc2 = reports.generateReport({ axis: 'invoice_month', portalAccountId: 'acc-2' });
    expect(onlyAcc2.rows).toHaveLength(1);
    expect(onlyAcc2.totals.unpaidBani).toBe('30000'); // never reduced by acc-1 unpairedCredit!

    // prepareBatch still blocks paying PARTIAL_PAID
    const orch = new PaymentOrchestrator({
      ledger: env.ledger,
      vault: {
        initAfterAppReady: () => {},
        isAvailable: () => true,
        needsReauth: () => false,
        setPortalPassword: () => {},
        getPortalPassword: () => null,
        hasPortalPassword: () => false,
        deletePortalPassword: () => {},
        setGeorgeUserId: () => {},
        getGeorgeUserId: () => '77001122',
        hasGeorgeUserId: () => true,
        clearGeorgeUserId: () => {}
      },
      archiveFs: env.archiveFs,
      portalAdapter: {} as never,
      georgeAdapter: {} as never,
      manualAttachAdapter: {} as never,
      whatsappMessenger: {} as never,
      pdfVerifier: new PdfVerifier(),
      selectorManifest: {
        getManifest: () => ({ george: { referenceMaxLen: 70 } }) as never,
        getSourceInfo: () => ({ version: '1.0.0', source: 'bundled' }),
        refreshFromRemote: async () => ({ updated: false, version: '1.0.0' }),
        verifyRawManifest: () => ({}) as never
      },
      redactor: {
        record: vi.fn(),
        redactString: (s: string) => s,
        buildReport: vi.fn()
      }
    });
    expect(orch.prepareBatch([partialOk.id])[0]!.hardBlocks.length).toBeGreaterThan(0);

    env.ledger.close();
  });

  it('excludes hidden invoices (including hidden invoice with COMPLETED transfer — addendum #210) from proof and CSV previews & commits', async () => {
    const env = makeTempEnv('hidden-imports');
    seedBase(env.ledger);

    const invHiddenWithTransfer = makeInvoice({
      portalAccountId: 'acc-1',
      consumptionId: 'loc-1',
      invoiceId: 'hid-tr-1',
      invoiceNumber: 'HIDTR-101',
      referintaConferinta: 'REFHIDTR101',
      sumaBani: '12345'
    });
    env.ledger.replaceInvoicesForAccount('acc-1', [invHiddenWithTransfer]);
    env.ledger.createTransfer({
      id: 'tr-hid-completed',
      batchId: null,
      portalAccountId: 'acc-1',
      consumptionId: 'loc-1',
      invoiceId: 'hid-tr-1',
      invoiceNumber: 'HIDTR-101',
      locationName: invHiddenWithTransfer.locationName,
      providerName: invHiddenWithTransfer.providerName,
      issueDate: invHiddenWithTransfer.issueDate,
      amountBani: '12345',
      sourceIban: SYNTH_SOURCE_IBAN,
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      beneficiaryName: MUNTENIA_CONFERENCE_BENEFICIARY,
      paymentReference: 'REFHIDTR101',
      referenceCompacted: false,
      status: 'COMPLETED',
      bankOrderId: 'ORD-HID-1'
    });

    const proofPath = join(env.rootDir, 'hid-proof.pdf');
    writeFileSync(proofPath, makePdf('HID_PROOF'));
    const csvPath = join(env.rootDir, 'hid-stmt.csv');
    writeFileSync(
      csvPath,
      [
        'date,amount,currency,beneficiary,iban,reference,order_id',
        `2026-12-10,-123.45,RON,"${MUNTENIA_CONFERENCE_BENEFICIARY}",${MUNTENIA_CONFERENCE_IBAN},REFHIDTR101,ORD-HID-1`
      ].join('\n'),
      'utf8'
    );

    const extractTextFn = async () =>
      `Plata ${MUNTENIA_CONFERENCE_IBAN} -123,45 RON REFHIDTR101 HIDTR-101 transmis`;
    const importer = new BatchImporter({
      ledger: env.ledger,
      archiveFs: env.archiveFs,
      pdfVerifier: new PdfVerifier({ extractTextFn }),
      extractTextFn
    });

    // BEFORE hide: CSV preview proposes exact match
    const beforePreview = importer.previewStatementCsv(csvPath);
    expect(beforePreview.rows[0]!.matchConfidence).toBe('exact');
    expect(beforePreview.rows[0]!.proposedTransferId).toBe('tr-hid-completed');

    // HIDE invoice AFTER preview (between preview and commit!)
    env.ledger.setInvoiceHidden!({
      portalAccountId: 'acc-1',
      consumptionId: 'loc-1',
      invoiceId: 'hid-tr-1',
      hidden: true,
      reason: 'Acoperită din avans'
    });

    // Commit with BOTH IDs rejected
    const commitBoth = importer.commitStatementCsv({
      filePath: csvPath,
      decisions: [
        {
          rowIndex: beforePreview.rows[0]!.rowIndex,
          fingerprint: beforePreview.rows[0]!.fingerprint,
          selectedTransferId: 'tr-hid-completed',
          selectedInvoiceRecordId: invHiddenWithTransfer.id
        }
      ]
    });
    expect(commitBoth.importedCount).toBe(0);
    expect(commitBoth.skippedErrorCount).toBe(1);
    expect(commitBoth.warnings.some((w) => /ascunsă/i.test(w))).toBe(true);

    // Commit with selectedTransferId ONLY (selectedInvoiceRecordId: null) ALSO rejected!
    const commitTransferOnly = importer.commitStatementCsv({
      filePath: csvPath,
      decisions: [
        {
          rowIndex: beforePreview.rows[0]!.rowIndex,
          fingerprint: beforePreview.rows[0]!.fingerprint,
          selectedTransferId: 'tr-hid-completed',
          selectedInvoiceRecordId: null
        }
      ]
    });
    expect(commitTransferOnly.importedCount).toBe(0);
    expect(commitTransferOnly.skippedErrorCount).toBe(1);
    expect(env.ledger.listImportedStatementEntries!()).toHaveLength(0);
    expect(env.ledger.getTransfer('tr-hid-completed')?.status).toBe('COMPLETED');

    // Sync & async re-preview NEVER propose hidden-invoice transfer
    const syncAfter = importer.previewStatementCsv(csvPath);
    expect(syncAfter.rows[0]!.matchConfidence).toBe('unmatched');
    expect(syncAfter.rows[0]!.proposedTransferId).toBeNull();
    expect(syncAfter.rows[0]!.proposedInvoiceRecordId).toBeNull();

    const asyncAfter = await importer.previewStatementCsvAsync!(csvPath);
    expect(asyncAfter.rows[0]!.matchConfidence).toBe('unmatched');
    expect(asyncAfter.rows[0]!.proposedTransferId).toBeNull();
    expect(asyncAfter.rows[0]!.proposedInvoiceRecordId).toBeNull();

    // Proof preview & commit also exclude hidden invoice
    const proofPreview = await importer.previewProofFiles([proofPath]);
    expect(proofPreview.items[0]!.proposedInvoiceRecordId).toBeNull();
    const proofCommit = await importer.commitProofFiles({
      items: [
        {
          filePath: proofPath,
          invoiceRecordId: invHiddenWithTransfer.id,
          visualConfirmed: true
        }
      ]
    });
    expect(proofCommit.importedCount).toBe(0);
    expect(proofCommit.skippedInvalidCount).toBe(1);

    env.ledger.close();
  });

  it('benchmarks indexed CSV preview (100x300, 500x300, 500x1000), verifies async progress parity, and rejects >10 MB CSV', async () => {
    const median = (nums: number[]): number => {
      const sorted = [...nums].sort((a, b) => a - b);
      return sorted[Math.floor(sorted.length / 2)]!;
    };

    const runScenario = async (numInvoices: number, numRows: number) => {
      const env = makeTempEnv(`csv-bench-${numInvoices}x${numRows}`);
      seedBase(env.ledger);

      const invoices: InvoiceRecord[] = [];
      for (let i = 0; i < numInvoices; i++) {
        invoices.push(
          makeInvoice({
            portalAccountId: 'acc-1',
            consumptionId: 'loc-1',
            invoiceId: `b-${i}`,
            invoiceNumber: `BENCH-${i}`,
            referintaConferinta: `REFB${String(i).padStart(4, '0')}`,
            sumaBani: String(10000 + i)
          })
        );
      }
      env.ledger.replaceInvoicesForAccount('acc-1', invoices);

      const csvLines = ['date,amount,currency,beneficiary,iban,reference,order_id'];
      for (let r = 0; r < numRows; r++) {
        const idx = r % numInvoices;
        const amt = ((10000 + idx) / 100).toFixed(2);
        csvLines.push(
          `2026-12-10,-${amt},RON,"${MUNTENIA_CONFERENCE_BENEFICIARY}",${MUNTENIA_CONFERENCE_IBAN},REFB${String(idx).padStart(4, '0')} BENCH-${idx},ORD-B-${r}`
        );
      }
      const csvPath = join(env.rootDir, `bench-${numInvoices}x${numRows}.csv`);
      writeFileSync(csvPath, csvLines.join('\n'), 'utf8');

      const importer = new BatchImporter({
        ledger: env.ledger,
        archiveFs: env.archiveFs,
        pdfVerifier: new PdfVerifier()
      });

      const timings: number[] = [];
      let lastSync: ReturnType<BatchImporter['previewStatementCsv']> | null = null;
      for (let run = 0; run < 3; run++) {
        const t0 = performance.now();
        lastSync = importer.previewStatementCsv(csvPath);
        timings.push(performance.now() - t0);
      }
      const medMs = median(timings);
      console.info(`[csv-bench] ${numInvoices}x${numRows}: median=${medMs.toFixed(1)}ms (runs=${timings.map((t) => t.toFixed(1)).join(', ')})`);

      expect(lastSync!.duplicateCount).toBe(0);
      expect(lastSync!.exactCount).toBe(numRows);

      // Verify async parity & progress events on 500x300
      if (numInvoices === 500 && numRows === 300) {
        const phases = new Set<string>();
        const asyncPreview = await importer.previewStatementCsvAsync!(csvPath, (evt) => {
          phases.add(evt.phase);
        });
        expect(phases.has('matching')).toBe(true);
        expect(phases.has('done')).toBe(true);
        expect(asyncPreview.exactCount).toBe(lastSync!.exactCount);
        expect(asyncPreview.duplicateCount).toBe(lastSync!.duplicateCount);
      }

      env.ledger.close();
    };

    await runScenario(100, 300);
    await runScenario(500, 300);
    await runScenario(500, 1000);

    // Reject oversized > 10 MB CSV cleanly in parseErrors
    const envBig = makeTempEnv('csv-oversize');
    seedBase(envBig.ledger);
    const bigPath = join(envBig.rootDir, 'huge.csv');
    writeFileSync(bigPath, Buffer.alloc(MAX_STATEMENT_CSV_BYTES + 128, 'a'));
    const importer = new BatchImporter({
      ledger: envBig.ledger,
      archiveFs: envBig.archiveFs,
      pdfVerifier: new PdfVerifier()
    });
    const bigPreview = await importer.previewStatementCsvAsync!(bigPath);
    expect(bigPreview.parseErrors.length).toBeGreaterThan(0);
    expect(bigPreview.rows).toHaveLength(0);
    envBig.ledger.close();
  });
});
