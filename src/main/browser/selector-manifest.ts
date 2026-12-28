/**
 * Ed25519-pinned signed selector manifest service.
 *
 * SECURITY INVARIANTS:
 * - Always verifies raw manifest bytes against `MANIFEST_PUBLIC_KEY_PEM` (Ed25519)
 *   before parsing or applying selectors.
 * - Validates strict passive-only `SelectorManifestSchema` (Zod `.strict()` — no JS, URLs, IBANs,
 *   or safety overrides).
 * - Remote manifest refresh is opt-in / toggleable, HTTPS-only, and never downgrades silently.
 * - Instant rollback to bundled fallback `selectors/muntenia-v1.json`.
 */

import { verify } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  MANIFEST_PUBLIC_KEY_PEM,
  SelectorManifestSchema,
  type SelectorManifest
} from '../../shared/selector-schema';
import type { ISelectorManifestService } from '../interfaces';

const CACHED_MANIFEST_FILE = 'muntenia-remote.json';
const CACHED_SIG_FILE = 'muntenia-remote.json.sig';

export class ManifestVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ManifestVerificationError';
  }
}

function compareSemver(a: string, b: string): number {
  const pa = a.split('.').map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split('.').map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function resolveDefaultBundledManifestPath(): string {
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resourcesPath) {
    const packaged = join(resourcesPath, 'selectors', 'muntenia-v1.json');
    if (existsSync(packaged)) {
      return packaged;
    }
  }
  return resolve(process.cwd(), 'selectors', 'muntenia-v1.json');
}

function atomicWrite(targetPath: string, content: string): void {
  const tmpPath = `${targetPath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmpPath, targetPath);
}

export interface SelectorManifestServiceOptions {
  bundledManifestPath?: string;
  bundledSignaturePath?: string;
  cachedRemoteDir?: string;
  publicKeyPem?: string;
  remoteEnabled?: boolean;
  fetchImpl?: typeof fetch;
  onLog?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

export class SelectorManifestService implements ISelectorManifestService {
  private readonly bundledManifestPath: string;
  private readonly bundledSignaturePath: string;
  private readonly cachedRemoteDir?: string;
  private readonly publicKeyPem: string;
  private readonly fetchImpl: typeof fetch;
  private readonly onLog?: (level: 'info' | 'warn' | 'error', message: string) => void;

  private remoteEnabled: boolean;
  private bundledManifest: SelectorManifest;
  private activeManifest: SelectorManifest;
  private activeSource: 'bundled' | 'remote_verified' = 'bundled';

  constructor(options: SelectorManifestServiceOptions = {}) {
    this.bundledManifestPath = options.bundledManifestPath ?? resolveDefaultBundledManifestPath();
    this.bundledSignaturePath = options.bundledSignaturePath ?? `${this.bundledManifestPath}.sig`;
    this.cachedRemoteDir = options.cachedRemoteDir;
    this.publicKeyPem = options.publicKeyPem ?? MANIFEST_PUBLIC_KEY_PEM;
    this.remoteEnabled = options.remoteEnabled ?? false;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.onLog = options.onLog;

    this.bundledManifest = this.loadFromFiles(this.bundledManifestPath, this.bundledSignaturePath);
    this.activeManifest = this.bundledManifest;

    if (this.remoteEnabled && this.cachedRemoteDir) {
      this.tryLoadCachedRemote();
    }
  }

  getManifest(): SelectorManifest {
    return this.activeManifest;
  }

  getSourceInfo(): { version: string; source: 'bundled' | 'remote_verified' } {
    return {
      version: this.activeManifest.manifestVersion,
      source: this.activeSource
    };
  }

  setRemoteEnabled(enabled: boolean): void {
    this.remoteEnabled = enabled;
    if (!enabled) {
      this.rollbackToBundled();
    }
  }

  isRemoteEnabled(): boolean {
    return this.remoteEnabled;
  }

  rollbackToBundled(): void {
    this.activeManifest = this.bundledManifest;
    this.activeSource = 'bundled';
    if (this.cachedRemoteDir) {
      try {
        rmSync(join(this.cachedRemoteDir, CACHED_MANIFEST_FILE), { force: true });
        rmSync(join(this.cachedRemoteDir, CACHED_SIG_FILE), { force: true });
      } catch {
        // Ignore cleanup errors
      }
    }
  }

  verifyRawManifest(rawJson: string, signatureBase64: string): SelectorManifest {
    const trimmedSig = signatureBase64.trim();
    if (!trimmedSig || !/^[A-Za-z0-9+/=]+$/.test(trimmedSig)) {
      throw new ManifestVerificationError('Semnătura Ed25519 a manifestului lipsește sau are format invalid.');
    }

    const sigBuf = Buffer.from(trimmedSig, 'base64');
    if (sigBuf.length !== 64) {
      throw new ManifestVerificationError('Lungimea semnăturii Ed25519 este invalidă (așteptat 64 octeți).');
    }

    let ok = false;
    try {
      ok = verify(null, Buffer.from(rawJson, 'utf8'), this.publicKeyPem, sigBuf);
    } catch {
      ok = false;
    }

    if (!ok) {
      throw new ManifestVerificationError(
        'Semnătura Ed25519 a manifestului de selectori nu corespunde cheii oficiale.'
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson);
    } catch (err) {
      throw new ManifestVerificationError(
        `Manifestul de selectori nu este JSON valid: ${err instanceof Error ? err.message : String(err)}`
      );
    }

    const result = SelectorManifestSchema.safeParse(parsed);
    if (!result.success) {
      throw new ManifestVerificationError(
        `Manifestul de selectori a fost respins de validarea de securitate: ${result.error.issues[0]?.message ?? 'schemă invalidă'}`
      );
    }

    return result.data;
  }

  async refreshFromRemote(url: string): Promise<{ updated: boolean; version: string; reason?: string }> {
    const currentVersion = this.activeManifest.manifestVersion;
    if (!this.remoteEnabled) {
      return {
        updated: false,
        version: currentVersion,
        reason: 'Actualizările automate pentru selectori sunt dezactivate.'
      };
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(url);
    } catch {
      return { updated: false, version: currentVersion, reason: 'Adresa manifestului este invalidă.' };
    }

    if (parsedUrl.protocol !== 'https:') {
      return {
        updated: false,
        version: currentVersion,
        reason: 'Sunt permise doar adrese HTTPS pentru actualizarea selectorilor.'
      };
    }

    try {
      const manifestResp = await this.fetchImpl(parsedUrl.toString(), {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(10_000)
      });
      if (!manifestResp.ok) {
        return {
          updated: false,
          version: currentVersion,
          reason: `Serverul a răspuns cu codul ${manifestResp.status}.`
        };
      }
      const rawJson = await manifestResp.text();

      let signatureBase64 = manifestResp.headers.get('x-manifest-signature')?.trim() ?? '';
      if (!signatureBase64) {
        const sigUrl = `${parsedUrl.toString()}.sig`;
        const sigResp = await this.fetchImpl(sigUrl, {
          headers: { Accept: 'text/plain' },
          signal: AbortSignal.timeout(10_000)
        });
        if (!sigResp.ok) {
          return {
            updated: false,
            version: currentVersion,
            reason: 'Semnătura manifestului (.sig) nu a putut fi descărcată.'
          };
        }
        signatureBase64 = (await sigResp.text()).trim();
      }

      const verified = this.verifyRawManifest(rawJson, signatureBase64);
      if (compareSemver(verified.manifestVersion, this.bundledManifest.manifestVersion) < 0) {
        return {
          updated: false,
          version: currentVersion,
          reason: 'Versiunea de la distanță este mai veche decât cea inclusă în aplicație.'
        };
      }

      if (this.cachedRemoteDir) {
        mkdirSync(this.cachedRemoteDir, { recursive: true, mode: 0o700 });
        atomicWrite(join(this.cachedRemoteDir, CACHED_MANIFEST_FILE), rawJson);
        atomicWrite(join(this.cachedRemoteDir, CACHED_SIG_FILE), signatureBase64 + '\n');
      }

      const updated = compareSemver(verified.manifestVersion, currentVersion) > 0;
      this.activeManifest = verified;
      this.activeSource = 'remote_verified';
      this.onLog?.('info', `Manifest selectori verificat: v${verified.manifestVersion}`);

      return { updated, version: verified.manifestVersion };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.onLog?.('warn', `Actualizarea manifestului a eșuat; păstrez versiunea v${currentVersion}: ${reason}`);
      return { updated: false, version: currentVersion, reason };
    }
  }

  private loadFromFiles(manifestPath: string, sigPath: string): SelectorManifest {
    const rawJson = readFileSync(manifestPath, 'utf8');
    const sigBase64 = readFileSync(sigPath, 'utf8');
    return this.verifyRawManifest(rawJson, sigBase64);
  }

  private tryLoadCachedRemote(): void {
    if (!this.cachedRemoteDir) return;
    const manifestPath = join(this.cachedRemoteDir, CACHED_MANIFEST_FILE);
    const sigPath = join(this.cachedRemoteDir, CACHED_SIG_FILE);
    if (!existsSync(manifestPath) || !existsSync(sigPath)) return;

    try {
      const verified = this.loadFromFiles(manifestPath, sigPath);
      if (compareSemver(verified.manifestVersion, this.bundledManifest.manifestVersion) >= 0) {
        this.activeManifest = verified;
        this.activeSource = 'remote_verified';
      }
    } catch (err) {
      this.onLog?.(
        'warn',
        `Manifestul din cache nu a trecut verificarea Ed25519; revin la cel inclus: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
      this.rollbackToBundled();
    }
  }
}
