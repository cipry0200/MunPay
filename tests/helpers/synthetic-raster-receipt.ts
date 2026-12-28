/**
 * Pure-Node + local Chromium generator for crisp, readable synthetic raster BCR-style
 * payment proof PDFs (`textLength === 0`, `DeviceRGB` `FlateDecode` image XObject, 1280x900).
 *
 * Strictly synthetic test data only — zero real banking info, zero network calls,
 * zero extra npm dependencies (uses `playwright-core` + local browser + `node:zlib`).
 */

import { existsSync } from 'node:fs';
import { deflateSync, inflateSync } from 'node:zlib';
import { chromium, type Browser } from 'playwright-core';

function findLocalBrowserExecutable(): string | undefined {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
  ].filter((c): c is string => Boolean(c && c.trim()));
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return undefined;
}

/**
 * Minimal pure-Node lossless PNG decoder for 8-bit non-interlaced RGB (colorType 2)
 * or RGBA (colorType 6) PNG buffers emitted by Chromium `page.screenshot()`.
 * Composites RGBA alpha over white into a tightly packed RGB buffer.
 */
function decodePngToRgb(png: Buffer): { width: number; height: number; rgb: Uint8Array } {
  const sig = '89504e470d0a1a0a';
  if (png.length < 33 || png.subarray(0, 8).toString('hex') !== sig) {
    throw new Error('Invalid PNG signature');
  }

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatParts: Buffer[] = [];

  let offset = 8;
  while (offset + 8 <= png.length) {
    const len = png.readUInt32BE(offset);
    const type = png.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + len;
    if (dataEnd > png.length) break;
    if (type === 'IHDR') {
      width = png.readUInt32BE(dataStart);
      height = png.readUInt32BE(dataStart + 4);
      bitDepth = png[dataStart + 8]!;
      colorType = png[dataStart + 9]!;
    } else if (type === 'IDAT') {
      idatParts.push(png.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }

  if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) {
    throw new Error(`Unsupported PNG format: bitDepth=${bitDepth} colorType=${colorType}`);
  }

  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idatParts));
  const recon = new Uint8Array(height * stride);

  const paeth = (a: number, b: number, c: number): number => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    if (pb <= pc) return b;
    return c;
  };

  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart]!;
    const outRow = y * stride;
    for (let x = 0; x < stride; x++) {
      const cur = raw[rowStart + 1 + x]!;
      const left = x >= bpp ? recon[outRow + x - bpp]! : 0;
      const up = y > 0 ? recon[outRow - stride + x]! : 0;
      const upLeft = y > 0 && x >= bpp ? recon[outRow - stride + x - bpp]! : 0;
      let val = cur;
      if (filter === 1) val = (cur + left) & 0xff;
      else if (filter === 2) val = (cur + up) & 0xff;
      else if (filter === 3) val = (cur + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) val = (cur + paeth(left, up, upLeft)) & 0xff;
      recon[outRow + x] = val;
    }
  }

  if (colorType === 2) {
    return { width, height, rgb: recon };
  }

  const rgb = new Uint8Array(width * height * 3);
  for (let i = 0; i < width * height; i++) {
    const s = i * 4;
    const a = recon[s + 3]!;
    const inv = 255 - a;
    rgb[i * 3] = Math.round((recon[s]! * a + 255 * inv) / 255);
    rgb[i * 3 + 1] = Math.round((recon[s + 1]! * a + 255 * inv) / 255);
    rgb[i * 3 + 2] = Math.round((recon[s + 2]! * a + 255 * inv) / 255);
  }
  return { width, height, rgb };
}

function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function buildPdfFromRgbImage(
  width: number,
  height: number,
  rgbPixels: Uint8Array,
  options?: { minTotalBytes?: number }
): Buffer {
  const compressed = deflateSync(rgbPixels, { level: 3 });
  const padLen = Math.max(0, (options?.minTotalBytes ?? 12_500) - compressed.length - 600);
  const contentStream = `q ${width} 0 0 ${height} 0 0 cm /Im1 Do Q\n${' '.repeat(padLen)}`;

  const objs: Buffer[] = [
    Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'ascii'),
    Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'ascii'),
    Buffer.from(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Resources << /XObject << /Im1 5 0 R >> >> /Contents 4 0 R >>`,
      'ascii'
    ),
    Buffer.from(`<< /Length ${contentStream.length} >>\nstream\n${contentStream}endstream`, 'ascii'),
    Buffer.concat([
      Buffer.from(
        `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length ${compressed.length} >>\nstream\n`,
        'ascii'
      ),
      compressed,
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

export interface SyntheticRasterReceiptOptions {
  headerBeneficiary?: string;
  amountLine?: string;
  paymentSummaryLine?: string;
  titularName?: string;
  sourceIban?: string;
  partenerName?: string;
  destinationIban?: string;
  paymentDetailsLine?: string;
  settlementDate?: string | null;
  valueDate?: string | null;
  printedBankRef?: string;
  internalDrLine?: string | null;
  statusLine?: string | null;
  printedAtLine?: string;
}

let sharedBrowser: Browser | null = null;
let sharedBrowserPromise: Promise<Browser> | null = null;

async function getSharedBrowser(): Promise<Browser> {
  if (sharedBrowser && sharedBrowser.isConnected()) {
    return sharedBrowser;
  }
  if (!sharedBrowserPromise) {
    const executablePath = findLocalBrowserExecutable();
    sharedBrowserPromise = chromium
      .launch({
        ...(executablePath ? { executablePath } : {}),
        headless: true,
        args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage']
      })
      .then((b) => {
        sharedBrowser = b;
        return b;
      })
      .finally(() => {
        sharedBrowserPromise = null;
      });
  }
  return sharedBrowserPromise;
}

export async function disposeSyntheticReceiptRenderer(): Promise<void> {
  const b = sharedBrowser;
  sharedBrowser = null;
  if (!b) return;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      b.close().catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          try {
            b.process()?.kill('SIGKILL');
          } catch {
            // Ignore process kill errors if already exited
          }
          resolve();
        }, 5_000);
        timer.unref?.();
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function buildReceiptHtml(opts: SyntheticRasterReceiptOptions): string {
  const headerBen = opts.headerBeneficiary ?? 'BISERICA ADVENTISTA TEST CM';
  const summary = opts.paymentSummaryLine ?? 'ENGIE TEST SA/0236/SYNTH-1001';
  const amount = opts.amountLine ?? '-125,50 RON';
  const titular = opts.titularName ?? 'ION TEST POPESCU';
  const srcIban = opts.sourceIban ?? 'RO49AAAA1B31007593840000';
  const partener = opts.partenerName ?? 'BISERICA ADVENTISTA TEST CM';
  const dstIban = opts.destinationIban ?? 'RO98RNCB0074029236240001';
  const details = opts.paymentDetailsLine ?? 'ENGIE TEST SA/0236/SYNTH-1001';
  const settlement = opts.settlementDate === undefined ? '26.12.2026' : opts.settlementDate;
  const valDate = opts.valueDate === undefined ? '26.12.2026' : opts.valueDate;
  const printedRef = opts.printedBankRef === undefined ? '261226A999000111' : opts.printedBankRef;
  const status = opts.statusLine === undefined ? 'Tranzactia a fost inregistrata.' : opts.statusLine;
  const printedAt = opts.printedAtLine ?? 'Tiparit la: 26.12.2026';

  return `<!doctype html>
<html lang="ro">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    width: 1280px;
    height: 900px;
    background: #ffffff;
    color: #111111;
    font-family: Arial, Helvetica, sans-serif;
    padding: 56px 76px;
    -webkit-font-smoothing: antialiased;
  }
  .brand { font-size: 30px; font-weight: 700; letter-spacing: 0.4px; margin-bottom: 34px; }
  .top { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #222; padding-bottom: 22px; margin-bottom: 28px; }
  .top-ben { font-size: 25px; font-weight: 700; margin-bottom: 8px; }
  .top-ref { font-size: 20px; color: #222; }
  .top-amt { font-size: 30px; font-weight: 700; white-space: nowrap; }
  .row { display: grid; grid-template-columns: 280px 1fr; padding: 10px 0; font-size: 20px; line-height: 1.4; }
  .lbl { font-weight: 600; color: #333; }
  .val { font-weight: 400; color: #111; }
  .sep { border-top: 1px solid #d0d0d0; margin: 14px 0; }
  .footer { margin-top: 34px; display: flex; justify-content: space-between; align-items: baseline; font-size: 19px; font-style: normal; }
</style>
</head>
<body>
  <div class="brand">BCR</div>
  <div class="top">
    <div>
      <div class="top-ben">${escapeHtml(headerBen)}</div>
      <div class="top-ref">${escapeHtml(summary)}</div>
    </div>
    <div class="top-amt">${escapeHtml(amount)}</div>
  </div>
  <div class="row"><div class="lbl">Titular</div><div class="val">${escapeHtml(titular)}</div></div>
  <div class="row"><div class="lbl">Cod IBAN</div><div class="val">${escapeHtml(srcIban)}</div></div>
  <div class="sep"></div>
  <div class="row"><div class="lbl">Partener</div><div class="val">${escapeHtml(partener)}</div></div>
  <div class="row"><div class="lbl">Cod IBAN</div><div class="val">${escapeHtml(dstIban)}</div></div>
  <div class="sep"></div>
  <div class="row"><div class="lbl">Info</div><div class="val">${escapeHtml(details)}</div></div>
  <div class="row"><div class="lbl">Detaliile platii</div><div class="val">${escapeHtml(details)}</div></div>
  <div class="sep"></div>
  ${settlement ? `<div class="row"><div class="lbl">Data decontarii</div><div class="val">${escapeHtml(settlement)}</div></div>` : ''}
  ${valDate ? `<div class="row"><div class="lbl">Data valutei</div><div class="val">${escapeHtml(valDate)}</div></div>` : ''}
  ${printedRef ? `<div class="row"><div class="lbl">Referinta</div><div class="val">${escapeHtml(printedRef)}</div></div>` : ''}
  ${opts.internalDrLine ? `<div class="row"><div class="lbl">Ordin</div><div class="val">${escapeHtml(opts.internalDrLine)}</div></div>` : ''}
  <div class="footer">
    <div>${escapeHtml(status || 'Acest document este valabil fara semnatura sau stampila bancii.')}</div>
    <div>${escapeHtml(printedAt)}</div>
  </div>
</body>
</html>`;
}

/**
 * Renders a crisp, anti-aliased synthetic BCR-style receipt as a pure raster PDF (`textLength === 0`).
 * Mimics real BCR official server PDFs (1280x900 RGB FlateDecode image, no text layer).
 */
export async function buildSyntheticRasterReceiptPdf(
  opts: SyntheticRasterReceiptOptions = {}
): Promise<Buffer> {
  const browser = await getSharedBrowser();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 });
  try {
    await page.setContent(buildReceiptHtml(opts), { waitUntil: 'load' });
    const png = await page.screenshot({ type: 'png', fullPage: false });
    const { width, height, rgb } = decodePngToRgb(png);
    return buildPdfFromRgbImage(width, height, rgb, { minTotalBytes: 12_500 });
  } finally {
    await page.close().catch(() => undefined);
  }
}

export function buildBlankWhiteRasterPdf(): Buffer {
  const width = 400;
  const height = 300;
  const canvas = new Uint8Array(width * height * 3);
  canvas.fill(255);
  return buildPdfFromRgbImage(width, height, canvas, { minTotalBytes: 12_500 });
}

export function buildDarkBarsOnlyRasterPdf(): Buffer {
  const width = 400;
  const height = 300;
  const canvas = new Uint8Array(width * height * 3);
  canvas.fill(255);
  for (let y = 30; y < 55; y++) {
    for (let x = 20; x < 380; x++) {
      const idx = (y * width + x) * 3;
      canvas[idx] = 0;
      canvas[idx + 1] = 0;
      canvas[idx + 2] = 0;
    }
  }
  return buildPdfFromRgbImage(width, height, canvas, { minTotalBytes: 12_500 });
}
