import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrowserContext, Page } from 'playwright-core';
import {
  BcrGeorgeAdapter,
  classifyBankStatusText,
  classifyContinueTransferModal,
  evaluateSigningScreenState,
  extractCurrencyAmounts,
  hasExactBoundedReference,
  hasExactDebitRonAmount,
  hasExactRonAmount,
  isValidPdfBuffer,
  matchesTimeWindow,
  matchDebitTransactionRow,
  matchFailedOrderRow,
  matchFailedOrderRows,
  matchFailedOrderText,
  matchLegacyOrderRow,
  verifyOfficialModalDom
} from '../src/main/adapters/bank/bcr-george';
import { PdfVerifier } from '../src/main/core/pdf-verifier';
import type { IBrowserSessionSupervisor, ISelectorManifestService } from '../src/main/interfaces';
import type { SelectorManifest } from '../src/shared/selector-schema';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `um-bank-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function loadManifestService(): ISelectorManifestService {
  const manifest = JSON.parse(
    readFileSync(resolve(process.cwd(), 'selectors/muntenia-v1.json'), 'utf8')
  ) as SelectorManifest;
  return {
    getManifest: () => manifest,
    getSourceInfo: () => ({ version: '1.1.0', source: 'bundled' }),
    refreshFromRemote: async () => ({ updated: false, version: '1.1.0' }),
    verifyRawManifest: () => manifest
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('BcrGeorgeAdapter Phase 2 event-driven hardening', () => {
  it('enforces %PDF- header AND %%EOF trailer in isValidPdfBuffer', () => {
    expect(isValidPdfBuffer(Buffer.from('%PDF-1.6 complete payload\n%%EOF\n'))).toBe(true);
    expect(isValidPdfBuffer(Buffer.from('%PDF-1.6 truncated without trailer'))).toBe(false);
    expect(isValidPdfBuffer(Buffer.from('<html>not a pdf</html> %%EOF'))).toBe(false);
    expect(isValidPdfBuffer(Buffer.from('%PDF-'))).toBe(false);
  });

  it('classifies "Continua transferul" modal strictly per double-pay safety policy', () => {
    expect(
      classifyContinueTransferModal(
        'Continua transferul\nAm identificat un transfer similar catre acest beneficiar (suma: 0,07 RON pe care inca nu l-ai semnat. Daca doresti, poti modifica acest ordin deschis si il poti semna.\nTransfer nou\nModifica transfer'
      )
    ).toBe('unsigned_open_draft');

    expect(
      classifyContinueTransferModal(
        'Transfer similar\nA fost deja executat un transfer cu aceeasi suma catre acest beneficiar.'
      )
    ).toBe('executed_duplicate');

    expect(
      classifyContinueTransferModal(
        'Transfer similar\nExista un transfer duplicat catre acest beneficiar.'
      )
    ).toBe('executed_duplicate');

    expect(classifyContinueTransferModal('Descarca si printeaza')).toBe('none');
  });

  it('never treats #/orders/sign/<id> as confirmed and recognizes "Solicitarea a fost semnata cu succes"', () => {
    // Screenshot 2: #/orders/sign/2026122523084611 while awaiting George ID approval
    expect(
      evaluateSigningScreenState({
        currentUrl: 'https://george.bcr.ro/#/orders/sign/2026122523084611',
        bodyText: 'Semneaza\nPlatitor Ion Popescu\nSuma totala -0,07 RON',
        ordersHashRoute: '#/orders',
        hasNewDebitRow: false,
        confirmedOrdersCount: 5
      })
    ).toBe('waiting');

    // Screenshot 3: "Solicitarea a fost semnata cu succes"
    expect(
      evaluateSigningScreenState({
        currentUrl: 'https://george.bcr.ro/#/orders/sign/2026122523084611',
        bodyText: 'Solicitarea a fost semnata cu succes.\nPoti verifica statusul in lista de tranzactii.\nVezi lista tranzactii\nGata',
        ordersHashRoute: '#/orders',
        hasNewDebitRow: false
      })
    ).toBe('completed');
  });

  it('auto-clicks "Transfer nou" (never "Modifica transfer") on unsigned draft modal and aborts on executed duplicate', async () => {
    const dir = makeTempDir('dup-modal');
    const serverPdf = join(dir, 'server.pdf');
    const stagingPdf = join(dir, 'staging.pdf');
    writeFileSync(serverPdf, Buffer.from('%PDF-1.6 official receipt\n%%EOF\n'));

    const runScenario = async (modalText: string) => {
      let modalVisible = true;
      const newTransferClick = vi.fn(async () => {
        modalVisible = false;
      });
      const modifyTransferClick = vi.fn(async () => {
        modalVisible = false;
      });
      const submitClick = vi.fn(async () => undefined);
      const phases: string[] = [];
      let currentUrl = 'https://george.bcr.ro/#/overview';
      let submitted = false;

      const fakePage = {
        url: () => currentUrl,
        goto: vi.fn(async (url: string) => {
          currentUrl = url;
        }),
        bringToFront: vi.fn(async () => undefined),
        waitForURL: vi.fn(async () => true),
        waitForEvent: vi.fn(async (ev: string) => {
          if (ev === 'download') {
            return {
              failure: async () => null,
              path: async () => serverPdf,
              saveAs: async () => undefined
            };
          }
          throw new Error(`unexpected event ${ev}`);
        }),
        keyboard: { press: vi.fn(async () => undefined) },
        locator: (sel: string) => {
          if (sel === '[role="dialog"], .modal, [class*="modal"]') {
            const dialogObj = {
              isVisible: async () => modalVisible && currentUrl.includes('new-transfer'),
              innerText: async () => modalText,
              waitFor: async () => undefined,
              locator: (btnSel: string) => {
                if (btnSel.includes('button')) {
                  return {
                    count: async () => 2,
                    nth: (idx: number) => ({
                      isVisible: async () => modalVisible,
                      innerText: async () => (idx === 0 ? 'Transfer nou' : 'Modifica transfer'),
                      click: idx === 0 ? newTransferClick : modifyTransferClick
                    })
                  };
                }
                return { count: async () => 0 };
              }
            };
            return {
              count: async () => (currentUrl.includes('new-transfer') && modalVisible ? 1 : currentUrl.includes('transactions') && submitted ? 1 : 0),
              nth: () => dialogObj,
              first: () => ({
                waitFor: async () => undefined,
                innerText: async () =>
                  `Descarca si printeaza\nTranzactia a fost inregistrata\nData: ${new Date().toISOString().slice(0, 10)}\nRO49AAAA1B31007593840000\nRO98RNCB0074029236240001\n0,07 RON\nAPA/0236/99001122`
              })
            };
          }
          if (sel === '[data-order-row]') {
            return {
              count: async () => (submitted && currentUrl === 'https://george.bcr.ro/#/orders' ? 1 : 0)
            };
          }
          if (sel.includes('overview-card-main-action')) {
            return {
              count: async () => 1,
              nth: () => ({ getAttribute: async () => '#/payment-form/currentAccount/ACC1/new-transfer' })
            };
          }
          if (sel.includes('transaction-list-item-DR"')) {
            return {
              count: async () => (submitted ? 1 : 0),
              nth: () => ({
                getAttribute: async () => 'transaction-list-item-DR00000000000001',
                innerText: async () => 'APA/0236/99001122  0,07 RON'
              })
            };
          }
          if (sel.includes('transaction-list-item-DR00000000000001')) {
            return { first: () => ({ waitFor: async () => undefined, click: vi.fn(async () => undefined), isVisible: async () => true }) };
          }
          if (sel.includes('failed-orders-list')) {
            return { first: () => ({ isVisible: async () => false, innerText: async () => '' }) };
          }
          if (sel.includes('layout-product-info-product-identifier')) {
            return { first: () => ({ waitFor: async () => undefined, innerText: async () => 'RO49AAAA1B31007593840000' }) };
          }
          if (sel.includes('layout-product-info-alias')) {
            return { first: () => ({ innerText: async () => 'Contul meu' }) };
          }
          if (sel.includes('layout-product-info-main-amount')) {
            return { first: () => ({ waitFor: async () => undefined, innerText: async () => '3.166,64 RON' }) };
          }
          if (sel.includes('currency-select')) {
            return { first: () => ({ isVisible: async () => true, innerText: async () => 'RON' }) };
          }
          if (sel === 'button, a[role="button"], a[href*="/transactions"]') {
            return {
              count: async () => (currentUrl.includes('/orders/sign/') ? 1 : 0),
              nth: () => ({
                isVisible: async () => true,
                innerText: async () => 'Vezi lista tranzactii',
                click: vi.fn(async () => {
                  currentUrl = 'https://george.bcr.ro/#/currentAccount/ACC1/transactions';
                })
              })
            };
          }
          if (sel === 'body') {
            return {
              innerText: async () =>
                submitted
                  ? 'Solicitarea a fost semnata cu succes. Poti verifica statusul in lista de tranzactii.'
                  : ''
            };
          }
          return {
            count: async () => 0,
            first: () => ({
              isVisible: async () => true,
              waitFor: async () => undefined,
              fill: vi.fn(async () => undefined),
              click: async () => {
                if (sel.includes('submit-button')) {
                  submitted = true;
                  currentUrl = 'https://george.bcr.ro/#/orders/sign/2026122523084611';
                  await submitClick();
                }
              },
              innerText: async () => (sel.includes('nav-logout') ? 'Deconectare' : sel.includes('submit-button') ? 'Finalizeaza transferul' : 'Printeaza'),
              getAttribute: async () => null,
              inputValue: async () => {
                if (sel.includes('base-account-input')) return 'RO98RNCB0074029236240001';
                if (sel.includes('amount-input')) return '0,07';
                if (sel.includes('payment-reference-input')) return 'APA/0236/99001122';
                return '';
              }
            })
          };
        }
      } as unknown as Page;

      const supervisor: IBrowserSessionSupervisor = {
        discoverBrowser: () => ({ found: true, browser: 'chrome', executablePath: '/chrome', channel: 'chrome', checkedPaths: [] }),
        launchProfile: async () => ({
          profile: 'bcr-george',
          context: { addInitScript: vi.fn(async () => undefined) } as unknown as BrowserContext,
          page: fakePage,
          browserKind: 'chrome',
          close: vi.fn(async () => undefined)
        }),
        closeProfile: async () => undefined,
        closeAll: async () => undefined,
        isProfileActive: () => true
      };

      const adapter = new BcrGeorgeAdapter({
        supervisor,
        manifestService: loadManifestService(),
        officialPdfPollMs: 5_000,
        settleDelayMs: 5
      });

      const outcome = await adapter.executeSingleTransfer({
        transferId: 'tr-test',
        georgeUserId: 'user1',
        sourceIban: 'RO49AAAA1B31007593840000',
        destinationIban: 'RO98RNCB0074029236240001',
        beneficiaryName: 'BISERICA ADVENTISTA ZIUA SAPTEA CM',
        amountBani: '7',
        paymentReference: 'APA/0236/99001122',
        stagingPdfPath: stagingPdf,
        onStatus: (phase) => phases.push(phase)
      });

      return { outcome, newTransferClick, modifyTransferClick, submitClick, phases };
    };

    // Case 1: unsigned open draft -> clicks "Transfer nou", signs, clicks "Vezi lista tranzactii", captures PDF, emits logging_out + submittedAt/pushExpiresAt
    const okRun = await runScenario(
      'Continua transferul: suma 0,07 RON pe care inca nu l-ai semnat. Poti modifica acest ordin deschis.'
    );
    expect(okRun.newTransferClick).toHaveBeenCalledTimes(1);
    expect(okRun.modifyTransferClick).not.toHaveBeenCalled();
    expect(okRun.submitClick).toHaveBeenCalledTimes(1);
    expect(okRun.outcome.kind).toBe('confirmed');
    if (okRun.outcome.kind === 'confirmed') {
      expect(okRun.outcome.bankOrderId).toBe('DR00000000000001');
      expect(okRun.outcome.submittedAt).toBeTruthy();
      expect(okRun.outcome.pushExpiresAt).toBeTruthy();
      expect(okRun.outcome.balanceBeforeBani).toBe('316664');
      expect(okRun.outcome.balanceAfterBani).toBe('316664');
    }
    expect(okRun.phases).toEqual(['login', 'awaiting_biometric', 'capturing_pdf', 'logging_out']);

    // Case 2: already executed duplicate -> aborts pre-submit without clicking anything
    const dupRun = await runScenario(
      'Transfer similar: acest transfer a fost deja executat si transmis catre beneficiar.'
    );
    expect(dupRun.outcome.kind).toBe('rejected_pre_submit');
    if (dupRun.outcome.kind === 'rejected_pre_submit') {
      expect(dupRun.outcome.errorCode).toBe('DUPLICATE_EXECUTED_TRANSFER');
    }
    expect(dupRun.newTransferClick).not.toHaveBeenCalled();
    expect(dupRun.modifyTransferClick).not.toHaveBeenCalled();
    expect(dupRun.submitClick).not.toHaveBeenCalled();
  });

  it('rejects truncated official PDF downloads and failed Chrome downloads', async () => {
    const dir = makeTempDir('pdf-fail');
    const truncatedPdf = join(dir, 'trunc.pdf');
    const stagingPdf = join(dir, 'staging.pdf');
    writeFileSync(truncatedPdf, Buffer.from('%PDF-1.6 missing eof marker'));

    const runWithDownload = async (failure: string | null) => {
      const fakePage = {
        url: () => 'https://george.bcr.ro/#/overview',
        goto: vi.fn(async () => undefined),
        waitForEvent: vi.fn(async () => ({
          failure: async () => failure,
          path: async () => truncatedPdf,
          saveAs: async () => undefined
        })),
        locator: (sel: string) => {
          if (sel === '[data-order-row]') {
            return {
              count: async () => (submitted && currentUrl === 'https://george.bcr.ro/#/orders' ? 1 : 0)
            };
          }
          if (sel.includes('overview-card-main-action')) {
            return {
              count: async () => 1,
              nth: () => ({ getAttribute: async () => '#/payment-form/currentAccount/ACC1/new-transfer' })
            };
          }
          if (sel.includes('layout-product-info-product-identifier')) {
            return { first: () => ({ waitFor: async () => undefined, innerText: async () => 'RO49AAAA1B31007593840000' }) };
          }
          if (sel.includes('layout-product-info-alias')) {
            return { first: () => ({ innerText: async () => 'Contul meu' }) };
          }
          if (sel.includes('layout-product-info-main-amount')) {
            return { first: () => ({ innerText: async () => '3.166,64 RON' }) };
          }
          if (sel.includes('transaction-list-item-DR00000000000001')) {
            return { first: () => ({ waitFor: async () => undefined, isVisible: async () => true, click: vi.fn(async () => undefined) }) };
          }
          if (sel.includes('[role="dialog"]')) {
            return {
              first: () => ({
                waitFor: async () => undefined,
                innerText: async () =>
                  `Descarca si printeaza\nTranzactia a fost inregistrata\nData: ${new Date().toISOString().slice(0, 10)}\nRO49AAAA1B31007593840000\nRO98RNCB0074029236240001\n0,07 RON\nAPA/0236/99001122`
              })
            };
          }
          return {
            count: async () => 0,
            first: () => ({ waitFor: async () => undefined, isVisible: async () => true, click: vi.fn(async () => undefined), innerText: async () => 'Printeaza' })
          };
        }
      } as unknown as Page;

      const supervisor: IBrowserSessionSupervisor = {
        discoverBrowser: () => ({ found: true, browser: 'chrome', executablePath: '/chrome', channel: 'chrome', checkedPaths: [] }),
        launchProfile: async () => ({
          profile: 'bcr-george',
          context: { addInitScript: vi.fn(async () => undefined) } as unknown as BrowserContext,
          page: fakePage,
          browserKind: 'chrome',
          close: vi.fn(async () => undefined)
        }),
        closeProfile: async () => undefined,
        closeAll: async () => undefined,
        isProfileActive: () => true
      };

      const adapter = new BcrGeorgeAdapter({
        supervisor,
        manifestService: loadManifestService(),
        settleDelayMs: 5
      });

      return adapter.captureOrderPdf({
        georgeUserId: 'user1',
        bankOrderId: 'DR00000000000001',
        stagingPdfPath: stagingPdf,
        expectedModal: {
          sourceIban: 'RO49AAAA1B31007593840000',
          destinationIban: 'RO98RNCB0074029236240001',
          amountBani: '7',
          paymentReference: 'APA/0236/99001122'
        }
      });
    };

    await expect(runWithDownload('NETWORK_FAILED')).rejects.toThrow(/NETWORK_FAILED/);
    await expect(runWithDownload(null)).rejects.toThrow(/%%EOF/);
  });

  it('refuses unverified download when modal dialog text is empty (no silent body fallback)', async () => {
    const dir = makeTempDir('empty-modal');
    const serverPdf = join(dir, 'server.pdf');
    const stagingPdf = join(dir, 'staging.pdf');
    writeFileSync(serverPdf, Buffer.from('%PDF-1.6 ok\n%%EOF\n'));

    const downloadClick = vi.fn(async () => undefined);
    const fakePage = {
      url: () => 'https://george.bcr.ro/#/overview',
      goto: vi.fn(async () => undefined),
      waitForEvent: vi.fn(async () => ({
        failure: async () => null,
        path: async () => serverPdf,
        saveAs: async () => undefined
      })),
      locator: (sel: string) => {
        if (sel.includes('overview-card-main-action')) {
          return {
            count: async () => 1,
            nth: () => ({ getAttribute: async () => '#/payment-form/currentAccount/ACC1/new-transfer' })
          };
        }
        if (sel.includes('layout-product-info-product-identifier')) {
          return { first: () => ({ waitFor: async () => undefined, innerText: async () => 'RO49AAAA1B31007593840000' }) };
        }
        if (sel.includes('layout-product-info-alias')) {
          return { first: () => ({ innerText: async () => 'Contul meu' }) };
        }
        if (sel.includes('layout-product-info-main-amount')) {
          return { first: () => ({ innerText: async () => '3.166,64 RON' }) };
        }
        if (sel.includes('transaction-list-item-DR00000000000001')) {
          return { first: () => ({ waitFor: async () => undefined, isVisible: async () => true, click: vi.fn(async () => undefined) }) };
        }
        if (sel.includes('[role="dialog"]')) {
          return { first: () => ({ waitFor: async () => undefined, innerText: async () => '   ' }) };
        }
        if (sel === 'body') {
          // Contains valid strings that would fool a silent body fallback!
          return {
            innerText: async () =>
              'Tranzactia a fost inregistrata RO49AAAA1B31007593840000 RO98RNCB0074029236240001 0,07 RON APA/0236/99001122'
          };
        }
        return {
          count: async () => 0,
          first: () => ({
            waitFor: async () => undefined,
            isVisible: async () => true,
            click: sel.includes('download-button') ? downloadClick : vi.fn(async () => undefined),
            innerText: async () => 'Printeaza'
          })
        };
      }
    } as unknown as Page;

    let fallbackReached = false;
    const supervisor: IBrowserSessionSupervisor = {
      discoverBrowser: () => ({ found: true, browser: 'chrome', executablePath: '/chrome', channel: 'chrome', checkedPaths: [] }),
      launchProfile: async () => ({
        profile: 'bcr-george',
        context: {
          addInitScript: vi.fn(async () => undefined),
          newCDPSession: async () => {
            fallbackReached = true;
            throw new Error('FALLBACK_REACHED');
          }
        } as unknown as BrowserContext,
        page: fakePage,
        browserKind: 'chrome',
        close: vi.fn(async () => undefined)
      }),
      closeProfile: async () => undefined,
      closeAll: async () => undefined,
      isProfileActive: () => true
    };

    const adapter = new BcrGeorgeAdapter({
      supervisor,
      manifestService: loadManifestService(),
      settleDelayMs: 5
    });

    await expect(
      adapter.captureOrderPdf({
        georgeUserId: 'user1',
        bankOrderId: 'DR00000000000001',
        stagingPdfPath: stagingPdf,
        expectedModal: {
          sourceIban: 'RO49AAAA1B31007593840000',
          destinationIban: 'RO98RNCB0074029236240001',
          amountBani: '7',
          paymentReference: 'APA/0236/99001122'
        }
      })
    ).rejects.toThrow(/modal_empty/);
    expect(downloadClick).not.toHaveBeenCalled();
    expect(fallbackReached).toBe(false);
  });

  it('preserves confirmed bankOrderId (pdfCapturedPath=null) when official PDF download fails after matching DR row', async () => {
    const dir = makeTempDir('confirmed-dr-pdf-fail');
    const stagingPdf = join(dir, 'staging.pdf');
    let currentUrl = 'https://george.bcr.ro/#/overview';
    let submitted = false;

    const fakePage = {
      url: () => currentUrl,
      goto: vi.fn(async (url: string) => {
        currentUrl = url;
      }),
      bringToFront: vi.fn(async () => undefined),
      waitForURL: vi.fn(async () => true),
      waitForEvent: vi.fn(async () => ({
        failure: async () => 'NETWORK_FAILED',
        path: async () => null,
        saveAs: async () => undefined
      })),
      keyboard: { press: vi.fn(async () => undefined) },
      locator: (sel: string) => {
        if (sel.includes('overview-card-main-action')) {
          return { count: async () => 1, nth: () => ({ getAttribute: async () => '#/payment-form/currentAccount/ACC1/new-transfer' }) };
        }
        if (sel.includes('transaction-list-item-DR"')) {
          return {
            count: async () => (submitted ? 1 : 0),
            nth: () => ({
              getAttribute: async () => 'transaction-list-item-DR00000000000001',
              innerText: async () => 'APA/0236/99001122  0,07 RON'
            })
          };
        }
        if (sel.includes('transaction-list-item-DR00000000000001')) {
          return { first: () => ({ waitFor: async () => undefined, isVisible: async () => true, click: vi.fn(async () => undefined) }) };
        }
        if (sel.includes('failed-orders-list')) {
          return { first: () => ({ isVisible: async () => false, innerText: async () => '' }) };
        }
        if (sel.includes('layout-product-info-product-identifier')) {
          return { first: () => ({ waitFor: async () => undefined, innerText: async () => 'RO49AAAA1B31007593840000' }) };
        }
        if (sel.includes('layout-product-info-alias')) {
          return { first: () => ({ innerText: async () => 'Contul meu' }) };
        }
        if (sel.includes('layout-product-info-main-amount')) {
          return { first: () => ({ waitFor: async () => undefined, innerText: async () => '3.166,64 RON' }) };
        }
        if (sel.includes('currency-select')) {
          return { first: () => ({ isVisible: async () => true, innerText: async () => 'RON' }) };
        }
        if (sel.includes('[role="dialog"]')) {
          return {
            count: async () => 0,
            first: () => ({
              waitFor: async () => undefined,
              innerText: async () =>
                `Descarca si printeaza\nTranzactia a fost inregistrata\nData: ${new Date().toISOString().slice(0, 10)}\nRO49AAAA1B31007593840000\nRO98RNCB0074029236240001\n0,07 RON\nAPA/0236/99001122`
            })
          };
        }
        if (sel === 'body') {
          return { innerText: async () => (submitted ? 'Solicitarea a fost semnata cu succes.' : '') };
        }
        return {
          count: async () => 0,
          first: () => ({
            isVisible: async () => true,
            waitFor: async () => undefined,
            fill: vi.fn(async () => undefined),
            click: async () => {
              if (sel.includes('submit-button')) {
                submitted = true;
                currentUrl = 'https://george.bcr.ro/#/currentAccount/ACC1/transactions';
              }
            },
            innerText: async () => (sel.includes('nav-logout') ? 'Deconectare' : sel.includes('submit-button') ? 'Finalizeaza' : 'Printeaza'),
            getAttribute: async () => null,
            inputValue: async () => {
              if (sel.includes('base-account-input')) return 'RO98RNCB0074029236240001';
              if (sel.includes('amount-input')) return '0,07';
              if (sel.includes('payment-reference-input')) return 'APA/0236/99001122';
              return '';
            }
          })
        };
      }
    } as unknown as Page;

    const supervisor: IBrowserSessionSupervisor = {
      discoverBrowser: () => ({ found: true, browser: 'chrome', executablePath: '/chrome', channel: 'chrome', checkedPaths: [] }),
      launchProfile: async () => ({
        profile: 'bcr-george',
        context: { addInitScript: vi.fn(async () => undefined) } as unknown as BrowserContext,
        page: fakePage,
        browserKind: 'chrome',
        close: vi.fn(async () => undefined)
      }),
      closeProfile: async () => undefined,
      closeAll: async () => undefined,
      isProfileActive: () => true
    };

    const adapter = new BcrGeorgeAdapter({
      supervisor,
      manifestService: loadManifestService(),
      officialPdfPollMs: 3_000,
      settleDelayMs: 5
    });

    const outcome = await adapter.executeSingleTransfer({
      transferId: 'tr-pdf-fail',
      georgeUserId: 'user1',
      sourceIban: 'RO49AAAA1B31007593840000',
      destinationIban: 'RO98RNCB0074029236240001',
      beneficiaryName: 'BISERICA ADVENTISTA ZIUA SAPTEA CM',
      amountBani: '7',
      paymentReference: 'APA/0236/99001122',
      stagingPdfPath: stagingPdf
    });

    expect(outcome.kind).toBe('confirmed');
    if (outcome.kind === 'confirmed') {
      expect(outcome.bankOrderId).toBe('DR00000000000001');
      expect(outcome.pdfCapturedPath).toBeNull();
      expect(outcome.pdfErrorMessageRo).toBeTruthy();
      expect(outcome.submittedAt).toBeTruthy();
    }
  });

  it('cleans up temp file and never leaves corrupt stagingPdfPath when saveAs receives truncated PDF', async () => {
    const dir = makeTempDir('saveas-corrupt');
    const stagingPdf = join(dir, 'staging.pdf');
    const { existsSync, readdirSync } = await import('node:fs');

    const fakePage = {
      url: () => 'https://george.bcr.ro/#/overview',
      goto: vi.fn(async () => undefined),
      waitForEvent: vi.fn(async () => ({
        failure: async () => null,
        path: async () => null,
        saveAs: async (target: string) => {
          writeFileSync(target, Buffer.from('%PDF-1.6 truncated without trailer'));
        }
      })),
      locator: (sel: string) => {
        if (sel.includes('overview-card-main-action')) {
          return { count: async () => 1, nth: () => ({ getAttribute: async () => '#/payment-form/currentAccount/ACC1/new-transfer' }) };
        }
        if (sel.includes('layout-product-info-product-identifier')) {
          return { first: () => ({ waitFor: async () => undefined, innerText: async () => 'RO49AAAA1B31007593840000' }) };
        }
        if (sel.includes('layout-product-info-alias')) {
          return { first: () => ({ innerText: async () => 'Contul meu' }) };
        }
        if (sel.includes('layout-product-info-main-amount')) {
          return { first: () => ({ innerText: async () => '3.166,64 RON' }) };
        }
        if (sel.includes('transaction-list-item-DR00000000000001')) {
          return { first: () => ({ waitFor: async () => undefined, isVisible: async () => true, click: vi.fn(async () => undefined) }) };
        }
        if (sel.includes('[role="dialog"]')) {
          return {
            first: () => ({
              waitFor: async () => undefined,
              innerText: async () =>
                `Descarca si printeaza\nTranzactia a fost inregistrata\nData: ${new Date().toISOString().slice(0, 10)}\nRO49AAAA1B31007593840000\nRO98RNCB0074029236240001\n0,07 RON\nAPA/0236/99001122`
            })
          };
        }
        return {
          count: async () => 0,
          first: () => ({ waitFor: async () => undefined, isVisible: async () => true, click: vi.fn(async () => undefined), innerText: async () => 'Printeaza' })
        };
      }
    } as unknown as Page;

    const supervisor: IBrowserSessionSupervisor = {
      discoverBrowser: () => ({ found: true, browser: 'chrome', executablePath: '/chrome', channel: 'chrome', checkedPaths: [] }),
      launchProfile: async () => ({
        profile: 'bcr-george',
        context: { addInitScript: vi.fn(async () => undefined) } as unknown as BrowserContext,
        page: fakePage,
        browserKind: 'chrome',
        close: vi.fn(async () => undefined)
      }),
      closeProfile: async () => undefined,
      closeAll: async () => undefined,
      isProfileActive: () => true
    };

    const adapter = new BcrGeorgeAdapter({
      supervisor,
      manifestService: loadManifestService(),
      settleDelayMs: 5
    });

    await expect(
      adapter.captureOrderPdf({
        georgeUserId: 'user1',
        bankOrderId: 'DR00000000000001',
        stagingPdfPath: stagingPdf,
        expectedModal: {
          sourceIban: 'RO49AAAA1B31007593840000',
          destinationIban: 'RO98RNCB0074029236240001',
          amountBani: '7',
          paymentReference: 'APA/0236/99001122'
        }
      })
    ).rejects.toThrow(/%%EOF/);
    expect(existsSync(stagingPdf)).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('handles post-submit "Continua transferul" popup: aborts with DUPLICATE_EXECUTED_TRANSFER or resubmits once after "Transfer nou"', async () => {
    const dir = makeTempDir('post-submit-dup');
    const serverPdf = join(dir, 'server.pdf');
    const stagingPdf = join(dir, 'staging.pdf');
    writeFileSync(serverPdf, Buffer.from('%PDF-1.6 ok\n%%EOF\n'));

    const runPostSubmitModal = async (modalText: string) => {
      let currentUrl = 'https://george.bcr.ro/#/overview';
      let modalShownAfterSubmit = false;
      let submitCount = 0;
      const newTransferClick = vi.fn(async () => {
        modalShownAfterSubmit = false;
      });
      const fakePage = {
        url: () => currentUrl,
        goto: vi.fn(async (url: string) => {
          currentUrl = url;
        }),
        bringToFront: vi.fn(async () => undefined),
        waitForURL: vi.fn(async () => true),
        waitForEvent: vi.fn(async () => ({
          failure: async () => null,
          path: async () => serverPdf,
          saveAs: async () => undefined
        })),
        keyboard: { press: vi.fn(async () => undefined) },
        locator: (sel: string) => {
          if (sel === '[role="dialog"], .modal, [class*="modal"]') {
            return {
              count: async () => (modalShownAfterSubmit ? 1 : 0),
              nth: () => ({
                isVisible: async () => modalShownAfterSubmit,
                innerText: async () => modalText,
                waitFor: async () => undefined,
                locator: () => ({
                  count: async () => 1,
                  nth: () => ({
                    isVisible: async () => modalShownAfterSubmit,
                    innerText: async () => 'Transfer nou',
                    click: newTransferClick
                  })
                })
              }),
              first: () => ({
                waitFor: async () => undefined,
                innerText: async () =>
                  `Descarca si printeaza\nTranzactia a fost inregistrata\nData: ${new Date().toISOString().slice(0, 10)}\nRO49AAAA1B31007593840000\nRO98RNCB0074029236240001\n0,07 RON\nAPA/0236/99001122`
              })
            };
          }
          if (sel === '[data-order-row]') {
            return {
              count: async () => (submitted && currentUrl === 'https://george.bcr.ro/#/orders' ? 1 : 0)
            };
          }
          if (sel.includes('overview-card-main-action')) {
            return { count: async () => 1, nth: () => ({ getAttribute: async () => '#/payment-form/currentAccount/ACC1/new-transfer' }) };
          }
          if (sel.includes('transaction-list-item-DR"')) {
            return {
              count: async () => (submitCount >= 2 ? 1 : 0),
              nth: () => ({
                getAttribute: async () => 'transaction-list-item-DR00000000000001',
                innerText: async () => 'APA/0236/99001122  0,07 RON'
              })
            };
          }
          if (sel.includes('transaction-list-item-DR00000000000001')) {
            return { first: () => ({ waitFor: async () => undefined, isVisible: async () => true, click: vi.fn(async () => undefined) }) };
          }
          if (sel.includes('failed-orders-list')) {
            return { first: () => ({ isVisible: async () => false, innerText: async () => '' }) };
          }
          if (sel.includes('layout-product-info-product-identifier')) {
            return { first: () => ({ waitFor: async () => undefined, innerText: async () => 'RO49AAAA1B31007593840000' }) };
          }
          if (sel.includes('layout-product-info-alias')) {
            return { first: () => ({ innerText: async () => 'Contul meu' }) };
          }
          if (sel.includes('layout-product-info-main-amount')) {
            return { first: () => ({ waitFor: async () => undefined, innerText: async () => '3.166,64 RON' }) };
          }
          if (sel.includes('currency-select')) {
            return { first: () => ({ isVisible: async () => true, innerText: async () => 'RON' }) };
          }
          if (sel === 'body') {
            return { innerText: async () => (submitCount >= 2 ? 'Solicitarea a fost semnata cu succes.' : '') };
          }
          return {
            count: async () => 0,
            first: () => ({
              isVisible: async () => true,
              waitFor: async () => undefined,
              fill: vi.fn(async () => undefined),
              click: async () => {
                if (sel.includes('submit-button')) {
                  submitCount++;
                  if (submitCount === 1) {
                    modalShownAfterSubmit = true;
                  } else {
                    currentUrl = 'https://george.bcr.ro/#/currentAccount/ACC1/transactions';
                  }
                }
              },
              innerText: async () => (sel.includes('nav-logout') ? 'Deconectare' : sel.includes('submit-button') ? 'Finalizeaza' : 'Printeaza'),
              getAttribute: async () => null,
              inputValue: async () => {
                if (sel.includes('base-account-input')) return 'RO98RNCB0074029236240001';
                if (sel.includes('amount-input')) return '0,07';
                if (sel.includes('payment-reference-input')) return 'APA/0236/99001122';
                return '';
              }
            })
          };
        }
      } as unknown as Page;

      const supervisor: IBrowserSessionSupervisor = {
        discoverBrowser: () => ({ found: true, browser: 'chrome', executablePath: '/chrome', channel: 'chrome', checkedPaths: [] }),
        launchProfile: async () => ({
          profile: 'bcr-george',
          context: { addInitScript: vi.fn(async () => undefined) } as unknown as BrowserContext,
          page: fakePage,
          browserKind: 'chrome',
          close: vi.fn(async () => undefined)
        }),
        closeProfile: async () => undefined,
        closeAll: async () => undefined,
        isProfileActive: () => true
      };

      const manifest = loadManifestService().getManifest();
      manifest.george.ordersRow = ['[data-order-row]'];
      const adapter = new BcrGeorgeAdapter({
        supervisor,
        manifestService: {
          getManifest: () => manifest,
          getSourceInfo: () => ({ version: manifest.manifestVersion, source: 'bundled' }),
          refreshFromRemote: async () => ({ updated: false, version: manifest.manifestVersion }),
          verifyRawManifest: () => manifest
        },
        officialPdfPollMs: 3_000,
        settleDelayMs: 5
      });

      const outcome = await adapter.executeSingleTransfer({
        transferId: 'tr-post-dup',
        georgeUserId: 'user1',
        sourceIban: 'RO49AAAA1B31007593840000',
        destinationIban: 'RO98RNCB0074029236240001',
        beneficiaryName: 'BISERICA ADVENTISTA ZIUA SAPTEA CM',
        amountBani: '7',
        paymentReference: 'APA/0236/99001122',
        stagingPdfPath: stagingPdf
      });
      return { outcome, submitCount, newTransferClick };
    };

    const dupAbort = await runPostSubmitModal('Transfer similar deja executat si transmis.');
    expect(dupAbort.outcome.kind).toBe('unknown_pending_reconcile');
    if (dupAbort.outcome.kind === 'unknown_pending_reconcile') {
      expect(dupAbort.outcome.errorCode).toBe('POST_SUBMIT_DUPLICATE_AMBIGUOUS');
    }
    expect(dupAbort.submitCount).toBe(1);

    // CRITICAL (Astra 5.5): After submitAttempted=true, even an unsigned draft popup MUST NOT
    // auto-click "Transfer nou" or re-submit — it locks in unknown_pending_reconcile!
    const dupPostSubmit = await runPostSubmitModal(
      'Continua transferul: suma 0,07 RON pe care inca nu l-ai semnat.'
    );
    expect(dupPostSubmit.newTransferClick).toHaveBeenCalledTimes(0);
    expect(dupPostSubmit.submitCount).toBe(1);
    expect(dupPostSubmit.outcome.kind).toBe('unknown_pending_reconcile');
    if (dupPostSubmit.outcome.kind === 'unknown_pending_reconcile') {
      expect(dupPostSubmit.outcome.errorCode).toBe('POST_SUBMIT_DUPLICATE_AMBIGUOUS');
    }
  });

  it('completes immediately (< 1000ms) when "Vezi lista tranzactii" navigates to #/orders and skips click when already on #/orders', async () => {
    const runScenario = async (opts: { startUrlAfterSubmit: string; expectClick: boolean }) => {
      const dir = makeTempDir('george-orders-redirect');
      const tempDownloaded = join(dir, 'server.pdf');
      const stagingPdf = join(dir, 'staging.pdf');
      writeFileSync(tempDownloaded, Buffer.from('%PDF-1.6 official server pdf after orders redirect\n%%EOF\n'));

      let currentUrl = 'https://george.bcr.ro/#/overview';
      let submitted = false;
      const viewTxClick = vi.fn(async () => {
        currentUrl = 'https://george.bcr.ro/#/orders';
      });
      const waitForURL = vi.fn(async (matcher: RegExp | ((u: URL) => boolean), options?: { timeout?: number }) => {
        const deadline = Date.now() + (options?.timeout ?? 5_000);
        const matches = (): boolean => {
          if (matcher instanceof RegExp) return matcher.test(currentUrl);
          return matcher(new URL(currentUrl));
        };
        while (Date.now() < deadline) {
          if (matches()) return;
          await new Promise((r) => setTimeout(r, 20));
        }
        throw new Error(`waitForURL timed out on ${currentUrl}`);
      });

      const fakePage = {
        url: () => currentUrl,
        goto: vi.fn(async (u: string) => {
          currentUrl = u;
        }),
        bringToFront: vi.fn(async () => undefined),
        waitForURL,
        waitForEvent: vi.fn(async (ev: string) => {
          if (ev === 'download') {
            return {
              path: async () => tempDownloaded,
              saveAs: async () => undefined,
              failure: async () => null
            };
          }
          throw new Error(`unexpected event ${ev}`);
        }),
        locator: (sel: string) => {
          if (sel === 'button, a[role="button"], a[href*="/transactions"]') {
            return {
              count: async () => (submitted && currentUrl.includes('/orders/sign/') ? 1 : 0),
              nth: () => ({
                isVisible: async () => true,
                innerText: async () => 'Vezi lista tranzactii',
                click: viewTxClick
              })
            };
          }
          if (sel === '[data-order-row]') {
            return {
              count: async () => (submitted && currentUrl === 'https://george.bcr.ro/#/orders' ? 1 : 0)
            };
          }
          if (sel.includes('overview-card-main-action')) {
            return {
              count: async () => 1,
              nth: () => ({ getAttribute: async () => '#/payment-form/currentAccount/ACC1/new-transfer' })
            };
          }
          if (sel.includes('[role="dialog"]')) {
            return {
              count: async () => (currentUrl.includes('/transactions') ? 1 : 0),
              first: () => ({
                isVisible: async () => currentUrl.includes('/transactions'),
                innerText: async () =>
                  `Descarca si printeaza\nTranzactia a fost inregistrata\nData: ${new Date().toISOString().slice(0, 10)}\nRO49AAAA1B31007593840000\nRO98RNCB0074029236240001\n1,58 RON\nAPA/0236/24891500`
              })
            };
          }
          if (sel.includes('transaction-list-item-DR"')) {
            const onTx = currentUrl.includes('/transactions');
            return {
              count: async () => (submitted && onTx ? 1 : 0),
              nth: () => ({
                getAttribute: async () => 'transaction-list-item-DR00000000000002',
                innerText: async () => 'APA/0236/24891500  1,58 RON'
              })
            };
          }
          if (sel.includes('transaction-list-item-DR00000000000002')) {
            return {
              first: () => ({
                waitFor: async () => undefined,
                isVisible: async () => true,
                click: vi.fn(async () => undefined)
              })
            };
          }
          if (sel.includes('failed-orders-list')) {
            return { first: () => ({ isVisible: async () => false, innerText: async () => '' }) };
          }
          if (sel.includes('layout-product-info-product-identifier')) {
            return { first: () => ({ waitFor: async () => undefined, innerText: async () => 'RO49AAAA1B31007593840000' }) };
          }
          if (sel.includes('layout-product-info-alias')) {
            return { first: () => ({ innerText: async () => 'Contul meu' }) };
          }
          if (sel.includes('layout-product-info-main-amount')) {
            return { first: () => ({ waitFor: async () => undefined, innerText: async () => '3.166,64 RON' }) };
          }
          if (sel.includes('currency-select')) {
            return { first: () => ({ isVisible: async () => true, innerText: async () => 'RON' }) };
          }
          if (sel === 'body') {
            return { innerText: async () => (submitted ? 'Solicitarea a fost semnata cu succes.' : '') };
          }
          return {
            count: async () => 0,
            first: () => ({
              isVisible: async () => true,
              waitFor: async () => undefined,
              fill: vi.fn(async () => undefined),
              click: async () => {
                if (sel.includes('nav-logout')) {
                  currentUrl = 'https://login.bcr.ro/users/login';
                } else if (sel.includes('submit-button')) {
                  submitted = true;
                  currentUrl = opts.startUrlAfterSubmit;
                }
              },
              innerText: async () =>
                sel.includes('nav-logout')
                  ? 'Deconectare'
                  : sel.includes('submit-button')
                    ? 'Finalizeaza'
                    : 'Printeaza',
              getAttribute: async () => null,
              inputValue: async () => {
                if (sel.includes('base-account-input')) return 'RO98RNCB0074029236240001';
                if (sel.includes('amount-input')) return '1,58';
                if (sel.includes('payment-reference-input')) return 'APA/0236/24891500';
                return '';
              }
            })
          };
        }
      } as unknown as Page;

      const supervisor: IBrowserSessionSupervisor = {
        discoverBrowser: () => ({ found: true, browser: 'chrome', executablePath: '/chrome', channel: 'chrome', checkedPaths: [] }),
        launchProfile: async () => ({
          profile: 'bcr-george',
          context: { addInitScript: vi.fn(async () => undefined) } as unknown as BrowserContext,
          page: fakePage,
          browserKind: 'chrome',
          close: vi.fn(async () => undefined)
        }),
        closeProfile: async () => undefined,
        closeAll: async () => undefined,
        isProfileActive: () => true
      };

      const manifest = loadManifestService().getManifest();
      manifest.george.ordersRow = ['[data-order-row]'];
      const adapter = new BcrGeorgeAdapter({
        supervisor,
        manifestService: {
          getManifest: () => manifest,
          getSourceInfo: () => ({ version: manifest.manifestVersion, source: 'bundled' }),
          refreshFromRemote: async () => ({ updated: false, version: manifest.manifestVersion }),
          verifyRawManifest: () => manifest
        },
        officialPdfPollMs: 3_000,
        settleDelayMs: 5
      });

      const startedAt = Date.now();
      const outcome = await adapter.executeSingleTransfer({
        transferId: 'tr-orders-fast',
        georgeUserId: 'user1',
        sourceIban: 'RO49AAAA1B31007593840000',
        destinationIban: 'RO98RNCB0074029236240001',
        beneficiaryName: 'BISERICA ADVENTISTA ZIUA SAPTEA CM',
        amountBani: '158',
        paymentReference: 'APA/0236/24891500',
        stagingPdfPath: stagingPdf
      });
      const elapsedMs = Date.now() - startedAt;

      expect(outcome.kind).toBe('confirmed');
      if (outcome.kind === 'confirmed') {
        expect(outcome.bankOrderId).toBe('DR00000000000002');
        expect(outcome.proofCaptureMethod).toBe('official_bcr_server_pdf');
        expect(outcome.modalDomVerified).toBe(true);
      }
      expect(elapsedMs).toBeLessThan(1_000);
      expect(viewTxClick).toHaveBeenCalledTimes(opts.expectClick ? 1 : 0);
    };

    // Case 1: Signed screen -> "Vezi lista tranzactii" transitions to #/orders (must NOT stall 10s!)
    await runScenario({
      startUrlAfterSubmit: 'https://george.bcr.ro/#/orders/sign/SIGN1',
      expectClick: true
    });

    // Case 2: Already redirected to #/orders -> skip "Vezi lista tranzactii" click completely (0ms wasted!)
    await runScenario({
      startUrlAfterSubmit: 'https://george.bcr.ro/#/orders',
      expectClick: false
    });
  });
});

// ---------------------------------------------------------------------------
// Astra v0.1.1 Audit Regression Suite — Centralized Transaction Matcher (5.1–5.3, A01–A13)
// ---------------------------------------------------------------------------

describe('transaction-matcher strict financial rules (Astra 5.1–5.3, A01–A13)', () => {
  const SRC = 'RO49AAAA1B31007593840000';
  const DST = 'RO98RNCB0074029236240001';
  const REF = 'APA/0236/99001122';

  it('rejects substring amount collisions (100 vs 1.100, 1,58 vs 11,58, 0,07 vs 10,07) and foreign currencies', () => {
    // A01, A02, A03
    expect(hasExactRonAmount('Suma -1.100,00 RON', '10000')).toBe(false);
    expect(hasExactRonAmount('Suma -1 100,00 RON', '10000')).toBe(false);
    expect(hasExactRonAmount('Suma -11,58 RON', '158')).toBe(false);
    expect(hasExactRonAmount('Suma -10,07 RON', '7')).toBe(false);
    // A13: valid formatting variants
    expect(hasExactRonAmount('Suma -1.100,00 RON', '110000')).toBe(true);
    expect(hasExactRonAmount('Suma 1 100,00 RON', '110000')).toBe(true);
    expect(hasExactRonAmount('Suma 1,100.00 RON', '110000')).toBe(true);
    expect(hasExactRonAmount('Suma 1,100.00 RON', '10000')).toBe(false);
    expect(hasExactRonAmount('Factura 2\n100,00 RON', '10000')).toBe(true);
    expect(hasExactRonAmount('Factura 2\n100,00 RON', '210000')).toBe(false);
    expect(hasExactRonAmount('Suma 100,00 RON', '10000')).toBe(true);
    expect(hasExactRonAmount('Suma 1,58 RON', '158')).toBe(true);
    expect(hasExactRonAmount('Suma 0,07 RON', '7')).toBe(true);
    // A12: foreign currency rejected
    expect(hasExactRonAmount('Suma -100,00 EUR', '10000')).toBe(false);
    expect(hasExactRonAmount('Suma -100,00 USD', '10000')).toBe(false);
    expect(extractCurrencyAmounts('1.100,00 RON si 50,00 EUR').map((x) => [x.absBani, x.currency])).toEqual([
      [110000n, 'RON'],
      [5000n, 'EUR']
    ]);
  });

  it('enforces bounded reference matching (A04, A05)', () => {
    expect(hasExactBoundedReference('Detalii: APA/0236/99001122', 'APA/0236/2489')).toBe(false);
    expect(hasExactBoundedReference('Detalii: APA/0236/99001122', REF)).toBe(true);
    expect(hasExactBoundedReference('Detalii: ENGIE/0236/999999', REF)).toBe(false);
    expect(hasExactBoundedReference('Detalii: APA/0236/99001122', '')).toBe(false);
  });

  it('rejects negative/unexecuted/unknown statuses before positive checks (A10, A11, Astra 5.2)', () => {
    expect(classifyBankStatusText('Tranzactie neexecutata')).toBe('negative_rejected');
    expect(classifyBankStatusText('Plata neprocesata')).toBe('negative_rejected');
    expect(classifyBankStatusText('Ordin respins')).toBe('negative_rejected');
    expect(classifyBankStatusText('In asteptare aprobare')).toBe('pending_unsigned');
    expect(classifyBankStatusText('Status neclar')).toBe('unknown');
    expect(classifyBankStatusText('Tranzactia a fost inregistrata.')).toBe('confirmed_positive');

    const badModal =
      `Titular ${SRC}\nPartener ${DST}\n-100,00 RON\n${REF}\nTranzactie neexecutata`;
    const badRes = verifyOfficialModalDom(badModal, {
      sourceIban: SRC,
      destinationIban: DST,
      amountBani: '10000',
      paymentReference: REF
    });
    expect(badRes.ok).toBe(false);
    expect(badRes.mismatches).toContain('status_rejected');
    expect(badRes.diagnosticCode).toBe('MODAL_STATUS_REJECTED');
  });

  it('enforces IBAN role order (Titular vs Partener) and rejects swapped IBANs (A06)', () => {
    const swapped =
      `Titular ${DST}\nPartener ${SRC}\n-100,00 RON\n${REF}\nTranzactia a fost inregistrata`;
    const res = verifyOfficialModalDom(swapped, {
      sourceIban: SRC,
      destinationIban: DST,
      amountBani: '10000',
      paymentReference: REF
    });
    expect(res.ok).toBe(false);
    expect(res.mismatches).toContain('source_iban');
    expect(res.mismatches).toContain('destination_iban');

    const valid =
      `Titular ${SRC}\nPartener ${DST}\n-100,00 RON\n${REF}\nTranzactia a fost inregistrata`;
    expect(
      verifyOfficialModalDom(valid, {
        sourceIban: SRC,
        destinationIban: DST,
        amountBani: '10000',
        paymentReference: REF
      })
    ).toMatchObject({ ok: true, mismatches: [], detailedStatus: 'registered' });

    // 1.100,00 RON modal MUST NOT match expected 100,00 RON
    const wrongAmt =
      `Titular ${SRC}\nPartener ${DST}\n-1.100,00 RON\n${REF}\nTranzactia a fost inregistrata`;
    expect(
      verifyOfficialModalDom(wrongAmt, {
        sourceIban: SRC,
        destinationIban: DST,
        amountBani: '10000',
        paymentReference: REF
      }).mismatches
    ).toContain('amount');
  });

  it('strictly validates debit rows, legacy #/orders rows, and failed-order entries (A08, A09)', () => {
    expect(matchDebitTransactionRow(`-1.100,00 RON ${REF}`, { paymentReference: REF, amountBani: '10000' })).toBe(
      false
    );
    expect(matchDebitTransactionRow(`-100,00 RON ${REF} Respins`, { paymentReference: REF, amountBani: '10000' })).toBe(
      false
    );
    expect(matchDebitTransactionRow(`-100,00 RON ${REF}`, { paymentReference: REF, amountBani: '10000' })).toBe(false);
    expect(
      matchDebitTransactionRow(
        `-100,00 RON ${REF}`,
        { paymentReference: REF, amountBani: '10000' },
        { allowUnlabeledCollapsedRow: true }
      )
    ).toBe(true);
    expect(
      matchDebitTransactionRow(`-100,00 RON ${REF} Tranzactia a fost inregistrata`, {
        paymentReference: REF,
        amountBani: '10000'
      })
    ).toBe(true);

    expect(
      matchLegacyOrderRow(`BISERICA ADVENTISTA ZIUA SAPTEA CM ${REF} -100,00 RON Transmis`, {
        paymentReference: REF,
        amountBani: '10000',
        beneficiaryName: 'BISERICA ADVENTISTA ZIUA SAPTEA CM',
        destinationIban: DST
      })
    ).toBe(true);
    // Unrelated reference or pending status MUST fail
    expect(
      matchLegacyOrderRow(`ALTA PLATA OTHER/REF -100,00 RON Transmis`, {
        paymentReference: REF,
        amountBani: '10000',
        beneficiaryName: 'BISERICA ADVENTISTA ZIUA SAPTEA CM',
        destinationIban: DST
      })
    ).toBe(false);
    expect(
      matchLegacyOrderRow(`BISERICA ADVENTISTA ZIUA SAPTEA CM ${REF} -100,00 RON Salvat`, {
        paymentReference: REF,
        amountBani: '10000',
        beneficiaryName: 'BISERICA ADVENTISTA ZIUA SAPTEA CM',
        destinationIban: DST
      })
    ).toBe(false);

    // Failed orders require BOTH exact reference AND exact BigInt RON amount
    expect(matchFailedOrderText(`Respins ${REF} -100,00 RON`, { paymentReference: REF, amountBani: '10000' })).toBe(
      true
    );
    expect(matchFailedOrderText(`Respins ${REF} -1.100,00 RON`, { paymentReference: REF, amountBani: '10000' })).toBe(
      false
    );
  });

  it('aborts safely with 0 submit clicks when onBeforeSubmit durable persistence throws (B01)', async () => {
    const dir = makeTempDir('george-intent-fail');
    let submitClicks = 0;
    const makeLoc = (overrides: Record<string, unknown> = {}) => ({
      first: () => makeLoc(overrides),
      nth: () => makeLoc(overrides),
      count: async () => 0,
      isVisible: async () => true,
      isDisabled: async () => false,
      waitFor: async () => undefined,
      click: async () => undefined,
      fill: async () => undefined,
      innerText: async () => '',
      getAttribute: async () => null,
      inputValue: async () => '',
      ...overrides
    });

    const fakePage = {
      url: () => 'https://george.bcr.ro/#/overview',
      isClosed: () => false,
      bringToFront: async () => undefined,
      goto: async () => undefined,
      locator: (sel: string) => {
        if (sel.includes('overview-card-main-action')) {
          return {
            count: async () => 1,
            nth: () => ({ getAttribute: async () => '#/payment-form/currentAccount/ACC1/new-transfer' })
          };
        }
        if (sel.includes('product-identifier')) return makeLoc({ innerText: async () => SRC });
        if (sel.includes('main-amount')) return makeLoc({ innerText: async () => '500,00 RON' });
        if (sel.includes('transaction-list-item-DR')) return { count: async () => 0, nth: () => makeLoc() };
        if (sel.includes('receiver-name-input')) return makeLoc({ inputValue: async () => 'BISERICA' });
        if (sel.includes('base-account-input')) return makeLoc({ inputValue: async () => DST });
        if (sel.includes('amount-input')) return makeLoc({ inputValue: async () => '0,07' });
        if (sel.includes('payment-reference-input')) return makeLoc({ inputValue: async () => REF });
        if (sel.includes('submit-button')) {
          return makeLoc({
            innerText: async () => 'Finalizeaza transferul',
            click: async () => {
              submitClicks++;
            }
          });
        }
        if (sel.includes('currency-select')) return makeLoc({ innerText: async () => 'RON' });
        return makeLoc({ isVisible: async () => false });
      }
    } as unknown as Page;

    const adapter = new BcrGeorgeAdapter({
      supervisor: {
        discoverBrowser: () => ({ found: true, browser: 'chrome', executablePath: '/chrome', channel: 'chrome', checkedPaths: [] }),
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
      settleDelayMs: 5
    });

    const outcome = await adapter.executeSingleTransfer({
      transferId: 'tr-persist-fail',
      georgeUserId: 'user1',
      sourceIban: SRC,
      destinationIban: DST,
      beneficiaryName: 'BISERICA',
      amountBani: '7',
      paymentReference: REF,
      stagingPdfPath: join(dir, 'staging.pdf'),
      onBeforeSubmit: () => {
        throw new Error('SQLITE_FULL');
      }
    });

    expect(outcome.kind).toBe('aborted');
    if (outcome.kind === 'aborted') {
      expect(outcome.errorCode).toBe('INTENT_PERSIST_FAILED');
    }
    expect(submitClicks).toBe(0);
  });

  it('refuses blind single-new-order confirmation on #/orders when row belongs to another payment (A09, Astra 5.3)', async () => {
    const dir = makeTempDir('george-unrelated-order');
    const makeLoc = (overrides: Record<string, unknown> = {}) => ({
      first: () => makeLoc(overrides),
      nth: () => makeLoc(overrides),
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
    });

    const fakePage = {
      url: () => 'https://george.bcr.ro/#/overview',
      isClosed: () => false,
      goto: async () => undefined,
      locator: (sel: string) => {
        if (sel.includes('overview-card-main-action')) {
          return {
            count: async () => 1,
            nth: () => ({ getAttribute: async () => '#/payment-form/currentAccount/ACC1/new-transfer' })
          };
        }
        if (sel.includes('product-identifier')) return makeLoc({ isVisible: async () => true, innerText: async () => SRC });
        if (sel.includes('main-amount')) return makeLoc({ isVisible: async () => true, innerText: async () => '500,00 RON' });
        if (sel.includes('transaction-list-item-DR')) return { first: () => makeLoc(), count: async () => 0, nth: () => makeLoc() };
        if (sel.includes('order-row') || sel.includes('orders-list') || sel.includes('data-order-id')) {
          return {
            first: () =>
              makeLoc({
                getAttribute: async (name: string) => (name === 'data-order-id' ? 'ORD-UNRELATED-99' : null),
                innerText: async () => 'ALTA PLATA OTHER/REF/999 -500,00 RON Transmis'
              }),
            count: async () => 1,
            nth: () =>
              makeLoc({
                getAttribute: async (name: string) => (name === 'data-order-id' ? 'ORD-UNRELATED-99' : null),
                innerText: async () => 'ALTA PLATA OTHER/REF/999 -500,00 RON Transmis'
              })
          };
        }
        return makeLoc();
      }
    } as unknown as Page;

    const adapter = new BcrGeorgeAdapter({
      supervisor: {
        discoverBrowser: () => ({ found: true, browser: 'chrome', executablePath: '/chrome', channel: 'chrome', checkedPaths: [] }),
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
      settleDelayMs: 5
    });

    const reconciled = await adapter.reconcileOrder({
      georgeUserId: 'user1',
      sourceIban: SRC,
      destinationIban: DST,
      amountBani: '10000',
      paymentReference: REF,
      preSubmitOrderIds: [],
      balanceBeforeBani: '50000',
      pushExpiresAt: new Date(Date.now() - 60_000).toISOString()
    });
    expect(reconciled.outcome).toBe('still_unknown');
    expect(dir).toBeTruthy();
  });
});

describe('v0.1.2-safety Stream 1 regressions', () => {
  const SRC = 'RO49AAAA1B31007593840000';
  const OTHER_RON = 'RO66BTRL01201203456789XX'.replace('XX', '00');
  const DST = 'RO98RNCB0074029236240001';
  const REF = 'APA/0236/99001122';

  const makeLoc = (overrides: Record<string, unknown> = {}) => ({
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
  });

  it('classifies negated executions, instant label, and pending phrases safely', () => {
    expect(classifyBankStatusText('Plata nu a fost executată')).toBe('negative_rejected');
    expect(classifyBankStatusText('Plata nu s-a procesat')).toBe('negative_rejected');
    expect(classifyBankStatusText('Nu este aprobată')).toBe('negative_rejected');
    expect(classifyBankStatusText('Eroare la transmiterea ordinului')).toBe('negative_rejected');
    expect(classifyBankStatusText('Ordin expirat')).toBe('negative_rejected');
    expect(classifyBankStatusText('Fonduri insuficiente')).toBe('negative_rejected');
    expect(classifyBankStatusText('Limita depășită')).toBe('negative_rejected');
    expect(classifyBankStatusText('Plată instant')).toBe('unknown');
    expect(classifyBankStatusText('In curs de procesare')).toBe('pending_unsigned');
    expect(classifyBankStatusText('În curs de aprobare')).toBe('pending_unsigned');
    expect(classifyBankStatusText('Tranzacția a fost înregistrată')).toBe('confirmed_positive');
  });

  it('distinguishes debit amounts from balance context and incoming credits', () => {
    expect(hasExactDebitRonAmount('-500,00 RON  Sold: 100,00 RON', '10000')).toBe(false);
    expect(hasExactDebitRonAmount('-500,00 RON  Sold disponibil: 100,00 RON', '10000')).toBe(false);
    expect(hasExactDebitRonAmount('+100,00 RON Incasare', '10000')).toBe(false);
    expect(hasExactDebitRonAmount('Sold: 100,00 RON', '10000')).toBe(false);
    expect(hasExactDebitRonAmount('-100,00 RON  Sold: 1.500,00 RON', '10000')).toBe(true);
    expect(hasExactDebitRonAmount('\u2212100,00 RON', '10000')).toBe(true);
    expect(hasExactDebitRonAmount('100,00 RON', '10000')).toBe(true);
    expect(hasExactDebitRonAmount('-1.100,00 RON', '10000')).toBe(false);

    // matchDebitTransactionRow rejects unknown status by default, and rejects pending/rejected even when pre-filtering
    expect(matchDebitTransactionRow(`-100,00 RON ${REF}`, { paymentReference: REF, amountBani: '10000' })).toBe(false);
    expect(
      matchDebitTransactionRow(
        `In curs de procesare -100,00 RON ${REF}`,
        { paymentReference: REF, amountBani: '10000' },
        { allowUnlabeledCollapsedRow: true }
      )
    ).toBe(false);
    expect(
      matchDebitTransactionRow(
        `Plata nu a fost executată -100,00 RON ${REF}`,
        { paymentReference: REF, amountBani: '10000' },
        { allowUnlabeledCollapsedRow: true }
      )
    ).toBe(false);
    expect(
      matchDebitTransactionRow(`Inregistrata +100,00 RON ${REF}`, { paymentReference: REF, amountBani: '10000' })
    ).toBe(false);
  });

  it('prevents cross-row failed-order mashups and enforces per-row uniqueness', () => {
    const crossRowBlob = `Respins ${REF} -500,00 RON\nRespins ALTA/REF -100,00 RON`;
    expect(matchFailedOrderText(crossRowBlob, { paymentReference: REF, amountBani: '10000' })).toBe(false);
    expect(
      matchFailedOrderText(`Respins ${REF} -500,00 RON -100,00 RON`, { paymentReference: REF, amountBani: '10000' })
    ).toBe(false);

    const isolatedRows = [`Respins ${REF} -500,00 RON`, `Respins ALTA/REF -100,00 RON`];
    expect(matchFailedOrderRows(isolatedRows, { paymentReference: REF, amountBani: '10000' })).toEqual({
      kind: 'none'
    });
    expect(matchFailedOrderRow(isolatedRows[0]!, { paymentReference: REF, amountBani: '50000' })).toBe(true);

    expect(
      matchFailedOrderRows(
        [`Respins ${REF} -100,00 RON`, `Respins ${REF} -100,00 RON`],
        { paymentReference: REF, amountBani: '10000' }
      )
    ).toEqual({ kind: 'ambiguous', matchCount: 2 });

    expect(
      matchFailedOrderRows(
        [`Respins ${REF} -100,00 RON`, `Respins ALTA/REF -50,00 RON`],
        { paymentReference: REF, amountBani: '10000' }
      )
    ).toMatchObject({ kind: 'unique', index: 0 });
  });

  it('enforces A07 time-window matching across ISO, dotted, and Romanian short/long month formats', () => {
    const submittedAt = '2026-12-24T10:15:00.000Z';
    const now = '2026-12-25T10:00:00.000Z';

    expect(matchesTimeWindow('2026-12-24', { submittedAt, now })).toBe(true);
    expect(matchesTimeWindow('24.12.2026', { submittedAt, now })).toBe(true);
    expect(matchesTimeWindow('25/12/2026', { submittedAt, now })).toBe(true);
    expect(matchesTimeWindow('24. dec', { submittedAt, now })).toBe(true);
    expect(matchesTimeWindow('24. dec 2026', { submittedAt, now })).toBe(true);
    expect(matchesTimeWindow('24 decembrie 2026', { submittedAt, now })).toBe(true);
    expect(matchesTimeWindow('10.12.2026', { submittedAt, now })).toBe(false);
    expect(matchesTimeWindow('2026-11-24', { submittedAt, now })).toBe(false);
    expect(matchesTimeWindow('15. noi 2026', { submittedAt, now })).toBe(false);

    expect(
      matchDebitTransactionRow(`10.12.2026 Transmis -100,00 RON ${REF}`, {
        paymentReference: REF,
        amountBani: '10000',
        submittedAt,
        now
      })
    ).toBe(false);
    expect(
      matchLegacyOrderRow(`10.12.2026 BISERICA ${REF} -100,00 RON Transmis`, {
        paymentReference: REF,
        amountBani: '10000',
        beneficiaryName: 'BISERICA',
        destinationIban: DST,
        submittedAt,
        now
      })
    ).toBe(false);
    expect(
      matchFailedOrderRow(`10.12.2026 Respins ${REF} -100,00 RON`, {
        paymentReference: REF,
        amountBani: '10000',
        submittedAt,
        now
      })
    ).toBe(false);

    const oldModal = `Tranzactia a fost inregistrata\nData: 10.12.2026\nTitular: ${SRC}\nPartener: ${DST}\nSuma: -100,00 RON\nReferinta: ${REF}`;
    expect(
      verifyOfficialModalDom(oldModal, {
        sourceIban: SRC,
        destinationIban: DST,
        amountBani: '10000',
        paymentReference: REF,
        submittedAt,
        now
      }).mismatches
    ).toContain('date_out_of_window');
  });

  it('refuses A14 source-account substitution in executeSingleTransfer, reconcileOrder, and captureOrderPdf', async () => {
    const dir = makeTempDir('a14-missing-source');
    const visitedUrls: string[] = [];
    let currentUrl = 'https://george.bcr.ro/#/overview';

    const fakePage = {
      url: () => currentUrl,
      isClosed: () => false,
      goto: async (u: string) => {
        visitedUrls.push(u);
        currentUrl = u;
      },
      locator: (sel: string) => {
        if (sel.includes('overview-card-main-action')) {
          return {
            count: async () => 1,
            nth: () => ({ getAttribute: async () => '#/payment-form/currentAccount/ACC_OTHER/new-transfer' })
          };
        }
        if (sel.includes('product-identifier')) {
          return makeLoc({ isVisible: async () => true, innerText: async () => OTHER_RON });
        }
        if (sel.includes('main-amount')) {
          return makeLoc({ isVisible: async () => true, innerText: async () => '900,00 RON' });
        }
        if (sel.includes('transaction-list-item-DR')) {
          return {
            count: async () => 1,
            first: () => makeLoc({ isVisible: async () => true }),
            nth: () =>
              makeLoc({
                getAttribute: async () => 'transaction-list-item-DR999',
                innerText: async () => `Inregistrata -100,00 RON ${REF}`
              })
          };
        }
        return makeLoc();
      }
    } as unknown as Page;

    const adapter = new BcrGeorgeAdapter({
      supervisor: {
        discoverBrowser: () => ({ found: true, browser: 'chrome', executablePath: '/chrome', channel: 'chrome', checkedPaths: [] }),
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
      settleDelayMs: 5
    });

    const execOutcome = await adapter.executeSingleTransfer({
      transferId: 'tr-a14',
      georgeUserId: 'user1',
      sourceIban: SRC,
      destinationIban: DST,
      beneficiaryName: 'BISERICA',
      amountBani: '10000',
      paymentReference: REF,
      stagingPdfPath: join(dir, 'exec.pdf')
    });
    expect(execOutcome.kind).toBe('rejected_pre_submit');
    if (execOutcome.kind === 'rejected_pre_submit') {
      expect(execOutcome.errorCode).toBe('SOURCE_ACCOUNT_NOT_FOUND');
    }

    const reconcileOutcome = await adapter.reconcileOrder({
      georgeUserId: 'user1',
      sourceIban: SRC,
      destinationIban: DST,
      beneficiaryName: 'BISERICA',
      amountBani: '10000',
      paymentReference: REF,
      preSubmitOrderIds: [],
      balanceBeforeBani: '50000',
      pushExpiresAt: new Date(Date.now() - 60_000).toISOString()
    });
    expect(reconcileOutcome.outcome).toBe('still_unknown');
    expect(reconcileOutcome.messageRo).toContain('Contul sursă original');

    await expect(
      adapter.captureOrderPdf({
        georgeUserId: 'user1',
        bankOrderId: 'DR999',
        stagingPdfPath: join(dir, 'cap.pdf'),
        expectedModal: {
          sourceIban: SRC,
          destinationIban: DST,
          amountBani: '10000',
          paymentReference: REF
        }
      })
    ).rejects.toThrow(/Contul sursă original/);
  });

  it('keeps reconcileOrder locked (still_unknown) on DR ambiguity and prevents confirmed_not_executed override', async () => {
    const fakePage = {
      url: () => 'https://george.bcr.ro/#/overview',
      isClosed: () => false,
      goto: async () => undefined,
      locator: (sel: string) => {
        if (sel.includes('overview-card-main-action')) {
          return {
            count: async () => 1,
            nth: () => ({ getAttribute: async () => '#/payment-form/currentAccount/ACC1/new-transfer' })
          };
        }
        if (sel.includes('product-identifier')) return makeLoc({ isVisible: async () => true, innerText: async () => SRC });
        if (sel.includes('main-amount')) return makeLoc({ isVisible: async () => true, innerText: async () => '500,00 RON' });
        if (sel.includes('transaction-list-item-DR')) {
          return {
            count: async () => 2,
            nth: (i: number) =>
              makeLoc({
                getAttribute: async () => `transaction-list-item-DR00${i + 1}`,
                innerText: async () => `Transmis -100,00 RON ${REF}`
              })
          };
        }
        if (sel.includes('failed-orders-list')) {
          return {
            first: () => ({
              isVisible: async () => true,
              locator: () => ({
                count: async () => 1,
                nth: () => ({ innerText: async () => `Respins -100,00 RON ${REF}` })
              })
            })
          };
        }
        return makeLoc();
      }
    } as unknown as Page;

    const adapter = new BcrGeorgeAdapter({
      supervisor: {
        discoverBrowser: () => ({ found: true, browser: 'chrome', executablePath: '/chrome', channel: 'chrome', checkedPaths: [] }),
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
      settleDelayMs: 5
    });

    const reconciled = await adapter.reconcileOrder({
      georgeUserId: 'user1',
      sourceIban: SRC,
      destinationIban: DST,
      beneficiaryName: 'BISERICA',
      amountBani: '10000',
      paymentReference: REF,
      preSubmitOrderIds: [],
      balanceBeforeBani: '50000',
      pushExpiresAt: new Date(Date.now() - 60_000).toISOString()
    });
    expect(reconciled.outcome).toBe('still_unknown');
  });

  it('refuses confirmation and blocks #/orders fallback when official modal verification fails', async () => {
    const dir = makeTempDir('modal-verify-fail');
    let currentUrl = 'https://george.bcr.ro/#/overview';
    let submitted = false;
    let visitedOrders = false;
    let downloadClicks = 0;

    const fakePage = {
      url: () => currentUrl,
      isClosed: () => false,
      bringToFront: async () => undefined,
      goto: async (u: string) => {
        if (u.includes('#/orders') && !u.includes('/sign/')) visitedOrders = true;
        currentUrl = u;
      },
      keyboard: { press: async () => undefined },
      locator: (sel: string) => {
        if (sel.includes('overview-card-main-action')) {
          return {
            count: async () => 1,
            nth: () => ({ getAttribute: async () => '#/payment-form/currentAccount/ACC1/new-transfer' })
          };
        }
        if (sel.includes('product-identifier')) return makeLoc({ isVisible: async () => true, innerText: async () => SRC });
        if (sel.includes('main-amount')) return makeLoc({ isVisible: async () => true, innerText: async () => '500,00 RON' });
        if (sel.includes('transaction-list-item-DR"')) {
          return {
            count: async () => (submitted ? 1 : 0),
            nth: () =>
              makeLoc({
                getAttribute: async () => 'transaction-list-item-DR777',
                innerText: async () => `${REF} -100,00 RON`
              })
          };
        }
        if (sel.includes('transaction-list-item-DR777')) return makeLoc({ isVisible: async () => true });
        if (sel.includes('download-button')) {
          return makeLoc({
            isVisible: async () => true,
            click: async () => {
              downloadClicks++;
            }
          });
        }
        if (sel.includes('print-button')) return makeLoc({ isVisible: async () => true, innerText: async () => 'Printeaza' });
        if (sel.includes('[role="dialog"]')) {
          return makeLoc({
            isVisible: async () => true,
            innerText: async () => `Tranzactia a fost inregistrata\nData: ${new Date().toISOString().slice(0, 10)}\nTitular: ${DST}\nPartener: ${SRC}\nSuma: -100,00 RON\nReferinta: ${REF}`
          });
        }
        if (sel.includes('receiver-name-input')) return makeLoc({ isVisible: async () => true, inputValue: async () => 'BISERICA' });
        if (sel.includes('base-account-input')) return makeLoc({ isVisible: async () => true, inputValue: async () => DST });
        if (sel.includes('amount-input')) return makeLoc({ isVisible: async () => true, inputValue: async () => '100,00' });
        if (sel.includes('payment-reference-input')) return makeLoc({ isVisible: async () => true, inputValue: async () => REF });
        if (sel.includes('currency-select')) return makeLoc({ isVisible: async () => true, innerText: async () => 'RON' });
        if (sel.includes('submit-button')) {
          return makeLoc({
            isVisible: async () => true,
            innerText: async () => 'Finalizeaza',
            click: async () => {
              submitted = true;
              currentUrl = 'https://george.bcr.ro/#/orders/sign/123';
            }
          });
        }
        if (sel === 'body') {
          return makeLoc({ innerText: async () => (submitted ? 'Solicitarea a fost semnata cu succes.' : '') });
        }
        return makeLoc();
      }
    } as unknown as Page;

    const adapter = new BcrGeorgeAdapter({
      supervisor: {
        discoverBrowser: () => ({ found: true, browser: 'chrome', executablePath: '/chrome', channel: 'chrome', checkedPaths: [] }),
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
      officialPdfPollMs: 1_500,
      settleDelayMs: 5
    });

    const outcome = await adapter.executeSingleTransfer({
      transferId: 'tr-modal-mismatch',
      georgeUserId: 'user1',
      sourceIban: SRC,
      destinationIban: DST,
      beneficiaryName: 'BISERICA',
      amountBani: '10000',
      paymentReference: REF,
      stagingPdfPath: join(dir, 'modal.pdf')
    });

    expect(outcome.kind).toBe('unknown_pending_reconcile');
    if (outcome.kind === 'unknown_pending_reconcile') {
      expect(outcome.errorCode).toBe('MODAL_FIELD_MISMATCH');
    }
    expect(downloadClicks).toBe(0);
    expect(visitedOrders).toBe(false);
  });

  it('returns unknown_pending_reconcile on post-submit BANK_PUSH_REJECTED preserving reconciliation state', async () => {
    const dir = makeTempDir('post-submit-rejected');
    let currentUrl = 'https://george.bcr.ro/#/overview';
    let submitted = false;

    const fakePage = {
      url: () => currentUrl,
      isClosed: () => false,
      bringToFront: async () => undefined,
      goto: async (u: string) => {
        currentUrl = u;
      },
      locator: (sel: string) => {
        if (sel.includes('overview-card-main-action')) {
          return {
            count: async () => 1,
            nth: () => ({ getAttribute: async () => '#/payment-form/currentAccount/ACC1/new-transfer' })
          };
        }
        if (sel.includes('product-identifier')) return makeLoc({ isVisible: async () => true, innerText: async () => SRC });
        if (sel.includes('main-amount')) return makeLoc({ isVisible: async () => true, innerText: async () => '500,00 RON' });
        if (sel.includes('transaction-list-item-DR')) {
          return {
            count: async () => (submitted ? 0 : 1),
            nth: () => makeLoc({ getAttribute: async () => 'transaction-list-item-DR001' })
          };
        }
        if (sel.includes('receiver-name-input')) return makeLoc({ isVisible: async () => true, inputValue: async () => 'BISERICA' });
        if (sel.includes('base-account-input')) return makeLoc({ isVisible: async () => true, inputValue: async () => DST });
        if (sel.includes('amount-input')) return makeLoc({ isVisible: async () => true, inputValue: async () => '100,00' });
        if (sel.includes('payment-reference-input')) return makeLoc({ isVisible: async () => true, inputValue: async () => REF });
        if (sel.includes('currency-select')) return makeLoc({ isVisible: async () => true, innerText: async () => 'RON' });
        if (sel.includes('submit-button')) {
          return makeLoc({
            isVisible: async () => true,
            innerText: async () => 'Finalizeaza',
            click: async () => {
              submitted = true;
              currentUrl = 'https://george.bcr.ro/#/orders/sign/999';
            }
          });
        }
        if (sel === 'body') {
          return makeLoc({ innerText: async () => (submitted ? 'Plata respinsa din George ID.' : '') });
        }
        return makeLoc();
      }
    } as unknown as Page;

    const adapter = new BcrGeorgeAdapter({
      supervisor: {
        discoverBrowser: () => ({ found: true, browser: 'chrome', executablePath: '/chrome', channel: 'chrome', checkedPaths: [] }),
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
      settleDelayMs: 5
    });

    const outcome = await adapter.executeSingleTransfer({
      transferId: 'tr-push-rejected',
      georgeUserId: 'user1',
      sourceIban: SRC,
      destinationIban: DST,
      beneficiaryName: 'BISERICA',
      amountBani: '10000',
      paymentReference: REF,
      stagingPdfPath: join(dir, 'rej.pdf')
    });

    expect(outcome.kind).toBe('unknown_pending_reconcile');
    if (outcome.kind === 'unknown_pending_reconcile') {
      expect(outcome.errorCode).toBe('BANK_PUSH_REJECTED');
      expect(outcome.submittedAt).toBeTruthy();
      expect(outcome.pushExpiresAt).toBeTruthy();
      expect(outcome.preSubmitOrderIds).toEqual(['DR001']);
      expect(outcome.balanceBeforeBani).toBe('50000');
    }
  });

  it('rejects incoming credit and balance-only PDFs in PdfVerifier', async () => {
    const dir = makeTempDir('pdf-debit-check');
    const pdfPath = join(dir, 'proof.pdf');
    writeFileSync(pdfPath, Buffer.from('%PDF-1.6 synthetic\n%%EOF\n'));

    const creditVerifier = new PdfVerifier({
      extractTextFn: async () =>
        `Titular: ${SRC} Partener: ${DST} Suma: +100,00 RON Referinta: ${REF} Ordin: DR123`
    });
    const creditRes = await creditVerifier.verifyBankProof(pdfPath, {
      sourceIban: SRC,
      destinationIban: DST,
      amountBani: '10000',
      paymentReference: REF,
      bankOrderId: 'DR123'
    });
    expect(creditRes.valid).toBe(false);
    expect(creditRes.matchesAmount).toBe(false);

    const balanceVerifier = new PdfVerifier({
      extractTextFn: async () =>
        `Titular: ${SRC} Partener: ${DST} Debit: -500,00 RON Sold: 100,00 RON Referinta: ${REF} Ordin: DR123`
    });
    const balanceRes = await balanceVerifier.inspectManualProof(pdfPath, {
      destinationIban: DST,
      amountBani: '10000',
      paymentReference: REF
    });
    expect(balanceRes.matchesAmount).toBe(false);
    expect(balanceRes.contradictions.length).toBeGreaterThan(0);
  });
});

describe('modal status isolation & 5-state classification regressions (write-first)', () => {
  const SRC = 'RO49AAAA1B31007593840000';
  const DST = 'RO98RNCB0074029236240001';
  const REF = 'UTIL/0100/SYNTH9901';

  it('separates advisory help notice from transaction status (registered + advisory passes)', () => {
    const modalText = [
      'Descarca si printeaza',
      `Titular: ${SRC}`,
      `Partener: ${DST}`,
      'Suma: -100,00 RON',
      `Referinta: ${REF}`,
      'Tranzacția a fost înregistrată',
      'Dacă observi o eroare, contactează banca.',
      'Acest document este valabil fără semnătură sau ștampilă.'
    ].join('\n');

    const res = verifyOfficialModalDom(modalText, {
      sourceIban: SRC,
      destinationIban: DST,
      amountBani: '10000',
      paymentReference: REF
    }) as {
      ok: boolean;
      mismatches: string[];
      detailedStatus?: string;
      hasAdvisoryNotice?: boolean;
      diagnosticCode?: string;
    };

    expect(res.ok).toBe(true);
    expect(res.mismatches).toEqual([]);
    expect(res.detailedStatus).toBe('registered');
    expect(res.hasAdvisoryNotice).toBe(true);
    expect(res.diagnosticCode).toBe('MODAL_STATUS_REGISTERED');
  });

  it('ignores button captions and status-like words inside payment reference', () => {
    const refWithErrorWord = 'UTIL/EROARE/SYNTH9902';
    const modalText = [
      `Titular: ${SRC}`,
      `Partener: ${DST}`,
      'Suma: -100,00 RON',
      `Referinta: ${refWithErrorWord}`,
      'Tranzacția a fost executată',
      'Anulează',
      'Reinițiază',
      'Printează'
    ].join('\n');

    const res = verifyOfficialModalDom(modalText, {
      sourceIban: SRC,
      destinationIban: DST,
      amountBani: '10000',
      paymentReference: refWithErrorWord
    }) as {
      ok: boolean;
      mismatches: string[];
      detailedStatus?: string;
      diagnosticCode?: string;
    };

    expect(res.ok).toBe(true);
    expect(res.detailedStatus).toBe('confirmed');
    expect(res.diagnosticCode).toBe('MODAL_STATUS_CONFIRMED');
  });

  it('returns distinct mismatch codes for processing, rejected, contradictory, unknown, unisolated, and loading', () => {
    const base = `Titular: ${SRC}\nPartener: ${DST}\nSuma: -100,00 RON\nReferinta: ${REF}`;
    const expected = {
      sourceIban: SRC,
      destinationIban: DST,
      amountBani: '10000',
      paymentReference: REF
    };

    const proc = verifyOfficialModalDom(`${base}\nÎn curs de procesare`, expected) as {
      ok: boolean;
      mismatches: string[];
      detailedStatus?: string;
      diagnosticCode?: string;
    };
    expect(proc.ok).toBe(false);
    expect(proc.detailedStatus).toBe('processing');
    expect(proc.mismatches).toContain('status_processing');
    expect(proc.diagnosticCode).toBe('MODAL_STATUS_PROCESSING');

    const rej = verifyOfficialModalDom(`${base}\nPlata a fost respinsă`, expected) as {
      ok: boolean;
      mismatches: string[];
      detailedStatus?: string;
      diagnosticCode?: string;
    };
    expect(rej.ok).toBe(false);
    expect(rej.detailedStatus).toBe('rejected');
    expect(rej.mismatches).toContain('status_rejected');
    expect(rej.diagnosticCode).toBe('MODAL_STATUS_REJECTED');

    const contra = verifyOfficialModalDom(
      `${base}\nTranzacția a fost executată\nPlata a fost respinsă`,
      expected
    ) as {
      ok: boolean;
      mismatches: string[];
      detailedStatus?: string;
      diagnosticCode?: string;
    };
    expect(contra.ok).toBe(false);
    expect(contra.detailedStatus).toBe('unknown');
    expect(contra.mismatches).toContain('status_contradictory');
    expect(contra.diagnosticCode).toBe('MODAL_STATUS_CONTRADICTORY');

    const unk = verifyOfficialModalDom(`${base}\nPlată instant\nDescarcă PDF`, expected) as {
      ok: boolean;
      mismatches: string[];
      detailedStatus?: string;
      diagnosticCode?: string;
    };
    expect(unk.ok).toBe(false);
    expect(unk.detailedStatus).toBe('unknown');
    expect(unk.mismatches).toContain('status_unknown');

    // Unisolated source & loading state must fail closed
    const unisolated = (verifyOfficialModalDom as unknown as (a: unknown, b: unknown) => { ok: boolean; mismatches: string[] })(
      { modalText: `${base}\nTranzacția a fost înregistrată`, sourceIsolated: false },
      expected
    );
    expect(unisolated.ok).toBe(false);
    expect(unisolated.mismatches).toContain('source_unisolated');

    const loading = (verifyOfficialModalDom as unknown as (a: unknown, b: unknown) => { ok: boolean; mismatches: string[] })(
      { modalText: `${base}\nTranzacția a fost înregistrată`, sourceIsolated: true, isLoading: true },
      expected
    );
    expect(loading.ok).toBe(false);
    expect(loading.mismatches).toContain('modal_incomplete');

    // Reject bare debit, isolated positive word, and balance-only
    expect(verifyOfficialModalDom('-100,00 RON', expected).ok).toBe(false);
    expect(verifyOfficialModalDom('Executat', expected).ok).toBe(false);
    expect(
      verifyOfficialModalDom(`Titular: ${SRC}\nPartener: ${DST}\nSold: 100,00 RON\nReferinta: ${REF}\nExecutat`, expected).ok
    ).toBe(false);
  });
});
