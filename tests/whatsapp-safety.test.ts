import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Locator, Page } from 'playwright-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MUNTENIA_CONFERENCE_IBAN } from '../src/shared/iban';
import { SelectorManifestSchema } from '../src/shared/selector-schema';
import { WhatsAppMessenger } from '../src/main/adapters/messenger/whatsapp';
import { DiagnosticRedactor, PaymentOrchestrator, PdfVerifier } from '../src/main/core';
import { ArchiveFs, BackupCrypto, LedgerStore } from '../src/main/storage';
import type {
  IBrowserSessionSupervisor,
  ISelectorManifestService,
  ManagedBrowserSession
} from '../src/main/interfaces';

const manifestJson = readFileSync(resolve(process.cwd(), 'selectors/muntenia-v1.json'), 'utf8');
const testManifest = SelectorManifestSchema.parse(JSON.parse(manifestJson));

function createManifestService(): ISelectorManifestService {
  return {
    getManifest: () => testManifest,
    getSourceInfo: () => ({ version: testManifest.manifestVersion, source: 'bundled' }),
    refreshFromRemote: async () => ({ updated: false, version: testManifest.manifestVersion }),
    verifyRawManifest: () => testManifest
  };
}

interface FakeWaState {
  chatListReady?: boolean;
  qrVisible?: boolean;
  invalidModalText?: string | null;
  composeBoxVisible?: boolean;
  headerVisible?: boolean;
  headerText?: string;
  outgoingTexts?: string[];
  /** Number of outgoing bubbles reported after send click (defaults to outgoingTexts.length) */
  outgoingCountAfterSend?: number;
  hasPendingAfterSend?: boolean;
  hasAckAfterSend?: boolean;
  attachVisible?: boolean;
  fileInputs?: Array<{ accept: string | null }>;
  sendButtonVisible?: boolean;
  throwOnSendClick?: Error;
  throwOnInsertText?: Error;
  throwOnOutgoingNthDuringAck?: Error;
}

function createFakeWhatsAppEnv(state: FakeWaState) {
  const counters = {
    attachClicks: 0,
    setInputFilesCalls: 0,
    attachedPaths: [] as string[],
    sendClicks: 0,
    dedupReads: 0,
    insertTextCalls: 0,
    pressEnterCalls: 0,
    gotoUrls: [] as string[]
  };

  let currentUrl = 'about:blank';
  let sendHappened = false;

  const wa = testManifest.whatsapp;
  const outgoingJoined = wa.outgoingMessage.join(', ');
  const pendingJoined = wa.pendingIcon.join(', ');
  const ackJoined = wa.ackIcons.join(', ');

  const makeSimpleLocator = (opts: {
    visible: boolean;
    innerText?: string;
    onClick?: () => Promise<void>;
    onSetInputFiles?: (filePath: string) => Promise<void>;
    accept?: string | null;
  }): Locator => {
    const loc = {
      first: () => loc,
      nth: () => loc,
      count: async () => (opts.visible ? 1 : 0),
      isVisible: async () => opts.visible,
      innerText: async () => opts.innerText ?? '',
      getAttribute: async (name: string) => (name === 'accept' ? (opts.accept ?? null) : null),
      click: async () => {
        if (opts.onClick) await opts.onClick();
      },
      setInputFiles: async (filePath: string) => {
        if (opts.onSetInputFiles) await opts.onSetInputFiles(filePath);
      },
      locator: () => makeSimpleLocator({ visible: false })
    };
    return loc as unknown as Locator;
  };

  const makeOutgoingLocator = (): Locator => {
    const loc = {
      first: () => loc,
      count: async () => {
        if (sendHappened && state.outgoingCountAfterSend !== undefined) {
          return state.outgoingCountAfterSend;
        }
        return state.outgoingTexts?.length ?? 0;
      },
      nth: (index: number) => {
        if (sendHappened && state.throwOnOutgoingNthDuringAck) {
          throw state.throwOnOutgoingNthDuringAck;
        }
        const text = state.outgoingTexts?.[index] ?? '';
        return {
          innerText: async () => {
            counters.dedupReads += 1;
            return text;
          },
          locator: (sel: string) => {
            if (sel === pendingJoined) {
              return makeSimpleLocator({ visible: Boolean(sendHappened && state.hasPendingAfterSend) });
            }
            if (sel === ackJoined) {
              return makeSimpleLocator({ visible: Boolean(sendHappened && state.hasAckAfterSend) });
            }
            return makeSimpleLocator({ visible: false });
          }
        } as unknown as Locator;
      }
    };
    return loc as unknown as Locator;
  };

  const fileInputLocators = (state.fileInputs ?? [{ accept: '*' }]).map((fi) =>
    makeSimpleLocator({
      visible: true,
      accept: fi.accept,
      onSetInputFiles: async (filePath: string) => {
        counters.setInputFilesCalls += 1;
        counters.attachedPaths.push(filePath);
      }
    })
  );

  const makeFileInputListLocator = (items: Locator[]): Locator => {
    const list = {
      first: () => items[0] ?? makeSimpleLocator({ visible: false }),
      count: async () => items.length,
      nth: (i: number) => items[i] ?? makeSimpleLocator({ visible: false })
    };
    return list as unknown as Locator;
  };

  const page = {
    url: () => currentUrl,
    goto: async (url: string) => {
      currentUrl = url;
      counters.gotoUrls.push(url);
    },
    keyboard: {
      insertText: async () => {
        counters.insertTextCalls += 1;
        if (state.throwOnInsertText) throw state.throwOnInsertText;
      },
      press: async (key: string) => {
        if (key === 'Enter') counters.pressEnterCalls += 1;
      }
    },
    locator: (selector: string): Locator => {
      if (wa.chatListReady.includes(selector)) {
        return makeSimpleLocator({ visible: selector === wa.chatListReady[0] && (state.chatListReady ?? true) });
      }
      if (wa.qrCanvas.includes(selector)) {
        return makeSimpleLocator({ visible: selector === wa.qrCanvas[0] && Boolean(state.qrVisible) });
      }
      if (wa.invalidNumberModal.includes(selector)) {
        return makeSimpleLocator({
          visible: selector === wa.invalidNumberModal[0] && Boolean(state.invalidModalText),
          innerText: state.invalidModalText ?? ''
        });
      }
      if (wa.composeBox.includes(selector)) {
        return makeSimpleLocator({
          visible: selector === wa.composeBox[0] && (state.composeBoxVisible ?? true)
        });
      }
      if (wa.headerTitle.includes(selector)) {
        return makeSimpleLocator({
          visible: selector === wa.headerTitle[0] && (state.headerVisible ?? true),
          innerText: state.headerText ?? ''
        });
      }
      if (selector === outgoingJoined) {
        return makeOutgoingLocator();
      }
      if (wa.attachButton.includes(selector)) {
        return makeSimpleLocator({
          visible: selector === wa.attachButton[0] && (state.attachVisible ?? true),
          onClick: async () => {
            counters.attachClicks += 1;
          }
        });
      }
      if (wa.documentFileInput.includes(selector)) {
        if (selector === 'input[type="file"][accept="*"]') {
          const matching = (state.fileInputs ?? [{ accept: '*' }])
            .map((fi, idx) => ({ fi, loc: fileInputLocators[idx] }))
            .filter(({ fi }) => fi.accept === '*')
            .map(({ loc }) => loc);
          return makeFileInputListLocator(matching);
        }
        return makeFileInputListLocator(fileInputLocators);
      }
      if (selector === 'input[type="file"]') {
        return makeFileInputListLocator(fileInputLocators);
      }
      if (wa.sendButton.includes(selector)) {
        return makeSimpleLocator({
          visible: selector === wa.sendButton[0] && (state.sendButtonVisible ?? true),
          onClick: async () => {
            counters.sendClicks += 1;
            sendHappened = true;
            if (state.throwOnSendClick) throw state.throwOnSendClick;
          }
        });
      }
      return makeSimpleLocator({ visible: false });
    }
  } as unknown as Page;

  const session: ManagedBrowserSession = {
    profile: 'whatsapp-web',
    context: {} as ManagedBrowserSession['context'],
    page,
    browserKind: 'chrome',
    close: async () => {}
  };

  const supervisor: IBrowserSessionSupervisor = {
    discoverBrowser: () => ({ found: true, kind: 'chrome', executablePath: '/fake/chrome', version: '130' }),
    launchProfile: async () => session,
    closeProfile: async () => {},
    closeAll: async () => {},
    isProfileActive: () => true
  };

  // Controlled virtual clock so ack/session timeouts are instant and deterministic
  let fakeNow = Date.parse('2026-12-25T10:00:00.000Z');
  vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

  const messenger = new WhatsAppMessenger({
    supervisor,
    manifestService: createManifestService(),
    ackTimeoutMs: 30_000,
    delayFn: async (ms) => {
      fakeNow += ms;
    }
  });

  return { messenger, counters };
}

const baseInput = {
  mode: 'web_cdp_auto' as const,
  cashierPhoneE164: '+40740123456',
  messageText: 'Test synthetic proof message',
  archivedPdfPath: '/tmp/synthetic-proof-001.pdf',
  invoiceNumber: 'SYN-2026-001',
  bankOrderId: 'DR000111222'
};

describe('WhatsAppMessenger Mode B safety guards', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('fails closed with RECIPIENT_HEADER_MISSING when chat header is missing/hidden (0 dedup, 0 attach, 0 send)', async () => {
    const { messenger, counters } = createFakeWhatsAppEnv({
      headerVisible: false,
      outgoingTexts: ['SYN-2026-001']
    });

    const outcome = await messenger.sendProof(baseInput);

    expect(outcome.kind).toBe('partial_failed');
    if (outcome.kind === 'partial_failed') {
      expect(outcome.errorCode).toBe('RECIPIENT_HEADER_MISSING');
      expect(outcome.messageRo).toContain('Antetul conversației WhatsApp Web lipsește');
    }
    expect(counters.dedupReads).toBe(0);
    expect(counters.attachClicks).toBe(0);
    expect(counters.setInputFilesCalls).toBe(0);
    expect(counters.sendClicks).toBe(0);
  });

  it('rejects saved contact name without 7 phone digits with RECIPIENT_HEADER_MISMATCH (0 attach, 0 send)', async () => {
    const { messenger, counters } = createFakeWhatsAppEnv({
      headerVisible: true,
      headerText: 'Casier Ion Popescu'
    });

    const outcome = await messenger.sendProof(baseInput);

    expect(outcome.kind).toBe('partial_failed');
    if (outcome.kind === 'partial_failed') {
      expect(outcome.errorCode).toBe('RECIPIENT_HEADER_MISMATCH');
    }
    expect(counters.dedupReads).toBe(0);
    expect(counters.setInputFilesCalls).toBe(0);
    expect(counters.sendClicks).toBe(0);
  });

  it('rejects header containing fewer than 7 digits with RECIPIENT_HEADER_MISMATCH (0 attach, 0 send)', async () => {
    const { messenger, counters } = createFakeWhatsAppEnv({
      headerVisible: true,
      headerText: 'Casier 123456'
    });

    const outcome = await messenger.sendProof(baseInput);

    expect(outcome.kind).toBe('partial_failed');
    if (outcome.kind === 'partial_failed') {
      expect(outcome.errorCode).toBe('RECIPIENT_HEADER_MISMATCH');
    }
    expect(counters.setInputFilesCalls).toBe(0);
    expect(counters.sendClicks).toBe(0);
  });

  it('rejects mismatched phone digits with RECIPIENT_HEADER_MISMATCH (0 attach, 0 send)', async () => {
    const { messenger, counters } = createFakeWhatsAppEnv({
      headerVisible: true,
      headerText: '+40 722 999 888'
    });

    const outcome = await messenger.sendProof(baseInput);

    expect(outcome.kind).toBe('partial_failed');
    if (outcome.kind === 'partial_failed') {
      expect(outcome.errorCode).toBe('RECIPIENT_HEADER_MISMATCH');
    }
    expect(counters.dedupReads).toBe(0);
    expect(counters.setInputFilesCalls).toBe(0);
    expect(counters.sendClicks).toBe(0);
  });

  it('D10: returns uncertain_delivery on ack timeout after send click and clicks Send exactly once', async () => {
    const { messenger, counters } = createFakeWhatsAppEnv({
      headerVisible: true,
      headerText: '+40 740 123 456',
      outgoingTexts: ['Mesaj anterior'],
      outgoingCountAfterSend: 2,
      hasPendingAfterSend: true,
      hasAckAfterSend: false
    });

    const outcome = await messenger.sendProof(baseInput);

    expect(outcome.kind).toBe('uncertain_delivery');
    if (outcome.kind === 'uncertain_delivery') {
      expect(outcome.technical).toBe('ACK_TIMEOUT');
      expect(outcome.messageRo).toContain('Verifică manual conversația');
    }
    expect(counters.setInputFilesCalls).toBe(1);
    expect(counters.sendClicks).toBe(1);
    expect(counters.insertTextCalls).toBe(1);
    expect(counters.pressEnterCalls).toBe(1);
  });

  it('B09: returns uncertain_delivery when text send throws after PDF send click (clicked once)', async () => {
    const { messenger, counters } = createFakeWhatsAppEnv({
      headerVisible: true,
      headerText: '+40 740 123 456',
      throwOnInsertText: new Error('Target closed during text send')
    });

    const outcome = await messenger.sendProof(baseInput);

    expect(outcome.kind).toBe('uncertain_delivery');
    if (outcome.kind === 'uncertain_delivery') {
      expect(outcome.technical).toContain('Target closed during text send');
    }
    expect(counters.sendClicks).toBe(1);
  });

  it('B09: returns uncertain_delivery when ack polling throws after send click (clicked once)', async () => {
    const { messenger, counters } = createFakeWhatsAppEnv({
      headerVisible: true,
      headerText: '+40 740 123 456',
      outgoingTexts: [],
      outgoingCountAfterSend: 1,
      throwOnOutgoingNthDuringAck: new Error('Execution context destroyed during ack poll')
    });

    const outcome = await messenger.sendProof(baseInput);

    expect(outcome.kind).toBe('uncertain_delivery');
    if (outcome.kind === 'uncertain_delivery') {
      expect(outcome.technical).toContain('Execution context destroyed during ack poll');
    }
    expect(counters.sendClicks).toBe(1);
  });

  it('B09: returns uncertain_delivery if sendDocBtn.click() itself throws after sendClicked=true', async () => {
    const { messenger, counters } = createFakeWhatsAppEnv({
      headerVisible: true,
      headerText: '+40 740 123 456',
      throwOnSendClick: new Error('Click timeout after dispatch')
    });

    const outcome = await messenger.sendProof(baseInput);

    expect(outcome.kind).toBe('uncertain_delivery');
    if (outcome.kind === 'uncertain_delivery') {
      expect(outcome.technical).toContain('Click timeout after dispatch');
    }
    expect(counters.sendClicks).toBe(1);
  });

  it('pre-send missing document file input (only image/*) returns partial_failed with 0 attaches and 0 send clicks', async () => {
    const { messenger, counters } = createFakeWhatsAppEnv({
      headerVisible: true,
      headerText: '+40 740 123 456',
      fileInputs: [{ accept: 'image/*' }]
    });

    const outcome = await messenger.sendProof(baseInput);

    expect(outcome.kind).toBe('partial_failed');
    expect(counters.setInputFilesCalls).toBe(0);
    expect(counters.sendClicks).toBe(0);
  });

  it('pre-send missing send button returns partial_failed with 0 send clicks', async () => {
    const { messenger, counters } = createFakeWhatsAppEnv({
      headerVisible: true,
      headerText: '+40 740 123 456',
      sendButtonVisible: false
    });

    const outcome = await messenger.sendProof(baseInput);

    expect(outcome.kind).toBe('partial_failed');
    expect(counters.setInputFilesCalls).toBe(1);
    expect(counters.sendClicks).toBe(0);
  });

  it('pre-send QR required returns partial_failed with 0 attaches and 0 send clicks', async () => {
    const { messenger, counters } = createFakeWhatsAppEnv({
      chatListReady: false,
      qrVisible: true
    });

    const outcome = await messenger.sendProof(baseInput);

    expect(outcome.kind).toBe('partial_failed');
    expect(counters.setInputFilesCalls).toBe(0);
    expect(counters.sendClicks).toBe(0);
  });

  it('pre-send invalid number modal returns invalid_number with 0 attaches and 0 send clicks', async () => {
    const { messenger, counters } = createFakeWhatsAppEnv({
      composeBoxVisible: false,
      invalidModalText: 'Numărul de telefon nu este pe WhatsApp'
    });

    const outcome = await messenger.sendProof(baseInput);

    expect(outcome.kind).toBe('invalid_number');
    expect(counters.setInputFilesCalls).toBe(0);
    expect(counters.sendClicks).toBe(0);
  });

  it('returns auto_sent_acked when header matches digits, PDF attaches, send clicked once, and ack arrives', async () => {
    const { messenger, counters } = createFakeWhatsAppEnv({
      headerVisible: true,
      headerText: '0740 123 456',
      outgoingTexts: ['Salut'],
      outgoingCountAfterSend: 2,
      hasPendingAfterSend: false,
      hasAckAfterSend: true
    });

    const outcome = await messenger.sendProof(baseInput);

    expect(outcome.kind).toBe('auto_sent_acked');
    expect(counters.attachedPaths).toEqual([baseInput.archivedPdfPath]);
    expect(counters.sendClicks).toBe(1);
    expect(counters.insertTextCalls).toBe(1);
    expect(counters.pressEnterCalls).toBe(1);
  });
});

describe('PaymentOrchestrator skipWhatsAppInvoiceIds', () => {
  it('completes directly with whatsappMode skipped_user and zero WhatsApp calls when opted out before payment', async () => {
    const { createHash } = await import('node:crypto');
    const { mkdtempSync, readFileSync, rmSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { ArchiveFs, LedgerStore } = await import('../src/main/storage');
    const { DiagnosticRedactor, PaymentOrchestrator, PdfVerifier } = await import(
      '../src/main/core'
    );
    const { MUNTENIA_CONFERENCE_IBAN } = await import('../src/shared/iban');

    const root = mkdtempSync(join(tmpdir(), 'um-skip-wa-'));
    try {
      const ledger = new LedgerStore({
        dbPath: join(root, 'ledger.sqlite'),
        backupsDir: join(root, 'backups')
      });
      ledger.open();
      const archiveFs = new ArchiveFs({
        userDataDir: join(root, 'ud'),
        documentsDir: join(root, 'docs')
      });

      ledger.upsertPortalAccount({
        id: 'acc-1',
        label: 'Biserici',
        email: 'synth@example.invalid',
        kind: 'biserici'
      });
      ledger.upsertLocationFromSync({
        portalAccountId: 'acc-1',
        consumptionId: '101',
        name: 'Biserica Test',
        iban: MUNTENIA_CONFERENCE_IBAN,
        payEnabled: true,
        payOpEnabled: false,
        dashboardBalanceBani: '10000',
        computedBalanceBani: '10000',
        balanceReconciled: true,
        lastSyncAt: '2026-12-25T10:00:00.000Z'
      });
      ledger.updateLocationConfig('acc-1', '101', {
        rule: 'BANK_TRANSFER',
        cashierName: 'Casier Test',
        cashierPhoneE164: '+40740123456',
        formality: 'dumneavoastra',
        sendReimbursementTemplate: false
      });
      const inv = {
        id: 'acc-1:101:inv-wa-1',
        portalAccountId: 'acc-1',
        consumptionId: '101',
        invoiceId: 'inv-wa-1',
        locationName: 'Biserica Test',
        providerName: 'ENGIE ROMANIA SA',
        cif: '123456',
        invoiceNumber: 'SKIP-001',
        referintaConferinta: 'ENGIE ROMANIA SA/0236/SKIP-001',
        issueDate: '2026-12-10',
        dueDate: '2026-12-25',
        sumaBani: '10000',
        paidAmountBani: '0',
        remainingBani: '10000',
        currencyId: 'RON',
        paidFlag: false,
        paymentStatus: 0,
        isPaid: false,
        documentsBlobId: null,
        hasAttachment: false,
        opNumber: null,
        opDate: null,
        classification: 'PAYABLE' as const,
        blockingReason: null,
        sharedSiblingLocations: [],
        offsettingPairInvoiceIds: [],
        destinationIban: MUNTENIA_CONFERENCE_IBAN,
        payEnabled: true,
        activeTransferId: null,
        activeTransferStatus: null,
        updatedAt: '2026-12-25T10:00:00.000Z'
      };
      ledger.replaceInvoicesForAccount('acc-1', [inv]);

      const sendProofSpy = vi.fn();
      const orch = new PaymentOrchestrator({
        ledger,
        vault: {
          initAfterAppReady: () => {},
          isAvailable: () => true,
          needsReauth: () => false,
          setPortalPassword: () => {},
          getPortalPassword: () => 'secret',
          hasPortalPassword: () => true,
          deletePortalPassword: () => {},
          setGeorgeUserId: () => {},
          getGeorgeUserId: () => 'TESTUSER',
          hasGeorgeUserId: () => true,
          clearGeorgeUserId: () => {}
        },
        archiveFs,
        pdfVerifier: Object.assign(new PdfVerifier(), {
          verifyOfficialBankPdf: (filePath: string) => {
            const buf = readFileSync(filePath);
            return {
              valid: true,
              hasTextLayer: true,
              sizeBytes: buf.length,
              sha256: createHash('sha256').update(buf).digest('hex'),
              matchesDestinationIban: true,
              matchesSourceIban: true,
              matchesAmount: true,
              matchesReference: true,
              matchesInvoiceNumber: true,
              matchesOrderId: true,
              contradictions: [],
              extractedTextSample: filePath
            };
          },
          verifyOfficialBankPdfStrict: async (filePath: string) => {
            const buf = readFileSync(filePath);
            return {
              valid: true,
              hasTextLayer: true,
              sizeBytes: buf.length,
              sha256: createHash('sha256').update(buf).digest('hex'),
              matchesDestinationIban: true,
              matchesSourceIban: true,
              matchesAmount: true,
              matchesReference: true,
              matchesInvoiceNumber: true,
              matchesOrderId: true,
              contradictions: [],
              extractedTextSample: filePath
            };
          }
        }) as never,
        portalAdapter: {
          syncAll: async () => {
            throw new Error('unused');
          },
          getInvoiceLines: async () => [],
          uploadPaymentProof: async () => ({
            verified: true,
            portalBlobId: 'blob-1',
            verifiedAt: '2026-12-25T10:05:00.000Z'
          }),
          verifyInvoicePaidWithProof: async (
            _acc: unknown,
            _pwd: unknown,
            consumptionId: string,
            invoiceId: string
          ) => {
            const matched = ledger.getInvoiceByRecordId(`acc-1:${consumptionId}:${invoiceId}`);
            return {
              found: true,
              isPaid: false,
              documentsBlobId: null,
              remainingBani: matched?.remainingBani ?? '10000',
              destinationIban: MUNTENIA_CONFERENCE_IBAN,
              currencyId: 'RON',
              paymentStatus: 0
            };
          }
        } as never,
        georgeAdapter: {
          openBankSession: async () => {},
          closeBankSession: async () => {},
          discoverSourceAccounts: async () => [
            {
              iban: 'RO49AAAA1B31007593840000',
              label: 'Cont RON',
              currency: 'RON',
              availableBalanceBani: '500000',
              isDefault: true
            }
          ],
          executeSingleTransfer: async (params: { stagingPdfPath: string }) => {
            const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF\n', 'utf8');
            writeFileSync(params.stagingPdfPath, pdfBytes);
            return {
              kind: 'confirmed',
              bankOrderId: 'DR-SKIP-1',
              bankConfirmedAt: '2026-12-25T10:02:00.000Z',
              balanceBeforeBani: '500000',
              balanceAfterBani: '490000',
              pdfCapturedPath: params.stagingPdfPath,
              proofCaptureMethod: 'official_bcr_server_pdf',
              modalDomVerified: true,
              preSubmitOrderIds: []
            };
          },
          captureOrderPdf: async () => {
            throw new Error('unused');
          },
          reconcileOrder: async () => {
            throw new Error('unused');
          }
        } as never,
        manualAttachAdapter: {} as never,
        whatsappMessenger: {
          checkWebSession: async () => ({ mode: 'wa_me_manual', state: 'connected', messageRo: 'ok' }),
          buildWaMeUrl: () => 'https://wa.me/40740123456',
          sendProof: sendProofSpy
        } as never,
        selectorManifest: {
          getManifest: () => ({ george: { referenceMaxLen: 140, phase0Pending: false } }),
          getSourceInfo: () => ({ version: '1.0.0', source: 'bundled' }),
          refreshFromRemote: async () => ({ updated: false, version: '1.0.0' }),
          verifyRawManifest: () => ({})
        } as never,
        redactor: new DiagnosticRedactor()
      });

      const [preview] = orch.prepareBatch([inv.id]);
      const result = await orch.startBatch({
        invoiceRecordIds: [inv.id],
        sourceIban: 'RO49AAAA1B31007593840000',
        confirmedWarnings: true,
        skipWhatsAppInvoiceIds: [inv.id],
        expectedPreviews: [
          {
            invoiceRecordId: inv.id,
            amountBani: preview!.amountBani,
            destinationIban: preview!.destinationIban,
            paymentReference: preview!.paymentReference,
            beneficiaryName: preview!.beneficiaryName,
            issueDate: preview!.issueDate
          }
        ]
      });

      expect(result.items[0]).toMatchObject({ status: 'COMPLETED', step: 'done' });
      expect(result.phase).toBe('completed');
      expect(sendProofSpy).not.toHaveBeenCalled();

      const stored = ledger.getTransfer(result.items[0]!.transferId);
      expect(stored?.status).toBe('COMPLETED');
      expect(stored?.whatsappMode).toBe('skipped_user');
      expect(stored?.skipWhatsApp).toBe(true);

      ledger.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('Wave 2A — WhatsApp isolation, mixed batches, persistent skipWhatsApp & explicit resend', () => {
  function makeOrchestratorFixture(opts: {
    phone?: string;
    portalUploadFn?: () => Promise<{ verified: boolean; portalBlobId: string | null; verifiedAt: string }>;
    sendProofFn?: (input: { mode: string; messageText: string }) => Promise<unknown>;
    executeTransferFn?: (params: { stagingPdfPath: string; invoiceNumber?: string; paymentReference: string }) => Promise<unknown>;
    captureOrderPdfFn?: (params: { stagingPdfPath: string }) => Promise<{ pdfPath: string; sizeBytes: number }>;
    reconcileOrderFn?: () => Promise<unknown>;
  }) {
    const root = mkdtempSync(join(tmpdir(), 'um-wa-wave2a-'));
    const userDataDir = join(root, 'userData');
    const documentsDir = join(root, 'docs');
    const archiveFs = new ArchiveFs({ userDataDir, documentsDir });
    const dbPath = join(userDataDir, 'ledger.sqlite');
    const backupsDir = archiveFs.getBackupsDir();
    let ledger = new LedgerStore({ dbPath, backupsDir });
    ledger.open();
    const backupCrypto = new BackupCrypto(backupsDir, archiveFs);

    ledger.upsertPortalAccount({
      id: 'acc-1',
      label: 'District Test',
      email: 'test@example.invalid',
      kind: 'biserici'
    });
    ledger.upsertLocationFromSync({
      portalAccountId: 'acc-1',
      consumptionId: 'loc-1',
      name: 'Biserica Speranța',
      iban: MUNTENIA_CONFERENCE_IBAN,
      payEnabled: true,
      payOpEnabled: false,
      dashboardBalanceBani: '0',
      computedBalanceBani: '0',
      balanceReconciled: true,
      lastSyncAt: '2026-12-25T10:00:00.000Z',
      rule: 'BANK_TRANSFER'
    });
    ledger.updateLocationConfig('acc-1', 'loc-1', {
      rule: 'BANK_TRANSFER',
      cashierName: 'Casier Test',
      cashierPhoneE164: opts.phone ?? '+40700000333',
      formality: 'tu',
      sendReimbursementTemplate: false
    });
    ledger.updateSettings({ defaultSourceIban: 'RO49AAAA1B31007593840000' });

    const makeInv = (id: string, num: string, amount = '10000') => ({
      id: `acc-1:loc-1:${id}`,
      portalAccountId: 'acc-1',
      consumptionId: 'loc-1',
      invoiceId: id,
      locationName: 'Biserica Speranța',
      providerName: 'Energie',
      cif: 'RO12345678',
      invoiceNumber: num,
      referintaConferinta: `REF-${id}`,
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
      classification: 'PAYABLE' as const,
      blockingReason: null,
      sharedSiblingLocations: [],
      offsettingPairInvoiceIds: [],
      destinationIban: MUNTENIA_CONFERENCE_IBAN,
      payEnabled: true,
      activeTransferId: null,
      activeTransferStatus: null,
      updatedAt: '2026-12-25T10:00:00.000Z'
    });

    const bankExecSpy = vi.fn(
      opts.executeTransferFn ??
        (async (params: { stagingPdfPath: string; paymentReference: string }) => {
          const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF\n', 'utf8');
          writeFileSync(params.stagingPdfPath, pdfBytes);
          return {
            kind: 'confirmed',
            bankOrderId: `ORD-${params.paymentReference}`,
            bankConfirmedAt: '2026-12-25T10:02:00.000Z',
            balanceBeforeBani: '500000',
            balanceAfterBani: '490000',
            pdfCapturedPath: params.stagingPdfPath,
            proofCaptureMethod: 'official_bcr_server_pdf',
            modalDomVerified: true,
            preSubmitOrderIds: []
          };
        })
    );
    const sendProofSpy = vi.fn(
      opts.sendProofFn ??
        (async (input: { mode: string; messageText: string }) => ({
          kind: 'wa_me_opened',
          waMeUrl: 'https://wa.me/40700000333',
          messageText: input.messageText
        }))
    );

    const buildOrch = (activeLedger: LedgerStore) =>
      new PaymentOrchestrator({
        ledger: activeLedger,
        vault: {
          initAfterAppReady: () => {},
          isAvailable: () => true,
          needsReauth: () => false,
          setPortalPassword: () => {},
          getPortalPassword: () => 'secret',
          hasPortalPassword: () => true,
          deletePortalPassword: () => {},
          setGeorgeUserId: () => {},
          getGeorgeUserId: () => 'TESTUSER',
          hasGeorgeUserId: () => true,
          clearGeorgeUserId: () => {}
        },
        archiveFs,
        pdfVerifier: Object.assign(new PdfVerifier(), {
          verifyOfficialBankPdf: (filePath: string) => {
            const buf = readFileSync(filePath);
            return {
              valid: true,
              hasTextLayer: true,
              sizeBytes: buf.length,
              sha256: createHash('sha256').update(buf).digest('hex'),
              matchesDestinationIban: true,
              matchesSourceIban: true,
              matchesAmount: true,
              matchesReference: true,
              matchesInvoiceNumber: true,
              matchesOrderId: true,
              contradictions: [],
              extractedTextSample: filePath
            };
          },
          verifyOfficialBankPdfStrict: async (filePath: string) => {
            const buf = readFileSync(filePath);
            return {
              valid: true,
              hasTextLayer: true,
              sizeBytes: buf.length,
              sha256: createHash('sha256').update(buf).digest('hex'),
              matchesDestinationIban: true,
              matchesSourceIban: true,
              matchesAmount: true,
              matchesReference: true,
              matchesInvoiceNumber: true,
              matchesOrderId: true,
              contradictions: [],
              extractedTextSample: filePath
            };
          }
        }) as never,
        portalAdapter: {
          syncAll: async () => {
            throw new Error('unused');
          },
          getInvoiceLines: async () => [],
          uploadPaymentProof:
            opts.portalUploadFn ??
            (async () => ({
              verified: true,
              portalBlobId: 'blob-1',
              verifiedAt: '2026-12-25T10:05:00.000Z',
              siblingUpdatedIds: [],
              dashboardDeltaMatched: true
            })),
          verifyInvoicePaidWithProof: async (
            _acc: unknown,
            _pwd: unknown,
            consumptionId: string,
            invoiceId: string
          ) => {
            const matched = activeLedger.getInvoiceByRecordId(`acc-1:${consumptionId}:${invoiceId}`);
            return {
              found: true,
              isPaid: false,
              documentsBlobId: null,
              remainingBani: matched?.remainingBani ?? '10000',
              destinationIban: MUNTENIA_CONFERENCE_IBAN,
              currencyId: 'RON',
              paymentStatus: 0
            };
          }
        } as never,
        georgeAdapter: {
          openBankSession: async () => {},
          closeBankSession: async () => {},
          discoverSourceAccounts: async () => [
            {
              iban: 'RO49AAAA1B31007593840000',
              label: 'Cont RON',
              currency: 'RON',
              availableBalanceBani: '500000',
              isDefault: true
            }
          ],
          executeSingleTransfer: bankExecSpy,
          captureOrderPdf:
            opts.captureOrderPdfFn ??
            (async (params: { stagingPdfPath: string }) => {
              const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF\n', 'utf8');
              writeFileSync(params.stagingPdfPath, pdfBytes);
              return {
                pdfPath: params.stagingPdfPath,
                sizeBytes: pdfBytes.length,
                proofCaptureMethod: 'official_bcr_server_pdf',
                modalDomVerified: true
              };
            }),
          reconcileOrder:
            opts.reconcileOrderFn ??
            (async () => ({
              outcome: 'found_transmis',
              bankOrderId: 'ORD-REC-1',
              bankConfirmedAt: '2026-12-25T10:04:00.000Z',
              messageRo: 'Găsit transmis'
            }))
        } as never,
        manualAttachAdapter: {} as never,
        whatsappMessenger: {
          checkWebSession: async () => ({ mode: 'wa_me_manual', state: 'connected', messageRo: 'ok' }),
          buildWaMeUrl: () => 'https://wa.me/40700000333',
          sendProof: sendProofSpy
        } as never,
        selectorManifest: {
          getManifest: () => ({ george: { referenceMaxLen: 140, phase0Pending: false } }),
          getSourceInfo: () => ({ version: '1.0.0', source: 'bundled' }),
          refreshFromRemote: async () => ({ updated: false, version: '1.0.0' }),
          verifyRawManifest: () => ({})
        } as never,
        redactor: new DiagnosticRedactor()
      });

    return {
      root,
      dbPath,
      backupsDir,
      archiveFs,
      backupCrypto,
      getLedger: () => ledger,
      reopenLedger: () => {
        ledger.close();
        ledger = new LedgerStore({ dbPath, backupsDir });
        ledger.open();
        return ledger;
      },
      makeInv,
      buildOrch,
      bankExecSpy,
      sendProofSpy,
      cleanup: () => {
        try {
          ledger.close();
        } catch {
          // ignore
        }
        rmSync(root, { recursive: true, force: true });
      }
    };
  }

  it('isolates WhatsApp throw after bank+portal confirm: halted, PARTIAL_FAILED_WHATSAPP, truthful message, 1 bank exec', async () => {
    const fx = makeOrchestratorFixture({
      sendProofFn: async () => {
        throw new Error('OS failed to launch wa.me handler');
      }
    });
    try {
      const inv = fx.makeInv('iso-1', 'ISO-101');
      fx.getLedger().replaceInvoicesForAccount('acc-1', [inv]);
      const orch = fx.buildOrch(fx.getLedger());
      const [preview] = orch.prepareBatch([inv.id]);
      const res = await orch.startBatch({
        invoiceRecordIds: [inv.id],
        sourceIban: 'RO49AAAA1B31007593840000',
        confirmedWarnings: true,
        expectedPreviews: [
          {
            invoiceRecordId: inv.id,
            amountBani: preview!.amountBani,
            destinationIban: preview!.destinationIban,
            paymentReference: preview!.paymentReference,
            beneficiaryName: preview!.beneficiaryName,
            issueDate: preview!.issueDate
          }
        ]
      });

      expect(res.phase).toBe('halted');
      expect(fx.bankExecSpy).toHaveBeenCalledTimes(1);
      expect(res.items[0]!.bankConfirmed).toBe(true);
      expect(res.items[0]!.portalUploaded).toBe(true);
      expect(res.items[0]!.status).toBe('PARTIAL_FAILED_WHATSAPP');

      const tr = fx.getLedger().getTransfer(res.items[0]!.transferId)!;
      expect(tr.status).toBe('PARTIAL_FAILED_WHATSAPP');
      expect(tr.bankConfirmedAt).toBeTruthy();
      expect(tr.portalVerifiedAt).toBeTruthy();
      expect(tr.lastErrorMessageRo).toBe(
        'Factura e plătită. Dovada e pe portal. WhatsApp nu s-a deschis.'
      );
    } finally {
      fx.cleanup();
    }
  });

  it('keeps exact uncertain-delivery warning and blocks blind resend', async () => {
    const fx = makeOrchestratorFixture({
      sendProofFn: async () => ({
        kind: 'uncertain_delivery',
        messageRo: 'timeout after click',
        technical: 'ACK_TIMEOUT'
      })
    });
    try {
      const inv = fx.makeInv('unc-1', 'UNC-101');
      fx.getLedger().replaceInvoicesForAccount('acc-1', [inv]);
      fx.getLedger().updateSettings({ whatsappMode: 'web_cdp_auto', whatsappAutoSendTosAccepted: true });
      const orch = fx.buildOrch(fx.getLedger());
      const [preview] = orch.prepareBatch([inv.id]);
      const res = await orch.startBatch({
        invoiceRecordIds: [inv.id],
        sourceIban: 'RO49AAAA1B31007593840000',
        confirmedWarnings: true,
        expectedPreviews: [
          {
            invoiceRecordId: inv.id,
            amountBani: preview!.amountBani,
            destinationIban: preview!.destinationIban,
            paymentReference: preview!.paymentReference,
            beneficiaryName: preview!.beneficiaryName,
            issueDate: preview!.issueDate
          }
        ]
      });

      expect(res.items[0]!.whatsappDeliveryUncertain).toBe(true);
      const tr = fx.getLedger().getTransfer(res.items[0]!.transferId)!;
      expect(tr.status).toBe('PARTIAL_FAILED_WHATSAPP');
      expect(tr.lastErrorCode).toBe('WHATSAPP_DELIVERY_UNCERTAIN');
      expect(tr.lastErrorMessageRo).toBe(
        'Factura e plătită. Dovada e pe portal. Livrarea pe WhatsApp este incertă — verifică conversația înainte de a retrimite.'
      );

      // Subsequent resend without forceResendAfterDedupWarning must NOT call sendProof again!
      const callsBefore = fx.sendProofSpy.mock.calls.length;
      const blocked = await orch.sendWhatsAppForTransfer({
        transferId: tr.id,
        mode: 'web_cdp_auto',
        forceResendAfterDedupWarning: false
      });
      expect(blocked.lastErrorCode).toBe('WHATSAPP_DELIVERY_UNCERTAIN');
      expect(fx.sendProofSpy).toHaveBeenCalledTimes(callsBefore);
    } finally {
      fx.cleanup();
    }
  });

  it('isolates mixed 2-invoice batch: item 1 fails WA while item 2 completes with skipWhatsApp (1 bank exec each)', async () => {
    const fx = makeOrchestratorFixture({
      sendProofFn: async () => {
        throw new Error('wa_me failed on item 1');
      }
    });
    try {
      const inv1 = fx.makeInv('mx-1', 'MX-1', '10000');
      const inv2 = fx.makeInv('mx-2', 'MX-2', '20000');
      fx.getLedger().replaceInvoicesForAccount('acc-1', [inv1, inv2]);
      const orch = fx.buildOrch(fx.getLedger());
      const previews = orch.prepareBatch([inv1.id, inv2.id]);
      const res = await orch.startBatch({
        invoiceRecordIds: [inv1.id, inv2.id],
        sourceIban: 'RO49AAAA1B31007593840000',
        confirmedWarnings: true,
        skipWhatsAppInvoiceIds: [inv2.id],
        expectedPreviews: previews.map((p) => ({
          invoiceRecordId: p.invoiceRecordId,
          amountBani: p.amountBani,
          destinationIban: p.destinationIban,
          paymentReference: p.paymentReference,
          beneficiaryName: p.beneficiaryName,
          issueDate: p.issueDate
        }))
      });

      expect(fx.bankExecSpy).toHaveBeenCalledTimes(2);
      expect(fx.sendProofSpy).toHaveBeenCalledTimes(1); // ONLY item 1!
      const it1 = res.items.find((i) => i.invoiceRecordId === inv1.id)!;
      const it2 = res.items.find((i) => i.invoiceRecordId === inv2.id)!;
      expect(it1.status).toBe('PARTIAL_FAILED_WHATSAPP');
      expect(it2.status).toBe('COMPLETED');
      expect(it2.whatsappSkippedByUser).toBe(true);
      expect(fx.getLedger().getTransfer(it2.transferId)?.skipWhatsApp).toBe(true);
      expect(fx.getLedger().getTransfer(it2.transferId)?.whatsappMode).toBe('skipped_user');
    } finally {
      fx.cleanup();
    }
  });

  it('persists skipWhatsApp across portal retry, PDF retry, manual resolve, missing-PDF recovery, resume, and V2 backup merge', async () => {
    let failPortal = true;
    const fx = makeOrchestratorFixture({
      portalUploadFn: async () => {
        if (failPortal) throw new Error('portal timeout');
        return {
          verified: true,
          portalBlobId: 'blob-ok',
          verifiedAt: '2026-12-25T10:10:00.000Z',
          siblingUpdatedIds: [],
          dashboardDeltaMatched: true
        };
      }
    });
    try {
      const inv1 = fx.makeInv('sk-1', 'SK-1');
      const inv2 = fx.makeInv('sk-2', 'SK-2');
      const inv3 = fx.makeInv('sk-3', 'SK-3');
      const inv4 = fx.makeInv('sk-4', 'SK-4');
      fx.getLedger().replaceInvoicesForAccount('acc-1', [inv1, inv2, inv3, inv4]);

      // Case A: portal failure -> DB close/reopen -> retryPortalUpload keeps skipWhatsApp and completes
      const orch1 = fx.buildOrch(fx.getLedger());
      const [p1] = orch1.prepareBatch([inv1.id]);
      const batchRes = await orch1.startBatch({
        invoiceRecordIds: [inv1.id],
        sourceIban: 'RO49AAAA1B31007593840000',
        confirmedWarnings: true,
        skipWhatsAppInvoiceIds: [inv1.id],
        expectedPreviews: [
          {
            invoiceRecordId: inv1.id,
            amountBani: p1!.amountBani,
            destinationIban: p1!.destinationIban,
            paymentReference: p1!.paymentReference,
            beneficiaryName: p1!.beneficiaryName,
            issueDate: p1!.issueDate
          }
        ]
      });
      const trId1 = batchRes.items[0]!.transferId;
      expect(fx.getLedger().getTransfer(trId1)?.status).toBe('PARTIAL_FAILED_PORTAL');
      expect(fx.getLedger().getTransfer(trId1)?.skipWhatsApp).toBe(true);

      // Reopen DB & retry portal upload
      const reopened = fx.reopenLedger();
      failPortal = false;
      const orch2 = fx.buildOrch(reopened);
      const afterPortalRetry = await orch2.retryPortalUpload(trId1);
      expect(afterPortalRetry.status).toBe('COMPLETED');
      expect(afterPortalRetry.whatsappMode).toBe('skipped_user');
      expect(afterPortalRetry.skipWhatsApp).toBe(true);
      expect(fx.sendProofSpy).not.toHaveBeenCalled();

      // Case B: retryPdfCapture with skipWhatsApp=true completes with 0 WhatsApp calls
      reopened.createTransfer({
        id: 'tr-sk-pdf',
        batchId: null,
        portalAccountId: 'acc-1',
        consumptionId: 'loc-1',
        invoiceId: 'sk-2',
        invoiceNumber: 'SK-2',
        locationName: inv2.locationName,
        providerName: inv2.providerName,
        issueDate: inv2.issueDate,
        amountBani: inv2.sumaBani,
        sourceIban: 'RO49AAAA1B31007593840000',
        destinationIban: inv2.destinationIban,
        beneficiaryName: 'BISERICA',
        paymentReference: 'REF-sk-2',
        referenceCompacted: false,
        status: 'AWAITING_BIOMETRIC_PAY',
        skipWhatsApp: true
      });
      reopened.transitionTransfer('tr-sk-pdf', {
        status: 'GEORGE_CONFIRMED',
        bankOrderId: 'ORD-SK2',
        bankConfirmedAt: '2026-12-25T10:02:00.000Z'
      });
      reopened.transitionTransfer('tr-sk-pdf', { status: 'PARTIAL_FAILED_PDF' });
      const afterPdfRetry = await orch2.retryPdfCapture('tr-sk-pdf');
      expect(afterPdfRetry.status).toBe('COMPLETED');
      expect(afterPdfRetry.whatsappMode).toBe('skipped_user');
      expect(fx.sendProofSpy).not.toHaveBeenCalled();

      // Case C: manualResolveReconcile with skipWhatsApp=true completes with 0 WhatsApp calls
      const validPdf = join(fx.root, 'manual-sk3.pdf');
      writeFileSync(validPdf, Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF\n', 'utf8'));
      reopened.createTransfer({
        id: 'tr-sk-man',
        batchId: null,
        portalAccountId: 'acc-1',
        consumptionId: 'loc-1',
        invoiceId: 'sk-3',
        invoiceNumber: 'SK-3',
        locationName: inv3.locationName,
        providerName: inv3.providerName,
        issueDate: inv3.issueDate,
        amountBani: inv3.sumaBani,
        sourceIban: 'RO49AAAA1B31007593840000',
        destinationIban: inv3.destinationIban,
        beneficiaryName: 'BISERICA',
        paymentReference: 'REF-sk-3',
        referenceCompacted: false,
        status: 'UNKNOWN_PENDING_RECONCILE',
        submittedAt: '2026-12-20T10:00:00.000Z',
        pushExpiresAt: '2026-12-20T10:05:00.000Z',
        skipWhatsApp: true
      });
      const afterManual = await orch2.manualResolveReconcile({
        transferId: 'tr-sk-man',
        outcome: 'executed_with_pdf',
        pdfFilePath: validPdf,
        userAttested: true
      });
      expect(afterManual.status).toBe('COMPLETED');
      expect(afterManual.whatsappMode).toBe('skipped_user');
      expect(fx.sendProofSpy).not.toHaveBeenCalled();

      // Case D: resumeTransfer on PORTAL_UPLOADED & PARTIAL_FAILED_WHATSAPP completes directly with 0 WA calls
      reopened.createTransfer({
        id: 'tr-sk-res',
        batchId: null,
        portalAccountId: 'acc-1',
        consumptionId: 'loc-1',
        invoiceId: 'sk-4',
        invoiceNumber: 'SK-4',
        locationName: inv4.locationName,
        providerName: inv4.providerName,
        issueDate: inv4.issueDate,
        amountBani: inv4.sumaBani,
        sourceIban: 'RO49AAAA1B31007593840000',
        destinationIban: inv4.destinationIban,
        beneficiaryName: 'BISERICA',
        paymentReference: 'REF-sk-4',
        referenceCompacted: false,
        status: 'PORTAL_UPLOADED',
        portalVerifiedAt: '2026-12-25T10:00:00.000Z',
        skipWhatsApp: true
      });
      reopened.transitionTransfer('tr-sk-res', { status: 'PARTIAL_FAILED_WHATSAPP' });
      const afterResume = await orch2.resumeTransfer('tr-sk-res');
      expect(afterResume.status).toBe('COMPLETED');
      expect(afterResume.whatsappMode).toBe('skipped_user');
      expect(fx.sendProofSpy).not.toHaveBeenCalled();

      // Case E: backup merge NEVER downgrades local skipWhatsApp = true
      const bkp = join(fx.root, 'skip-downgrade.muntenia-backup');
      const v2Payload = {
        ...reopened.exportBackupPayload({ formatVersion: 2, mode: 'metadata_only' }),
        transfers: [
          {
            ...reopened.getTransfer(trId1)!,
            skipWhatsApp: false,
            whatsappMode: null
          }
        ]
      };
      fx.backupCrypto.encryptToFile(v2Payload as never, 'Synth-Pass-2026!', bkp);
      fx.backupCrypto.importEncryptedMerge(reopened, 'Synth-Pass-2026!', bkp, {
        archiveFs: fx.archiveFs
      });
      expect(reopened.getTransfer(trId1)?.skipWhatsApp).toBe(true);
    } finally {
      fx.cleanup();
    }
  });

  it('sets missingCashierPhone on preview, completes via markCashierNotified(skippedByUser), and supports explicit manual send on COMPLETED', async () => {
    const fx = makeOrchestratorFixture({ phone: '' });
    try {
      const inv = fx.makeInv('mp-1', 'MP-1');
      fx.getLedger().replaceInvoicesForAccount('acc-1', [inv]);
      const orch = fx.buildOrch(fx.getLedger());

      const [preview] = orch.prepareBatch([inv.id]);
      expect(preview!.missingCashierPhone).toBe(true);
      expect(preview!.isPersonalLocation).toBe(false);

      fx.getLedger().createTransfer({
        id: 'tr-mp-1',
        batchId: null,
        portalAccountId: 'acc-1',
        consumptionId: 'loc-1',
        invoiceId: 'mp-1',
        invoiceNumber: 'MP-1',
        locationName: inv.locationName,
        providerName: inv.providerName,
        issueDate: inv.issueDate,
        amountBani: inv.sumaBani,
        sourceIban: 'RO49AAAA1B31007593840000',
        destinationIban: inv.destinationIban,
        beneficiaryName: 'BISERICA',
        paymentReference: 'REF-mp-1',
        referenceCompacted: false,
        status: 'PARTIAL_FAILED_WHATSAPP',
        bankOrderId: 'ORD-MP1',
        portalVerifiedAt: '2026-12-25T10:00:00.000Z'
      });

      const completed = orch.markCashierNotified('tr-mp-1', { skippedByUser: true });
      expect(completed.status).toBe('COMPLETED');
      expect(completed.whatsappMode).toBe('skipped_user');
      expect(completed.skipWhatsApp).toBe(true);

      // Update cashier phone, then explicit manual re-send on COMPLETED succeeds with zero FSM error
      fx.getLedger().updateLocationConfig('acc-1', 'loc-1', {
        rule: 'BANK_TRANSFER',
        cashierName: 'Casier Test',
        cashierPhoneE164: '+40700000444',
        formality: 'tu',
        sendReimbursementTemplate: false
      });
      const pdfFile = join(fx.root, 'mp1.pdf');
      writeFileSync(pdfFile, Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF\n', 'utf8'));
      const archived = fx.archiveFs.archiveProofPdf({
        sourceFilePath: pdfFile,
        issueDate: inv.issueDate,
        locationName: inv.locationName,
        providerName: inv.providerName,
        invoiceNumber: inv.invoiceNumber,
        bankOrderId: 'ORD-MP1'
      });

      // 1. Missing archivedPdfPath on COMPLETED transfer is rejected cleanly
      await expect(
        orch.sendWhatsAppForTransfer({
          transferId: 'tr-mp-1',
          mode: 'wa_me_manual',
          explicitManualSend: true
        })
      ).rejects.toThrow(/PDF/i);

      // 2. Seed valid archived PDF directly via SQLite (completed transfer is terminal in FSM)
      const { DatabaseSync } = await import('node:sqlite');
      const rawDb = new DatabaseSync(fx.dbPath);
      rawDb
        .prepare(
          'UPDATE payment_transfers SET archived_pdf_path = ?, pdf_sha256 = ?, pdf_size_bytes = ? WHERE id = ?'
        )
        .run(archived.archivedPath, archived.sha256, archived.sizeBytes, 'tr-mp-1');
      rawDb.close();

      // 3. Invalid phone is rejected cleanly
      fx.getLedger().updateLocationConfig('acc-1', 'loc-1', {
        rule: 'BANK_TRANSFER',
        cashierName: 'Casier Test',
        cashierPhoneE164: '',
        formality: 'tu',
        sendReimbursementTemplate: false
      });
      await expect(
        orch.sendWhatsAppForTransfer({
          transferId: 'tr-mp-1',
          mode: 'wa_me_manual',
          explicitManualSend: true
        })
      ).rejects.toThrow(/telefon/i);

      // 4. Personal location is rejected cleanly
      fx.getLedger().updateLocationConfig('acc-1', 'loc-1', {
        rule: 'PERSONAL_NO_CASHIER',
        cashierName: '',
        cashierPhoneE164: '+40700000444',
        formality: 'tu',
        sendReimbursementTemplate: false
      });
      await expect(
        orch.sendWhatsAppForTransfer({
          transferId: 'tr-mp-1',
          mode: 'wa_me_manual',
          explicitManualSend: true
        })
      ).rejects.toThrow(/personal/i);

      // 5. Restore valid church location + phone -> explicit manual send succeeds without FSM error
      fx.getLedger().updateLocationConfig('acc-1', 'loc-1', {
        rule: 'BANK_TRANSFER',
        cashierName: 'Casier Test',
        cashierPhoneE164: '+40700000444',
        formality: 'tu',
        sendReimbursementTemplate: false
      });
      const afterManual = await orch.sendWhatsAppForTransfer({
        transferId: 'tr-mp-1',
        mode: 'wa_me_manual',
        explicitManualSend: true,
        templateMode: 'reimbursement'
      });
      expect(afterManual.status).toBe('COMPLETED');
      expect(fx.sendProofSpy).toHaveBeenCalledTimes(1);
      expect(fx.sendProofSpy.mock.calls[0]![0].messageText).toContain('fonduri proprii');

      // 6. Corrupted archived PDF fails integrity check cleanly
      writeFileSync(archived.archivedPath, Buffer.from('%PDF-1.4\nCORRUPTED\n%%EOF\n', 'utf8'));
      await expect(
        orch.sendWhatsAppForTransfer({
          transferId: 'tr-mp-1',
          mode: 'wa_me_manual',
          explicitManualSend: true
        })
      ).rejects.toThrow(/PDF|modificat|integrit|corupt/i);
    } finally {
      fx.cleanup();
    }
  });
});
