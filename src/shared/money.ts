/**
 * Pure deterministic integer-bani currency helpers.
 * All monetary math operates on `bigint` bani (1 RON = 100 bani).
 * Across IPC and JSON backups, bani values are serialized strictly as decimal integer strings.
 */

const DECIMAL_TOKEN_RE = /^([+-])?(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/;

/**
 * Parses a raw JSON numeric token or decimal string (using `.` decimal separator)
 * directly into exact `bigint` bani WITHOUT passing through IEEE-754 float coercion.
 *
 * Examples:
 * - `"38.2"` -> `3820n`
 * - `"125"` -> `12500n`
 * - `"-1439.86"` -> `-143986n`
 * - `"0.00"` -> `0n`
 * - `38.2` (number) -> converted via String(), safe for 2-decimal amounts,
 *   though raw string tokens from `extractRawJsonFieldValues` should always be preferred.
 *
 * Throws if the token has non-zero precision beyond 2 decimal places (sub-ban).
 */
export function parseRawDecimalToBani(raw: string | number | bigint): bigint {
  if (typeof raw === 'bigint') {
    return raw;
  }
  const token = String(raw).trim();
  if (!token) {
    throw new Error('Valoare monetară goală');
  }
  const match = DECIMAL_TOKEN_RE.exec(token);
  if (!match) {
    throw new Error(`Valoare monetară invalidă: "${token}"`);
  }

  const sign = match[1] === '-' ? -1n : 1n;
  const intPart = match[2] ?? '0';
  const fracPart = match[3] ?? '';
  const exp = match[4] ? Number.parseInt(match[4], 10) : 0;

  if (!Number.isInteger(exp) || Math.abs(exp) > 18) {
    throw new Error(`Exponent monetar nesuportat: "${token}"`);
  }

  // Shift decimal point by (exp + 2) to express in bani
  const digits = intPart + fracPart;
  const scale = exp + 2 - fracPart.length;

  let baniAbs: bigint;
  if (scale >= 0) {
    baniAbs = BigInt(digits) * 10n ** BigInt(scale);
  } else {
    const cut = -scale;
    if (cut > digits.length) {
      if (/[1-9]/.test(digits)) {
        throw new Error(`Precizie mai mare de 2 zecimale pentru "${token}"`);
      }
      baniAbs = 0n;
    } else {
      const head = digits.slice(0, digits.length - cut) || '0';
      const tail = digits.slice(digits.length - cut);
      if (/[1-9]/.test(tail)) {
        throw new Error(`Precizie mai mare de 2 zecimale pentru "${token}"`);
      }
      baniAbs = BigInt(head);
    }
  }

  return baniAbs === 0n ? 0n : sign * baniAbs;
}

/**
 * Parses a Romanian formatted dashboard amount string such as:
 * - `"-1 439,86 lei"` -> `-143986n`
 * - `"1.234,56 RON"` -> `123456n`
 * - `"0,00 lei"` -> `0n`
 * - `"\u00a038,2\u00a0lei"` -> `3820n`
 * - `"250"` -> `25000n`
 */
export function parseDashboardAmountToBani(text: string): bigint {
  let cleaned = text
    .replace(/\u00a0/g, ' ')
    .replace(/\u202f/g, ' ')
    .replace(/\b(lei|ron)\b/gi, '')
    .trim();

  if (!cleaned) {
    throw new Error(`Sumă de pe dashboard invalidă: "${text}"`);
  }

  // Normalize unicode minus signs
  cleaned = cleaned.replace(/[−–—]/g, '-');

  // Capture optional sign
  let sign = '';
  if (cleaned.startsWith('-') || cleaned.startsWith('+')) {
    sign = cleaned[0] === '-' ? '-' : '';
    cleaned = cleaned.slice(1).trim();
  }

  // Remove whitespace thousands separators
  cleaned = cleaned.replace(/\s+/g, '');

  // Determine decimal separator (Romanian comma, or dot if no comma and last dot has <=2 digits)
  if (cleaned.includes(',')) {
    cleaned = cleaned.replace(/\./g, '').replace(',', '.');
  } else if (cleaned.includes('.')) {
    const parts = cleaned.split('.');
    if (parts.length > 2) {
      cleaned = parts.join('');
    } else if (parts[1] && parts[1].length === 3) {
      // e.g. "1.439" thousands separator without decimals
      cleaned = parts.join('');
    }
  }

  return parseRawDecimalToBani(sign + cleaned);
}

/**
 * Serializes `bigint` bani to an integer string for IPC / SQLite / JSON storage.
 */
export function baniToString(bani: bigint): string {
  return bani.toString(10);
}

/**
 * Deserializes a decimal integer bani string back into `bigint`.
 */
export function stringToBani(value: string): bigint {
  const trimmed = value.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    throw new Error(`Șir bani invalid: "${value}"`);
  }
  const result = BigInt(trimmed);
  return result === 0n ? 0n : result;
}

/**
 * Converts `bigint` bani into a decimal string with dot separator (e.g., `123456n` -> `"1234.56"`).
 */
export function baniToDecimalDot(bani: bigint): string {
  const neg = bani < 0n;
  const abs = neg ? -bani : bani;
  const ron = abs / 100n;
  const frac = (abs % 100n).toString().padStart(2, '0');
  return `${neg ? '-' : ''}${ron.toString()}.${frac}`;
}

/**
 * Converts `bigint` bani into a decimal string with comma separator (e.g., `123456n` -> `"1234,56"`).
 */
export function baniToDecimalComma(bani: bigint): string {
  return baniToDecimalDot(bani).replace('.', ',');
}

/**
 * Formats `bigint` bani (or integer bani string) for Romanian UI display:
 * e.g., `123456n` -> `"1.234,56 RON"`, `-143986n` -> `"-1.439,86 RON"`.
 */
export function formatRon(bani: bigint | string, currency = 'RON'): string {
  const value = typeof bani === 'string' ? stringToBani(bani) : bani;
  const neg = value < 0n;
  const abs = neg ? -value : value;
  const ronStr = (abs / 100n).toString();
  const fracStr = (abs % 100n).toString().padStart(2, '0');

  // Insert '.' thousands separators deterministically
  let grouped = '';
  for (let i = 0; i < ronStr.length; i++) {
    const remaining = ronStr.length - i;
    if (i > 0 && remaining % 3 === 0) {
      grouped += '.';
    }
    grouped += ronStr[i];
  }

  return `${neg ? '-' : ''}${grouped},${fracStr} ${currency}`;
}

/**
 * Safe tokenizer that extracts raw JSON scalar tokens (preserving exact decimal text
 * without IEEE-754 float coercion) for specified field names inside each object
 * of a top-level array field (default: `"data"`, matching `POST /panel/dashboard/info`).
 *
 * Returns an array parallel to `JSON.parse(rawJson).data`, where each entry maps
 * requested field name -> raw token string (or `null` if JSON null/missing).
 */
export function extractRawJsonFieldMap(
  rawJson: string,
  fieldNames: readonly string[],
  arrayKey = 'data'
): Array<Record<string, string | null>> {
  const targetFields = new Set(fieldNames);
  const results: Array<Record<string, string | null>> = [];

  let pos = 0;
  const len = rawJson.length;

  function skipWs(): void {
    while (pos < len) {
      const c = rawJson.charCodeAt(pos);
      if (c === 32 || c === 9 || c === 10 || c === 13) pos++;
      else break;
    }
  }

  function readString(): string {
    if (rawJson[pos] !== '"') {
      throw new Error(`Așteptat '"' la poziția ${pos}`);
    }
    pos++; // skip opening quote
    let out = '';
    while (pos < len) {
      const ch = rawJson[pos]!;
      if (ch === '\\') {
        pos++;
        const esc = rawJson[pos];
        if (esc === undefined) throw new Error('Secvență escape JSON incompletă');
        if (esc === 'u') {
          const hex = rawJson.slice(pos + 1, pos + 5);
          out += String.fromCharCode(Number.parseInt(hex, 16));
          pos += 5;
        } else {
          const map: Record<string, string> = {
            '"': '"',
            '\\': '\\',
            '/': '/',
            b: '\b',
            f: '\f',
            n: '\n',
            r: '\r',
            t: '\t'
          };
          out += map[esc] ?? esc;
          pos++;
        }
      } else if (ch === '"') {
        pos++; // skip closing quote
        return out;
      } else {
        out += ch;
        pos++;
      }
    }
    throw new Error('Șir JSON neterminat');
  }

  function readRawValue(): string {
    skipWs();
    const start = pos;
    const ch = rawJson[pos];
    if (ch === '"') {
      return readString();
    }
    if (ch === '{' || ch === '[') {
      skipContainer();
      return rawJson.slice(start, pos);
    }
    while (pos < len) {
      const c = rawJson[pos]!;
      if (c === ',' || c === '}' || c === ']' || c === ' ' || c === '\t' || c === '\n' || c === '\r') {
        break;
      }
      pos++;
    }
    return rawJson.slice(start, pos);
  }

  function skipContainer(): void {
    const open = rawJson[pos];
    const close = open === '{' ? '}' : ']';
    pos++;
    let depth = 1;
    while (pos < len && depth > 0) {
      const ch = rawJson[pos]!;
      if (ch === '"') {
        readString();
      } else if (ch === open) {
        depth++;
        pos++;
      } else if (ch === close) {
        depth--;
        pos++;
      } else {
        pos++;
      }
    }
    if (depth !== 0) {
      throw new Error('Container JSON neterminat');
    }
  }

  function readObjectFields(): Record<string, string | null> {
    const map: Record<string, string | null> = {};
    for (const f of targetFields) {
      map[f] = null;
    }
    skipWs();
    if (rawJson[pos] !== '{') {
      throw new Error(`Așteptat '{' la poziția ${pos}`);
    }
    pos++;
    skipWs();
    if (rawJson[pos] === '}') {
      pos++;
      return map;
    }
    while (pos < len) {
      skipWs();
      const key = readString();
      skipWs();
      if (rawJson[pos] !== ':') {
        throw new Error(`Așteptat ':' după cheia "${key}" la poziția ${pos}`);
      }
      pos++;
      skipWs();
      if (targetFields.has(key)) {
        const rawVal = readRawValue();
        map[key] = rawVal === 'null' ? null : rawVal;
      } else {
        readRawValue();
      }
      skipWs();
      const sep = rawJson[pos];
      if (sep === ',') {
        pos++;
      } else if (sep === '}') {
        pos++;
        break;
      } else {
        throw new Error(`Separator obiect JSON neașteptat "${sep}" la poziția ${pos}`);
      }
    }
    return map;
  }

  skipWs();
  if (rawJson[pos] !== '{') {
    throw new Error('Răspunsul JSON trebuie să fie un obiect');
  }
  pos++;
  skipWs();
  if (rawJson[pos] === '}') return results;

  while (pos < len) {
    skipWs();
    const key = readString();
    skipWs();
    if (rawJson[pos] !== ':') {
      throw new Error(`Așteptat ':' la poziția ${pos}`);
    }
    pos++;
    skipWs();
    if (key === arrayKey && rawJson[pos] === '[') {
      pos++;
      skipWs();
      if (rawJson[pos] === ']') {
        pos++;
      } else {
        while (pos < len) {
          skipWs();
          if (rawJson[pos] === '{') {
            results.push(readObjectFields());
          } else {
            readRawValue();
          }
          skipWs();
          const sep = rawJson[pos];
          if (sep === ',') {
            pos++;
          } else if (sep === ']') {
            pos++;
            break;
          } else {
            throw new Error(`Separator array JSON neașteptat "${sep}" la poziția ${pos}`);
          }
        }
      }
    } else {
      readRawValue();
    }
    skipWs();
    const sep = rawJson[pos];
    if (sep === ',') {
      pos++;
    } else if (sep === '}') {
      break;
    } else {
      throw new Error(`Separator obiect rădăcină JSON neașteptat "${sep}" la poziția ${pos}`);
    }
  }

  return results;
}

/**
 * Convenience helper for parsing `POST /panel/dashboard/info` raw JSON text:
 * extracts exact `bigint` bani for `suma` and `paid_amount` per row index.
 */
export function extractDashboardRowAmounts(rawJson: string): Array<{
  sumaBani: bigint;
  paidAmountBani: bigint;
  rawSuma: string | null;
  rawPaidAmount: string | null;
}> {
  const rows = extractRawJsonFieldMap(rawJson, ['suma', 'paid_amount'], 'data');
  return rows.map((row) => ({
    sumaBani: row.suma !== null && row.suma !== undefined && row.suma !== '' ? parseRawDecimalToBani(row.suma) : 0n,
    paidAmountBani:
      row.paid_amount !== null && row.paid_amount !== undefined && row.paid_amount !== ''
        ? parseRawDecimalToBani(row.paid_amount)
        : 0n,
    rawSuma: row.suma ?? null,
    rawPaidAmount: row.paid_amount ?? null
  }));
}
