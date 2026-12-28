/**
 * Encrypted local credential vault backed by Electron `safeStorage`.
 *
 * Security & Reliability invariants:
 * - Stores ONLY `e-utilitati` portal passwords and George User ID in `userData/vault.bin` (`0600`).
 * - NEVER invokes `safeStorage` before `app.isReady()` is true.
 * - `decryptString()` failures (e.g. unsigned macOS Sequoia update hash change) NEVER crash
 *   or delete the ledger/churches; instead sets `needsReauth = true` so the UI shows a calm
 *   one-time re-entry prompt.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ISecretVault } from '../interfaces';

export interface SafeStorageBackend {
  isReady(): boolean;
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

interface VaultPayload {
  version: 1;
  portalPasswords: Record<string, string>;
  portalCookies?: Record<string, string>;
  georgeUserId: string | null;
}

export class SecretVault implements ISecretVault {
  private readonly vaultPath: string;
  private readonly backend: SafeStorageBackend;
  private initialized = false;
  private available = false;
  private reauthRequired = false;
  private cache: VaultPayload = {
    version: 1,
    portalPasswords: {},
    portalCookies: {},
    georgeUserId: null
  };

  constructor(userDataDir: string, backend?: SafeStorageBackend) {
    this.vaultPath = join(userDataDir, 'vault.bin');
    this.backend = backend ?? createElectronSafeStorageBackend();
  }

  initAfterAppReady(): void {
    if (!this.backend.isReady()) {
      throw new Error('SecretVault nu poate fi inițializat înainte de app.whenReady().');
    }

    this.initialized = true;
    this.available = this.backend.isEncryptionAvailable();
    this.reauthRequired = false;

    if (!this.available) {
      this.reauthRequired = true;
      return;
    }

    if (!existsSync(this.vaultPath)) {
      this.cache = { version: 1, portalPasswords: {}, georgeUserId: null };
      return;
    }

    try {
      const encrypted = readFileSync(this.vaultPath);
      if (encrypted.length === 0) {
        this.cache = { version: 1, portalPasswords: {}, georgeUserId: null };
        return;
      }
      const decrypted = this.backend.decryptString(encrypted);
      const parsed: unknown = JSON.parse(decrypted);
      if (
        parsed &&
        typeof parsed === 'object' &&
        'portalPasswords' in parsed &&
        typeof (parsed as VaultPayload).portalPasswords === 'object'
      ) {
        const p = parsed as Partial<VaultPayload>;
        this.cache = {
          version: 1,
          portalPasswords: { ...(p.portalPasswords ?? {}) },
          portalCookies:
            p.portalCookies && typeof p.portalCookies === 'object' ? { ...p.portalCookies } : {},
          georgeUserId: typeof p.georgeUserId === 'string' ? p.georgeUserId : null
        };
      } else {
        this.cache = { version: 1, portalPasswords: {}, portalCookies: {}, georgeUserId: null };
        this.reauthRequired = true;
      }
    } catch {
      // macOS Keychain hash change on unsigned update or corrupted vault.bin:
      // NEVER throw or wipe the SQLite ledger! Trigger calm re-entry prompt.
      this.cache = { version: 1, portalPasswords: {}, portalCookies: {}, georgeUserId: null };
      this.reauthRequired = true;
    }
  }

  private assertInitialized(): void {
    if (!this.initialized) {
      throw new Error('SecretVault nu a fost inițializat (apelează initAfterAppReady după app.whenReady).');
    }
  }

  private persist(): void {
    this.assertInitialized();
    if (!this.available) {
      throw new Error('Criptarea sigură a sistemului de operare nu este disponibilă.');
    }
    mkdirSync(dirname(this.vaultPath), { recursive: true });
    const serialized = JSON.stringify(this.cache);
    const encrypted = this.backend.encryptString(serialized);
    const tmpPath = `${this.vaultPath}.tmp`;
    writeFileSync(tmpPath, encrypted, { mode: 0o600 });
    renameSync(tmpPath, this.vaultPath);
  }

  isAvailable(): boolean {
    return this.available;
  }

  needsReauth(): boolean {
    return this.reauthRequired;
  }

  setPortalPassword(portalAccountId: string, password: string): void {
    this.assertInitialized();
    this.cache.portalPasswords[portalAccountId] = password;
    this.reauthRequired = false;
    this.persist();
  }

  getPortalPassword(portalAccountId: string): string | null {
    this.assertInitialized();
    return this.cache.portalPasswords[portalAccountId] ?? null;
  }

  hasPortalPassword(portalAccountId: string): boolean {
    if (!this.initialized) return false;
    return Boolean(this.cache.portalPasswords[portalAccountId]);
  }

  deletePortalPassword(portalAccountId: string): void {
    this.assertInitialized();
    let changed = false;
    if (portalAccountId in this.cache.portalPasswords) {
      delete this.cache.portalPasswords[portalAccountId];
      changed = true;
    }
    if (this.cache.portalCookies && portalAccountId in this.cache.portalCookies) {
      delete this.cache.portalCookies[portalAccountId];
      changed = true;
    }
    if (changed) {
      this.persist();
    }
  }

  getPortalCookies(portalAccountId: string): string | null {
    this.assertInitialized();
    return this.cache.portalCookies?.[portalAccountId] ?? null;
  }

  setPortalCookies(portalAccountId: string, serializedJson: string): void {
    this.assertInitialized();
    if (!this.cache.portalCookies) {
      this.cache.portalCookies = {};
    }
    this.cache.portalCookies[portalAccountId] = serializedJson;
    this.persist();
  }

  deletePortalCookies(portalAccountId: string): void {
    this.assertInitialized();
    if (this.cache.portalCookies && portalAccountId in this.cache.portalCookies) {
      delete this.cache.portalCookies[portalAccountId];
      this.persist();
    }
  }

  setGeorgeUserId(userId: string): void {
    this.assertInitialized();
    this.cache.georgeUserId = userId.trim();
    this.reauthRequired = false;
    this.persist();
  }

  getGeorgeUserId(): string | null {
    this.assertInitialized();
    return this.cache.georgeUserId;
  }

  hasGeorgeUserId(): boolean {
    if (!this.initialized) return false;
    return Boolean(this.cache.georgeUserId);
  }

  clearGeorgeUserId(): void {
    this.assertInitialized();
    this.cache.georgeUserId = null;
    this.persist();
  }
}

function createElectronSafeStorageBackend(): SafeStorageBackend {
  // Dynamic require keeps plain-Node tests decoupled from Electron runtime.
  const loadElectron = (): typeof import('electron') => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require('electron') as typeof import('electron');
  };

  return {
    isReady() {
      return loadElectron().app.isReady();
    },
    isEncryptionAvailable() {
      const electron = loadElectron();
      if (!electron.app.isReady()) return false;
      return electron.safeStorage.isEncryptionAvailable();
    },
    encryptString(plainText: string) {
      const electron = loadElectron();
      if (!electron.app.isReady()) {
        throw new Error('safeStorage.encryptString apelat înainte de app.whenReady().');
      }
      return electron.safeStorage.encryptString(plainText);
    },
    decryptString(encrypted: Buffer) {
      const electron = loadElectron();
      if (!electron.app.isReady()) {
        throw new Error('safeStorage.decryptString apelat înainte de app.whenReady().');
      }
      return electron.safeStorage.decryptString(encrypted);
    }
  };
}
