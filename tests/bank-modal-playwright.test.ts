/**
 * Local offline Playwright integration test suite for BCR George modal verification,
 * row-scoped Print/Download, delayed dynamic loading, Path 1b anchoring, 3-layer PDF
 * download fail-safe (2.1 retry, 2.2 inline HTTP PDF, 2.3 CDP Page.printToPDF),
 * strict PDF verification, bounded read-only re-check, anonymous monotonic stage
 * telemetry, and multi-run reliability.
 *
 * Strictly synthetic HTML served on `127.0.0.1` (ephemeral port), ephemeral Chrome
 * profile, temporary SQLite, zero external requests, zero real accounts/data/credentials.
 */

import { createServer, type Server } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { deflateSync } from 'node:zlib';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { BcrGeorgeAdapter } from '../src/main/adapters/bank/bcr-george';
import { DiagnosticRedactor, PaymentOrchestrator, PdfVerifier } from '../src/main/core';
import type {
  IBrowserSessionSupervisor,
  IManualAttachAdapter,
  IPortalAdapter,
  ISelectorManifestService,
  IWhatsAppMessenger,
  ManagedBrowserSession
} from '../src/main/interfaces';
import { ArchiveFs, LedgerStore, SecretVault, type SafeStorageBackend } from '../src/main/storage';
import type { SelectorManifest } from '../src/shared/selector-schema';
import type { InvoiceRecord } from '../src/shared/types';

const CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const hasChrome = existsSync(CHROME_PATH);

const SRC_IBAN = 'RO49AAAA1B31007593840000';
const DST_IBAN = 'RO98RNCB0074029236240001';
const BENEFICIARY = 'ASOCIATIA SINTETICA TEST';
const REF_TARGET = 'UTIL/0100/SYNTH7701';
const REF_OTHER = 'UTIL/0200/OTHER8802';
const AMOUNT_BANI = '10000';
const AMOUNT_DISPLAY = '-100,00 RON';
const DR_TARGET = 'DRSYNTH0001';
const DR_OTHER = 'DRSYNTH0002';

// ---------------------------------------------------------------------------
// In-memory spec-compliant synthetic PDF builders (verified via unpdf)
// ---------------------------------------------------------------------------

function assemblePdfFromObjects(objects: Array<string | Buffer>): Buffer {
  const header = Buffer.from('%PDF-1.6\n%\xE2\xE3\xCF\xD3\n', 'binary');
  const chunks: Buffer[] = [header];
  const offsets: number[] = [0];
  let byteOffset = header.byteLength;

  for (let i = 0; i < objects.length; i++) {
    offsets.push(byteOffset);
    const body = objects[i]!;
    const objBuf = Buffer.isBuffer(body)
      ? Buffer.concat([
          Buffer.from(`${i + 1} 0 obj\n`, 'latin1'),
          body,
          Buffer.from('\nendobj\n', 'latin1')
        ])
      : Buffer.from(`${i + 1} 0 obj\n${body}\nendobj\n`, 'latin1');
    chunks.push(objBuf);
    byteOffset += objBuf.byteLength;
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

function makeValidRasterPdfBytes(minBytes = 12_500): Buffer {
  const imgW = 300;
  const imgH = 200;
  // Paint deterministic dark receipt bars (5.0% pixels at 0x10 on 0xFF white background)
  // so decoded contrast mirrors real BCR official raster PDFs (non-blank ink check).
  const pixels = Buffer.alloc(imgW * imgH, 0xff);
  for (let bar = 0; bar < 3; bar++) {
    const startY = 24 + bar * 60;
    for (let dy = 0; dy < 4; dy++) {
      const rowOffset = (startY + dy) * imgW;
      pixels.fill(0x10, rowOffset + 25, rowOffset + 275);
    }
  }
  const compressedPixels = deflateSync(pixels);
  const imgObj = Buffer.concat([
    Buffer.from(
      `<< /Type /XObject /Subtype /Image /Width ${imgW} /Height ${imgH} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length ${compressedPixels.byteLength} >>\nstream\n`,
      'latin1'
    ),
    compressedPixels,
    Buffer.from('\nendstream', 'latin1')
  ]);
  const padLine = '% synthetic-raster-scanline-0123456789abcdef0123456789abcdef\n';
  const repeatCount = Math.max(1, Math.ceil(minBytes / padLine.length));
  const streamBody = `q\n${imgW} 0 0 ${imgH} 0 0 cm\n/Im0 Do\nQ\n${padLine.repeat(repeatCount)}`;
  const streamLen = Buffer.byteLength(streamBody, 'latin1');
  return assemblePdfFromObjects([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /XObject << /Im0 5 0 R >> >> >>',
    `<< /Length ${streamLen} >>\nstream\n${streamBody}endstream`,
    imgObj
  ]);
}

function makeTextPdfBytes(text: string, minBytes = 12_500): Buffer {
  const escaped = text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  const padLine = '% synthetic-text-padding-0123456789abcdef0123456789abcdef\n';
  const repeatCount = Math.max(1, Math.ceil(minBytes / padLine.length));
  const streamBody = `BT\n/F1 12 Tf\n48 760 Td\n(${escaped}) Tj\nET\n${padLine.repeat(repeatCount)}`;
  const streamLen = Buffer.byteLength(streamBody, 'latin1');
  return assemblePdfFromObjects([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${streamLen} >>\nstream\n${streamBody}endstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'
  ]);
}

interface HarnessCounters {
  submitClicks: number;
  redoClicks: number;
  otherPrintClicks: number;
  targetPrintClicks: number;
  downloadClicks: number;
  txLoads: number;
  processingModalReads: number;
  printClickedWhileSpinnerVisible: number;
  targetRowToggleClicks: number;
}

interface SyntheticScenario {
  /** Which modal content / behavior to render on target DR print click */
  modalMode:
    | 'registered_with_advisory'
    | 'delayed_staggered_registered'
    | 'partial_modal_no_spinner'
    | 'rerendered_with_hidden_negative'
    | 'hidden_positive_decoy_unavailable'
    | 'custom_modal_path_1b'
    | 'two_download_buttons_path_1b'
    | 'hidden_decoy_then_real'
    | 'two_visible_modals'
    | 'genuine_rejected'
    | 'negative_not_confirmed'
    | 'future_scheduled'
    | 'status_unavailable'
    | 'contradictory_status'
    | 'swapped_iban'
    | 'wrong_amount'
    | 'processing_then_registered'
    | 'always_processing'
    | 'pdf_download_retry_second_ok'
    | 'pdf_inline_http_response'
    | 'pdf_download_fails'
    | 'pdf_unrelated_demo_doc'
    | 'image_receipt_ok'
    | 'image_receipt_wrong_dest'
    | 'image_receipt_processing'
    | 'image_receipt_missing_date'
    | 'image_receipt_adjacent_cr_row'
    | 'image_receipt_with_modal_subparts'
    | 'image_receipt_already_expanded'
    | 'image_receipt_path_1b'
    | 'pdf_popup_download'
    | 'pdf_octet_stream_response'
    | 'empty_tx_list'
    | 'image_receipt_contradicting_dr_response'
    | 'image_receipt_contradicting_dr_download'
    | 'post_pay_busy_spinner_before_reload';
  /** Delay before target row finishes loading in ms */
  listLoadDelayMs?: number;
  /** Delay before detail row spinner disappears in ms */
  detailSpinnerDelayMs?: number;
  /** Keep Print button enabled while detail spinner is still visible */
  printEnabledWhileDetailSpinnerVisible?: boolean;
  /** Delay before modal spinner disappears / fields stabilize in ms */
  modalLoadDelayMs?: number;
  /** Whether to render another expanded DR row BEFORE target DR row in DOM order */
  otherExpandedFirst?: boolean;
  /** Viewport dimensions */
  viewport?: { width: number; height: number };
  /** Whether to add class `modal-open` on `<body>` */
  bodyModalOpenClass?: boolean;
  /** Disable CDP session on context to test all-3-layers-failed separation */
  disableCdpSession?: boolean;
}

function buildSyntheticGeorgeHtml(scenario: SyntheticScenario): string {
  const cfg = JSON.stringify({
    ...scenario,
    SRC_IBAN,
    DST_IBAN,
    BENEFICIARY,
    REF_TARGET,
    REF_OTHER,
    AMOUNT_DISPLAY,
    DR_TARGET,
    DR_OTHER,
    TODAY_ISO: new Date().toISOString().slice(0, 10)
  });

  return `<!doctype html>
<html lang="ro">
<head>
  <meta charset="utf-8" />
  <title>Synthetic George Test Harness</title>
  <style>
    body { font-family: -apple-system, sans-serif; margin: 0; padding: 16px; }
    .hidden { display: none !important; }
    .modal-backdrop, .custom-overlay { position: fixed; inset: 0; background: rgba(0,0,0,0.45); display: flex; align-items: center; justify-content: center; }
    .modal-card, .custom-sheet { background: #fff; border-radius: 10px; padding: 20px; width: 460px; max-width: 92vw; box-shadow: 0 12px 32px rgba(0,0,0,0.2); }
    tr.dr-row { cursor: pointer; }
    .badge-rejected { background: #fee2e2; color: #b91c1c; padding: 2px 6px; border-radius: 4px; }
    .badge-ok { background: #dcfce7; color: #166534; padding: 2px 6px; border-radius: 4px; }
    .advisory { font-size: 12px; color: #555; border-top: 1px solid #eee; margin-top: 12px; padding-top: 8px; }
  </style>
</head>
<body class="${scenario.bodyModalOpenClass ? 'modal-open' : ''}">
  <div id="top-actions" style="margin-bottom:8px;">
    <button type="button" data-cy="submit-button" id="global-submit-btn">Semnează și transmite</button>
  </div>
  <div id="app"></div>
  <div id="modal-root"></div>
  <script>
    const CFG = ${cfg};
    const COUNTER_KEY = '__um_pw_counters_v2';

    function defaultCounters() {
      return {
        submitClicks: 0,
        redoClicks: 0,
        otherPrintClicks: 0,
        targetPrintClicks: 0,
        downloadClicks: 0,
        txLoads: 0,
        processingModalReads: 0,
        printClickedWhileSpinnerVisible: 0,
        targetRowToggleClicks: 0
      };
    }

    function readCounters() {
      try {
        const raw = sessionStorage.getItem(COUNTER_KEY);
        if (raw) return Object.assign(defaultCounters(), JSON.parse(raw));
      } catch {}
      return defaultCounters();
    }

    function writeCounters(c) {
      sessionStorage.setItem(COUNTER_KEY, JSON.stringify(c));
      window.__counters = c;
    }

    function incCounter(key) {
      const c = readCounters();
      c[key] = (c[key] || 0) + 1;
      writeCounters(c);
      return c[key];
    }

    window.__counters = readCounters();
    window.__readCounters = readCounters;

    document.getElementById('global-submit-btn').addEventListener('click', () => {
      incCounter('submitClicks');
    });

    function renderOverview() {
      document.getElementById('modal-root').innerHTML = '';
      document.getElementById('app').innerHTML = \`
        <h1>Overview Sintetic</h1>
        <a data-cy="overview-card-main-action" href="#/payment-form/currentAccount/ACC1/new-transfer">Transfer nou</a>
      \`;
    }

    function renderTransactions() {
      // Strictly track transaction history loads ONLY (never overview!)
      const loadPass = incCounter('txLoads');
      document.getElementById('modal-root').innerHTML = '';
      document.getElementById('app').innerHTML = \`
        <div data-cy="layout-product-info-alias">Cont Sintetic RON</div>
        <div data-cy="layout-product-info-product-identifier">\${CFG.SRC_IBAN}</div>
        <div data-cy="layout-product-info-main-amount">5.000,00 RON</div>
        <div data-cy="failed-orders-list">
          <ul>
            <li data-cy="failed-order-1">Plata instant <span class="badge-rejected">Respins</span> ALTA/REF/999 -427,00 RON \${CFG.TODAY_ISO}</li>
          </ul>
        </div>
        <div data-cy="transaction-list">
          <div id="list-spinner" class="spinner" aria-busy="true">Se incarca ...</div>
          <table id="tx-table" class="hidden"><tbody></tbody></table>
        </div>
      \`;

      const delay = CFG.listLoadDelayMs ?? 40;
      setTimeout(() => {
        const sp = document.getElementById('list-spinner');
        const tbl = document.getElementById('tx-table');
        if (!sp || !tbl) return;
        if (CFG.modalMode === 'empty_tx_list' || (CFG.modalMode === 'post_pay_busy_spinner_before_reload' && loadPass === 1)) {
          sp.remove();
          const listBox = document.querySelector('div[data-cy="transaction-list"]');
          if (listBox) {
            listBox.innerHTML = '<div class="empty-notice">Nu există tranzacții</div>';
          }
          return;
        }
        if (CFG.modalMode === 'post_pay_busy_spinner_before_reload' && loadPass === 2) {
          // Post-submit pass: temporarily clear spinner with empty notice (triggers needRefresh),
          // then immediately re-enter busy spinner before reload fires, then mount target DR row!
          sp.remove();
          const listBox = document.querySelector('div[data-cy="transaction-list"]');
          if (listBox) {
            listBox.innerHTML = '<div class="empty-notice">Nu există tranzacții</div>';
          }
          setTimeout(() => {
            if (!listBox) return;
            const busySp = document.createElement('div');
            busySp.id = 'transient-busy-spinner';
            busySp.className = 'spinner';
            busySp.setAttribute('aria-busy', 'true');
            busySp.textContent = 'Se incarca ...';
            listBox.prepend(busySp);
            setTimeout(() => {
              busySp.remove();
              const notice = listBox.querySelector('.empty-notice');
              if (notice) notice.remove();
              listBox.appendChild(tbl);
              tbl.classList.remove('hidden');
              const tbodyInner = tbl.querySelector('tbody');
              if (tbodyInner) {
                tbodyInner.innerHTML = \`
                  <tr class="dr-row" data-cy="transaction-list-item-\${CFG.DR_TARGET}">
                    <td>\${CFG.TODAY_ISO}</td><td>\${CFG.BENEFICIARY}</td><td>\${CFG.REF_TARGET}</td><td>\${CFG.AMOUNT_DISPLAY}</td>
                  </tr>
                \`;
                const r = tbodyInner.querySelector('tr[data-cy="transaction-list-item-' + CFG.DR_TARGET + '"]');
                if (r) {
                  r.addEventListener('click', () => {
                    if (tbodyInner.querySelector('tr[data-owner="' + CFG.DR_TARGET + '"]')) return;
                    const dtr = document.createElement('tr');
                    dtr.className = 'tx-detail-row';
                    dtr.setAttribute('data-owner', CFG.DR_TARGET);
                    dtr.innerHTML = \`
                      <td colspan="4">
                        <div>Cod IBAN: \${CFG.DST_IBAN}</div>
                        <div>Detaliile platii: \${CFG.REF_TARGET}</div>
                        <div>Data decontarii: \${CFG.TODAY_ISO}</div>
                        <button type="button" data-cy="print-button" id="target-print-btn">Printeaza</button>
                      </td>
                    \`;
                    r.after(dtr);
                    document.getElementById('target-print-btn')?.addEventListener('click', () => {
                      incCounter('targetPrintClicks');
                      openModal('image_receipt_ok', loadPass);
                    });
                  });
                }
              }
            }, 450);
          }, 20);
          return;
        }
        sp.remove();
        tbl.classList.remove('hidden');
        const tbody = tbl.querySelector('tbody');

        const otherHtml = CFG.otherExpandedFirst ? \`
          <tr class="dr-row" data-cy="transaction-list-item-\${CFG.DR_OTHER}">
            <td>\${CFG.TODAY_ISO}</td><td>ALT BENEFICIAR</td><td>\${CFG.REF_OTHER}</td><td>-50,00 RON</td>
          </tr>
          <tr class="tx-detail-row" data-owner="\${CFG.DR_OTHER}">
            <td colspan="4">
              <div>Detalii alt rand</div>
              <button type="button" data-cy="print-button" id="other-print-btn">Printeaza</button>
              <button type="button" data-cy="redo-button" id="other-redo-btn">Reinitiaza</button>
            </td>
          </tr>
        \` : '';

        const targetHtml = \`
          <tr class="dr-row" data-cy="transaction-list-item-\${CFG.DR_TARGET}">
            <td>\${CFG.modalMode === 'image_receipt_missing_date' ? '' : CFG.TODAY_ISO}</td><td>\${CFG.BENEFICIARY}</td><td>\${CFG.REF_TARGET}</td><td>\${CFG.AMOUNT_DISPLAY}</td>
          </tr>
        \`;

        const adjacentCrHtml = CFG.modalMode === 'image_receipt_adjacent_cr_row' ? \`
          <tr class="cr-row" data-cy="transaction-list-item-CRSYNTH0009">
            <td>\${CFG.TODAY_ISO}</td><td>INCOMING CREDIT</td><td>ALT/CR/999</td><td>-999,00 RON</td>
          </tr>
          <tr class="tx-detail-row" data-owner="CRSYNTH0009">
            <td colspan="4">
              <div>Plata respinsa</div>
              <div>Cod IBAN: RO11BTRL0000000000009999</div>
              <button type="button" data-cy="print-button" id="cr-print-btn">Printeaza</button>
            </td>
          </tr>
        \` : '';

        tbody.innerHTML = otherHtml + targetHtml + adjacentCrHtml;

        const crPrint = document.getElementById('cr-print-btn');
        if (crPrint) {
          crPrint.addEventListener('click', () => {
            incCounter('otherPrintClicks');
            openModal('wrong_row', loadPass);
          });
        }

        const otherPrint = document.getElementById('other-print-btn');
        if (otherPrint) {
          otherPrint.addEventListener('click', () => {
            incCounter('otherPrintClicks');
            openModal('wrong_row', loadPass);
          });
        }
        const otherRedo = document.getElementById('other-redo-btn');
        if (otherRedo) {
          otherRedo.addEventListener('click', () => { incCounter('redoClicks'); });
        }

        const targetRow = tbody.querySelector('tr[data-cy="transaction-list-item-' + CFG.DR_TARGET + '"]');
        const mountTargetDetail = () => {
          if (tbody.querySelector('tr[data-owner="' + CFG.DR_TARGET + '"]')) return;
          const detailTr = document.createElement('tr');
          detailTr.className = 'tx-detail-row';
          detailTr.setAttribute('data-owner', CFG.DR_TARGET);
          const printInitiallyDisabled = CFG.printEnabledWhileDetailSpinnerVisible ? '' : 'disabled';
          detailTr.innerHTML = CFG.modalMode && CFG.modalMode.startsWith('image_receipt_')
            ? \`
              <td colspan="4">
                <div>Cod IBAN: \${CFG.modalMode === 'image_receipt_wrong_dest' ? 'RO11BTRL0000000000009999' : CFG.DST_IBAN}</div>
                <div>Info: \${CFG.REF_TARGET}</div>
                <div>Detaliile platii: \${CFG.REF_TARGET}</div>
                \${CFG.modalMode === 'image_receipt_missing_date' ? '' : '<div>Data decontarii: ' + CFG.TODAY_ISO + '</div>'}
                \${CFG.modalMode === 'image_receipt_processing' ? '<div>In curs de procesare</div>' : ''}
                <div>Comision: 0,00 RON</div>
                <div class="detail-spinner" aria-busy="true">Se incarca ...</div>
                <button type="button" data-cy="print-button" id="target-print-btn" \${printInitiallyDisabled}>Printeaza</button>
                <button type="button" data-cy="redo-button" id="target-redo-btn">Reinitiaza</button>
              </td>
            \`
            : \`
              <td colspan="4">
                <div>Info: \${CFG.REF_TARGET}</div>
                <div>Detaliile platii: \${CFG.REF_TARGET}</div>
                <div class="detail-spinner" aria-busy="true">Se incarca ...</div>
                <button type="button" data-cy="print-button" id="target-print-btn" \${printInitiallyDisabled}>Printeaza</button>
                <button type="button" data-cy="redo-button" id="target-redo-btn">Reinitiaza</button>
              </td>
            \`;
          targetRow.after(detailTr);
          document.getElementById('target-redo-btn').addEventListener('click', () => { incCounter('redoClicks'); });

          const attachPrintClick = () => {
            const btn = document.getElementById('target-print-btn');
            if (!btn || btn.dataset.wired === '1') return;
            btn.dataset.wired = '1';
            btn.addEventListener('click', () => {
              if (detailTr.querySelector('.detail-spinner')) {
                incCounter('printClickedWhileSpinnerVisible');
              }
              incCounter('targetPrintClicks');
              openModal(CFG.modalMode, loadPass);
            });
          };

          if (CFG.printEnabledWhileDetailSpinnerVisible) {
            attachPrintClick();
          }

          const detailDelay = CFG.detailSpinnerDelayMs ?? 50;
          setTimeout(() => {
            const ds = detailTr.querySelector('.detail-spinner');
            if (ds) ds.remove();
            const btn = document.getElementById('target-print-btn');
            if (btn) {
              btn.disabled = false;
              attachPrintClick();
            }
          }, detailDelay);
        };

        if (CFG.modalMode === 'image_receipt_already_expanded') {
          mountTargetDetail();
          targetRow.addEventListener('click', () => {
            incCounter('targetRowToggleClicks');
            const existing = tbody.querySelector('tr[data-owner="' + CFG.DR_TARGET + '"]');
            if (existing) existing.remove();
          });
        } else {
          targetRow.addEventListener('click', mountTargetDetail);
        }
      }, delay);
    }

    function wireDownloadButton(btn, mode, dlUrl) {
      let localClicks = 0;
      btn.addEventListener('click', () => {
        localClicks++;
        incCounter('downloadClicks');

        if (mode === 'pdf_download_retry_second_ok' && localClicks === 1) {
          // Simulate swallowed/ignored first click (no download event, no HTTP request)
          return;
        }

        if (mode === 'pdf_inline_http_response') {
          // Layer 2.2: inline HTTP application/pdf response without Chrome download event
          fetch('/inline/valid.pdf').catch(() => {});
          return;
        }

        if (mode === 'pdf_octet_stream_response') {
          // Layer 2.2: application/octet-stream with PDF content-disposition / URL
          fetch('/octet-stream/valid-receipt.pdf').catch(() => {});
          return;
        }

        if (mode === 'image_receipt_contradicting_dr_response') {
          // Layer 2.2: HTTP PDF response carrying another order's DR ID -> MUST be ignored!
          fetch('/inline/DRSYNTH9999.pdf').catch(() => {});
          return;
        }

        if (mode === 'pdf_popup_download') {
          // Layer 2.1 popup: download event emitted on newly opened popup tab
          window.open('/popup-download', '_blank');
          return;
        }

        const a = document.createElement('a');
        a.href = dlUrl;
        a.download = 'dovada-sintetica.pdf';
        document.body.appendChild(a);
        a.click();
        a.remove();
      });
    }

    function openModal(mode, loadPass = 1) {
      const root = document.getElementById('modal-root');
      root.innerHTML = '';

      if (mode === 'hidden_decoy_then_real') {
        const decoy = document.createElement('div');
        decoy.setAttribute('role', 'dialog');
        decoy.setAttribute('aria-hidden', 'true');
        decoy.style.display = 'none';
        decoy.innerHTML = '<div>Plata a fost respinsa — decoy ascuns</div>';
        root.appendChild(decoy);
      }

      if (mode === 'wrong_row') {
        root.innerHTML = \`
          <div class="modal-backdrop">
            <div class="modal-card" role="dialog" aria-modal="true">
              <h3>Descarca si printeaza</h3>
              <div>Titular: \${CFG.SRC_IBAN}</div>
              <div>Partener: RO11BTRL0000000000009999</div>
              <div>Data: \${CFG.TODAY_ISO}</div>
              <div>Suma: -50,00 RON</div>
              <div>Referinta: \${CFG.REF_OTHER}</div>
              <div data-cy="tx-status">Tranzactia a fost inregistrata</div>
              <button type="button" data-cy="download-button">Descarca PDF</button>
            </div>
          </div>
        \`;
        return;
      }

      // Real BCR George Mode B: div.g-modal-dialog[data-cy="single-printing-modal"] with raster <img> preview
      if (mode && mode.startsWith('image_receipt_')) {
        const dlg = document.createElement('div');
        if (mode === 'image_receipt_path_1b') {
          dlg.className = 'custom-sheet';
        } else {
          dlg.className = 'g-modal-dialog';
          dlg.setAttribute('data-cy', 'single-printing-modal');
        }
        dlg.style.cssText = 'position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);width:520px;min-height:420px;background:#fff;padding:18px;border-radius:10px;box-shadow:0 12px 32px rgba(0,0,0,0.25);z-index:1000;';
        const subparts = mode === 'image_receipt_with_modal_subparts';
        dlg.innerHTML = \`
          <div class="g-modal-content" \${subparts ? 'data-cy="modal-body"' : ''}>
            <div \${subparts ? 'data-cy="modal-header"' : ''} style="display:flex;justify-content:space-between;align-items:center;">
              <h3 \${subparts ? 'data-cy="modal-title"' : ''}>Descarca si printeaza</h3>
              \${subparts ? '<button type="button" data-cy="modal-close-btn">X</button>' : ''}
            </div>
            <p style="font-size:12px;color:#555;">Uneori trebuie sa fie negru pe alb: descarca doar ceea ce este necesar ca fisier PDF.</p>
            <div id="receipt-img-slot" style="min-height:240px;"></div>
            <div \${subparts ? 'data-cy="modal-footer"' : ''}>
              <button type="button" data-cy="download-button" id="img-dl-btn">Descarca PDF</button>
            </div>
          </div>
        \`;
        root.appendChild(dlg);
        wireDownloadButton(
          document.getElementById('img-dl-btn'),
          mode,
          mode === 'image_receipt_contradicting_dr_download'
            ? '/download/DRSYNTH9999.pdf'
            : '/download/valid.pdf'
        );
        setTimeout(() => {
          const slot = document.getElementById('receipt-img-slot');
          if (!slot) return;
          const img = document.createElement('img');
          img.alt = 'Dovada plata';
          img.style.cssText = 'width:260px;height:300px;display:block;';
          const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="400"><rect width="300" height="400" fill="#ffffff"/></svg>';
          img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
          slot.appendChild(img);
        }, 250);
        return;
      }

      // Path 1b: custom overlay/sheet WITHOUT role="dialog" / .modal / data-cy*="modal"
      if (mode === 'custom_modal_path_1b' || mode === 'two_download_buttons_path_1b') {
        const overlay = document.createElement('div');
        overlay.className = 'custom-overlay';
        const sheet = document.createElement('div');
        sheet.className = 'custom-sheet';
        sheet.innerHTML = \`
          <h3>Detalii export oficial</h3>
          <div class="field">Titular: \${CFG.SRC_IBAN}</div>
          <div class="field">Partener: \${CFG.DST_IBAN}</div>
          <div class="field">Data: \${CFG.TODAY_ISO}</div>
          <div class="field">Suma: \${CFG.AMOUNT_DISPLAY}</div>
          <div class="field">Referința: \${CFG.REF_TARGET}</div>
          <div data-cy="tx-status" class="status-line">Plata a fost executată</div>
          <div style="margin-top:12px; display:flex; gap:8px;">
            <button type="button" data-cy="download-button" id="real-dl-btn">Descarcă PDF</button>
            \${mode === 'two_download_buttons_path_1b'
              ? '<button type="button" data-cy="download-button" id="second-dl-btn">Descarcă PDF (2)</button>'
              : ''}
            <button type="button" id="cancel-modal-btn">Anulează</button>
          </div>
        \`;
        overlay.appendChild(sheet);
        root.appendChild(overlay);
        wireDownloadButton(document.getElementById('real-dl-btn'), mode, '/download/valid.pdf');
        document.getElementById('cancel-modal-btn').addEventListener('click', () => { root.innerHTML = ''; });
        return;
      }

      const backdrop = document.createElement('div');
      backdrop.className = 'modal-backdrop';
      let dialog = document.createElement('div');
      dialog.className = 'modal-card';
      dialog.setAttribute('role', 'dialog');
      dialog.setAttribute('aria-modal', 'true');
      backdrop.appendChild(dialog);
      root.appendChild(backdrop);

      if (mode === 'two_visible_modals') {
        const dialog2 = document.createElement('div');
        dialog2.className = 'modal-card';
        dialog2.setAttribute('role', 'dialog');
        dialog2.setAttribute('aria-modal', 'true');
        dialog2.innerHTML = \`<div>Al doilea dialog vizibil</div><div>Titular: \${CFG.SRC_IBAN}</div><div>Partener: \${CFG.DST_IBAN}</div><div>Data: \${CFG.TODAY_ISO}</div><div>\${CFG.AMOUNT_DISPLAY}</div><div>\${CFG.REF_TARGET}</div><div data-cy="tx-status">Tranzactia a fost inregistrata</div>\`;
        backdrop.appendChild(dialog2);
      }

      const renderFinalModalContent = (targetDialog = dialog) => {
        let titular = CFG.SRC_IBAN;
        let partener = CFG.DST_IBAN;
        let amount = CFG.AMOUNT_DISPLAY;
        let statusText = 'Tranzacția a fost înregistrată';
        let advisoryText = 'Dacă observi o eroare, contactează banca.';
        let dlUrl = '/download/valid.pdf';
        let extraHiddenHtml = '';

        if (mode === 'swapped_iban') {
          titular = CFG.DST_IBAN;
          partener = CFG.SRC_IBAN;
        } else if (mode === 'wrong_amount') {
          amount = '-1.100,00 RON';
        } else if (mode === 'genuine_rejected') {
          statusText = 'Plata a fost respinsă — fonduri insuficiente';
          advisoryText = '';
          dlUrl = '/download/fail';
        } else if (mode === 'negative_not_confirmed') {
          statusText = 'Plata nu a fost confirmată';
          advisoryText = '';
          dlUrl = '/download/fail';
        } else if (mode === 'future_scheduled') {
          statusText = 'Plata va fi executată mâine';
          advisoryText = '';
          dlUrl = '/download/fail';
        } else if (mode === 'status_unavailable') {
          statusText = 'Status indisponibil';
          advisoryText = 'Beneficiar înregistrat';
          dlUrl = '/download/fail';
        } else if (mode === 'contradictory_status') {
          statusText = 'Tranzacția a fost executată\\nPlata a fost respinsă';
        } else if (mode === 'processing_then_registered') {
          if (loadPass <= 1) {
            statusText = 'În curs de procesare';
            incCounter('processingModalReads');
          } else {
            statusText = 'Tranzacția a fost înregistrată';
          }
        } else if (mode === 'always_processing') {
          statusText = 'În curs de procesare';
          incCounter('processingModalReads');
        } else if (mode === 'pdf_download_fails') {
          statusText = 'Plata a fost executată';
          dlUrl = '/download/fail';
        } else if (mode === 'pdf_unrelated_demo_doc') {
          statusText = 'Plata a fost executată';
          dlUrl = '/download/unrelated-demo.pdf';
        } else if (mode === 'partial_modal_no_spinner') {
          statusText = 'Plata a fost executată';
        } else if (mode === 'rerendered_with_hidden_negative') {
          statusText = 'Plata a fost executată';
          extraHiddenHtml = '<span style="display:none">Plata a fost respinsa</span><span aria-hidden="true" style="visibility:hidden">Anulat</span>';
        } else if (mode === 'hidden_positive_decoy_unavailable') {
          statusText = 'Status indisponibil';
          advisoryText = '';
          extraHiddenHtml = '<span style="display:none">Plata a fost executată</span>';
        }

        targetDialog.innerHTML = \`
          <h3>Descarcă și printează</h3>
          <div class="field">Titular: \${titular}</div>
          <div class="field">Partener: \${partener}</div>
          <div class="field">Data: \${CFG.TODAY_ISO}</div>
          <div class="field">Suma: \${amount}</div>
          <div class="field">Referința: \${CFG.REF_TARGET}</div>
          <div data-cy="tx-status" class="status-line">\${statusText.replace(/\\n/g, '<br/>')}</div>
          \${extraHiddenHtml}
          \${advisoryText ? \`<div class="advisory">\${advisoryText}</div>\` : ''}
          <div style="margin-top:12px; display:flex; gap:8px;">
            <button type="button" data-cy="download-button" id="real-dl-btn">Descarcă PDF</button>
            <button type="button" id="cancel-modal-btn">Anulează</button>
          </div>
        \`;
        wireDownloadButton(document.getElementById('real-dl-btn'), mode, dlUrl);
        document.getElementById('cancel-modal-btn').addEventListener('click', () => {
          root.innerHTML = '';
        });
      };

      // Partial modal WITHOUT any spinner: IBAN + amount first, status + ref + date delayed
      if (mode === 'partial_modal_no_spinner') {
        const delayMs = CFG.modalLoadDelayMs ?? 240;
        dialog.innerHTML = \`
          <h3>Descarcă și printează</h3>
          <div class="field">Titular: \${CFG.SRC_IBAN}</div>
          <div class="field">Partener: \${CFG.DST_IBAN}</div>
          <div class="field">Suma: \${CFG.AMOUNT_DISPLAY}</div>
        \`;
        setTimeout(() => {
          renderFinalModalContent(dialog);
        }, delayMs);
        return;
      }

      // Re-rendered modal (DOM node replaced after 110ms) with hidden negative span inside
      if (mode === 'rerendered_with_hidden_negative') {
        dialog.innerHTML = \`
          <h3>Descarcă și printează</h3>
          <div class="field">Titular: \${CFG.SRC_IBAN}</div>
          <div class="field">Suma: \${CFG.AMOUNT_DISPLAY}</div>
        \`;
        setTimeout(() => {
          const freshDialog = document.createElement('div');
          freshDialog.className = 'modal-card';
          freshDialog.setAttribute('role', 'dialog');
          freshDialog.setAttribute('aria-modal', 'true');
          backdrop.replaceChild(freshDialog, dialog);
          dialog = freshDialog;
          renderFinalModalContent(freshDialog);
        }, CFG.modalLoadDelayMs ?? 120);
        return;
      }

      const modalDelay =
        mode === 'delayed_staggered_registered'
          ? (CFG.modalLoadDelayMs ?? 250)
          : (CFG.modalLoadDelayMs ?? 0);
      if (modalDelay > 0) {
        dialog.innerHTML = '<div class="spinner" aria-busy="true">Se incarca ...</div>';
        setTimeout(() => {
          dialog.innerHTML = '<div class="spinner" aria-busy="true">Se incarca ...</div><div>Titular: ' + CFG.SRC_IBAN + '</div>';
        }, Math.floor(modalDelay * 0.4));
        setTimeout(() => {
          renderFinalModalContent();
        }, modalDelay);
      } else {
        renderFinalModalContent();
      }
    }

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        document.getElementById('modal-root').innerHTML = '';
      }
    });

    function renderTransferForm() {
      document.getElementById('modal-root').innerHTML = '';
      document.getElementById('top-actions')?.remove();
      document.getElementById('app').innerHTML = \`
        <form id="new-transfer-form">
          <input data-cy="receiver-name-input" type="text" />
          <input data-cy="base-account-input" type="text" />
          <input data-cy="amount-input" type="text" />
          <input data-cy="payment-reference-input" type="text" />
          <button type="button" data-cy="currency-select">RON</button>
          <button type="button" data-cy="submit-button" id="tf-submit">Finalizeaza transferul</button>
        </form>
      \`;
      document.getElementById('tf-submit').addEventListener('click', () => {
        incCounter('submitClicks');
        location.hash = '#/orders/sign/SYNTHSIGN1';
        setTimeout(() => {
          document.getElementById('app').innerHTML =
            '<div>Solicitarea a fost semnata cu succes. Poti verifica statusul in lista de tranzactii.</div>';
        }, 20);
      });
    }

    function route() {
      const h = location.hash || '#/overview';
      if (h.includes('/currentAccount/ACC1/transactions')) {
        renderTransactions();
      } else if (h.includes('/payment-form/') && h.includes('/new-transfer')) {
        renderTransferForm();
      } else if (h.includes('/orders/sign/')) {
        document.getElementById('app').innerHTML = '<div>Asteptam aprobarea in George ID</div>';
      } else if (h.includes('#/orders')) {
        document.getElementById('modal-root').innerHTML = '';
        document.getElementById('app').innerHTML = '<h1>Orders</h1><div data-order-row="1" data-order-id="ORD-FAKE">Transmis ' + CFG.REF_TARGET + ' ' + CFG.AMOUNT_DISPLAY + '</div>';
      } else {
        renderOverview();
      }
    }

    window.addEventListener('hashchange', route);
    route();
  </script>
</body>
</html>`;
}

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

function expectZeroSubmitAndRedo(counters: HarnessCounters): void {
  expect(counters.submitClicks).toBe(0);
  expect(counters.redoClicks).toBe(0);
}

describe.skipIf(!hasChrome)('BcrGeorgeAdapter offline Playwright dynamic modal integration', () => {
  let server: Server;
  let baseUrl = '';
  let currentScenario: SyntheticScenario = { modalMode: 'registered_with_advisory' };
  const validPdf = makeValidRasterPdfBytes(12_500);
  const unrelatedDemoPdf = makeTextPdfBytes('DEMO DOCUMENT - TEST ONLY', 12_500);
  const tempDirs: string[] = [];

  function makeTempDir(label: string): string {
    const dir = mkdtempSync(join(tmpdir(), `um-pw-${label}-`));
    tempDirs.push(dir);
    return dir;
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

  beforeAll(async () => {
    server = createServer((req, res) => {
      const urlPath = (req.url ?? '/').split('?')[0];
      if (urlPath === '/download/valid.pdf') {
        res.writeHead(200, {
          'Content-Type': 'application/pdf',
          'Content-Disposition': 'attachment; filename="dovada-sintetica.pdf"',
          'Content-Length': String(validPdf.byteLength)
        });
        res.end(validPdf);
        return;
      }
      if (urlPath === '/inline/valid.pdf') {
        res.writeHead(200, {
          'Content-Type': 'application/pdf',
          'Content-Length': String(validPdf.byteLength)
        });
        res.end(validPdf);
        return;
      }
      if (urlPath === '/inline/DRSYNTH9999.pdf') {
        res.writeHead(200, {
          'Content-Type': 'application/pdf',
          'Content-Disposition': 'inline; filename="DRSYNTH9999.pdf"',
          'Content-Length': String(validPdf.byteLength)
        });
        res.end(validPdf);
        return;
      }
      if (urlPath === '/download/DRSYNTH9999.pdf') {
        res.writeHead(200, {
          'Content-Type': 'application/pdf',
          'Content-Disposition': 'attachment; filename="DRSYNTH9999.pdf"',
          'Content-Length': String(validPdf.byteLength)
        });
        res.end(validPdf);
        return;
      }
      if (urlPath === '/octet-stream/valid-receipt.pdf') {
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': 'inline; filename="dovada-sintetica.pdf"',
          'Content-Length': String(validPdf.byteLength)
        });
        res.end(validPdf);
        return;
      }
      if (urlPath === '/popup-download') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          '<!doctype html><html><body><script>' +
            'setTimeout(() => {' +
            'const a = document.createElement("a");' +
            'a.href = "/download/valid.pdf";' +
            'a.download = "dovada-popup.pdf";' +
            'document.body.appendChild(a);' +
            'a.click();' +
            '}, 50);' +
            '</script></body></html>'
        );
        return;
      }
      if (urlPath === '/download/unrelated-demo.pdf') {
        res.writeHead(200, {
          'Content-Type': 'application/pdf',
          'Content-Disposition': 'attachment; filename="demo.pdf"',
          'Content-Length': String(unrelatedDemoPdf.byteLength)
        });
        res.end(unrelatedDemoPdf);
        return;
      }
      if (urlPath === '/download/fail') {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('Simulated PDF server error');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(buildSyntheticGeorgeHtml(currentScenario));
    });
    await new Promise<void>((resolveReady) => server.listen(0, '127.0.0.1', resolveReady));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind local synthetic server');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  });

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  async function runReconcileScenario(
    scenario: SyntheticScenario,
    opts?: {
      maxProcessingRechecks?: number;
      modalWaitTimeoutMs?: number;
      txHistoryTimeoutMs?: number;
      officialPdfPollMs?: number;
    }
  ) {
    currentScenario = scenario;
    const dir = makeTempDir('reconcile');
    const stagingPdfPath = join(dir, 'staging.pdf');
    const metrics: Array<{ stage: string; outcome: string; code: string; durationMs: number; attempt?: number }> = [];
    const logs: string[] = [];

    let browser: Browser | null = null;
    let context: BrowserContext | null = null;
    let page: Page | null = null;

    const supervisor: IBrowserSessionSupervisor = {
      discoverBrowser: () => ({
        found: true,
        browser: 'chrome',
        executablePath: CHROME_PATH,
        channel: 'chrome',
        checkedPaths: []
      }),
      launchProfile: async (): Promise<ManagedBrowserSession> => {
        browser = await chromium.launch({
          executablePath: CHROME_PATH,
          headless: true,
          args: ['--no-sandbox', '--disable-gpu']
        });
        context = await browser.newContext({
          acceptDownloads: true,
          viewport: scenario.viewport ?? { width: 1280, height: 800 }
        });
        if (scenario.disableCdpSession) {
          (context as unknown as { newCDPSession?: unknown }).newCDPSession = async () => {
            throw new Error('Simulated CDP unavailable');
          };
        }
        page = await context.newPage();
        return {
          profile: 'bcr-george',
          context,
          page,
          browserKind: 'chrome',
          close: async () => {
            await browser?.close().catch(() => undefined);
          }
        };
      },
      closeProfile: async () => undefined,
      closeAll: async () => undefined,
      isProfileActive: () => false
    };

    const adapter = new BcrGeorgeAdapter({
      supervisor,
      manifestService: loadManifestService(),
      baseUrl,
      officialPdfPollMs: opts?.officialPdfPollMs ?? 5_000,
      txHistoryTimeoutMs: opts?.txHistoryTimeoutMs,
      settleDelayMs: 50,
      maxProcessingRechecks: opts?.maxProcessingRechecks ?? 2,
      modalWaitTimeoutMs: opts?.modalWaitTimeoutMs ?? 4_000,
      onStageMetric: (m: { stage: string; outcome: string; code: string; durationMs: number; attempt?: number }) => {
        metrics.push(m);
      },
      onLog: (_lvl, msg) => logs.push(msg)
    } as ConstructorParameters<typeof BcrGeorgeAdapter>[0]);

    try {
      await adapter.openBankSession('SYNTHUSER1');
      const result = await adapter.reconcileOrder({
        georgeUserId: 'SYNTHUSER1',
        sourceIban: SRC_IBAN,
        destinationIban: DST_IBAN,
        beneficiaryName: BENEFICIARY,
        amountBani: AMOUNT_BANI,
        paymentReference: REF_TARGET,
        submittedAt: new Date().toISOString(),
        preSubmitOrderIds: [],
        balanceBeforeBani: '500000',
        pushExpiresAt: new Date(Date.now() + 30_000).toISOString(),
        stagingPdfPath
      } as Parameters<BcrGeorgeAdapter['reconcileOrder']>[0]);

      const counters: HarnessCounters = page
        ? await (page as Page).evaluate(() => {
            const win = window as unknown as {
              __readCounters?: () => HarnessCounters;
              __counters?: HarnessCounters;
            };
            return (
              win.__readCounters?.() ??
              win.__counters ?? {
                submitClicks: 0,
                redoClicks: 0,
                otherPrintClicks: 0,
                targetPrintClicks: 0,
                downloadClicks: 0,
                txLoads: 0,
                processingModalReads: 0,
                printClickedWhileSpinnerVisible: 0
              }
            );
          })
        : {
            submitClicks: 0,
            redoClicks: 0,
            otherPrintClicks: 0,
            targetPrintClicks: 0,
            downloadClicks: 0,
            txLoads: 0,
            processingModalReads: 0,
            printClickedWhileSpinnerVisible: 0
          };
      const printStylePresent = page
        ? await (page as Page).evaluate(() => Boolean(document.getElementById('um-modal-print-isolate')))
        : false;
      const finalUrl = page ? (page as Page).url() : '';

      return { result, counters, finalUrl, stagingPdfPath, metrics, logs, printStylePresent };
    } finally {
      await adapter.closeBankSession().catch(() => undefined);
      if (browser) await (browser as Browser).close().catch(() => undefined);
    }
  }

  it('handles body.modal-open, background rejected row, advisory notice, and downloads valid PDF at 960x660 and 1280x800', async () => {
    for (const vp of [
      { width: 960, height: 660 },
      { width: 1280, height: 800 }
    ]) {
      const run = await runReconcileScenario({
        modalMode: 'registered_with_advisory',
        bodyModalOpenClass: true,
        viewport: vp
      });

      expect(run.result.outcome).toBe('found_transmis');
      expect(run.result.bankOrderId).toBe(DR_TARGET);
      expectZeroSubmitAndRedo(run.counters);
      expect(run.counters.targetPrintClicks).toBe(1);
      expect(run.counters.downloadClicks).toBe(1);
      expect(existsSync(run.stagingPdfPath)).toBe(true);
      expect(readFileSync(run.stagingPdfPath).subarray(0, 5).toString('ascii')).toBe('%PDF-');
    }
  }, 30_000);

  it('waits for delayed staggered modal rendering and scopes Print click to target DR row even when another DR is expanded first', async () => {
    const run = await runReconcileScenario({
      modalMode: 'delayed_staggered_registered',
      listLoadDelayMs: 120,
      modalLoadDelayMs: 320,
      otherExpandedFirst: true
    });

    expect(run.result.outcome).toBe('found_transmis');
    expect(run.result.bankOrderId).toBe(DR_TARGET);
    expect(run.counters.otherPrintClicks).toBe(0);
    expect(run.counters.targetPrintClicks).toBe(1);
    expectZeroSubmitAndRedo(run.counters);
    expect(existsSync(run.stagingPdfPath)).toBe(true);
  }, 30_000);

  it('waits for complete snapshot on partial modal WITHOUT spinner (IBAN + amount first, status + ref + date delayed)', async () => {
    const run = await runReconcileScenario({
      modalMode: 'partial_modal_no_spinner',
      modalLoadDelayMs: 260
    });

    expect(run.result.outcome).toBe('found_transmis');
    expect(run.result.bankOrderId).toBe(DR_TARGET);
    expect(run.result.bankStatusEvidence).toBe('executed');
    expectZeroSubmitAndRedo(run.counters);
    expect(run.counters.downloadClicks).toBe(1);
    expect(existsSync(run.stagingPdfPath)).toBe(true);
  }, 30_000);

  it('waits for detail spinner hidden even when Print button is already enabled', async () => {
    const run = await runReconcileScenario({
      modalMode: 'registered_with_advisory',
      printEnabledWhileDetailSpinnerVisible: true,
      detailSpinnerDelayMs: 240
    });

    expect(run.result.outcome).toBe('found_transmis');
    expect(run.result.bankOrderId).toBe(DR_TARGET);
    expect(run.counters.printClickedWhileSpinnerVisible).toBe(0);
    expect(run.counters.targetPrintClicks).toBe(1);
    expectZeroSubmitAndRedo(run.counters);
    expect(existsSync(run.stagingPdfPath)).toBe(true);
  }, 30_000);

  it('handles re-rendered modal and strictly ignores hidden display:none text in both directions', async () => {
    const positiveRun = await runReconcileScenario({
      modalMode: 'rerendered_with_hidden_negative',
      modalLoadDelayMs: 140
    });
    expect(positiveRun.result.outcome).toBe('found_transmis');
    expect(positiveRun.result.bankStatusEvidence).toBe('executed');
    expect(positiveRun.counters.downloadClicks).toBe(1);
    expectZeroSubmitAndRedo(positiveRun.counters);
    expect(existsSync(positiveRun.stagingPdfPath)).toBe(true);

    const hiddenPosDecoyRun = await runReconcileScenario(
      { modalMode: 'hidden_positive_decoy_unavailable' },
      { modalWaitTimeoutMs: 1_200 }
    );
    expect(hiddenPosDecoyRun.result.outcome).toBe('still_unknown');
    expect(hiddenPosDecoyRun.counters.downloadClicks).toBe(0);
    expectZeroSubmitAndRedo(hiddenPosDecoyRun.counters);
    expect(existsSync(hiddenPosDecoyRun.stagingPdfPath)).toBe(false);
  }, 45_000);

  it('supports Path 1b custom modal anchored uniquely via visible download-button and fails closed with MODAL_NOT_UNIQUE on 2 download buttons', async () => {
    const okRun = await runReconcileScenario({ modalMode: 'custom_modal_path_1b' });
    expect(okRun.result.outcome).toBe('found_transmis');
    expect(okRun.result.bankOrderId).toBe(DR_TARGET);
    expect(okRun.counters.downloadClicks).toBe(1);
    expectZeroSubmitAndRedo(okRun.counters);
    expect(existsSync(okRun.stagingPdfPath)).toBe(true);
    expect(okRun.metrics.some((m) => m.code === 'MODAL_ANCHORED_BY_DOWNLOAD_BTN')).toBe(true);

    const twoBtnRun = await runReconcileScenario(
      { modalMode: 'two_download_buttons_path_1b' },
      { modalWaitTimeoutMs: 1_200 }
    );
    expect(twoBtnRun.result.outcome).toBe('still_unknown');
    expect(twoBtnRun.result.diagnosticCode).toBe('MODAL_NOT_UNIQUE');
    expect(twoBtnRun.counters.downloadClicks).toBe(0);
    expectZeroSubmitAndRedo(twoBtnRun.counters);
    expect(existsSync(twoBtnRun.stagingPdfPath)).toBe(false);
  }, 45_000);

  it('ignores hidden decoy modal with Respins and fails closed when two visible modals appear simultaneously', async () => {
    const decoyRun = await runReconcileScenario({ modalMode: 'hidden_decoy_then_real' });
    expect(decoyRun.result.outcome).toBe('found_transmis');
    expect(decoyRun.counters.downloadClicks).toBe(1);
    expectZeroSubmitAndRedo(decoyRun.counters);

    const twoRun = await runReconcileScenario(
      { modalMode: 'two_visible_modals' },
      { modalWaitTimeoutMs: 1_200 }
    );
    expect(twoRun.result.outcome).toBe('still_unknown');
    expect(twoRun.result.diagnosticCode).toBe('MODAL_NOT_UNIQUE');
    expect(twoRun.counters.downloadClicks).toBe(0);
    expectZeroSubmitAndRedo(twoRun.counters);
    expect(twoRun.finalUrl).not.toContain('#/orders');
  }, 30_000);

  it('fails closed on genuine rejection, contradictory status, swapped IBAN, and wrong amount without #/orders bypass', async () => {
    for (const [mode, expectedCode] of [
      ['genuine_rejected', 'MODAL_STATUS_REJECTED'],
      ['contradictory_status', 'MODAL_STATUS_CONTRADICTORY'],
      ['swapped_iban', 'MODAL_FIELD_MISMATCH'],
      ['wrong_amount', 'MODAL_FIELD_MISMATCH']
    ] as const) {
      const run = await runReconcileScenario({ modalMode: mode });
      expect(run.result.outcome).toBe('still_unknown');
      expect(run.result.diagnosticCode).toBe(expectedCode);
      expect(run.counters.downloadClicks).toBe(0);
      expectZeroSubmitAndRedo(run.counters);
      expect(run.finalUrl).not.toContain('#/orders');
    }
  }, 45_000);

  it('re-checks read-only when processing transitions to registered (asserting processingModalReads >= 1 via sessionStorage), and stops safely when always processing', async () => {
    const recovered = await runReconcileScenario(
      { modalMode: 'processing_then_registered' },
      { maxProcessingRechecks: 2 }
    );
    expect(recovered.result.outcome).toBe('found_transmis');
    expect(recovered.result.bankOrderId).toBe(DR_TARGET);
    expect(recovered.counters.txLoads).toBeGreaterThanOrEqual(2);
    expect(recovered.counters.processingModalReads).toBeGreaterThanOrEqual(1);
    expect(recovered.counters.targetPrintClicks).toBeGreaterThanOrEqual(2);
    expect(recovered.counters.downloadClicks).toBe(1);
    expectZeroSubmitAndRedo(recovered.counters);

    const expired = await runReconcileScenario(
      { modalMode: 'always_processing' },
      { maxProcessingRechecks: 2 }
    );
    expect(expired.result.outcome).toBe('still_unknown');
    expect(expired.result.diagnosticCode).toBe('BANK_STILL_PROCESSING_TIMEOUT');
    expect(expired.counters.processingModalReads).toBeGreaterThanOrEqual(2);
    expect(expired.counters.downloadClicks).toBe(0);
    expectZeroSubmitAndRedo(expired.counters);
    expect(expired.finalUrl).not.toContain('#/orders');
  }, 45_000);

  it('Layer 2.1 retry: recovers cleanly when first download click is ignored and second emits download', async () => {
    const run = await runReconcileScenario({ modalMode: 'pdf_download_retry_second_ok' });
    expect(run.result.outcome).toBe('found_transmis');
    expect(run.result.bankOrderId).toBe(DR_TARGET);
    expect(run.result.proofCaptureMethod).toBe('official_bcr_server_pdf');
    expect(run.counters.downloadClicks).toBe(2);
    expectZeroSubmitAndRedo(run.counters);
    expect(existsSync(run.stagingPdfPath)).toBe(true);
    expect(run.metrics.some((m) => m.code === 'PDF_DOWNLOADED_EVENT' && m.attempt === 2)).toBe(true);
  }, 90_000);

  it('Layer 2.2: captures inline HTTP application/pdf response without Chrome download event', async () => {
    const run = await runReconcileScenario({ modalMode: 'pdf_inline_http_response' });
    expect(run.result.outcome).toBe('found_transmis');
    expect(run.result.bankOrderId).toBe(DR_TARGET);
    expect(run.result.proofCaptureMethod).toBe('official_bcr_server_pdf');
    expect(run.counters.downloadClicks).toBe(1);
    expectZeroSubmitAndRedo(run.counters);
    expect(existsSync(run.stagingPdfPath)).toBe(true);
    expect(run.metrics.some((m) => m.code === 'PDF_DOWNLOADED_RESPONSE')).toBe(true);

    const verifiedDarkBars = await new PdfVerifier().verifyOfficialBankPdfStrict(run.stagingPdfPath, {
      modalDomVerified: true,
      expected: {
        sourceIban: SRC_IBAN,
        destinationIban: DST_IBAN,
        amountBani: AMOUNT_BANI,
        paymentReference: REF_TARGET,
        bankOrderId: DR_TARGET
      }
    });
    expect(verifiedDarkBars.valid).toBe(false);
    expect(verifiedDarkBars.manualReviewRequired).toBe(true);

    const verified = await new PdfVerifier({
      ocrEngine: {
        isAvailable: () => true,
        recognizePng: async () => ({
          ok: true,
          text: `Titular: ION TEST\nCod IBAN ${SRC_IBAN}\nPartener: ${BENEFICIARY}\nCod IBAN ${DST_IBAN}\n-100,00 RON\nDetaliile platii: ${REF_TARGET}\nTranzactia a fost inregistrata.`,
          confidence: 95,
          durationMs: 4,
          imageWidth: 300,
          imageHeight: 200,
          lang: 'ron+eng'
        })
      }
    }).verifyOfficialBankPdfStrict(run.stagingPdfPath, {
      modalDomVerified: true,
      expected: {
        sourceIban: SRC_IBAN,
        destinationIban: DST_IBAN,
        amountBani: AMOUNT_BANI,
        paymentReference: REF_TARGET,
        bankOrderId: DR_TARGET
      }
    });
    expect(verified.valid).toBe(true);
    expect(verified.verificationSource).toBe('local_ocr');
  }, 30_000);

  it('Layer 2.3 CDP Page.printToPDF fallback on verified modal passes real PdfVerifier.verifyBankProof (unpdf), and NEVER fires on rejected/negative/future/unknown modals', async () => {
    // Positive: verified modal with failing 2.1 + 2.2 falls back to Layer 2.3 CDP Page.printToPDF
    const cdpRun = await runReconcileScenario({ modalMode: 'pdf_download_fails' });
    expect(cdpRun.result.outcome).toBe('found_transmis');
    expect(cdpRun.result.bankOrderId).toBe(DR_TARGET);
    expect(cdpRun.result.proofCaptureMethod).toBe('cdp_print_fallback');
    expect(cdpRun.result.pdfCapturedPath).toBeTruthy();
    expect(existsSync(cdpRun.stagingPdfPath)).toBe(true);
    expect(cdpRun.printStylePresent).toBe(false);
    expect(cdpRun.metrics.some((m) => m.code === 'PDF_FALLBACK_MODAL_CDP')).toBe(true);
    expectZeroSubmitAndRedo(cdpRun.counters);

    const verifier = new PdfVerifier();
    const verified = await verifier.verifyBankProof(cdpRun.stagingPdfPath, {
      destinationIban: DST_IBAN,
      sourceIban: SRC_IBAN,
      amountBani: AMOUNT_BANI,
      paymentReference: REF_TARGET,
      bankOrderId: DR_TARGET
    });
    expect(verified.valid).toBe(true);
    expect(verified.hasTextLayer).toBe(true);
    expect(verified.matchesDestinationIban).toBe(true);
    expect(verified.matchesSourceIban).toBe(true);
    expect(verified.matchesAmount).toBe(true);
    expect(verified.matchesReference).toBe(true);
    expect(verified.matchesOrderId).toBe(true);

    // Negative guard: 0 CDP fallback when modal is rejected / negative / future / unknown
    for (const blockedMode of [
      'genuine_rejected',
      'negative_not_confirmed',
      'future_scheduled',
      'status_unavailable'
    ] as const) {
      const negRun = await runReconcileScenario(
        { modalMode: blockedMode },
        { modalWaitTimeoutMs: 1_200 }
      );
      expect(negRun.result.outcome).toBe('still_unknown');
      expect(negRun.result.pdfCapturedPath ?? null).toBeNull();
      expect(existsSync(negRun.stagingPdfPath)).toBe(false);
      expect(negRun.counters.downloadClicks).toBe(0);
      expect(negRun.metrics.some((m) => m.code === 'PDF_FALLBACK_MODAL_CDP')).toBe(false);
      expectZeroSubmitAndRedo(negRun.counters);
    }
  }, 60_000);

  it('rejects unrelated PDF ("DEMO DOCUMENT - TEST ONLY") end-to-end with 0 portal uploads', async () => {
    const run = await runReconcileScenario({ modalMode: 'pdf_unrelated_demo_doc' });
    expect(run.result.outcome).toBe('found_transmis');
    expect(run.counters.downloadClicks).toBe(1);
    expectZeroSubmitAndRedo(run.counters);
    expect(existsSync(run.stagingPdfPath)).toBe(true);

    // Direct strict PDF verifier rejection
    const verifier = new PdfVerifier();
    const strictCheck = await verifier.verifyOfficialBankPdfStrict(run.stagingPdfPath, {
      modalDomVerified: true,
      expected: {
        sourceIban: SRC_IBAN,
        destinationIban: DST_IBAN,
        amountBani: AMOUNT_BANI,
        paymentReference: REF_TARGET,
        bankOrderId: DR_TARGET
      }
    });
    expect(strictCheck.valid).toBe(false);
    expect(strictCheck.hasTextLayer).toBe(true);
    expect(strictCheck.contradictions.length).toBeGreaterThan(0);

    // End-to-end PaymentOrchestrator rejection -> PARTIAL_FAILED_PDF with 0 portal uploads
    const dir = makeTempDir('e2e-unrelated-pdf-');
    const store = new LedgerStore({ dbPath: join(dir, 'ledger.sqlite'), backupsDir: join(dir, 'backups') });
    store.open();
    try {
      store.upsertPortalAccount({
        id: 'acct-synth',
        label: 'District Test',
        email: 'test@example.invalid',
        kind: 'biserici'
      });
      store.upsertLocationFromSync({
        portalAccountId: 'acct-synth',
        consumptionId: 'C1',
        name: BENEFICIARY,
        iban: DST_IBAN,
        payEnabled: true,
        payOpEnabled: false,
        dashboardBalanceBani: '0',
        computedBalanceBani: '0',
        balanceReconciled: true,
        lastSyncAt: '2026-12-22T10:00:00.000Z'
      });
      const inv: InvoiceRecord = {
        id: 'acct-synth:C1:inv-demo-1',
        portalAccountId: 'acct-synth',
        consumptionId: 'C1',
        invoiceId: 'inv-demo-1',
        locationName: BENEFICIARY,
        providerName: 'UTIL',
        cif: 'RO11223344',
        invoiceNumber: 'SYNTH7701',
        referintaConferinta: '0100',
        issueDate: '2026-12-22',
        dueDate: '2026-12-28',
        sumaBani: AMOUNT_BANI,
        paidAmountBani: '0',
        remainingBani: AMOUNT_BANI,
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
        destinationIban: DST_IBAN,
        payEnabled: true,
        activeTransferId: null,
        activeTransferStatus: null,
        updatedAt: '2026-12-22T10:00:00.000Z'
      };
      store.replaceInvoicesForAccount('acct-synth', [inv]);
      store.createTransfer({
        id: 'tr-unrelated-e2e',
        batchId: null,
        portalAccountId: 'acct-synth',
        consumptionId: 'C1',
        invoiceId: 'inv-demo-1',
        invoiceNumber: 'SYNTH7701',
        locationName: BENEFICIARY,
        providerName: 'UTIL',
        issueDate: '2026-12-22',
        amountBani: AMOUNT_BANI,
        sourceIban: SRC_IBAN,
        destinationIban: DST_IBAN,
        beneficiaryName: BENEFICIARY,
        paymentReference: REF_TARGET,
        referenceCompacted: false,
        status: 'INITIATING'
      });
      store.transitionTransfer('tr-unrelated-e2e', {
        status: 'UNKNOWN_PENDING_RECONCILE',
        submittedAt: new Date().toISOString(),
        pushExpiresAt: new Date(Date.now() + 60_000).toISOString()
      });

      const vault = new SecretVault(join(dir, 'vault.json'), makeMockVaultBackend());
      vault.initAfterAppReady();
      vault.setGeorgeUserId('SYNTHUSER1');
      vault.setPortalPassword('acct-synth', 'synth-pass');

      const uploadCalls = vi.fn();
      const orchestrator = new PaymentOrchestrator({
        ledger: store,
        vault,
        archiveFs: new ArchiveFs({ userDataDir: dir, documentsDir: join(dir, 'archive') }),
        pdfVerifier: verifier,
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
          executeSingleTransfer: async () => {
            throw new Error('unused');
          },
          captureOrderPdf: async () => {
            throw new Error('unused');
          },
          reconcileOrder: async () => run.result
        },
        manualAttachAdapter: {} as unknown as IManualAttachAdapter,
        whatsappMessenger: {} as unknown as IWhatsAppMessenger,
        selectorManifest: loadManifestService(),
        redactor: new DiagnosticRedactor()
      });

      const reconciled = await orchestrator.autoReconcileTransfer('tr-unrelated-e2e');
      expect(reconciled.status).toBe('PARTIAL_FAILED_PDF');
      expect(uploadCalls).toHaveBeenCalledTimes(0);
    } finally {
      store.close();
    }
  }, 45_000);

  it('separates confirmed bank payment from failed PDF download when all 3 PDF layers fail', async () => {
    const run = await runReconcileScenario({
      modalMode: 'pdf_download_fails',
      disableCdpSession: true
    });
    expect(run.result.outcome).toBe('found_transmis');
    expect(run.result.bankOrderId).toBe(DR_TARGET);
    expect(run.result.pdfCapturedPath ?? null).toBeNull();
    expectZeroSubmitAndRedo(run.counters);
  }, 30_000);

  it('emits strictly anonymous monotonic stage telemetry (zero PII, IBANs, DR IDs, or amounts)', async () => {
    const run = await runReconcileScenario({
      modalMode: 'registered_with_advisory',
      listLoadDelayMs: 60,
      modalLoadDelayMs: 80
    });
    expect(run.result.outcome).toBe('found_transmis');
    expectZeroSubmitAndRedo(run.counters);
    expect(run.metrics.length).toBeGreaterThanOrEqual(4);
    for (const m of run.metrics) {
      expect(m.durationMs).toBeGreaterThanOrEqual(0);
      const serialized = JSON.stringify(m);
      expect(serialized).not.toContain(SRC_IBAN);
      expect(serialized).not.toContain(DST_IBAN);
      expect(serialized).not.toContain(DR_TARGET);
      expect(serialized).not.toContain(REF_TARGET);
      expect(serialized).not.toContain('100,00');
      expect(serialized).not.toContain(BENEFICIARY);
    }
  }, 30_000);

  it('remains reliable across repeated runs with variable delays (0 resubmits, 0 false confirmations)', async () => {
    const delays = [0, 120, 260];
    for (const delay of delays) {
      const run = await runReconcileScenario({
        modalMode: 'delayed_staggered_registered',
        listLoadDelayMs: delay,
        modalLoadDelayMs: delay,
        otherExpandedFirst: true
      });
      expect(run.result.outcome).toBe('found_transmis');
      expectZeroSubmitAndRedo(run.counters);
      expect(run.counters.otherPrintClicks).toBe(0);
      expect(run.counters.downloadClicks).toBe(1);
      expect(existsSync(run.stagingPdfPath)).toBe(true);
    }
  }, 45_000);

  it('Mode B (image_receipt): supports real BCR single-printing-modal raster <img> preview via isolated DR row verification, and fails closed on wrong dest / processing / missing date', async () => {
    const okRun = await runReconcileScenario({
      modalMode: 'image_receipt_ok',
      detailSpinnerDelayMs: 60
    });
    expect(okRun.result.outcome).toBe('found_transmis');
    expect(okRun.result.bankOrderId).toBe(DR_TARGET);
    expect(okRun.result.proofCaptureMethod).toBe('official_bcr_server_pdf');
    expect(okRun.result.modalDomVerified).toBe(true);
    expect(okRun.result.bankStatusEvidence).toBe('registered');
    expect(okRun.counters.downloadClicks).toBe(1);
    expectZeroSubmitAndRedo(okRun.counters);
    expect(existsSync(okRun.stagingPdfPath)).toBe(true);
    expect(okRun.metrics.some((m) => m.code === 'MODAL_IMAGE_RECEIPT_VERIFIED')).toBe(true);

    const strictCheck = await new PdfVerifier({
      ocrEngine: {
        isAvailable: () => true,
        recognizePng: async () => ({
          ok: true,
          text: `Titular: ION TEST\nCod IBAN ${SRC_IBAN}\nPartener: ${BENEFICIARY}\nCod IBAN ${DST_IBAN}\n-100,00 RON\nDetaliile platii: ${REF_TARGET}\nTranzactia a fost inregistrata.`,
          confidence: 95,
          durationMs: 4,
          imageWidth: 300,
          imageHeight: 200,
          lang: 'ron+eng'
        })
      }
    }).verifyOfficialBankPdfStrict(okRun.stagingPdfPath, {
      modalDomVerified: true,
      expected: {
        sourceIban: SRC_IBAN,
        destinationIban: DST_IBAN,
        amountBani: AMOUNT_BANI,
        paymentReference: REF_TARGET,
        bankOrderId: DR_TARGET
      }
    });
    expect(strictCheck.valid).toBe(true);
    expect(strictCheck.hasTextLayer).toBe(false);
    expect(strictCheck.verificationSource).toBe('local_ocr');
    expect(strictCheck.matchesDestinationIban).toBe(true);
    expect(strictCheck.matchesSourceIban).toBe(true);
    expect(strictCheck.matchesAmount).toBe(true);
    expect(strictCheck.matchesReference).toBe(true);
    expect(strictCheck.matchesOrderId).toBeNull();

    const noOcrCheck = await new PdfVerifier({ ocrEngine: null }).verifyOfficialBankPdfStrict(
      okRun.stagingPdfPath,
      {
        modalDomVerified: true,
        expected: {
          sourceIban: SRC_IBAN,
          destinationIban: DST_IBAN,
          amountBani: AMOUNT_BANI,
          paymentReference: REF_TARGET,
          bankOrderId: DR_TARGET
        }
      }
    );
    expect(noOcrCheck.valid).toBe(false);
    expect(noOcrCheck.reasonCode).toBe('PDF_OCR_UNAVAILABLE');
    expect(noOcrCheck.matchesDestinationIban).toBeNull();
    expect(noOcrCheck.matchesSourceIban).toBeNull();
    expect(noOcrCheck.matchesAmount).toBeNull();
    expect(noOcrCheck.matchesReference).toBeNull();
    expect(noOcrCheck.matchesOrderId).toBeNull();

    for (const negMode of [
      'image_receipt_wrong_dest',
      'image_receipt_processing',
      'image_receipt_missing_date'
    ] as const) {
      const negRun = await runReconcileScenario({ modalMode: negMode });
      expect(negRun.result.outcome).toBe('still_unknown');
      expect(negRun.counters.downloadClicks).toBe(0);
      expectZeroSubmitAndRedo(negRun.counters);
      expect(negRun.finalUrl).not.toContain('#/orders');
    }
  }, 45_000);

  it('audit #270 regressions: CR row non-bleed, single-printing-modal inner subparts, already-expanded row retry, Mode B Path 1b, popup download, and octet-stream PDF response', async () => {
    // Finding #1: adjacent CR row with rejected text, foreign IBAN, and print button must NOT bleed
    const crRun = await runReconcileScenario({ modalMode: 'image_receipt_adjacent_cr_row' });
    expect(crRun.result.outcome).toBe('found_transmis');
    expect(crRun.result.bankOrderId).toBe(DR_TARGET);
    expect(crRun.counters.otherPrintClicks).toBe(0);
    expect(crRun.counters.downloadClicks).toBe(1);
    expectZeroSubmitAndRedo(crRun.counters);
    expect(existsSync(crRun.stagingPdfPath)).toBe(true);

    // Finding #2: single-printing-modal containing inner data-cy="modal-header"/"modal-body"/"modal-close-btn"
    const subpartsRun = await runReconcileScenario({ modalMode: 'image_receipt_with_modal_subparts' });
    expect(subpartsRun.result.outcome).toBe('found_transmis');
    expect(subpartsRun.result.bankOrderId).toBe(DR_TARGET);
    expect(subpartsRun.result.modalDomVerified).toBe(true);
    expect(subpartsRun.counters.downloadClicks).toBe(1);
    expectZeroSubmitAndRedo(subpartsRun.counters);
    expect(existsSync(subpartsRun.stagingPdfPath)).toBe(true);

    // Finding #3: already-expanded DR row must NOT be clicked (which would collapse it)
    const expandedRun = await runReconcileScenario({ modalMode: 'image_receipt_already_expanded' });
    expect(expandedRun.result.outcome).toBe('found_transmis');
    expect(expandedRun.counters.targetRowToggleClicks).toBe(0);
    expect(expandedRun.counters.downloadClicks).toBe(1);
    expectZeroSubmitAndRedo(expandedRun.counters);
    expect(existsSync(expandedRun.stagingPdfPath)).toBe(true);

    // Finding #4b: Mode B anchored via Path 1b (download-button) when data-cy="single-printing-modal" changes
    const path1bImgRun = await runReconcileScenario({ modalMode: 'image_receipt_path_1b' });
    expect(path1bImgRun.result.outcome).toBe('found_transmis');
    expect(path1bImgRun.result.modalDomVerified).toBe(true);
    expect(path1bImgRun.metrics.some((m) => m.code === 'MODAL_ANCHORED_BY_DOWNLOAD_BTN')).toBe(true);
    expect(path1bImgRun.counters.downloadClicks).toBe(1);
    expectZeroSubmitAndRedo(path1bImgRun.counters);
    expect(existsSync(path1bImgRun.stagingPdfPath)).toBe(true);

    // Finding #5a: popup tab triggering download event
    const popupStart = Date.now();
    const popupRun = await runReconcileScenario({ modalMode: 'pdf_popup_download' });
    expect(popupRun.result.outcome).toBe('found_transmis');
    expect(popupRun.result.proofCaptureMethod).toBe('official_bcr_server_pdf');
    expect(popupRun.metrics.some((m) => m.code === 'PDF_DOWNLOADED_EVENT')).toBe(true);
    expect(Date.now() - popupStart).toBeLessThan(15_000);
    expectZeroSubmitAndRedo(popupRun.counters);
    expect(existsSync(popupRun.stagingPdfPath)).toBe(true);

    // Finding #5b: application/octet-stream HTTP response with PDF content-disposition / URL
    const octetRun = await runReconcileScenario({ modalMode: 'pdf_octet_stream_response' });
    expect(octetRun.result.outcome).toBe('found_transmis');
    expect(octetRun.result.proofCaptureMethod).toBe('official_bcr_server_pdf');
    expect(octetRun.metrics.some((m) => m.code === 'PDF_DOWNLOADED_RESPONSE')).toBe(true);
    expectZeroSubmitAndRedo(octetRun.counters);
    expect(existsSync(octetRun.stagingPdfPath)).toBe(true);
  }, 90_000);

  it('does NOT reload /transactions while the list spinner is still active and finishes cleanly once loaded', async () => {
    const slowRun = await runReconcileScenario(
      {
        modalMode: 'image_receipt_ok',
        listLoadDelayMs: 950
      },
      {
        txHistoryTimeoutMs: 350,
        officialPdfPollMs: 5_000,
        maxProcessingRechecks: 4
      }
    );
    expect(slowRun.result.outcome).toBe('found_transmis');
    expect(slowRun.result.modalDomVerified).toBe(true);
    expect(slowRun.counters.txLoads).toBe(1);
    expect(slowRun.metrics.some((m) => m.code === 'TX_HISTORY_LOAD_TIMEOUT')).toBe(true);
    expectZeroSubmitAndRedo(slowRun.counters);
    expect(existsSync(slowRun.stagingPdfPath)).toBe(true);
  }, 30_000);

  it('Astra 2026-12-26 #1/#2: empty tx list and full polling budget expiration fail safely', async () => {
    // 1. Empty transaction list ('Nu există tranzacții') fails safely (never confirmed_not_executed!)
    const emptyRun = await runReconcileScenario(
      { modalMode: 'empty_tx_list' },
      { maxProcessingRechecks: 1, officialPdfPollMs: 1_000 }
    );
    expect(emptyRun.result.outcome).toBe('still_unknown');
    expect(emptyRun.counters.downloadClicks).toBe(0);
    expectZeroSubmitAndRedo(emptyRun.counters);

    // 2. Full polling budget expiration while spinner never finishes -> still_unknown / TX_HISTORY_NOT_READY
    const expiredRun = await runReconcileScenario(
      { modalMode: 'image_receipt_ok', listLoadDelayMs: 60_000 },
      { txHistoryTimeoutMs: 200, officialPdfPollMs: 500, maxProcessingRechecks: 2 }
    );
    expect(expiredRun.result.outcome).toBe('still_unknown');
    expect(expiredRun.result.diagnosticCode).toBe('TX_HISTORY_NOT_READY');
    expect(expiredRun.counters.txLoads).toBe(1);
    expect(expiredRun.counters.downloadClicks).toBe(0);
    expectZeroSubmitAndRedo(expiredRun.counters);
  }, 30_000);

  it('Astra 2026-12-26 #3: Layer 2.2 HTTP PDF response with contradicting DR ID is ignored', async () => {
    const badRespRun = await runReconcileScenario(
      { modalMode: 'image_receipt_contradicting_dr_response' },
      { modalWaitTimeoutMs: 2_500 }
    );
    expect(badRespRun.result.pdfCapturedPath ?? null).toBeNull();
    expect(badRespRun.metrics.some((m) => m.code === 'PDF_DOWNLOADED_RESPONSE')).toBe(false);
    expect(existsSync(badRespRun.stagingPdfPath)).toBe(false);
    expectZeroSubmitAndRedo(badRespRun.counters);
  }, 120_000);

  it('Astra 2026-12-26 #4: Layer 2.1 download event with contradicting DR ID is rejected', async () => {
    const badDlRun = await runReconcileScenario(
      { modalMode: 'image_receipt_contradicting_dr_download' },
      { modalWaitTimeoutMs: 2_500 }
    );
    expect(badDlRun.result.pdfCapturedPath ?? null).toBeNull();
    expect(badDlRun.metrics.some((m) => m.code === 'PDF_DOWNLOADED_EVENT')).toBe(false);
    expect(existsSync(badDlRun.stagingPdfPath)).toBe(false);
    expectZeroSubmitAndRedo(badDlRun.counters);
  }, 30_000);

  it('Astra 2026-12-26 #5: post-payment tryCaptureOfficialServerPdf skips reload when spinner re-activates', async () => {
    currentScenario = { modalMode: 'post_pay_busy_spinner_before_reload', listLoadDelayMs: 20 };
    const postPayDir = makeTempDir('post-pay-spinner');
    const postPayPdf = join(postPayDir, 'post-pay.pdf');
    let browser: Browser | null = null;
    try {
      browser = await chromium.launch({
        executablePath: CHROME_PATH,
        headless: true,
        args: ['--no-sandbox', '--disable-gpu']
      });
      const context = await browser.newContext({ acceptDownloads: true });
      const page = await context.newPage();
      await page.goto(`${baseUrl}/#/overview`, { waitUntil: 'domcontentloaded' });
      const postPayAdapter = new BcrGeorgeAdapter({
        supervisor: {
          discoverBrowser: () => ({
            found: true,
            browser: 'chrome',
            executablePath: CHROME_PATH,
            channel: 'chrome',
            checkedPaths: []
          }),
          launchProfile: async () => ({
            profile: 'bcr-george',
            context,
            page,
            browserKind: 'chrome',
            close: async () => undefined
          }),
          closeProfile: async () => undefined,
          closeAll: async () => undefined,
          isProfileActive: () => false
        },
        manifestService: loadManifestService(),
        baseUrl,
        officialPdfPollMs: 4_000,
        txHistoryTimeoutMs: 2_000,
        settleDelayMs: 80,
        maxProcessingRechecks: 2,
        modalWaitTimeoutMs: 3_000
      });
      const outcome = await postPayAdapter.executeSingleTransfer({
        transferId: 'tr-post-pay-spinner',
        georgeUserId: 'SYNTHUSER1',
        sourceIban: SRC_IBAN,
        destinationIban: DST_IBAN,
        beneficiaryName: BENEFICIARY,
        amountBani: AMOUNT_BANI,
        paymentReference: REF_TARGET,
        stagingPdfPath: postPayPdf
      });
      const counters = (await page.evaluate(() => (window as unknown as { __readCounters: () => HarnessCounters }).__readCounters())) as HarnessCounters;
      expect(outcome.kind).toBe('confirmed');
      if (outcome.kind === 'confirmed') {
        expect(outcome.bankOrderId).toBe(DR_TARGET);
        expect(outcome.modalDomVerified).toBe(true);
      }
      // Exactly 2 txLoads (1 pre-submit + 1 post-submit; ZERO premature reload while spinner re-activated!)
      expect(counters.txLoads).toBe(2);
      expect(counters.submitClicks).toBe(1);
      expect(counters.redoClicks).toBe(0);
      expect(existsSync(postPayPdf)).toBe(true);
    } finally {
      await browser?.close().catch(() => undefined);
    }
  }, 30_000);
});
