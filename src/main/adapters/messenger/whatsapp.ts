/**
 * Dual-mode WhatsApp cashier delivery adapter.
 *
 * - Mode A (`wa_me_manual`, SAFE DEFAULT):
 *   Copies message to clipboard, opens `https://wa.me/<digits>?text=<encoded>` via
 *   `shell.openExternal` (NEVER `whatsapp://`), and calls `shell.showItemInFolder(archivedPdfPath)`.
 * - Mode B (`web_cdp_auto`, OPT-IN ISOLATED `whatsapp-web/` PROFILE):
 *   Checks session / QR (keeps browser visible for QR scan), navigates to
 *   `https://web.whatsapp.com/send?phone=<digits>`, detects invalid-number modal via
 *   structural selectors + BOTH RO & EN strings, verifies chat header matches target digits,
 *   checks last ~6 outgoing bubbles (`[data-id^="true_"]`) strictly matching `invoice_number`
 *   OR `orderId` (dedup!), attaches PDF via document-accepting `input[type="file"]`
 *   (excluding `accept="image/*"`), sends PDF + separate text, waits <=30s with human-paced
 *   delays for `msg-check`/`msg-dblcheck`, and NEVER blind-retries after clicking Send.
 */

import type { Locator, Page } from 'playwright-core';
import { toWaDigits } from '../../../shared/phone';
import type { WhatsAppSessionStatus } from '../../../shared/types';
import type {
  IBrowserSessionSupervisor,
  ISelectorManifestService,
  IWhatsAppMessenger,
  WhatsAppSendInput,
  WhatsAppSendOutcome
} from '../../interfaces';

export const WHATSAPP_ACK_TIMEOUT_MS = 30_000;
export const WHATSAPP_DEDUP_BUBBLE_COUNT = 6;

function normalizeDigits(input: string): string {
  return input.replace(/\D+/g, '');
}

/**
 * Pure helper detecting WhatsApp invalid-number modals across BOTH Romanian and English UI strings.
 */
export function matchesInvalidNumberText(text: string, patterns: readonly string[]): boolean {
  const lowered = text.trim().toLowerCase();
  if (!lowered) return false;
  return patterns.some((p) => lowered.includes(p.trim().toLowerCase()));
}

/**
 * Strict verifier ensuring the open WhatsApp chat header displays phone digits matching
 * the target cashier number. Saved contact names WITHOUT verifiable phone digits are
 * rejected in automated Mode B so financial PDFs are never sent to an unverified chat.
 */
export function headerMatchesPhoneDigits(headerText: string, targetDigits: string): boolean {
  const headerDigits = normalizeDigits(headerText);
  const cleanTarget = normalizeDigits(targetDigits);
  if (!cleanTarget) return false;

  // Never send financial proofs automatically when recipient phone digits cannot be verified
  if (headerDigits.length < 7) {
    return false;
  }

  const targetLocal = cleanTarget.startsWith('40') && cleanTarget.length === 11
    ? cleanTarget.slice(2)
    : cleanTarget;

  return (
    headerDigits.includes(cleanTarget) ||
    headerDigits.endsWith(targetLocal) ||
    (headerDigits.startsWith('0') && headerDigits.slice(1) === targetLocal)
  );
}

/**
 * Pure strict deduplication helper checking the last ~6 outgoing bubbles for exact
 * `invoiceNumber` OR `bankOrderId` match (never fuzzy amount-only match!).
 */
export function detectDuplicateInBubbles(
  bubbleTexts: readonly string[],
  invoiceNumber: string,
  bankOrderId: string | null
): { duplicate: boolean; matchedBy: 'invoice_number' | 'order_id' | null } {
  const cleanInvoice = invoiceNumber.trim().toLowerCase();
  const cleanOrder = bankOrderId?.trim().toLowerCase() ?? '';

  for (const raw of bubbleTexts.slice(-WHATSAPP_DEDUP_BUBBLE_COUNT)) {
    const text = raw.toLowerCase();
    if (cleanOrder.length >= 4 && text.includes(cleanOrder)) {
      return { duplicate: true, matchedBy: 'order_id' };
    }
    if (cleanInvoice.length >= 3 && text.includes(cleanInvoice)) {
      return { duplicate: true, matchedBy: 'invoice_number' };
    }
  }

  return { duplicate: false, matchedBy: null };
}

function buildSafeWaMeUrl(cashierPhoneE164: string, messageText: string): string {
  const digits = toWaDigits(cashierPhoneE164);
  return `https://wa.me/${digits}?text=${encodeURIComponent(messageText)}`;
}

async function defaultClipboardWrite(text: string): Promise<void> {
  const electron = await import('electron');
  electron.clipboard.writeText(text);
}

async function defaultOpenExternal(url: string): Promise<void> {
  if (!url.startsWith('https://wa.me/')) {
    throw new Error('Sunt permise doar linkuri https://wa.me/ pentru deschiderea WhatsApp.');
  }
  const electron = await import('electron');
  await electron.shell.openExternal(url);
}

async function defaultShowItemInFolder(filePath: string): Promise<void> {
  const electron = await import('electron');
  electron.shell.showItemInFolder(filePath);
}

async function findFirstVisible(page: Page, selectors: readonly string[]): Promise<Locator | null> {
  for (const selector of selectors) {
    const loc = page.locator(selector).first();
    const visible = await loc.isVisible().catch(() => false);
    if (visible) return loc;
  }
  return null;
}

function randomHumanDelayMs(minMs = 1200, maxMs = 2500): number {
  return minMs + Math.floor(Math.random() * (maxMs - minMs + 1));
}

export interface WhatsAppMessengerOptions {
  supervisor: IBrowserSessionSupervisor;
  manifestService: ISelectorManifestService;
  customBrowserPath?: string;
  ackTimeoutMs?: number;
  clipboardWrite?: (text: string) => void | Promise<void>;
  openExternal?: (url: string) => Promise<void>;
  showItemInFolder?: (filePath: string) => void | Promise<void>;
  delayFn?: (ms: number) => Promise<void>;
}

export class WhatsAppMessenger implements IWhatsAppMessenger {
  private readonly supervisor: IBrowserSessionSupervisor;
  private readonly manifestService: ISelectorManifestService;
  private readonly customBrowserPath?: string;
  private readonly ackTimeoutMs: number;
  private readonly clipboardWrite: (text: string) => void | Promise<void>;
  private readonly openExternal: (url: string) => Promise<void>;
  private readonly showItemInFolder: (filePath: string) => void | Promise<void>;
  private readonly delayFn: (ms: number) => Promise<void>;

  constructor(options: WhatsAppMessengerOptions) {
    this.supervisor = options.supervisor;
    this.manifestService = options.manifestService;
    this.customBrowserPath = options.customBrowserPath;
    this.ackTimeoutMs = options.ackTimeoutMs ?? WHATSAPP_ACK_TIMEOUT_MS;
    this.clipboardWrite = options.clipboardWrite ?? defaultClipboardWrite;
    this.openExternal = options.openExternal ?? defaultOpenExternal;
    this.showItemInFolder = options.showItemInFolder ?? defaultShowItemInFolder;
    this.delayFn = options.delayFn ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  buildWaMeUrl(cashierPhoneE164: string, messageText: string): string {
    return buildSafeWaMeUrl(cashierPhoneE164, messageText);
  }

  async checkWebSession(onStatus?: (status: WhatsAppSessionStatus) => void): Promise<WhatsAppSessionStatus> {
    const wa = this.manifestService.getManifest().whatsapp;
    const session = await this.supervisor.launchProfile('whatsapp-web', {
      customBrowserPath: this.customBrowserPath
    });
    const page = session.page;

    if (!page.url().includes('web.whatsapp.com')) {
      await page.goto('https://web.whatsapp.com/', { waitUntil: 'domcontentloaded' });
    }

    const deadline = Date.now() + wa.chatCheckIdleMs;
    while (Date.now() < deadline) {
      const ready = await findFirstVisible(page, wa.chatListReady);
      if (ready) {
        const status: WhatsAppSessionStatus = {
          mode: 'web_cdp_auto',
          state: 'connected',
          messageRo: 'WhatsApp Web este conectat și pregătit pentru trimitere.'
        };
        onStatus?.(status);
        return status;
      }

      const qr = await findFirstVisible(page, wa.qrCanvas);
      if (qr) {
        const status: WhatsAppSessionStatus = {
          mode: 'web_cdp_auto',
          state: 'qr_required',
          messageRo: 'Scanează codul QR din fereastra deschisă: WhatsApp → Dispozitive conectate.'
        };
        onStatus?.(status);
        return status;
      }

      await this.delayFn(800);
    }

    const timeoutStatus: WhatsAppSessionStatus = {
      mode: 'web_cdp_auto',
      state: 'error',
      messageRo: 'Nu am putut detecta starea sesiunii WhatsApp Web. Poți folosi modul sigur manual.'
    };
    onStatus?.(timeoutStatus);
    return timeoutStatus;
  }

  async sendProof(input: WhatsAppSendInput): Promise<WhatsAppSendOutcome> {
    // Mode A — Safe default: clipboard + https://wa.me + reveal file in Finder/Explorer (when present)
    if (input.mode === 'wa_me_manual') {
      const waMeUrl = this.buildWaMeUrl(input.cashierPhoneE164, input.messageText);
      await this.clipboardWrite(input.messageText);
      await this.openExternal(waMeUrl);
      if (input.archivedPdfPath && input.archivedPdfPath.trim().length > 0) {
        await this.showItemInFolder(input.archivedPdfPath);
      }
      return {
        kind: 'wa_me_opened',
        waMeUrl,
        messageText: input.messageText
      };
    }

    // Mode B — Opt-in isolated CDP WhatsApp Web auto-send
    const digits = toWaDigits(input.cashierPhoneE164);
    const wa = this.manifestService.getManifest().whatsapp;
    const session = await this.supervisor.launchProfile('whatsapp-web', {
      customBrowserPath: this.customBrowserPath
    });
    const page = session.page;

    let sendClicked = false;
    try {
      const sessionStatus = await this.checkWebSession(input.onStatus);
      if (sessionStatus.state === 'qr_required') {
        return {
          kind: 'partial_failed',
          messageRo:
            'WhatsApp Web cere scanarea codului QR în fereastra deschisă. Scanează codul și încearcă din nou sau folosește modul manual.'
        };
      }
      if (sessionStatus.state === 'error') {
        return {
          kind: 'partial_failed',
          messageRo: sessionStatus.messageRo
        };
      }

      await page.goto(`https://web.whatsapp.com/send?phone=${digits}`, { waitUntil: 'domcontentloaded' });

      const waitDeadline = Date.now() + wa.chatCheckIdleMs;
      let composeBox: Locator | null = null;

      while (Date.now() < waitDeadline) {
        const modal = await findFirstVisible(page, wa.invalidNumberModal);
        if (modal) {
          const modalText = await modal.innerText().catch(() => '');
          if (matchesInvalidNumberText(modalText, wa.invalidNumberTextPatterns)) {
            return {
              kind: 'invalid_number',
              messageRo: 'Numărul casierului nu este valid sau nu are WhatsApp activ. Folosește modul manual sau corectează numărul.'
            };
          }
        }

        composeBox = await findFirstVisible(page, wa.composeBox);
        if (composeBox) break;
        await this.delayFn(700);
      }

      if (!composeBox) {
        return {
          kind: 'partial_failed',
          messageRo: 'Conversația cu casierul nu s-a deschis în timp util. Nu am trimis nimic.'
        };
      }

      // Fail closed: chat header MUST be visible and match target phone digits before dedup, attach, or send
      const headerLoc = await findFirstVisible(page, wa.headerTitle);
      if (!headerLoc) {
        return {
          kind: 'partial_failed',
          errorCode: 'RECIPIENT_HEADER_MISSING',
          messageRo:
            'Antetul conversației WhatsApp Web lipsește — destinatarul nu poate fi verificat. Trimiterea a fost oprită preventiv; folosiți modul sigur manual.'
        };
      }

      const headerText = await headerLoc.innerText().catch(() => '');
      if (!headerMatchesPhoneDigits(headerText, digits)) {
        return {
          kind: 'partial_failed',
          errorCode: 'RECIPIENT_HEADER_MISMATCH',
          messageRo:
            'Nu am putut confirma numărul de telefon al casierului în antetul conversației WhatsApp Web. Folosiți modul sigur manual pentru a verifica vizual destinatarul.'
        };
      }

      // Strict dedup check against last ~6 outgoing bubbles
      const outgoingLoc = page.locator(wa.outgoingMessage.join(', '));
      const initialOutgoingCount = await outgoingLoc.count();
      if (!input.forceResendAfterDedupWarning && initialOutgoingCount > 0) {
        const recentTexts: string[] = [];
        const start = Math.max(0, initialOutgoingCount - WHATSAPP_DEDUP_BUBBLE_COUNT);
        for (let i = start; i < initialOutgoingCount; i++) {
          const txt = await outgoingLoc.nth(i).innerText().catch(() => '');
          recentTexts.push(txt);
        }
        const dedup = detectDuplicateInBubbles(recentTexts, input.invoiceNumber, input.bankOrderId);
        if (dedup.duplicate) {
          return {
            kind: 'dedup_warning',
            messageRo:
              dedup.matchedBy === 'order_id'
                ? `Dovada pentru ordinul ${input.bankOrderId} pare deja trimisă în această conversație. Confirmi retrimiterea?`
                : `Factura ${input.invoiceNumber} pare deja trimisă în această conversație. Confirmi retrimiterea?`
          };
        }
      }

      // Attach PDF via document-accepting input[type="file"] (EXCLUDING accept="image/*")
      const attachBtn = await findFirstVisible(page, wa.attachButton);
      if (attachBtn) {
        await attachBtn.click();
        await this.delayFn(randomHumanDelayMs(600, 1100));
      }

      const fileInput = await this.findDocumentFileInput(page, wa.documentFileInput);
      if (!fileInput) {
        return {
          kind: 'partial_failed',
          messageRo: 'Nu am găsit câmpul de atașare documente în WhatsApp Web. Folosește modul manual.'
        };
      }

      await fileInput.setInputFiles(input.archivedPdfPath);
      await this.delayFn(randomHumanDelayMs(1200, 2200));

      const sendDocBtn = await findFirstVisible(page, wa.sendButton);
      if (!sendDocBtn) {
        return {
          kind: 'partial_failed',
          messageRo: 'Butonul de trimitere PDF nu a apărut. Nu am trimis documentul.'
        };
      }

      sendClicked = true;
      await sendDocBtn.click();

      // Human-paced delay, then send separate text message (safer than caption box)
      await this.delayFn(randomHumanDelayMs(1200, 2500));
      const textBox = await findFirstVisible(page, wa.composeBox);
      if (textBox) {
        await textBox.click();
        await page.keyboard.insertText(input.messageText);
        await this.delayFn(randomHumanDelayMs(400, 900));
        await page.keyboard.press('Enter');
      }

      // Wait up to 30s for newly appended outgoing message bubble to lose msg-time and show ack icon
      const ackDeadline = Date.now() + this.ackTimeoutMs;
      while (Date.now() < ackDeadline) {
        await this.delayFn(1000);
        const nowCount = await outgoingLoc.count().catch(() => initialOutgoingCount);
        if (nowCount > initialOutgoingCount) {
          const newest = outgoingLoc.nth(nowCount - 1);
          const hasPending = (await newest.locator(wa.pendingIcon.join(', ')).count().catch(() => 0)) > 0;
          const hasAck = (await newest.locator(wa.ackIcons.join(', ')).count().catch(() => 0)) > 0;
          if (!hasPending && hasAck) {
            return {
              kind: 'auto_sent_acked',
              ackAt: new Date().toISOString()
            };
          }
        }
      }

      // NEVER blind-retry after send click!
      return {
        kind: 'uncertain_delivery',
        messageRo:
          'Mesajul a fost trimis, dar confirmarea de la serverul WhatsApp nu a sosit în 30 de secunde. Verifică manual conversația înainte de a retrimite.',
        technical: 'ACK_TIMEOUT'
      };
    } catch (err) {
      const technical = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      if (sendClicked) {
        return {
          kind: 'uncertain_delivery',
          messageRo:
            'A apărut o eroare după trimitere. Verifică manual conversația în WhatsApp înainte de a retrimite.',
          technical
        };
      }
      return {
        kind: 'partial_failed',
        messageRo: 'Trimiterea automată prin WhatsApp Web a eșuat. Poți folosi modul sigur manual.',
        technical
      };
    }
  }

  private async findDocumentFileInput(page: Page, preferredSelectors: readonly string[]): Promise<Locator | null> {
    for (const selector of preferredSelectors) {
      const candidates = page.locator(selector);
      const count = await candidates.count().catch(() => 0);
      for (let i = 0; i < count; i++) {
        const loc = candidates.nth(i);
        const accept = ((await loc.getAttribute('accept').catch(() => '')) ?? '').trim().toLowerCase();
        // Explicitly exclude image-only inputs (which strip PDF preview!)
        if (accept.startsWith('image')) continue;
        return loc;
      }
    }

    const fallback = page.locator('input[type="file"]');
    const count = await fallback.count().catch(() => 0);
    for (let i = 0; i < count; i++) {
      const loc = fallback.nth(i);
      const accept = ((await loc.getAttribute('accept').catch(() => '')) ?? '').trim().toLowerCase();
      if (accept.startsWith('image')) continue;
      return loc;
    }

    return null;
  }
}
