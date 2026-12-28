/**
 * Default Romanian WhatsApp message templates for church cashiers
 * (proof of payment + optional reimbursement request) with `per-tu` and `politețe` registers.
 */

export type FormalityRegister = 'tu' | 'dumneavoastra';

export interface TemplateVars {
  casier: string;
  biserica: string;
  furnizor: string;
  nrFactura: string;
  suma: string;
  dataPlata: string;
  dataScadenta?: string;
  referinta: string;
  nrOrdin?: string;
}

export const DEFAULT_TEMPLATES: Readonly<
  Record<'proof' | 'reimbursement' | 'advanceRequest', Readonly<Record<FormalityRegister, string>>>
> = {
  advanceRequest: {
    tu: [
      'Salut, {{casier}}!',
      'A sosit factura de {{furnizor}} pentru {{biserica}} și rog să îmi trimiți suma înainte să fac plata către Conferință.',
      '• Nr. factură: {{nrFactura}}',
      '• Sumă: {{suma}}',
      '• Scadență: {{dataScadenta}}',
      '• Referință: {{referinta}}',
      'Îți mulțumesc!'
    ].join('\n'),
    dumneavoastra: [
      'Bună ziua, {{casier}}!',
      'A sosit factura {{furnizor}} pentru {{biserica}}. Vă rog să îmi transmiteți suma pentru a putea efectua plata către Conferință.',
      '• Nr. factură: {{nrFactura}}',
      '• Sumă: {{suma}}',
      '• Scadență: {{dataScadenta}}',
      '• Referință: {{referinta}}',
      'Vă mulțumesc!'
    ].join('\n')
  },
  proof: {
    tu: [
      'Salut, {{casier}}!',
      'Am achitat factura de {{furnizor}} pentru {{biserica}}.',
      '• Nr. factură: {{nrFactura}}',
      '• Sumă: {{suma}}',
      '• Data plății: {{dataPlata}}',
      '• Referință: {{referinta}}',
      'Atașez dovada de plată. Mulțumesc!'
    ].join('\n'),
    dumneavoastra: [
      'Bună ziua, {{casier}}!',
      'Vă transmit dovada plății efectuate pentru factura {{furnizor}} — {{biserica}}.',
      '• Nr. factură: {{nrFactura}}',
      '• Sumă: {{suma}}',
      '• Data plății: {{dataPlata}}',
      '• Referință: {{referinta}}',
      'Vă mulțumesc frumos!'
    ].join('\n')
  },
  reimbursement: {
    tu: [
      'Salut, {{casier}}!',
      'Am achitat din fonduri proprii factura de {{furnizor}} pentru {{biserica}} și rog decontarea când ai posibilitatea.',
      '• Nr. factură: {{nrFactura}}',
      '• Sumă: {{suma}}',
      '• Data plății: {{dataPlata}}',
      '• Referință: {{referinta}}',
      'Atașez dovada de plată. Mulțumesc!'
    ].join('\n'),
    dumneavoastra: [
      'Bună ziua, {{casier}}!',
      'Am achitat din fonduri proprii factura {{furnizor}} pentru {{biserica}}. Vă rog să aveți în vedere decontarea sumei.',
      '• Nr. factură: {{nrFactura}}',
      '• Sumă: {{suma}}',
      '• Data plății: {{dataPlata}}',
      '• Referință: {{referinta}}',
      'Atașez dovada de plată. Vă mulțumesc!'
    ].join('\n')
  }
};

/**
 * Deterministically replaces `{{key}}` placeholders with provided values.
 * Unknown placeholders are left untouched so mistakes are visible in preview.
 */
export function renderTemplate(template: string, vars: TemplateVars): string {
  const dict: Record<string, string> = {
    casier: vars.casier.trim(),
    biserica: vars.biserica.trim(),
    furnizor: vars.furnizor.trim(),
    nrFactura: vars.nrFactura.trim(),
    suma: vars.suma.trim(),
    dataPlata: vars.dataPlata.trim(),
    dataScadenta: (vars.dataScadenta ?? '').trim() || 'conform facturii',
    referinta: vars.referinta.trim(),
    nrOrdin: (vars.nrOrdin ?? '').trim()
  };

  return template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (match, key: string) => {
    return Object.prototype.hasOwnProperty.call(dict, key) ? dict[key]! : match;
  });
}

/**
 * Builds deterministic BCR George payment reference `<provider>/<ref>/<invoice_number>`.
 * Never silently truncates the trailing `/<ref>/<invoice_number>`.
 * If total exceeds `maxLen`, deterministically shortens `providerName` prefix.
 * Returns `{ reference, compacted, exceedsLimit }`.
 */
export function buildPaymentReference(
  providerName: string,
  conferenceRef: string,
  invoiceNumber: string,
  maxLen = 70
): { reference: string; compacted: boolean; exceedsLimit: boolean } {
  const cleanProvider = sanitizeReferenceSegment(providerName);
  const cleanRef = sanitizeReferenceSegment(conferenceRef);
  const cleanInvoice = sanitizeReferenceSegment(invoiceNumber);

  const tail = `/${cleanRef}/${cleanInvoice}`;
  const full = `${cleanProvider}${tail}`;

  if (full.length <= maxLen) {
    return { reference: full, compacted: false, exceedsLimit: false };
  }

  const availableProviderLen = maxLen - tail.length;
  if (availableProviderLen < 3) {
    return { reference: full, compacted: false, exceedsLimit: true };
  }

  const shortened = cleanProvider.slice(0, availableProviderLen).replace(/[\s./-]+$/g, '');
  const reference = `${shortened}${tail}`;
  return {
    reference,
    compacted: true,
    exceedsLimit: reference.length > maxLen
  };
}

function sanitizeReferenceSegment(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}
