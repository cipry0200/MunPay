/**
 * Offline, local-only OCR engine for raster bank payment proof PDFs.
 *
 * Security & privacy invariants:
 * - Zero cloud calls, zero CDN URLs, zero runtime downloads.
 * - Pre-checks local `.traineddata.gz` files on disk BEFORE creating a worker.
 * - Passes `cacheMethod: 'none'`, `gzip: true`, explicit local `langPath` / `workerPath`,
 *   silent `logger: () => {}` and `errorHandler: () => {}`.
 * - Never logs raw OCR text, image buffers, IBANs, names, amounts, or references.
 * - Serializes worker requests and enforces a hard `timeoutMs` with immediate
 *   `worker.terminate()` on timeout/error.
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { deflateSync } from 'node:zlib';

export type PdfOcrErrorCode =
  | 'PDF_OCR_UNAVAILABLE'
  | 'PDF_OCR_TIMEOUT'
  | 'PDF_OCR_FAILED';

export interface OcrWordSymbolBox {
  text: string;
  bbox: { x0: number; y0: number; x1: number; y1: number };
}

export interface OcrWordWithSymbols {
  text: string;
  symbols: OcrWordSymbolBox[];
}

export type PdfOcrResult =
  | {
      ok: true;
      text: string;
      confidence: number;
      durationMs: number;
      imageWidth: number;
      imageHeight: number;
      lang: string;
      wordSymbols?: OcrWordWithSymbols[];
    }
  | {
      ok: false;
      errorCode: PdfOcrErrorCode;
      reasonRo: string;
      durationMs: number;
    };

export interface IPdfOcrEngine {
  isAvailable(): boolean;
  recognizePng(pngBuffer: Buffer, options?: { timeoutMs?: number }): Promise<PdfOcrResult>;
  recognizeIsolatedGlyphs?(
    glyphPngs: Buffer[],
    options?: { timeoutMs?: number; whitelist?: string }
  ): Promise<{ ok: boolean; chars: string[]; minConfidence: number; durationMs: number }>;
  dispose?(): Promise<void>;
}

export interface PdfDecodedImageInput {
  width?: number;
  height?: number;
  kind?: number;
  data?: Uint8Array | Uint8ClampedArray | number[];
}

export interface OfflineOcrResources {
  available: boolean;
  lang: string;
  langPath: string | null;
  workerPath: string | null;
  trainedDataFiles: string[];
  missingReason?: string;
}

export interface LocalTesseractOcrOptions {
  /** Override local directory containing `ron.traineddata.gz` (and optional `eng.traineddata.gz`). */
  langPath?: string;
  /** Tesseract languages, default `'ron+eng'`. */
  lang?: string;
  /** Model variant directory under `@tesseract.js-data/*` in dev mode (`'4.0.0_best_int'` or `'4.0.0'`). */
  modelVariant?: '4.0.0_best_int' | '4.0.0';
  /** Default timeout per OCR call in ms (default: 30_000). */
  timeoutMs?: number;
  /** Idle period (ms) after which the cached Tesseract worker is terminated (default: 5_000). Pass 0 to terminate immediately after each call. */
  idleTerminateMs?: number;
  /** Explicit packaged resourcesPath (defaults to `process.resourcesPath`). */
  resourcesPath?: string;
  /** Optional explicit appPath for resolving local packages. */
  appPath?: string;
  /** Whether to prefer `langPath` strictly with zero fallback (useful for tests). */
  strictLangPathOnly?: boolean;
}

const DEFAULT_OCR_TIMEOUT_MS = 30_000;
const DEFAULT_IDLE_TERMINATE_MS = 5_000;
const DEFAULT_OCR_LANG = 'ron+eng';
const DEFAULT_MODEL_VARIANT: '4.0.0_best_int' | '4.0.0' = '4.0.0_best_int';
const MAX_PNG_DIMENSION = 10_000;

// Standard IEEE 802.3 CRC32 table for PNG chunks.
const CRC32_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[n] = c >>> 0;
}

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.allocUnsafe(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.allocUnsafe(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function asUint8Array(data: Uint8Array | Uint8ClampedArray | number[]): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (data instanceof Uint8ClampedArray) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return Uint8Array.from(data);
}

/**
 * Bilinear 2x image upscaling for small/medium raster bank receipts (e.g. BCR 1280x875/915)
 * so Tesseract receives sharper anti-aliased glyph geometry WITHOUT any character guessing.
 * Returns the original input unchanged if dimensions are already large (> maxInputDim) or invalid.
 */
export function upscalePdfImageBilinear2x(
  img: PdfDecodedImageInput,
  maxInputDim = 2000
): PdfDecodedImageInput {
  const width = typeof img.width === 'number' && Number.isInteger(img.width) ? img.width : 0;
  const height = typeof img.height === 'number' && Number.isInteger(img.height) ? img.height : 0;
  if (
    width <= 0 ||
    height <= 0 ||
    width > maxInputDim ||
    height > maxInputDim ||
    !img.data ||
    img.data.length === 0
  ) {
    return img;
  }

  const src = asUint8Array(img.data);
  const pixelCount = width * height;
  const nw = width * 2;
  const nh = height * 2;

  const isRgb = img.kind === 2 || (img.kind === undefined && src.length === pixelCount * 3);
  const isRgba = img.kind === 3 || (img.kind === undefined && src.length === pixelCount * 4);
  const isGray8 = img.kind !== 1 && src.length === pixelCount;

  if (isRgb && src.length >= pixelCount * 3) {
    const out = new Uint8Array(nw * nh * 3);
    for (let y = 0; y < nh; y++) {
      const sy = Math.min(height - 1, y * 0.5);
      const y0 = Math.floor(sy);
      const y1 = Math.min(height - 1, y0 + 1);
      const fy = sy - y0;
      for (let x = 0; x < nw; x++) {
        const sx = Math.min(width - 1, x * 0.5);
        const x0 = Math.floor(sx);
        const x1 = Math.min(width - 1, x0 + 1);
        const fx = sx - x0;
        const d = (y * nw + x) * 3;
        for (let c = 0; c < 3; c++) {
          const v00 = src[(y0 * width + x0) * 3 + c]!;
          const v10 = src[(y0 * width + x1) * 3 + c]!;
          const v01 = src[(y1 * width + x0) * 3 + c]!;
          const v11 = src[(y1 * width + x1) * 3 + c]!;
          const top = v00 + (v10 - v00) * fx;
          const bot = v01 + (v11 - v01) * fx;
          out[d + c] = Math.round(top + (bot - top) * fy);
        }
      }
    }
    return { width: nw, height: nh, kind: 2, data: out };
  }

  if (isRgba && src.length >= pixelCount * 4) {
    // Composite alpha over white into RGB while upscaling 2x.
    const rgb = new Uint8Array(pixelCount * 3);
    for (let i = 0; i < pixelCount; i++) {
      const s = i * 4;
      const a = src[s + 3]!;
      const inv = 255 - a;
      rgb[i * 3] = Math.round((src[s]! * a + 255 * inv) / 255);
      rgb[i * 3 + 1] = Math.round((src[s + 1]! * a + 255 * inv) / 255);
      rgb[i * 3 + 2] = Math.round((src[s + 2]! * a + 255 * inv) / 255);
    }
    return upscalePdfImageBilinear2x({ width, height, kind: 2, data: rgb }, maxInputDim);
  }

  if (isGray8) {
    const out = new Uint8Array(nw * nh);
    for (let y = 0; y < nh; y++) {
      const sy = Math.min(height - 1, y * 0.5);
      const y0 = Math.floor(sy);
      const y1 = Math.min(height - 1, y0 + 1);
      const fy = sy - y0;
      for (let x = 0; x < nw; x++) {
        const sx = Math.min(width - 1, x * 0.5);
        const x0 = Math.floor(sx);
        const x1 = Math.min(width - 1, x0 + 1);
        const fx = sx - x0;
        const v00 = src[y0 * width + x0]!;
        const v10 = src[y0 * width + x1]!;
        const v01 = src[y1 * width + x0]!;
        const v11 = src[y1 * width + x1]!;
        const top = v00 + (v10 - v00) * fx;
        const bot = v01 + (v11 - v01) * fx;
        out[y * nw + x] = Math.round(top + (bot - top) * fy);
      }
    }
    return { width: nw, height: nh, data: out };
  }

  return img;
}

/**
 * Crops a rectangular region from a decoded pdf.js image object into an RGB (`kind: 2`)
 * image surrounded by `pad` white pixels on every side, clamping coordinates to bounds.
 * Supports RGB (`kind === 2`), RGBA (`kind === 3`, composited over white),
 * 8-bit grayscale, and 1-bit MSB-first grayscale (`kind === 1`).
 */
export function cropRgbFromPdfImage(
  img: PdfDecodedImageInput,
  bbox: { x0: number; y0: number; x1: number; y1: number },
  pad = 16
): PdfDecodedImageInput {
  const width = typeof img.width === 'number' && Number.isInteger(img.width) ? img.width : 0;
  const height = typeof img.height === 'number' && Number.isInteger(img.height) ? img.height : 0;
  const safePad = Math.max(0, Math.floor(pad));
  if (width <= 0 || height <= 0 || !img.data || img.data.length === 0) {
    return { width: Math.max(1, safePad * 2), height: Math.max(1, safePad * 2), kind: 2, data: new Uint8Array(Math.max(1, safePad * 2) * Math.max(1, safePad * 2) * 3).fill(255) };
  }

  const x0 = Math.max(0, Math.min(width, Math.floor(bbox.x0)));
  const y0 = Math.max(0, Math.min(height, Math.floor(bbox.y0)));
  const x1 = Math.max(x0, Math.min(width, Math.ceil(bbox.x1)));
  const y1 = Math.max(y0, Math.min(height, Math.ceil(bbox.y1)));
  const cropW = Math.max(1, x1 - x0);
  const cropH = Math.max(1, y1 - y0);
  const outW = cropW + safePad * 2;
  const outH = cropH + safePad * 2;
  const out = new Uint8Array(outW * outH * 3);
  out.fill(255);

  const src = asUint8Array(img.data);
  const pixelCount = width * height;
  const rowBytes1bpp = Math.ceil(width / 8);
  const is1bpp = img.kind === 1 || (img.kind === undefined && src.length === rowBytes1bpp * height);
  const isRgb = img.kind === 2 || (img.kind === undefined && src.length === pixelCount * 3);
  const isRgba = img.kind === 3 || (img.kind === undefined && src.length === pixelCount * 4);
  const isGray8 = !is1bpp && !isRgb && !isRgba && src.length === pixelCount;

  if (x1 > x0 && y1 > y0) {
    for (let y = y0; y < y1; y++) {
      const dstY = y - y0 + safePad;
      for (let x = x0; x < x1; x++) {
        const dstIdx = (dstY * outW + (x - x0 + safePad)) * 3;
        if (isRgb && src.length >= pixelCount * 3) {
          const s = (y * width + x) * 3;
          out[dstIdx] = src[s]!;
          out[dstIdx + 1] = src[s + 1]!;
          out[dstIdx + 2] = src[s + 2]!;
        } else if (isRgba && src.length >= pixelCount * 4) {
          const s = (y * width + x) * 4;
          const a = src[s + 3]!;
          if (a === 255) {
            out[dstIdx] = src[s]!;
            out[dstIdx + 1] = src[s + 1]!;
            out[dstIdx + 2] = src[s + 2]!;
          } else if (a > 0) {
            const inv = 255 - a;
            out[dstIdx] = Math.round((src[s]! * a + 255 * inv) / 255);
            out[dstIdx + 1] = Math.round((src[s + 1]! * a + 255 * inv) / 255);
            out[dstIdx + 2] = Math.round((src[s + 2]! * a + 255 * inv) / 255);
          }
        } else if (isGray8) {
          const g = src[y * width + x]!;
          out[dstIdx] = g;
          out[dstIdx + 1] = g;
          out[dstIdx + 2] = g;
        } else if (is1bpp && src.length >= rowBytes1bpp * height) {
          const byte = src[y * rowBytes1bpp + (x >> 3)]!;
          const bit = (byte >> (7 - (x & 7))) & 1;
          const g = bit === 1 ? 255 : 0;
          out[dstIdx] = g;
          out[dstIdx + 1] = g;
          out[dstIdx + 2] = g;
        }
      }
    }
  }

  return { width: outW, height: outH, kind: 2, data: out };
}

/**
 * Pure TypeScript lossless PNG encoder for pdf.js decoded image objects.
 * Supports:
 * - `kind === 1` (`GRAYSCALE_1BPP`, MSB-first packed bits) -> colorType 0 (8-bit gray)
 * - `kind === 2` (`RGB_24BPP`) -> colorType 2 (8-bit RGB)
 * - `kind === 3` (`RGBA_32BPP`, alpha composited over white) -> colorType 2 (8-bit RGB)
 * - Unspecified `kind` inferred strictly from exact byte length (`w*h`, `w*h*3`, `w*h*4`, `ceil(w/8)*h`).
 *
 * Returns `null` on invalid dimensions or mismatched buffer length.
 */
export function encodePdfImageToPng(img: PdfDecodedImageInput): Buffer | null {
  const width = typeof img.width === 'number' && Number.isInteger(img.width) ? img.width : 0;
  const height = typeof img.height === 'number' && Number.isInteger(img.height) ? img.height : 0;
  if (width <= 0 || height <= 0 || width > MAX_PNG_DIMENSION || height > MAX_PNG_DIMENSION) {
    return null;
  }
  if (!img.data || img.data.length === 0) {
    return null;
  }

  const src = asUint8Array(img.data);
  const pixelCount = width * height;
  const rowBytes1bpp = Math.ceil(width / 8);

  let colorType: 0 | 2;
  let bytesPerPixel: 1 | 3;
  let rawScanlines: Buffer;

  if (img.kind === 1 || (img.kind === undefined && src.length === rowBytes1bpp * height)) {
    if (src.length < rowBytes1bpp * height) return null;
    colorType = 0;
    bytesPerPixel = 1;
    rawScanlines = Buffer.allocUnsafe((width + 1) * height);
    for (let y = 0; y < height; y++) {
      const dstRow = y * (width + 1);
      rawScanlines[dstRow] = 0; // filter: None
      const srcRow = y * rowBytes1bpp;
      for (let x = 0; x < width; x++) {
        const byte = src[srcRow + (x >> 3)]!;
        const bit = (byte >> (7 - (x & 7))) & 1;
        rawScanlines[dstRow + 1 + x] = bit === 1 ? 255 : 0;
      }
    }
  } else if (img.kind === 2 || (img.kind === undefined && src.length === pixelCount * 3)) {
    if (src.length < pixelCount * 3) return null;
    colorType = 2;
    bytesPerPixel = 3;
    const stride = width * 3;
    rawScanlines = Buffer.allocUnsafe((stride + 1) * height);
    for (let y = 0; y < height; y++) {
      const dstRow = y * (stride + 1);
      rawScanlines[dstRow] = 0;
      const srcRow = y * stride;
      rawScanlines.set(src.subarray(srcRow, srcRow + stride), dstRow + 1);
    }
  } else if (img.kind === 3 || (img.kind === undefined && src.length === pixelCount * 4)) {
    if (src.length < pixelCount * 4) return null;
    colorType = 2;
    bytesPerPixel = 3;
    const stride = width * 3;
    rawScanlines = Buffer.allocUnsafe((stride + 1) * height);
    for (let y = 0; y < height; y++) {
      const dstRow = y * (stride + 1);
      rawScanlines[dstRow] = 0;
      const srcRow = y * width * 4;
      for (let x = 0; x < width; x++) {
        const s = srcRow + x * 4;
        const a = src[s + 3]!;
        const d = dstRow + 1 + x * 3;
        if (a === 255) {
          rawScanlines[d] = src[s]!;
          rawScanlines[d + 1] = src[s + 1]!;
          rawScanlines[d + 2] = src[s + 2]!;
        } else if (a === 0) {
          rawScanlines[d] = 255;
          rawScanlines[d + 1] = 255;
          rawScanlines[d + 2] = 255;
        } else {
          // Composite alpha over white background for clean dark-on-white OCR.
          const inv = 255 - a;
          rawScanlines[d] = Math.round((src[s]! * a + 255 * inv) / 255);
          rawScanlines[d + 1] = Math.round((src[s + 1]! * a + 255 * inv) / 255);
          rawScanlines[d + 2] = Math.round((src[s + 2]! * a + 255 * inv) / 255);
        }
      }
    }
  } else if (src.length === pixelCount) {
    colorType = 0;
    bytesPerPixel = 1;
    rawScanlines = Buffer.allocUnsafe((width + 1) * height);
    for (let y = 0; y < height; y++) {
      const dstRow = y * (width + 1);
      rawScanlines[dstRow] = 0;
      const srcRow = y * width;
      rawScanlines.set(src.subarray(srcRow, srcRow + width), dstRow + 1);
    }
  } else {
    return null;
  }

  // Silence unused variable warning while keeping intent explicit
  void bytesPerPixel;

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colorType;
  ihdr[10] = 0; // compression: deflate
  ihdr[11] = 0; // filter: adaptive
  ihdr[12] = 0; // interlace: none

  const idat = deflateSync(rawScanlines, { level: 3 });

  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

function rewriteAsarToUnpacked(p: string): string {
  return p.replace(/([/\\])app\.asar([/\\])/g, '$1app.asar.unpacked$2');
}

function isNonEmptyFile(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).isFile() && statSync(filePath).size > 0;
  } catch {
    return false;
  }
}

function getRequireBase(): NodeRequire {
  return createRequire(import.meta.url);
}

function parseLangCodes(lang: string): string[] {
  return lang
    .split('+')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && /^[a-z0-9_]+$/i.test(s));
}

/**
 * Resolves a local `tesseract.js` Node worker script path without ever touching the network.
 * Automatically rewrites `app.asar` -> `app.asar.unpacked` for packaged Electron apps.
 */
function resolveLocalWorkerPath(appPath?: string): string | null {
  const candidates: string[] = [];

  try {
    const req = getRequireBase();
    const pkgPath = req.resolve('tesseract.js/package.json');
    candidates.push(join(dirname(pkgPath), 'src', 'worker-script', 'node', 'index.js'));
  } catch {
    // Try path-based fallbacks below
  }

  if (appPath) {
    candidates.push(
      join(appPath, 'node_modules', 'tesseract.js', 'src', 'worker-script', 'node', 'index.js')
    );
  }
  candidates.push(
    join(process.cwd(), 'node_modules', 'tesseract.js', 'src', 'worker-script', 'node', 'index.js')
  );

  for (const raw of candidates) {
    const unpacked = rewriteAsarToUnpacked(raw);
    if (isNonEmptyFile(unpacked)) return unpacked;
    if (isNonEmptyFile(raw) && !raw.includes('app.asar')) return raw;
  }
  return null;
}

/**
 * Resolves local `.traineddata.gz` files for offline Tesseract OCR.
 * NEVER returns an HTTP/HTTPS URL.
 *
 * In packaged Electron builds, looks strictly in `process.resourcesPath/ocr`.
 * In dev/test mode, if the requested languages live in separate
 * `node_modules/@tesseract.js-data/<lang>/<variant>/` directories, stages them into
 * a deterministic local temp directory (copying only missing/size-mismatched files).
 */
export function resolveOfflineOcrResources(
  options?: LocalTesseractOcrOptions
): OfflineOcrResources {
  const lang = options?.lang?.trim() || DEFAULT_OCR_LANG;
  const langCodes = parseLangCodes(lang);
  const modelVariant = options?.modelVariant ?? DEFAULT_MODEL_VARIANT;

  if (langCodes.length === 0) {
    return {
      available: false,
      lang,
      langPath: null,
      workerPath: null,
      trainedDataFiles: [],
      missingReason: 'invalid_lang'
    };
  }

  const workerPath = resolveLocalWorkerPath(options?.appPath);
  if (!workerPath) {
    return {
      available: false,
      lang,
      langPath: null,
      workerPath: null,
      trainedDataFiles: [],
      missingReason: 'worker_script_missing'
    };
  }

  const checkDirForAllLangs = (dir: string): string[] | null => {
    const found: string[] = [];
    for (const code of langCodes) {
      const candidate = join(dir, `${code}.traineddata.gz`);
      if (!isNonEmptyFile(candidate)) return null;
      found.push(candidate);
    }
    return found;
  };

  // 1. Explicit override directory (packaged `process.resourcesPath/ocr` or test override)
  if (options?.langPath) {
    const resolvedDir = resolve(options.langPath);
    const files = checkDirForAllLangs(resolvedDir);
    if (files) {
      return {
        available: true,
        lang: langCodes.join('+'),
        langPath: resolvedDir,
        workerPath,
        trainedDataFiles: files
      };
    }
    if (options.strictLangPathOnly) {
      return {
        available: false,
        lang: langCodes.join('+'),
        langPath: resolvedDir,
        workerPath,
        trainedDataFiles: [],
        missingReason: 'traineddata_missing_in_explicit_dir'
      };
    }
  }

  // 2. Packaged Electron `Resources/ocr` directory
  const resourcesPath =
    options?.resourcesPath ?? (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resourcesPath) {
    const packagedDir = join(resourcesPath, 'ocr');
    const files = checkDirForAllLangs(packagedDir);
    if (files) {
      return {
        available: true,
        lang: langCodes.join('+'),
        langPath: packagedDir,
        workerPath,
        trainedDataFiles: files
      };
    }
  }

  if (options?.strictLangPathOnly) {
    return {
      available: false,
      lang: langCodes.join('+'),
      langPath: null,
      workerPath,
      trainedDataFiles: [],
      missingReason: 'traineddata_missing'
    };
  }

  // 3. Dev/test resolution across `node_modules/@tesseract.js-data/<code>/<variant>/`
  const req = getRequireBase();
  const perLangSource = new Map<string, string>();
  for (const code of langCodes) {
    const variants: string[] =
      modelVariant === '4.0.0_best_int' ? ['4.0.0_best_int', '4.0.0'] : ['4.0.0', '4.0.0_best_int'];
    let matchedPath: string | null = null;
    for (const v of variants) {
      try {
        const pkgJson = req.resolve(`@tesseract.js-data/${code}/package.json`);
        const candidate = rewriteAsarToUnpacked(join(dirname(pkgJson), v, `${code}.traineddata.gz`));
        if (isNonEmptyFile(candidate)) {
          matchedPath = candidate;
          break;
        }
      } catch {
        // Fallback to direct path checks
      }
      const roots = [options?.appPath, process.cwd()].filter((x): x is string => Boolean(x));
      for (const root of roots) {
        const candidate = join(
          root,
          'node_modules',
          '@tesseract.js-data',
          code,
          v,
          `${code}.traineddata.gz`
        );
        if (isNonEmptyFile(candidate)) {
          matchedPath = candidate;
          break;
        }
      }
      if (matchedPath) break;
    }
    if (!matchedPath) {
      return {
        available: false,
        lang: langCodes.join('+'),
        langPath: null,
        workerPath,
        trainedDataFiles: [],
        missingReason: `traineddata_missing_${code}`
      };
    }
    perLangSource.set(code, matchedPath);
  }

  // If all files already share one directory, use it directly without copying.
  const uniqueDirs = new Set(Array.from(perLangSource.values()).map((p) => dirname(p)));
  if (uniqueDirs.size === 1) {
    const singleDir = Array.from(uniqueDirs)[0]!;
    return {
      available: true,
      lang: langCodes.join('+'),
      langPath: singleDir,
      workerPath,
      trainedDataFiles: Array.from(perLangSource.values())
    };
  }

  // Stage into a deterministic local directory so Tesseract reads all langs offline from one `langPath`.
  const stageDir = join(tmpdir(), `utilitati-muntenia-tessdata-${modelVariant}`);
  try {
    mkdirSync(stageDir, { recursive: true, mode: 0o700 });
    const stagedFiles: string[] = [];
    for (const [code, srcPath] of perLangSource.entries()) {
      const dstPath = join(stageDir, `${code}.traineddata.gz`);
      const srcSize = statSync(srcPath).size;
      if (!isNonEmptyFile(dstPath) || statSync(dstPath).size !== srcSize) {
        copyFileSync(srcPath, dstPath);
      }
      stagedFiles.push(dstPath);
    }
    return {
      available: true,
      lang: langCodes.join('+'),
      langPath: stageDir,
      workerPath,
      trainedDataFiles: stagedFiles
    };
  } catch {
    return {
      available: false,
      lang: langCodes.join('+'),
      langPath: null,
      workerPath,
      trainedDataFiles: [],
      missingReason: 'traineddata_stage_failed'
    };
  }
}

interface TesseractRawWord {
  text?: string;
  symbols?: Array<{
    text?: string;
    bbox?: { x0?: number; y0?: number; x1?: number; y1?: number };
  }>;
}

interface TesseractRawBlock {
  paragraphs?: Array<{
    lines?: Array<{
      words?: TesseractRawWord[];
    }>;
  }>;
}

interface TesseractWorkerLike {
  recognize(
    image: Buffer,
    options?: Record<string, unknown>,
    output?: Record<string, boolean>
  ): Promise<{ data?: { text?: string; confidence?: number; blocks?: TesseractRawBlock[] | null } }>;
  setParameters?(params: Record<string, string | number>): Promise<unknown>;
  terminate(): Promise<unknown>;
}

const DEFAULT_GLYPH_WHITELIST = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

function extractAlnumWordSymbols(blocks: TesseractRawBlock[] | null | undefined): OcrWordWithSymbols[] {
  if (!Array.isArray(blocks)) return [];
  const collected: OcrWordWithSymbols[] = [];
  for (const block of blocks) {
    for (const para of block?.paragraphs ?? []) {
      for (const line of para?.lines ?? []) {
        for (const word of line?.words ?? []) {
          const rawWordText = typeof word?.text === 'string' ? word.text : '';
          const alnumWord = rawWordText.replace(/[^A-Za-z0-9]/g, '');
          if (alnumWord.length < 6 || alnumWord.length > 32 || !/\d/.test(alnumWord)) {
            continue;
          }
          const symbols: OcrWordSymbolBox[] = [];
          for (const sym of word?.symbols ?? []) {
            const ch = typeof sym?.text === 'string' ? sym.text.trim() : '';
            if (!/^[A-Za-z0-9]$/.test(ch)) continue;
            const b = sym?.bbox;
            if (
              !b ||
              typeof b.x0 !== 'number' ||
              typeof b.y0 !== 'number' ||
              typeof b.x1 !== 'number' ||
              typeof b.y1 !== 'number' ||
              !Number.isFinite(b.x0) ||
              !Number.isFinite(b.y0) ||
              !Number.isFinite(b.x1) ||
              !Number.isFinite(b.y1)
            ) {
              continue;
            }
            symbols.push({
              text: ch,
              bbox: { x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1 }
            });
          }
          if (symbols.length >= 6 && symbols.length <= 32) {
            collected.push({ text: rawWordText, symbols });
          }
        }
      }
    }
  }
  return collected;
}

/**
 * Offline, serialized Tesseract.js OCR engine with strict local resource validation,
 * zero network URLs, silent logging, and hard timeout worker termination.
 */
export class LocalTesseractOcrEngine implements IPdfOcrEngine {
  private readonly options: LocalTesseractOcrOptions;
  private readonly defaultTimeoutMs: number;
  private readonly idleTerminateMs: number;
  private worker: TesseractWorkerLike | null = null;
  private workerLang: string | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingTerminate: Promise<void> | null = null;
  private generation = 0;
  private queue: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(options?: LocalTesseractOcrOptions) {
    this.options = options ?? {};
    this.defaultTimeoutMs = options?.timeoutMs ?? DEFAULT_OCR_TIMEOUT_MS;
    this.idleTerminateMs = options?.idleTerminateMs ?? DEFAULT_IDLE_TERMINATE_MS;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleTerminate(): void {
    this.clearIdleTimer();
    if (!this.worker || this.disposed) return;
    if (this.idleTerminateMs <= 0) {
      void this.terminateWorker();
      return;
    }
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (!this.disposed) {
        void this.terminateWorker();
      }
    }, this.idleTerminateMs);
    this.idleTimer.unref?.();
  }

  isAvailable(): boolean {
    if (this.disposed) return false;
    return resolveOfflineOcrResources(this.options).available;
  }

  private async ensureWorker(resources: OfflineOcrResources, expectedGen: number): Promise<TesseractWorkerLike> {
    if (this.pendingTerminate) {
      await this.pendingTerminate.catch(() => undefined);
    }
    if (this.disposed || this.generation !== expectedGen) {
      throw new Error('ocr_worker_cancelled');
    }
    if (this.worker && this.workerLang === resources.lang) {
      return this.worker;
    }
    if (this.worker) {
      await this.terminateWorker();
      if (this.disposed || this.generation !== expectedGen) {
        throw new Error('ocr_worker_cancelled');
      }
    }

    // Dynamic import so pure native-text flows never spin up worker threads or load WASM.
    const tesseract = await import('tesseract.js');
    if (this.disposed || this.generation !== expectedGen) {
      throw new Error('ocr_worker_cancelled');
    }
    const createWorker =
      tesseract.createWorker ??
      (tesseract as unknown as { default?: { createWorker?: typeof tesseract.createWorker } }).default
        ?.createWorker;
    if (typeof createWorker !== 'function') {
      throw new Error('tesseract_createWorker_unavailable');
    }

    // OEM 1 = LSTM_ONLY (matches `4.0.0_best_int` models cleanly and fast).
    const oem = tesseract.OEM?.LSTM_ONLY ?? 1;
    const worker = (await createWorker(resources.lang, oem, {
      langPath: resources.langPath!,
      workerPath: resources.workerPath!,
      cacheMethod: 'none',
      gzip: true,
      logger: () => {
        // Silent: never print OCR progress or document text.
      },
      errorHandler: () => {
        // Silent: handle errors deterministically via rejected promises.
      }
    })) as unknown as TesseractWorkerLike;

    if (this.disposed || this.generation !== expectedGen) {
      await worker.terminate().catch(() => undefined);
      throw new Error('ocr_worker_cancelled');
    }

    if (typeof worker.setParameters === 'function') {
      // Preserve clean single-column / receipt spacing while remaining deterministic.
      const psmSingleBlock = tesseract.PSM?.SINGLE_BLOCK ?? 6;
      await worker
        .setParameters({
          tessedit_pageseg_mode: psmSingleBlock,
          preserve_interword_spaces: '1'
        })
        .catch(() => undefined);
    }

    if (this.disposed || this.generation !== expectedGen) {
      await worker.terminate().catch(() => undefined);
      throw new Error('ocr_worker_cancelled');
    }

    this.worker = worker;
    this.workerLang = resources.lang;
    return worker;
  }

  private async terminateWorker(): Promise<void> {
    this.clearIdleTimer();
    this.generation += 1;
    const current = this.worker;
    this.worker = null;
    this.workerLang = null;
    if (current) {
      const termPromise = (async () => {
        try {
          await current.terminate();
        } catch {
          // Ignore terminate errors on already-exited workers
        }
      })();
      this.pendingTerminate = termPromise;
      try {
        await termPromise;
      } finally {
        if (this.pendingTerminate === termPromise) {
          this.pendingTerminate = null;
        }
      }
    }
  }

  async recognizePng(pngBuffer: Buffer, options?: { timeoutMs?: number }): Promise<PdfOcrResult> {
    this.clearIdleTimer();
    const run = async (): Promise<PdfOcrResult> => {
      this.clearIdleTimer();
      const started = performance.now();
      const elapsed = (): number => Math.max(0, Math.round(performance.now() - started));

      if (this.disposed) {
        return {
          ok: false,
          errorCode: 'PDF_OCR_UNAVAILABLE',
          reasonRo: 'Motorul OCR local este indisponibil (închis).',
          durationMs: elapsed()
        };
      }

      if (!pngBuffer || pngBuffer.length < 24 || pngBuffer.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') {
        return {
          ok: false,
          errorCode: 'PDF_OCR_FAILED',
          reasonRo: 'Imaginea pregătită pentru OCR local este invalidă.',
          durationMs: elapsed()
        };
      }

      const imageWidth = pngBuffer.readUInt32BE(16);
      const imageHeight = pngBuffer.readUInt32BE(20);

      const resources = resolveOfflineOcrResources(this.options);
      if (!resources.available || !resources.langPath || !resources.workerPath) {
        return {
          ok: false,
          errorCode: 'PDF_OCR_UNAVAILABLE',
          reasonRo:
            'Resursele OCR locale offline lipsesc sau sunt incomplete. Verificați dovada manual înainte de încărcare.',
          durationMs: elapsed()
        };
      }

      const timeoutMs = Math.max(50, options?.timeoutMs ?? this.defaultTimeoutMs);
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
      let timedOut = false;

      try {
        const myGen = this.generation;
        const workPromise = (async () => {
          const worker = await this.ensureWorker(resources, myGen);
          return worker.recognize(pngBuffer, {}, { text: true, blocks: true });
        })();
        // Prevent unhandled rejection if timeout terminates the worker while recognize is pending.
        workPromise.catch(() => undefined);

        const timeoutPromise = new Promise<never>((_, reject) => {
          timeoutHandle = setTimeout(() => {
            timedOut = true;
            this.generation += 1;
            reject(new Error('ocr_timeout'));
          }, timeoutMs);
        });

        const result = await Promise.race([workPromise, timeoutPromise]);
        if (timeoutHandle) clearTimeout(timeoutHandle);

        const text = typeof result?.data?.text === 'string' ? result.data.text : '';
        const rawConf =
          typeof result?.data?.confidence === 'number' && Number.isFinite(result.data.confidence)
            ? result.data.confidence
            : 0;
        const confidence = Math.max(0, Math.min(100, Math.round(rawConf)));
        const wordSymbols = extractAlnumWordSymbols(result?.data?.blocks);

        return {
          ok: true,
          text,
          confidence,
          durationMs: elapsed(),
          imageWidth,
          imageHeight,
          lang: resources.lang,
          ...(wordSymbols.length > 0 ? { wordSymbols } : {})
        };
      } catch {
        if (timeoutHandle) clearTimeout(timeoutHandle);
        await this.terminateWorker();
        if (timedOut) {
          return {
            ok: false,
            errorCode: 'PDF_OCR_TIMEOUT',
            reasonRo:
              'Verificarea OCR locală a depășit limita de timp. Dovada necesită verificare manuală (fără replată).',
            durationMs: elapsed()
          };
        }
        return {
          ok: false,
          errorCode: 'PDF_OCR_FAILED',
          reasonRo:
            'Verificarea OCR locală a întâmpinat o eroare tehnică. Dovada necesită verificare manuală (fără replată).',
          durationMs: elapsed()
        };
      } finally {
        this.scheduleIdleTerminate();
      }
    };

    // Serialize worker access deterministically while returning each caller's own result.
    let resolveResult!: (res: PdfOcrResult) => void;
    const resultPromise = new Promise<PdfOcrResult>((resolve) => {
      resolveResult = resolve;
    });
    const next = this.queue.then(async () => {
      resolveResult(await run());
    });
    this.queue = next.catch(() => undefined);
    return resultPromise;
  }

  /**
   * Blindly recognizes isolated single-character glyph PNGs using `PSM.SINGLE_CHAR`
   * and an explicit alphanumeric whitelist (zero expected text is ever supplied).
   * Always restores `PSM.SINGLE_BLOCK` and clears the whitelist in `finally`.
   */
  async recognizeIsolatedGlyphs(
    glyphPngs: Buffer[],
    options?: { timeoutMs?: number; whitelist?: string }
  ): Promise<{ ok: boolean; chars: string[]; minConfidence: number; durationMs: number }> {
    this.clearIdleTimer();
    const run = async (): Promise<{
      ok: boolean;
      chars: string[];
      minConfidence: number;
      durationMs: number;
    }> => {
      this.clearIdleTimer();
      const started = performance.now();
      const elapsed = (): number => Math.max(0, Math.round(performance.now() - started));

      if (this.disposed || !Array.isArray(glyphPngs) || glyphPngs.length === 0) {
        return { ok: false, chars: [], minConfidence: 0, durationMs: elapsed() };
      }

      for (const png of glyphPngs) {
        if (!png || png.length < 24 || png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') {
          return { ok: false, chars: [], minConfidence: 0, durationMs: elapsed() };
        }
      }

      const resources = resolveOfflineOcrResources(this.options);
      if (!resources.available || !resources.langPath || !resources.workerPath) {
        return { ok: false, chars: [], minConfidence: 0, durationMs: elapsed() };
      }

      const timeoutMs = Math.max(50, options?.timeoutMs ?? Math.min(this.defaultTimeoutMs, 10_000));
      const whitelist = options?.whitelist ?? DEFAULT_GLYPH_WHITELIST;
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
      let timedOut = false;
      let activeWorker: TesseractWorkerLike | null = null;
      const myGen = this.generation;
      let paramsModified = false;

      try {
        const workPromise = (async () => {
          const worker = await this.ensureWorker(resources, myGen);
          activeWorker = worker;
          const tesseract = await import('tesseract.js');
          const psmSingleChar = tesseract.PSM?.SINGLE_CHAR ?? '10';
          const psmSingleBlock = tesseract.PSM?.SINGLE_BLOCK ?? '6';
          if (typeof worker.setParameters === 'function') {
            paramsModified = true;
            await worker.setParameters({
              tessedit_pageseg_mode: psmSingleChar,
              tessedit_char_whitelist: whitelist
            });
          }

          const chars: string[] = [];
          let minConfidence = 100;
          try {
            for (const png of glyphPngs) {
              if (this.disposed || this.generation !== myGen) {
                throw new Error('ocr_worker_cancelled');
              }
              const res = await worker.recognize(png, {}, { text: true });
              const rawText = typeof res?.data?.text === 'string' ? res.data.text : '';
              const ch = rawText.toUpperCase().replace(/[^0-9A-Z]/g, '')[0] ?? '';
              if (!ch) {
                return { ok: false as const, chars: [] as string[], minConfidence: 0 };
              }
              const rawConf =
                typeof res?.data?.confidence === 'number' && Number.isFinite(res.data.confidence)
                  ? res.data.confidence
                  : 0;
              const conf = Math.max(0, Math.min(100, Math.round(rawConf)));
              if (conf < minConfidence) minConfidence = conf;
              chars.push(ch);
            }
            return { ok: true as const, chars, minConfidence };
          } finally {
            if (
              paramsModified &&
              activeWorker &&
              this.worker === activeWorker &&
              this.generation === myGen &&
              !this.disposed &&
              typeof activeWorker.setParameters === 'function'
            ) {
              await activeWorker
                .setParameters({
                  tessedit_pageseg_mode: psmSingleBlock,
                  tessedit_char_whitelist: ''
                })
                .catch(() => undefined);
            }
          }
        })();
        workPromise.catch(() => undefined);

        const timeoutPromise = new Promise<never>((_, reject) => {
          timeoutHandle = setTimeout(() => {
            timedOut = true;
            this.generation += 1;
            reject(new Error('ocr_timeout'));
          }, timeoutMs);
        });

        const outcome = await Promise.race([workPromise, timeoutPromise]);
        if (timeoutHandle) clearTimeout(timeoutHandle);
        if (!outcome.ok) {
          return { ok: false, chars: [], minConfidence: 0, durationMs: elapsed() };
        }
        return {
          ok: true,
          chars: outcome.chars,
          minConfidence: outcome.minConfidence,
          durationMs: elapsed()
        };
      } catch {
        if (timeoutHandle) clearTimeout(timeoutHandle);
        if (timedOut || this.generation !== myGen || activeWorker !== null) {
          await this.terminateWorker();
        }
        return { ok: false, chars: [], minConfidence: 0, durationMs: elapsed() };
      } finally {
        this.scheduleIdleTerminate();
      }
    };

    let resolveResult!: (res: {
      ok: boolean;
      chars: string[];
      minConfidence: number;
      durationMs: number;
    }) => void;
    const resultPromise = new Promise<{
      ok: boolean;
      chars: string[];
      minConfidence: number;
      durationMs: number;
    }>((resolve) => {
      resolveResult = resolve;
    });
    const next = this.queue.then(async () => {
      resolveResult(await run());
    });
    this.queue = next.catch(() => undefined);
    return resultPromise;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.clearIdleTimer();
    await this.queue.catch(() => undefined);
    await this.terminateWorker();
  }
}
