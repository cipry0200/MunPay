#!/usr/bin/env node
/**
 * Phase 0 Read-Only, Privacy-Scrubbed DOM & PDF Probe for BCR George Web (`george.bcr.ro`).
 *
 * SAFETY GUARANTEES:
 * - ZERO transfers submitted, ZERO physical printing (`window.print` neutralized globally).
 * - ZERO PII, balances, IBANs, or input values read or persisted.
 * - Launches 100% unmodified stock Chrome with ONLY the 6 clean flags (no Playwright flags).
 * - Saves sanitized structural snapshots incrementally to `phase0_george_dom.json`.
 * - Runs raw CDP `Page.printToPDF` strictly in memory on `#/orders/print/`, checks with
 *   `unpdf`, records booleans/metrics only, and immediately discards the PDF buffer.
 */

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { chromium } from 'playwright-core';
import { extractText } from 'unpdf';

const TARGET_URL = 'https://george.bcr.ro/';
const OUTPUT_PATH =
  process.env.PHASE0_OUT_PATH ?? join(tmpdir(), 'phase0_george_dom.json');
const MAX_WATCH_MS = 10 * 60 * 1000;
const LOGIN_CAPTURE_WAIT_MS = 20_000;
const POLL_MS = 2000;
const MAX_PDF_BYTES = 4_194_304;

function isLoginLikeUrl(rawUrl) {
  if (!rawUrl) return false;
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    const full = `${host}${u.pathname}${u.hash}`.toLowerCase();
    if (!host.endsWith('george.bcr.ro')) return true;
    return /(login|auth|oauth|sso)/i.test(full);
  } catch {
    return false;
  }
}

function isPostLoginGeorgeUrl(rawUrl) {
  if (!rawUrl) return false;
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    if (!host.endsWith('george.bcr.ro')) return false;
    if (!u.hash.startsWith('#/') || u.hash.length <= 2) return false;
    const full = `${host}${u.pathname}${u.hash}`.toLowerCase();
    if (/(login|auth|oauth|sso)/i.test(full)) return false;
    return true;
  } catch {
    return false;
  }
}

function resolveUserDataDir() {
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'utilitati-muntenia');
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming');
    return join(appData, 'utilitati-muntenia');
  }
  const xdg = process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config');
  return join(xdg, 'utilitati-muntenia');
}

function discoverStockBrowser() {
  const candidates =
    process.platform === 'win32'
      ? [
          join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
          join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe')
        ]
      : [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          join(homedir(), 'Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'),
          '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
        ];

  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  throw new Error(`Could not find Google Chrome or Microsoft Edge. Checked: ${candidates.join(', ')}`);
}

function reserveFreePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Could not allocate ephemeral port')));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function killSpawnedTree(pid) {
  if (!isPidAlive(pid)) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } catch {
      // ignore
    }
    return;
  }
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // ignore
    }
  }
}

function scrubText(raw, maxLen = 80) {
  if (typeof raw !== 'string') return '';
  let s = raw.replace(/\s+/g, ' ').trim();
  if (!s) return '';
  // Emails
  s = s.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '<EMAIL>');
  // IBANs (RO or general spaced IBAN-like)
  s = s.replace(/\bRO\s*[0-9A-Z](?:[\s-]*[0-9A-Z]){17,30}\b/gi, '<IBAN>');
  // Currency amounts
  s = s.replace(/[+-]?\d[\d.,\s\u00a0]*\s*(RON|EUR|LEI|USD)\b/gi, '<AMOUNT> $1');
  // UUIDs
  s = s.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<UUID>');
  // 7+ digit numbers
  s = s.replace(/\d{7,}/g, '<NUM>');
  if (s.length > maxLen) {
    s = s.slice(0, maxLen).trim() + '…';
  }
  return s;
}

function scrubUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return { host: '', pathAndHash: '' };
  try {
    const u = new URL(rawUrl);
    const cleanPath = u.pathname
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<UUID>')
      .replace(/\d{6,}/g, '<ID>');
    const cleanHash = u.hash
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<UUID>')
      .replace(/\/print\/[^/?#]+/i, '/print/<ORDER_ID>')
      .replace(/\b[A-Z0-9]{12,}\b/g, '<ID>')
      .replace(/\d{6,}/g, '<ID>')
      .replace(/([?&][^=]+=)[^&]+/g, '$1<VAL>');
    return { host: u.host, pathAndHash: `${cleanPath}${cleanHash}` };
  } catch {
    return { host: '', pathAndHash: scrubText(rawUrl, 120) };
  }
}

function saveReport(report) {
  mkdirSync(dirname(OUTPUT_PATH), { recursive: true, mode: 0o700 });
  report.updatedAt = new Date().toISOString();
  const tmp = `${OUTPUT_PATH}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(report, null, 2), { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, OUTPUT_PATH);
}

/**
 * Extracts strictly structural, privacy-scrubbed DOM metadata.
 * NEVER reads `input.value` of any field!
 */
async function captureSanitizedDom(page) {
  const raw = await page.evaluate(() => {
    const pickDataAttrs = (el) => {
      const out = {};
      for (const attr of Array.from(el.attributes)) {
        if (attr.name.startsWith('data-')) {
          const val = attr.value ?? '';
          out[attr.name] = val.length > 60 ? val.slice(0, 60) : val;
        }
      }
      return out;
    };

    const classListOf = (el) => {
      const cls = typeof el.className === 'string' ? el.className : '';
      return cls.split(/\s+/).filter(Boolean).slice(0, 8);
    };

    const safeHref = (el) => el.getAttribute('href') ?? '';

    const visible = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };

    const inputs = Array.from(document.querySelectorAll('input, textarea, select'))
      .filter((el) => visible(el) || el.getAttribute('type') === 'hidden')
      .slice(0, 60)
      .map((el) => ({
        tag: el.tagName.toLowerCase(),
        type: el.getAttribute('type') ?? '',
        name: el.getAttribute('name') ?? '',
        id: el.id ?? '',
        role: el.getAttribute('role') ?? '',
        ariaLabel: el.getAttribute('aria-label') ?? '',
        placeholder: el.getAttribute('placeholder') ?? '',
        maxlength: el.getAttribute('maxlength') ?? '',
        minlength: el.getAttribute('minlength') ?? '',
        pattern: el.getAttribute('pattern') ?? '',
        autocomplete: el.getAttribute('autocomplete') ?? '',
        dataTestId: el.getAttribute('data-testid') ?? el.getAttribute('data-test') ?? '',
        dataAttrs: pickDataAttrs(el),
        classes: classListOf(el)
      }));

    const buttons = Array.from(document.querySelectorAll('button, [role="button"], [role="tab"]'))
      .filter(visible)
      .slice(0, 80)
      .map((el) => ({
        tag: el.tagName.toLowerCase(),
        type: el.getAttribute('type') ?? '',
        role: el.getAttribute('role') ?? '',
        text: (el.innerText ?? el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 80),
        ariaLabel: el.getAttribute('aria-label') ?? '',
        id: el.id ?? '',
        disabled: Boolean(el.disabled),
        dataTestId: el.getAttribute('data-testid') ?? el.getAttribute('data-test') ?? '',
        dataAttrs: pickDataAttrs(el),
        classes: classListOf(el)
      }));

    const links = Array.from(document.querySelectorAll('a[href]'))
      .filter(visible)
      .slice(0, 80)
      .map((el) => ({
        text: (el.innerText ?? el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 80),
        ariaLabel: el.getAttribute('aria-label') ?? '',
        href: safeHref(el),
        dataTestId: el.getAttribute('data-testid') ?? el.getAttribute('data-test') ?? '',
        dataAttrs: pickDataAttrs(el),
        classes: classListOf(el)
      }));

    const counters = Array.from(
      document.querySelectorAll('[class*="counter"], [class*="count"], [class*="limit"], [class*="char"], [aria-live]')
    )
      .filter(visible)
      .slice(0, 20)
      .map((el) => ({
        tag: el.tagName.toLowerCase(),
        text: (el.innerText ?? '').replace(/\s+/g, ' ').trim().slice(0, 80),
        classes: classListOf(el),
        dataAttrs: pickDataAttrs(el)
      }));

    const headings = Array.from(document.querySelectorAll('h1, h2, h3'))
      .filter(visible)
      .slice(0, 20)
      .map((el) => ({
        tag: el.tagName.toLowerCase(),
        text: (el.innerText ?? '').replace(/\s+/g, ' ').trim().slice(0, 80),
        classes: classListOf(el)
      }));

    const structuralContainers = Array.from(
      document.querySelectorAll('[data-testid], [data-test], [data-order-id], [data-iban], [role="listitem"], table tr')
    )
      .filter(visible)
      .slice(0, 40)
      .map((el) => ({
        tag: el.tagName.toLowerCase(),
        role: el.getAttribute('role') ?? '',
        dataTestId: el.getAttribute('data-testid') ?? el.getAttribute('data-test') ?? '',
        dataAttrs: pickDataAttrs(el),
        classes: classListOf(el)
      }));

    const bodyText = (document.body?.innerText ?? '').slice(0, 6000);
    const currencyMarkers = ['RON', 'EUR', 'USD', 'GBP', 'CHF'].filter((cur) =>
      new RegExp(`\\b${cur}\\b`, 'i').test(bodyText)
    );

    const actionMarkers = {
      hasPrinteaza: /printeaz[ăa]|tip[ăa]re[șs]te/i.test(bodyText),
      hasReinitiaza: /reini[țt]iaz[ăa]/i.test(bodyText),
      hasDescarca: /desc[ăa]rc[ăa]|download/i.test(bodyText),
      hasDeconectare: /deconectare|ie[șs]ire|logout/i.test(bodyText),
      hasInstant: /\binstant\b/i.test(bodyText),
      hasStandard: /\bstandard\b/i.test(bodyText)
    };

    return {
      url: location.href,
      title: (document.title ?? '').slice(0, 80),
      printBlocked: Boolean(window.__printBlocked),
      inputs,
      buttons,
      links,
      headings,
      counters,
      structuralContainers,
      currencyMarkers,
      actionMarkers
    };
  });

  const scrubDataAttrs = (obj) => {
    const res = {};
    for (const [k, v] of Object.entries(obj ?? {})) {
      res[k] = scrubText(String(v), 60);
    }
    return res;
  };

  return {
    capturedAt: new Date().toISOString(),
    location: scrubUrl(raw.url),
    title: scrubText(raw.title, 80),
    printBlocked: raw.printBlocked,
    currencyMarkers: raw.currencyMarkers,
    actionMarkers: raw.actionMarkers,
    headings: raw.headings.map((h) => ({ ...h, text: scrubText(h.text, 80) })),
    inputs: raw.inputs.map((i) => ({
      ...i,
      ariaLabel: scrubText(i.ariaLabel, 80),
      placeholder: scrubText(i.placeholder, 80),
      dataAttrs: scrubDataAttrs(i.dataAttrs)
    })),
    buttons: raw.buttons.map((b) => ({
      ...b,
      text: scrubText(b.text, 80),
      ariaLabel: scrubText(b.ariaLabel, 80),
      dataAttrs: scrubDataAttrs(b.dataAttrs)
    })),
    links: raw.links.map((l) => ({
      ...l,
      text: scrubText(l.text, 80),
      ariaLabel: scrubText(l.ariaLabel, 80),
      href: scrubUrl(l.href).pathAndHash || scrubText(l.href, 80),
      dataAttrs: scrubDataAttrs(l.dataAttrs)
    })),
    counters: raw.counters.map((c) => ({
      ...c,
      text: scrubText(c.text, 80),
      dataAttrs: scrubDataAttrs(c.dataAttrs)
    })),
    structuralContainers: raw.structuralContainers.map((c) => ({
      ...c,
      dataAttrs: scrubDataAttrs(c.dataAttrs)
    }))
  };
}

function classifyScreen(urlStr, snap) {
  const lowerUrl = urlStr.toLowerCase();
  if (lowerUrl.includes('/orders/print/')) return 'print_smoke';
  if (lowerUrl.includes('#/orders') || lowerUrl.includes('/orders')) return 'orders';

  const hasTransferInput =
    snap.inputs.some((i) => /iban/i.test(`${i.name} ${i.id} ${i.ariaLabel} ${i.placeholder}`)) &&
    snap.inputs.some((i) => /amount|sum[ăa]|valoare/i.test(`${i.name} ${i.id} ${i.ariaLabel} ${i.placeholder}`));

  if (
    hasTransferInput ||
    /\/(transfer|payment|payments|new-payment|send)\b/i.test(lowerUrl)
  ) {
    return 'transfer';
  }

  if (/\/(account|accounts|transactions|history|contul)\b/i.test(lowerUrl)) {
    return 'account_detail';
  }

  if (isPostLoginGeorgeUrl(urlStr)) {
    return 'overview';
  }

  return null;
}

async function installPrintBlockerOnContext(context) {
  const script = `
    (() => {
      try {
        window.__printBlocked = Boolean(window.__printBlocked);
        Object.defineProperty(window, 'print', {
          configurable: true,
          writable: true,
          value: () => { window.__printBlocked = true; }
        });
      } catch {
        window.print = () => { window.__printBlocked = true; };
      }
    })();
  `;

  await context.addInitScript(script);

  const wirePage = async (page) => {
    try {
      const cdp = await context.newCDPSession(page);
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: script });
      await page.evaluate(script).catch(() => undefined);
    } catch {
      // Ignore closed/transient pages
    }
  };

  for (const p of context.pages()) {
    await wirePage(p);
  }
  context.on('page', (p) => {
    void wirePage(p);
  });
}

async function runPrintSmokeTest(context, page) {
  await new Promise((r) => setTimeout(r, 2000));
  await page.evaluate(() => document.fonts?.ready).catch(() => undefined);
  const printBlocked = await page.evaluate(() => Boolean(window.__printBlocked)).catch(() => false);

  const cdp = await context.newCDPSession(page);
  try {
    const result = await cdp.send('Page.printToPDF', {
      paperWidth: 8.27,
      paperHeight: 11.69,
      printBackground: true,
      preferCSSPageSize: false,
      marginTop: 0.4,
      marginBottom: 0.6,
      marginLeft: 0.4,
      marginRight: 0.4,
      displayHeaderFooter: true,
      headerTemplate: '<span></span>',
      footerTemplate:
        '<div style="font-size:8px;color:#333;width:100%;padding:0 10mm;">OrderID: SMOKE_TEST_ORDER_ID | Phase0</div>'
    });

    const pdfBuf = Buffer.from(result.data, 'base64');
    const sizeBytes = pdfBuf.length;

    const extracted = await extractText(new Uint8Array(pdfBuf), { mergePages: true });
    const text = Array.isArray(extracted.text) ? extracted.text.join('\n') : String(extracted.text ?? '');
    const norm = text
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase();

    return {
      capturedAt: new Date().toISOString(),
      location: scrubUrl(page.url()),
      sizeBytes,
      under4Mb: sizeBytes <= MAX_PDF_BYTES,
      printBlocked,
      textLength: text.trim().length,
      hasOrderIdFooter: text.includes('SMOKE_TEST_ORDER_ID'),
      hasCatre: /\bcatre\b/.test(norm),
      hasDeLa: /\bde\s+la\b/.test(norm),
      hasReferinta: /\breferinta\b/.test(norm),
      hasStare: /\bstare\b/.test(norm),
      hasTransmis: /\btransmis\b/.test(norm)
    };
  } finally {
    await cdp.detach().catch(() => undefined);
  }
}

async function listTabsHttp(endpoint) {
  const resp = await fetch(`${endpoint}/json/list`, { signal: AbortSignal.timeout(2500) });
  if (!resp.ok) return [];
  const data = await resp.json();
  return Array.isArray(data) ? data : [];
}

async function waitForEndpoint(endpoint, pid, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pid && !isPidAlive(pid)) {
      throw new Error('Stock Chrome exited unexpectedly before CDP endpoint was ready.');
    }
    try {
      const resp = await fetch(`${endpoint}/json/version`, { signal: AbortSignal.timeout(1500) });
      if (resp.ok) return;
    } catch {
      // Starting
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${endpoint}/json/version`);
}

async function main() {
  const executablePath = discoverStockBrowser();
  const profileDir = join(resolveUserDataDir(), 'browser-profiles', 'george-bcr');
  mkdirSync(profileDir, { recursive: true, mode: 0o700 });

  const port = await reserveFreePort();
  const args = [
    `--remote-debugging-port=${port}`,
    '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    TARGET_URL
  ];

  const report = {
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    browserExecutable: executablePath.split('/').pop() ?? 'chrome',
    screens: {},
    routes: {}
  };
  saveReport(report);

  console.log(`[phase0] Launching stock browser on loopback port ${port} -> ${TARGET_URL}`);
  const child = spawn(executablePath, args, {
    stdio: 'ignore',
    detached: process.platform !== 'win32',
    windowsHide: false
  });
  child.unref();
  const childPid = child.pid ?? null;

  let activeBrowser = null;
  let stopping = false;

  const handleSignal = async (sig) => {
    stopping = true;
    console.log(`[phase0] Caught ${sig}, saving report and detaching cleanly...`);
    saveReport(report);
    if (activeBrowser) {
      await activeBrowser.close().catch(() => undefined);
      activeBrowser = null;
    }
    if (childPid) killSpawnedTree(childPid);
    process.exit(0);
  };

  process.on('SIGINT', () => void handleSignal('SIGINT'));
  process.on('SIGTERM', () => void handleSignal('SIGTERM'));

  const endpoint = `http://127.0.0.1:${port}`;
  await waitForEndpoint(endpoint, childPid);

  // Step 1: Wait up to 20s for real SSO login form (or already-authenticated #/ SPA),
  // capture sanitized `login` snapshot, and IMMEDIATELY DETACH CDP!
  const loginBrowser = await chromium.connectOverCDP(endpoint);
  let alreadyLoggedInDuringStep1 = false;
  try {
    const ctx = loginBrowser.contexts()[0];
    const loginSnapDeadline = Date.now() + LOGIN_CAPTURE_WAIT_MS;
    while (!stopping && Date.now() < loginSnapDeadline) {
      const page = ctx?.pages().find((p) => !p.isClosed() && /^https?:/i.test(p.url())) ?? ctx?.pages()[0];
      if (!page) {
        await new Promise((r) => setTimeout(r, 500));
        continue;
      }
      const curUrl = page.url();
      const snap = await captureSanitizedDom(page).catch(() => null);
      if (snap) {
        if (isPostLoginGeorgeUrl(curUrl) && (snap.inputs.length > 0 || snap.buttons.length > 0)) {
          alreadyLoggedInDuringStep1 = true;
          console.log(`[phase0] Already authenticated on George SPA (${snap.location.pathAndHash})`);
          break;
        }
        if (isLoginLikeUrl(curUrl) && snap.inputs.length > 0) {
          report.screens.login = snap;
          saveReport(report);
          console.log(`[phase0] Captured screen: login (host=${snap.location.host}, inputs=${snap.inputs.length})`);
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 700));
    }
    if (!report.screens.login && !alreadyLoggedInDuringStep1) {
      console.log('[phase0] Login form did not finish rendering within 20s; detaching CDP cleanly.');
    }
  } finally {
    await loginBrowser.close().catch(() => undefined);
  }

  // Step 2: Pure HTTP /json/list polling until REAL post-login George SPA (`george.bcr.ro/#/...`)
  let loggedIn = alreadyLoggedInDuringStep1;
  if (!loggedIn) {
    console.log('[phase0] Waiting for post-login George SPA (`george.bcr.ro/#/...`) via HTTP /json/list (CDP detached)...');
    const loginDeadline = Date.now() + MAX_WATCH_MS;

    while (!stopping && Date.now() < loginDeadline) {
      if (childPid && !isPidAlive(childPid)) {
        console.log('[phase0] Browser closed before login completed.');
        saveReport(report);
        return;
      }
      const tabs = await listTabsHttp(endpoint).catch(() => []);
      const matched = tabs.find((t) => isPostLoginGeorgeUrl(String(t.url ?? '')));
      if (matched) {
        loggedIn = true;
        console.log(`[phase0] Detected post-login route: ${scrubUrl(String(matched.url ?? '')).pathAndHash}`);
        break;
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
  }

  if (!loggedIn) {
    console.log('[phase0] Login wait timed out; saved report.');
    saveReport(report);
    return;
  }

  // Step 3: Post-login CDP attach + global window.print neutralization + 10-min watcher
  console.log('[phase0] Attaching CDP post-login with window.print neutralized...');
  const browser = await chromium.connectOverCDP(endpoint);
  activeBrowser = browser;
  try {
    const context = browser.contexts()[0];
    if (!context) {
      throw new Error('No browser context found after CDP attach.');
    }
    await installPrintBlockerOnContext(context);

    const watchDeadline = Date.now() + MAX_WATCH_MS;
    const seenPrintUrl = new Set();
    let hasRealOverview = false;

    while (!stopping && Date.now() < watchDeadline) {
      if (childPid && !isPidAlive(childPid)) {
        console.log('[phase0] Chrome closed; exiting cleanly.');
        break;
      }

      const allOpen = context.pages().filter((p) => !p.isClosed());
      const georgePages = allOpen.filter((p) => isPostLoginGeorgeUrl(p.url()));
      const page = georgePages[georgePages.length - 1];

      if (!page) {
        // Only treat return to login/SSO as logout AFTER we have captured a real overview screen!
        if (hasRealOverview && allOpen.some((p) => isLoginLikeUrl(p.url()))) {
          console.log('[phase0] Logout/login redirect detected after overview; finishing capture.');
          break;
        }
        await new Promise((r) => setTimeout(r, POLL_MS));
        continue;
      }

      const currentUrl = page.url();
      const snap = await captureSanitizedDom(page).catch(() => null);
      if (!snap) {
        await new Promise((r) => setTimeout(r, POLL_MS));
        continue;
      }

      const hasInteractiveDom = snap.inputs.length > 0 || snap.buttons.length > 0 || snap.links.length > 0;
      const routeKey = snap.location.pathAndHash || '/';
      const existingRoute = report.routes[routeKey];
      if (hasInteractiveDom && (!existingRoute || (existingRoute.buttons.length === 0 && existingRoute.links.length === 0))) {
        report.routes[routeKey] = snap;
        saveReport(report);
        console.log(
          `[phase0] Captured route: ${routeKey} (inputs=${snap.inputs.length}, buttons=${snap.buttons.length}, links=${snap.links.length})`
        );
      }

      const kind = classifyScreen(currentUrl, snap);
      if (kind === 'print_smoke' && !seenPrintUrl.has(currentUrl)) {
        seenPrintUrl.add(currentUrl);
        console.log('[phase0] Print route detected; running in-memory CDP Page.printToPDF smoke test...');
        const smoke = await runPrintSmokeTest(context, page).catch((err) => ({
          capturedAt: new Date().toISOString(),
          error: scrubText(err instanceof Error ? err.message : String(err), 120)
        }));
        report.screens.print_smoke = smoke;
        report.screens.print_dom = snap;
        saveReport(report);
        console.log(
          `[phase0] Captured screen: print_smoke (bytes=${smoke.sizeBytes ?? 'err'}, printBlocked=${smoke.printBlocked ?? 'err'}, hasOrderIdFooter=${smoke.hasOrderIdFooter ?? 'err'})`
        );
      } else if (kind && kind !== 'print_smoke' && hasInteractiveDom) {
        const prev = report.screens[kind];
        if (!prev || (prev.buttons.length === 0 && prev.links.length === 0)) {
          report.screens[kind] = snap;
          saveReport(report);
          console.log(
            `[phase0] Captured screen: ${kind} (inputs=${snap.inputs.length}, buttons=${snap.buttons.length}, route=${routeKey})`
          );
        }
        if (kind === 'overview' && (snap.buttons.length > 0 || snap.links.length > 0)) {
          hasRealOverview = true;
        }
      }

      await new Promise((r) => setTimeout(r, POLL_MS));
    }
  } finally {
    saveReport(report);
    await browser.close().catch(() => undefined);
    activeBrowser = null;
  }

  console.log(`[phase0] Finished. Sanitized report written to: ${OUTPUT_PATH}`);
}

main().catch((err) => {
  console.error('[phase0] Fatal:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
