/**
 * Pure, zero-dependency helpers for invoice-level advance calculations.
 * All arithmetic uses exact `bigint` bani — never floating-point numbers.
 */

import { stringToBani } from './money';
import type { InvoiceRecord } from './types';

function safeBani(value: string | null | undefined): bigint {
  if (!value || !value.trim()) return 0n;
  try {
    return stringToBani(value);
  } catch {
    return 0n;
  }
}

export function getInvoiceAdvanceCoveredBani(
  inv: Pick<InvoiceRecord, 'advanceCoveredBani'>
): bigint {
  const covered = safeBani(inv.advanceCoveredBani);
  return covered > 0n ? covered : 0n;
}

export function getInvoiceNetToPayBani(
  inv: Pick<InvoiceRecord, 'isPaid' | 'remainingBani' | 'advanceCoveredBani' | 'netToPayBani'>
): bigint {
  if (inv.isPaid) return 0n;
  const remaining = safeBani(inv.remainingBani);
  const covered = getInvoiceAdvanceCoveredBani(inv);
  if (covered <= 0n) {
    return remaining > 0n ? remaining : 0n;
  }
  return remaining > covered ? remaining - covered : 0n;
}

export function isInvoiceFullyCoveredByAdvance(
  inv: Pick<
    InvoiceRecord,
    'isPaid' | 'remainingBani' | 'advanceCoveredBani' | 'netToPayBani' | 'advanceOverAllocated'
  >
): boolean {
  if (inv.isPaid || inv.advanceOverAllocated) return false;
  const covered = getInvoiceAdvanceCoveredBani(inv);
  return covered > 0n && getInvoiceNetToPayBani(inv) === 0n;
}

export function isInvoicePartiallyCoveredByAdvance(
  inv: Pick<
    InvoiceRecord,
    'isPaid' | 'remainingBani' | 'advanceCoveredBani' | 'netToPayBani' | 'advanceOverAllocated'
  >
): boolean {
  if (inv.isPaid || inv.advanceOverAllocated) return false;
  const covered = getInvoiceAdvanceCoveredBani(inv);
  return covered > 0n && getInvoiceNetToPayBani(inv) > 0n;
}

/**
 * Parses a user-entered RON amount string (Romanian or dot-decimal) into exact integer bani.
 * Examples: "150,50" -> 15050n, "1.250,00" -> 125000n, "150.5" -> 15050n, "200" -> 20000n.
 * Rejects empty, negative, non-numeric, or >2 decimal places.
 */
export function parseRonInputToBani(raw: string): bigint | null {
  const cleaned = raw
    .replace(/\bRON\b|\blei\b/gi, '')
    .replace(/[\s\u00A0\u202F]+/g, '')
    .trim();
  if (!cleaned || cleaned.startsWith('-')) return null;

  let normalized = cleaned;
  const hasComma = cleaned.includes(',');
  const hasDot = cleaned.includes('.');

  if (hasComma && hasDot) {
    const lastComma = cleaned.lastIndexOf(',');
    const lastDot = cleaned.lastIndexOf('.');
    if (lastComma > lastDot) {
      // Romanian: 1.250,50
      normalized = cleaned.replace(/\./g, '').replace(',', '.');
    } else {
      // English: 1,250.50
      normalized = cleaned.replace(/,/g, '');
    }
  } else if (hasComma) {
    const parts = cleaned.split(',');
    if (parts.length !== 2) return null;
    normalized = `${parts[0]}.${parts[1]}`;
  } else if (hasDot) {
    const parts = cleaned.split('.');
    if (parts.length > 2) {
      // Multiple dots => thousands separators only (e.g. 1.000.000)
      normalized = parts.join('');
    }
  }

  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(normalized);
  if (!m) return null;
  const lei = BigInt(m[1]!);
  const baniStr = (m[2] ?? '').padEnd(2, '0');
  return lei * 100n + BigInt(baniStr);
}
