/**
 * Deterministic PII & secret redactor for diagnostic support exports.
 * Scrubs IBANs, George User IDs, passwords/tokens/cookies, phone numbers,
 * email addresses, and known cashier names.
 */

import os from 'node:os';
import { isValidIban, normalizeIban } from '../../shared/iban';
import type { BrowserDiscoveryResult, DiagnosticReport } from '../../shared/types';
import type { IDiagnosticRedactor } from '../interfaces';

const MAX_RECENT_EVENTS = 150;

export class DiagnosticRedactor implements IDiagnosticRedactor {
  private readonly events: DiagnosticReport['recentEvents'] = [];
  private readonly dynamicSecrets = new Set<string>();
  private readonly dynamicNames = new Set<string>();

  registerSensitiveValue(value: string | null | undefined, kind: 'secret' | 'name' = 'secret'): void {
    if (!value) return;
    const trimmed = value.trim();
    if (trimmed.length < 3) return;
    if (kind === 'secret') {
      this.dynamicSecrets.add(trimmed);
    } else {
      this.dynamicNames.add(trimmed);
    }
  }

  record(scope: string, level: 'info' | 'warn' | 'error', message: string): void {
    this.events.push({
      at: new Date().toISOString(),
      scope,
      level,
      message: this.redactString(message)
    });
    if (this.events.length > MAX_RECENT_EVENTS) {
      this.events.splice(0, this.events.length - MAX_RECENT_EVENTS);
    }
  }

  redactString(input: string): string {
    let out = input;

    // 1. Registered exact dynamic secrets (passwords, George User ID, tokens)
    for (const secret of this.dynamicSecrets) {
      if (secret.length >= 3) {
        out = out.split(secret).join('[REDACTAT]');
      }
    }

    // 2. Registered cashier names (case-insensitive)
    for (const name of this.dynamicNames) {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      out = out.replace(new RegExp(escaped, 'gi'), '[CASIER]');
    }

    // 3. Key-value secret/session/cookie patterns
    out = out.replace(
      /((?:password|parola|passwd|token|_token|csrf|xsrf-token|stejarultech_session|cookie|set-cookie|authorization|secret|user_?id|george\s*user\s*id|cf-turnstile-response)\s*[:=]\s*["']?)[^\s"',;}\r\n]+/gi,
      '$1[REDACTAT]'
    );

    // 4. IBANs (strict Mod-97 check so BCR order IDs like DR00000000000001 stay readable!)
    out = out.replace(
      /\bRO\d{2}(?:[\s-]?[A-Z0-9]){20}\b|\b[A-Z]{2}\d{2}(?:[\s-][A-Z0-9]{4}){2,7}(?:[\s-][A-Z0-9]{1,4})?\b|\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b/gi,
      (match) => {
        if (isValidIban(normalizeIban(match))) {
          return '[IBAN]';
        }
        const trailingToken = match.match(/([\s-][A-Z0-9]{1,4})$/i);
        const suffix = trailingToken?.[1];
        if (suffix) {
          const prefix = match.slice(0, match.length - suffix.length);
          if (isValidIban(normalizeIban(prefix))) {
            return `[IBAN]${suffix}`;
          }
        }
        return match;
      }
    );

    // 5. Email addresses
    out = out.replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, '[EMAIL]');

    // 6. Romanian / international phone numbers
    out = out.replace(/(?:\+?40|0040|0)[\s.-]?7\d{2}[\s.-]?\d{3}[\s.-]?\d{3}\b/g, '[TELEFON]');

    // 7. Generic labeled George User ID digits
    out = out.replace(/\b(user\s*id|cod\s*utilizator)\s*[:#]?\s*\d{4,16}\b/gi, '$1 [ID_GEORGE]');

    return out;
  }

  buildReport(extra: {
    appVersion: string;
    browserStatus: BrowserDiscoveryResult;
    manifestVersion: string;
    manifestSource: 'bundled' | 'remote_verified';
    attentionCount: number;
  }): DiagnosticReport {
    const generatedAt = new Date().toISOString();
    const safeBrowser: BrowserDiscoveryResult = {
      ...extra.browserStatus,
      executablePath: extra.browserStatus.executablePath
        ? this.redactString(extra.browserStatus.executablePath)
        : null,
      checkedPaths: extra.browserStatus.checkedPaths.map((p) => this.redactString(p))
    };

    const lines = [
      `MunPay (Utilități Muntenia) — Raport diagnostic (date personale eliminate)`,
      `Generat: ${generatedAt}`,
      `Versiune aplicație: ${extra.appVersion}`,
      `Sistem: ${process.platform} (${process.arch}) · OS ${os.release()}`,
      `Electron: ${process.versions.electron ?? 'n/a'} · Node: ${process.versions.node}`,
      `Browser detectat: ${extra.browserStatus.found ? extra.browserStatus.browser : 'lipsă'}`,
      `Manifest selectori: ${extra.manifestVersion} (${extra.manifestSource})`,
      `Elemente care necesită atenție: ${extra.attentionCount}`,
      ``,
      `--- Evenimente recente ---`,
      ...this.events.map((e) => `[${e.at}] [${e.level.toUpperCase()}] [${e.scope}] ${e.message}`)
    ];

    return {
      generatedAt,
      appVersion: extra.appVersion,
      platform: process.platform,
      arch: process.arch,
      electronVersion: process.versions.electron ?? 'n/a',
      nodeVersion: process.versions.node,
      browserStatus: safeBrowser,
      manifestVersion: extra.manifestVersion,
      manifestSource: extra.manifestSource,
      attentionCount: extra.attentionCount,
      recentEvents: [...this.events],
      redactedText: this.redactString(lines.join('\n'))
    };
  }
}
