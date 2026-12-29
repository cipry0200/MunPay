/**
 * Manual proof attachment adapter („Am plătit deja — atașează dovada”).
 *
 * - Accepts PDF or raster images (`.jpg`, `.jpeg`, `.png`, `.bmp`, `.tiff`).
 * - Immediately copies proofs into `Dovezi/<An>/<Biserica>/` via `IArchiveFs` so deleting
 *   the original from Downloads never loses evidence.
 * - Enforces portal `<= 4 MB` limit (downscales raster images > 3.5 MB via Electron `nativeImage`).
 * - Runs `IPdfVerifier` (`unpdf`) to surface LOUD amount / invoice-number contradiction warnings
 *   and detect raster-only PDFs (`Tranzactie_DR*.pdf`) requiring visual confirmation.
 * - Supports „Deja încărcată pe portal — trimite doar casierului” after confirming portal truth.
 */

import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { getInvoiceAdvanceCoveredBani, getInvoiceNetToPayBani } from '../../../shared/advance';
import { baniToString } from '../../../shared/money';
import type { InvoiceRecord, ManualPdfInspection, PortalAccount } from '../../../shared/types';
import type {
  IArchiveFs,
  IManualAttachAdapter,
  IPdfVerifier,
  IPortalAdapter
} from '../../interfaces';

export const MANUAL_PROOF_MAX_BYTES = 4_194_304; // 4 MB
export const IMAGE_DOWNSCALE_THRESHOLD_BYTES = 3_500_000; // 3.5 MB

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.pdf': 'application/pdf',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.bmp': 'image/bmp',
  '.tiff': 'image/tiff',
  '.tif': 'image/tiff'
};

export type ImageResizerFn = (
  sourcePath: string,
  targetPath: string,
  maxBytes: number
) => { outputPath: string; sizeBytes: number; previewDataUrl: string | null };

async function defaultElectronImageResizer(
  sourcePath: string,
  targetPath: string,
  maxBytes: number
): Promise<{ outputPath: string; sizeBytes: number; previewDataUrl: string | null }> {
  const electron = await import('electron');
  const image = electron.nativeImage.createFromPath(sourcePath);
  if (image.isEmpty()) {
    throw new Error('Imaginea selectată nu a putut fi citită.');
  }

  let current = image;
  let jpegBuf = current.toJPEG(85);
  let width = current.getSize().width;

  for (let quality = 80; quality >= 40 && jpegBuf.length > maxBytes; quality -= 10) {
    jpegBuf = current.toJPEG(quality);
  }

  while (jpegBuf.length > maxBytes && width > 600) {
    width = Math.round(width * 0.78);
    current = current.resize({ width });
    jpegBuf = current.toJPEG(72);
  }

  writeFileSync(targetPath, jpegBuf, { mode: 0o600 });
  const thumb = current.resize({ width: Math.min(current.getSize().width, 640) });
  return {
    outputPath: targetPath,
    sizeBytes: jpegBuf.length,
    previewDataUrl: `data:image/jpeg;base64,${thumb.toJPEG(70).toString('base64')}`
  };
}

export class ManualProofValidationError extends Error {
  readonly code: 'FILE_NOT_FOUND' | 'UNSUPPORTED_TYPE' | 'FILE_TOO_LARGE' | 'PORTAL_PROOF_NOT_VERIFIED';
  readonly messageRo: string;

  constructor(code: ManualProofValidationError['code'], messageRo: string) {
    super(messageRo);
    this.name = 'ManualProofValidationError';
    this.code = code;
    this.messageRo = messageRo;
  }
}

export interface ManualAttachAdapterOptions {
  archiveFs: IArchiveFs;
  pdfVerifier: IPdfVerifier;
  portalAdapter?: IPortalAdapter;
  tempDir?: string;
  imageResizer?: ImageResizerFn;
}

export class ManualAttachAdapter implements IManualAttachAdapter {
  private readonly archiveFs: IArchiveFs;
  private readonly pdfVerifier: IPdfVerifier;
  private readonly portalAdapter?: IPortalAdapter;
  private readonly tempDir: string;
  private readonly imageResizer?: ImageResizerFn;

  constructor(options: ManualAttachAdapterOptions) {
    this.archiveFs = options.archiveFs;
    this.pdfVerifier = options.pdfVerifier;
    this.portalAdapter = options.portalAdapter;
    this.tempDir = options.tempDir ?? join(tmpdir(), 'utilitati-muntenia-manual');
    this.imageResizer = options.imageResizer;
  }

  async inspectPdfOrImage(
    invoice: InvoiceRecord,
    filePath: string,
    options?: { expectedAmountBani?: string }
  ): Promise<ManualPdfInspection> {
    if (!existsSync(filePath)) {
      throw new ManualProofValidationError(
        'FILE_NOT_FOUND',
        'Fișierul selectat nu mai există la locația indicată.'
      );
    }

    const ext = extname(filePath).toLowerCase();
    const mimeType = MIME_BY_EXT[ext];
    if (!mimeType) {
      throw new ManualProofValidationError(
        'UNSUPPORTED_TYPE',
        'Format de fișier nesuportat. Alege un PDF sau o imagine (JPG, PNG, BMP, TIFF).'
      );
    }

    const isImage = mimeType.startsWith('image/');
    let sizeBytes = statSync(filePath).size;
    let effectivePath = filePath;
    let wasDownscaled = false;
    let downscaledPath: string | null = null;
    let imagePreviewDataUrl: string | null = null;

    if (isImage && sizeBytes > IMAGE_DOWNSCALE_THRESHOLD_BYTES) {
      mkdirSync(this.tempDir, { recursive: true, mode: 0o700 });
      const targetPath = join(this.tempDir, `scaled-${Date.now()}-${Math.floor(Math.random() * 10000)}.jpg`);
      const resized = this.imageResizer
        ? this.imageResizer(filePath, targetPath, IMAGE_DOWNSCALE_THRESHOLD_BYTES)
        : await defaultElectronImageResizer(filePath, targetPath, IMAGE_DOWNSCALE_THRESHOLD_BYTES);

      effectivePath = resized.outputPath;
      downscaledPath = resized.outputPath;
      sizeBytes = resized.sizeBytes;
      wasDownscaled = true;
      imagePreviewDataUrl = resized.previewDataUrl;
    }

    if (sizeBytes > MANUAL_PROOF_MAX_BYTES) {
      throw new ManualProofValidationError(
        'FILE_TOO_LARGE',
        'Fișierul depășește limita de 4 MB acceptată de portalul Muntenia.'
      );
    }

    if (isImage) {
      return {
        sourcePath: filePath,
        sizeBytes,
        mimeType,
        isImage: true,
        wasDownscaled,
        downscaledPath,
        hasTextLayer: false,
        extractedTextSample: '',
        matchesAmount: null,
        matchesInvoiceNumber: null,
        matchesIban: null,
        detectedAmountHint: null,
        contradictions: [],
        previewDataUrl: imagePreviewDataUrl,
        requiresVisualConfirmation: true
      };
    }

    // PDF verification via `IPdfVerifier` (`unpdf`)
    const netToPay = getInvoiceNetToPayBani(invoice);
    const hasPartialAdvance = getInvoiceAdvanceCoveredBani(invoice) > 0n && netToPay > 0n;
    const expectedAmountBani =
      options?.expectedAmountBani ??
      (hasPartialAdvance ? baniToString(netToPay) : invoice.remainingBani);

    const inspection = await this.pdfVerifier.inspectManualProof(effectivePath, {
      destinationIban: invoice.destinationIban,
      amountBani: expectedAmountBani,
      invoiceNumber: invoice.invoiceNumber,
      paymentReference: invoice.referintaConferinta
    });

    const requiresVisualConfirmation =
      inspection.requiresVisualConfirmation ||
      !inspection.hasTextLayer ||
      inspection.contradictions.length > 0;

    return {
      ...inspection,
      sourcePath: filePath,
      sizeBytes,
      mimeType,
      isImage: false,
      wasDownscaled,
      downscaledPath,
      requiresVisualConfirmation
    };
  }

  copyAndPrepareProof(invoice: InvoiceRecord, filePath: string): {
    archivedPath: string;
    sha256: string;
    sizeBytes: number;
    wasDownscaled: boolean;
  } {
    if (!existsSync(filePath)) {
      throw new ManualProofValidationError(
        'FILE_NOT_FOUND',
        'Fișierul dovezii nu mai există la locația indicată.'
      );
    }

    const ext = extname(filePath).toLowerCase();
    if (!MIME_BY_EXT[ext]) {
      throw new ManualProofValidationError(
        'UNSUPPORTED_TYPE',
        'Format de fișier nesuportat. Alege un PDF sau o imagine (JPG, PNG, BMP, TIFF).'
      );
    }

    const stats = statSync(filePath);
    if (stats.size > MANUAL_PROOF_MAX_BYTES) {
      throw new ManualProofValidationError(
        'FILE_TOO_LARGE',
        'Fișierul depășește limita de 4 MB acceptată de portal. Optimizează-l sau selectează varianta redimensionată.'
      );
    }

    const archived = this.archiveFs.archiveProofPdf({
      sourceFilePath: filePath,
      issueDate: invoice.issueDate,
      locationName: invoice.locationName,
      providerName: invoice.providerName,
      invoiceNumber: invoice.invoiceNumber,
      bankOrderId: null
    });

    return {
      archivedPath: archived.archivedPath,
      sha256: archived.sha256,
      sizeBytes: archived.sizeBytes,
      wasDownscaled: false
    };
  }

  /**
   * Supports „Deja încărcată pe portal — trimite doar casierului”:
   * verifies that the portal already shows `(paid == 1 || payment_status == 1) && documentsBlob_id != null`.
   */
  async verifyAlreadyUploadedOnPortal(input: {
    portalAccount: PortalAccount;
    password: string;
    invoice: InvoiceRecord;
  }): Promise<{ documentsBlobId: string }> {
    if (!this.portalAdapter) {
      throw new ManualProofValidationError(
        'PORTAL_PROOF_NOT_VERIFIED',
        'Adaptorul portalului nu este configurat pentru verificarea dovezii existente.'
      );
    }

    const check = await this.portalAdapter.verifyInvoicePaidWithProof(
      input.portalAccount,
      input.password,
      input.invoice.consumptionId,
      input.invoice.invoiceId,
      input.invoice.issueDate
    );

    if (!check.isPaid || !check.documentsBlobId) {
      throw new ManualProofValidationError(
        'PORTAL_PROOF_NOT_VERIFIED',
        'Factura nu apare încă pe portal ca achitată cu dovadă atașată. Încarcă mai întâi dovada pe portal.'
      );
    }

    return { documentsBlobId: check.documentsBlobId };
  }
}
