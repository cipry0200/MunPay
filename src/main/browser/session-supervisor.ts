/**
 * Isolated Chromium session supervisor using `playwright-core`.
 *
 * SAFETY INVARIANTS:
 * - Always launches via `chromium.launchPersistentContext` (stdio `--remote-debugging-pipe`,
 *   ZERO localhost TCP debugging ports exposed!).
 * - Uses 3 completely isolated profiles under `userData/browser-profiles/`:
 *   `muntenia-portal`, `george-bcr`, `whatsapp-web`.
 * - Tracks its own spawned child PID in `.app-lock.json` and ONLY cleans stale
 *   `SingletonLock` / `SingletonSocket` / `SingletonCookie` when the recorded PID is dead.
 *   Never touches the pastor's personal browser or unrelated processes.
 * - Cleanly terminates only spawned child PID trees on shutdown.
 */

import { execFile, spawn, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import type { BrowserDiscoveryResult } from '../../shared/types';
import type {
  BrowserProfileName,
  IBrowserSessionSupervisor,
  ManagedBrowserSession
} from '../interfaces';
import {
  classifyBrowserLaunchError,
  discoverBrowser,
  type BrowserDiscoveryOptions
} from './discovery';

const PROFILE_DIR_MAP: Readonly<Record<'muntenia-portal' | 'bcr-george' | 'whatsapp-web', string>> = {
  'muntenia-portal': 'muntenia-portal',
  'bcr-george': 'george-bcr',
  'whatsapp-web': 'whatsapp-web'
};

/**
 * Resolves an isolated Chrome profile name per portal account so sessions and
 * cookies from a District (`biserici`) account can never bleed into a Personal
 * (`personal`) account.
 */
export function resolvePortalProfileName(portalAccountId?: string | null): BrowserProfileName {
  const cleaned = (portalAccountId ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  if (!cleaned) return 'muntenia-portal';
  return `muntenia-portal-${cleaned}`;
}

const APP_LOCK_FILENAME = '.app-lock.json';
const SINGLETON_LOCK_FILES = ['SingletonLock', 'SingletonSocket', 'SingletonCookie'] as const;

export const DEFAULT_LAUNCH_ARGS: readonly string[] = [
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-background-timer-throttling'
];

export interface ProfileAppLock {
  pid: number;
  profile: BrowserProfileName;
  browserKind: 'chrome' | 'msedge' | 'custom';
  startedAt: string;
}

export class BrowserLaunchError extends Error {
  readonly code: string;
  readonly isPolicyBlocked: boolean;
  readonly suggestManualAttach: boolean;
  readonly messageRo: string;
  readonly technical: string;

  constructor(info: {
    code: string;
    isPolicyBlocked: boolean;
    suggestManualAttach: boolean;
    messageRo: string;
    technical: string;
  }) {
    super(info.messageRo);
    this.name = 'BrowserLaunchError';
    this.code = info.code;
    this.isPolicyBlocked = info.isPolicyBlocked;
    this.suggestManualAttach = info.suggestManualAttach;
    this.messageRo = info.messageRo;
    this.technical = info.technical;
  }
}

export class BrowserProfileLockedError extends Error {
  readonly profileDir: string;
  readonly activePid: number;

  constructor(profileDir: string, activePid: number) {
    super('Profilul browserului este deja utilizat de o altă sesiune activă a aplicației.');
    this.name = 'BrowserProfileLockedError';
    this.profileDir = profileDir;
    this.activePid = activePid;
  }
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // EPERM means process exists, owned by another user
    return code === 'EPERM';
  }
}

/**
 * Raises a spawned browser process window to the OS foreground without requiring
 * macOS Automation or Accessibility permissions.
 * - macOS: AppKit `NSRunningApplication.activateWithOptions(3)` via JXA.
 * - Windows: PowerShell `ShowWindow(SW_RESTORE)` + `SetForegroundWindow`.
 * Never throws; returns `false` if unavailable or the process has no window.
 */
export async function activateBrowserWindowByPid(
  pid: number | null,
  platform: NodeJS.Platform = process.platform
): Promise<boolean> {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) {
    return false;
  }

  if (platform === 'darwin') {
    const jxaScript =
      `ObjC.import('AppKit');` +
      `var app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${pid});` +
      `if (app && !app.isNil()) { app.activateWithOptions(3) ? 'ok' : 'denied'; } else { 'missing'; }`;
    return new Promise<boolean>((resolve) => {
      try {
        execFile(
          '/usr/bin/osascript',
          ['-l', 'JavaScript', '-e', jxaScript],
          { timeout: 2500, windowsHide: true },
          (err, stdout) => {
            resolve(!err && stdout.trim() === 'ok');
          }
        );
      } catch {
        resolve(false);
      }
    });
  }

  if (platform === 'win32') {
    const psScript = [
      `$ErrorActionPreference = 'Stop'`,
      `$p = Get-Process -Id ${pid}`,
      `$h = $p.MainWindowHandle`,
      `if ($h -eq [IntPtr]::Zero) { 'missing'; exit 0 }`,
      `Add-Type -Namespace MunPayWin32 -Name Native -MemberDefinition '[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow); [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);'`,
      `[MunPayWin32.Native]::ShowWindow($h, 9) | Out-Null`,
      `[MunPayWin32.Native]::SetForegroundWindow($h) | Out-Null`,
      `'ok'`
    ].join('; ');
    return new Promise<boolean>((resolve) => {
      try {
        execFile(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psScript],
          { timeout: 2500, windowsHide: true },
          (err, stdout) => {
            resolve(!err && stdout.trim() === 'ok');
          }
        );
      } catch {
        resolve(false);
      }
    });
  }

  return false;
}

function defaultKillProcessTree(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0 || !isPidAlive(pid)) return;

  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true
      });
    } catch {
      // Ignore cleanup failures for already-exiting processes
    }
    return;
  }

  // POSIX: try process group kill first, then direct PID
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      return;
    }
  }
}

function safeUnlink(filePath: string): void {
  try {
    rmSync(filePath, { force: true });
  } catch {
    // Ignore ENOENT / unlink errors on dead locks
  }
}

function pathOrSymlinkExists(filePath: string): boolean {
  try {
    lstatSync(filePath);
    return true;
  } catch {
    return false;
  }
}

export function readSingletonLockPid(profileDir: string): number | null {
  try {
    const lockPath = join(profileDir, 'SingletonLock');
    // Note: Chromium's SingletonLock is a dangling symlink (`<hostname>-<pid>`),
    // so NEVER guard with `existsSync()` (which returns false for dangling symlinks!).
    const target = readlinkSync(lockPath);
    const match = /-(\d+)$/.exec(target);
    if (!match?.[1]) return null;
    const parsed = Number.parseInt(match[1], 10);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Reclaims an isolated app profile directory (`userData/browser-profiles/<profile>`)
 * when a previous run or Phase 0 probe left an orphan Chrome holding that exact profile.
 * NEVER touches personal Chrome profiles outside `userData/browser-profiles/`.
 */
export async function reclaimOrphanIsolatedProfile(
  profileDir: string,
  pidAliveCheck: (pid: number) => boolean = isPidAlive,
  killTree: (pid: number) => Promise<void> | void = defaultKillProcessTree,
  waitMs = 2000
): Promise<{ terminatedPids: number[]; cleanedLocks: boolean }> {
  const candidatePids = new Set<number>();

  const appLockPath = join(profileDir, APP_LOCK_FILENAME);
  if (existsSync(appLockPath)) {
    try {
      const parsed = JSON.parse(readFileSync(appLockPath, 'utf8')) as Partial<ProfileAppLock>;
      if (typeof parsed?.pid === 'number' && parsed.pid > 0) {
        candidatePids.add(parsed.pid);
      }
    } catch {
      // Ignore corrupt lock JSON; cleaned below
    }
  }

  const singletonPid = readSingletonLockPid(profileDir);
  if (singletonPid !== null) {
    candidatePids.add(singletonPid);
  }

  const terminatedPids: number[] = [];
  for (const pid of candidatePids) {
    if (pid === process.pid) continue;
    if (pidAliveCheck(pid)) {
      await killTree(pid);
      terminatedPids.push(pid);
      const deadline = Date.now() + waitMs;
      while (Date.now() < deadline && pidAliveCheck(pid)) {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  }

  const hadAnyLock =
    pathOrSymlinkExists(appLockPath) ||
    SINGLETON_LOCK_FILES.some((name) => pathOrSymlinkExists(join(profileDir, name)));

  if (hadAnyLock) {
    for (const name of SINGLETON_LOCK_FILES) {
      safeUnlink(join(profileDir, name));
    }
    safeUnlink(appLockPath);
  }

  return { terminatedPids, cleanedLocks: hadAnyLock };
}

export interface ReconcileLockResult {
  cleanedStaleLocks: boolean;
  stalePid: number | null;
}

/**
 * Inspects `.app-lock.json` inside a dedicated app profile directory.
 * - If `.app-lock.json` records a LIVE PID -> throws `BrowserProfileLockedError` (never deletes locks!).
 * - If `.app-lock.json` records a DEAD PID -> removes stale `SingletonLock`, `SingletonSocket`,
 *   `SingletonCookie`, and `.app-lock.json`.
 * - If `.app-lock.json` does not exist -> leaves `Singleton*` untouched.
 */
export function reconcileProfileLock(
  profileDir: string,
  pidAliveCheck: (pid: number) => boolean = isPidAlive
): ReconcileLockResult {
  const lockPath = join(profileDir, APP_LOCK_FILENAME);
  if (!existsSync(lockPath)) {
    return { cleanedStaleLocks: false, stalePid: null };
  }

  let parsed: Partial<ProfileAppLock> | null = null;
  try {
    parsed = JSON.parse(readFileSync(lockPath, 'utf8')) as Partial<ProfileAppLock>;
  } catch {
    // Corrupt lock file with no valid PID — remove only the app lock file itself
    safeUnlink(lockPath);
    return { cleanedStaleLocks: false, stalePid: null };
  }

  const pid = typeof parsed?.pid === 'number' ? parsed.pid : -1;
  if (pid > 0 && pidAliveCheck(pid)) {
    throw new BrowserProfileLockedError(profileDir, pid);
  }

  for (const name of SINGLETON_LOCK_FILES) {
    safeUnlink(join(profileDir, name));
  }
  safeUnlink(lockPath);

  return { cleanedStaleLocks: true, stalePid: pid > 0 ? pid : null };
}

function writeProfileLock(profileDir: string, lock: ProfileAppLock): void {
  const lockPath = join(profileDir, APP_LOCK_FILENAME);
  writeFileSync(lockPath, JSON.stringify(lock, null, 2), { encoding: 'utf8', mode: 0o600 });
}

function removeProfileLock(profileDir: string): void {
  safeUnlink(join(profileDir, APP_LOCK_FILENAME));
}

export type PersistentLaunchOptions = Parameters<typeof chromium.launchPersistentContext>[1];

export type PersistentLauncher = (
  userDataDir: string,
  options?: PersistentLaunchOptions
) => Promise<BrowserContext>;

export interface CleanStockBrowserTab {
  id: string;
  type: string;
  url: string;
  title: string;
}

export interface CleanStockBrowserHandle {
  profile: BrowserProfileName;
  profileDir: string;
  port: number;
  pid: number | null;
  connectCdp(): Promise<{ browser: Browser; context: BrowserContext; page: Page }>;
  listTabs(): Promise<CleanStockBrowserTab[]>;
  bringToFront?(): Promise<void>;
  isAlive(): boolean;
  terminate(): Promise<void>;
}

export interface CleanStockBrowserOptions {
  initialUrl?: string;
  customBrowserPath?: string;
  readyTimeoutMs?: number;
  headless?: boolean;
}

/**
 * Builds default launch arguments for a standard, user-driven browser window.
 */
export function buildCleanStockChromeArgs(
  port: number,
  profileDir: string,
  initialUrl = 'about:blank',
  headless = false
): string[] {
  const args = [
    `--remote-debugging-port=${port}`,
    '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check'
  ];

  if (headless) {
    args.push('--headless=new');
  }

  args.push(initialUrl || 'about:blank');
  return args;
}

export async function reserveFreeLoopbackPort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('Nu am putut rezerva un port liber pe 127.0.0.1.')));
        return;
      }
      const { port } = addr;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

export type StockProcessSpawner = (executablePath: string, args: string[]) => { pid?: number };

export interface BrowserSessionSupervisorOptions {
  userDataDir: string;
  discoverOptions?: Omit<BrowserDiscoveryOptions, 'customPath'>;
  launcher?: PersistentLauncher;
  spawnStockProcess?: StockProcessSpawner;
  reservePort?: () => Promise<number>;
  cdpConnector?: (endpointUrl: string) => Promise<Browser>;
  fetchImpl?: typeof fetch;
  isProcessAlive?: (pid: number) => boolean;
  killProcessTree?: (pid: number) => Promise<void> | void;
  activateProcessWindow?: (pid: number) => Promise<boolean> | boolean;
  beforeActivateProcessWindow?: () => Promise<void> | void;
  terminateGraceMs?: number;
  onLog?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

interface ActiveSessionEntry {
  profile: BrowserProfileName;
  profileDir: string;
  context: BrowserContext;
  childPid: number | null;
  browserKind: 'chrome' | 'msedge' | 'custom';
  closing: boolean;
}

export class BrowserSessionSupervisor implements IBrowserSessionSupervisor {
  private readonly profilesRootDir: string;
  private readonly discoverOptions: Omit<BrowserDiscoveryOptions, 'customPath'>;
  private readonly launcher: PersistentLauncher;
  private readonly spawnStockProcess: StockProcessSpawner;
  private readonly reservePort: () => Promise<number>;
  private readonly cdpConnector: (endpointUrl: string) => Promise<Browser>;
  private readonly fetchImpl: typeof fetch;
  private readonly pidAliveCheck: (pid: number) => boolean;
  private readonly killTree: (pid: number) => Promise<void> | void;
  private readonly activateProcessWindow: (pid: number) => Promise<boolean> | boolean;
  private readonly beforeActivateProcessWindow?: () => Promise<void> | void;
  private readonly terminateGraceMs: number;
  private readonly onLog?: (level: 'info' | 'warn' | 'error', message: string) => void;
  private readonly activeSessions = new Map<BrowserProfileName, ActiveSessionEntry>();
  private readonly activeStockHandles = new Map<BrowserProfileName, CleanStockBrowserHandle>();

  constructor(options: BrowserSessionSupervisorOptions) {
    this.profilesRootDir = join(options.userDataDir, 'browser-profiles');
    this.discoverOptions = options.discoverOptions ?? {};
    this.launcher =
      options.launcher ??
      ((userDataDir, launchOptions) => chromium.launchPersistentContext(userDataDir, launchOptions));
    this.spawnStockProcess =
      options.spawnStockProcess ??
      ((executablePath, args) => {
        const child = spawn(executablePath, args, {
          stdio: 'ignore',
          detached: process.platform !== 'win32',
          windowsHide: false
        });
        child.unref();
        return child;
      });
    this.reservePort = options.reservePort ?? reserveFreeLoopbackPort;
    this.cdpConnector = options.cdpConnector ?? ((endpointUrl) => chromium.connectOverCDP(endpointUrl));
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.pidAliveCheck = options.isProcessAlive ?? isPidAlive;
    this.killTree = options.killProcessTree ?? defaultKillProcessTree;
    this.activateProcessWindow = options.activateProcessWindow ?? activateBrowserWindowByPid;
    this.beforeActivateProcessWindow = options.beforeActivateProcessWindow;
    this.terminateGraceMs = options.terminateGraceMs ?? 5_000;
    this.onLog = options.onLog;
  }

  getProfileDir(profile: BrowserProfileName): string {
    if (profile === 'muntenia-portal' || profile === 'bcr-george' || profile === 'whatsapp-web') {
      return join(this.profilesRootDir, PROFILE_DIR_MAP[profile]);
    }
    const suffix = profile
      .slice('muntenia-portal-'.length)
      .replace(/[^a-zA-Z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 48);
    if (!suffix) {
      return join(this.profilesRootDir, 'muntenia-portal');
    }
    return join(this.profilesRootDir, `muntenia-portal-${suffix}`);
  }

  discoverBrowser(customPath?: string): BrowserDiscoveryResult {
    return discoverBrowser({ ...this.discoverOptions, customPath });
  }

  isProfileActive(profile: BrowserProfileName): boolean {
    const entry = this.activeSessions.get(profile);
    if (entry && !entry.closing) return true;
    const stock = this.activeStockHandles.get(profile);
    return Boolean(stock && stock.isAlive());
  }

  /**
   * Launches a standard Chrome/Edge window under user control with default capabilities.
   * Used for `muntenia-portal` to support user-driven authentication.
   */
  async launchCleanStockBrowser(
    profile: BrowserProfileName,
    options: CleanStockBrowserOptions = {}
  ): Promise<CleanStockBrowserHandle> {
    const existing = this.activeStockHandles.get(profile);
    if (existing) {
      await existing.terminate().catch(() => undefined);
    }

    const discovery = this.discoverBrowser(options.customBrowserPath);
    if (!discovery.found || !discovery.browser || !discovery.executablePath) {
      throw new BrowserLaunchError(
        classifyBrowserLaunchError(new Error('ENOENT: Google Chrome or Microsoft Edge not found'))
      );
    }

    const profileDir = this.getProfileDir(profile);
    mkdirSync(profileDir, { recursive: true, mode: 0o700 });

    const reclaimResult = await reclaimOrphanIsolatedProfile(
      profileDir,
      this.pidAliveCheck,
      this.killTree
    );
    if (reclaimResult.terminatedPids.length > 0 || reclaimResult.cleanedLocks) {
      this.onLog?.(
        'info',
        `Eliberat profil izolat ${profile} (procese oprite: ${reclaimResult.terminatedPids.join(', ') || 'niciunul'}).`
      );
    }

    const port = await this.reservePort();
    const args = buildCleanStockChromeArgs(port, profileDir, options.initialUrl, options.headless);

    if (!options.headless && this.beforeActivateProcessWindow) {
      try {
        await this.beforeActivateProcessWindow();
      } catch {
        // Best-effort release of secureTextInput / focus before launching Chrome
      }
    }

    let childPid: number | null = null;
    try {
      const child = this.spawnStockProcess(discovery.executablePath, args);
      childPid = typeof child.pid === 'number' && child.pid > 0 ? child.pid : null;
    } catch (err) {
      const classified = classifyBrowserLaunchError(err);
      this.onLog?.('error', `Lansarea Chrome curat pentru ${profile} a eșuat: ${classified.code}`);
      throw new BrowserLaunchError(classified);
    }

    if (childPid !== null) {
      writeProfileLock(profileDir, {
        pid: childPid,
        profile,
        browserKind: discovery.browser,
        startedAt: new Date().toISOString()
      });
    }

    const endpointUrl = `http://127.0.0.1:${port}`;
    const readyTimeoutMs = options.readyTimeoutMs ?? 15_000;
    const deadline = Date.now() + readyTimeoutMs;
    let ready = false;

    while (Date.now() < deadline) {
      try {
        const resp = await this.fetchImpl(`${endpointUrl}/json/version`, {
          signal: AbortSignal.timeout(1500)
        });
        if (resp.ok) {
          ready = true;
          break;
        }
      } catch {
        // Still starting
      }
      if (childPid !== null && !this.pidAliveCheck(childPid)) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }

    if (!ready) {
      if (childPid !== null && this.pidAliveCheck(childPid)) {
        await this.killTree(childPid);
      }
      removeProfileLock(profileDir);
      throw new BrowserLaunchError(
        classifyBrowserLaunchError(
          new Error(`Remote debugging endpoint ${endpointUrl} did not become ready within ${readyTimeoutMs}ms`)
        )
      );
    }

    let terminated = false;
    const handle: CleanStockBrowserHandle = {
      profile,
      profileDir,
      port,
      pid: childPid,
      connectCdp: async () => {
        const browser = await this.cdpConnector(endpointUrl);
        const context = browser.contexts()[0] ?? (await browser.newContext());
        const pages = context.pages();
        const page =
          pages.find((p) => !p.isClosed() && /^https?:/i.test(p.url())) ??
          pages.find((p) => !p.isClosed() && p.url() === 'about:blank') ??
          pages.find((p) => !p.isClosed() && !/^chrome:/i.test(p.url())) ??
          pages.find((p) => !p.isClosed()) ??
          (await context.newPage());
        return { browser, context, page };
      },
      listTabs: async () => {
        const resp = await this.fetchImpl(`${endpointUrl}/json/list`, {
          signal: AbortSignal.timeout(2500)
        });
        if (!resp.ok) return [];
        const raw = (await resp.json()) as Array<{
          id?: string;
          type?: string;
          url?: string;
          title?: string;
        }>;
        return Array.isArray(raw)
          ? raw.map((item) => ({
              id: String(item.id ?? ''),
              type: String(item.type ?? ''),
              url: String(item.url ?? ''),
              title: String(item.title ?? '')
            }))
          : [];
      },
      bringToFront: async () => {
        if (terminated || childPid === null || !this.pidAliveCheck(childPid)) {
          return;
        }
        try {
          await this.beforeActivateProcessWindow?.();
        } catch {
          // Best-effort release of secureTextInput / focus before raising Chrome
        }
        try {
          await this.activateProcessWindow(childPid);
        } catch {
          // Best-effort OS foreground activation; never break interactive login
        }
      },
      isAlive: () => !terminated && childPid !== null && this.pidAliveCheck(childPid),
      terminate: async () => {
        if (terminated) return;
        terminated = true;
        if (this.activeStockHandles.get(profile) === handle) {
          this.activeStockHandles.delete(profile);
        }

        // Ask Chrome to exit gracefully via CDP `Browser.close` before falling back to OS killTree
        if (childPid !== null && this.pidAliveCheck(childPid)) {
          try {
            const browser = await this.cdpConnector(endpointUrl);
            const context = browser.contexts()[0];
            if (context) {
              const page = context.pages()[0];
              if (page && typeof context.newCDPSession === 'function') {
                const cdp = await context.newCDPSession(page);
                await cdp.send('Browser.close').catch(() => undefined);
                await cdp.detach().catch(() => undefined);
              }
            }
            await browser.close().catch(() => undefined);
          } catch {
            // Fall through to graceful exit wait / killTree fallback
          }

          const graceDeadline = Date.now() + this.terminateGraceMs;
          while (Date.now() < graceDeadline && this.pidAliveCheck(childPid)) {
            await new Promise((r) => setTimeout(r, 100));
          }
        }

        if (childPid !== null && this.pidAliveCheck(childPid)) {
          await this.killTree(childPid);
        }
        removeProfileLock(profileDir);
      }
    };

    this.activeStockHandles.set(profile, handle);
    return handle;
  }

  async launchProfile(
    profile: BrowserProfileName,
    options?: { customBrowserPath?: string }
  ): Promise<ManagedBrowserSession> {
    const existing = this.activeSessions.get(profile);
    if (existing && !existing.closing) {
      const page = await this.getOrCreatePage(existing.context);
      return this.toManagedSession(existing, page);
    }

    const discovery = this.discoverBrowser(options?.customBrowserPath);
    if (!discovery.found || !discovery.browser || !discovery.executablePath) {
      throw new BrowserLaunchError(
        classifyBrowserLaunchError(new Error('ENOENT: Google Chrome or Microsoft Edge not found'))
      );
    }

    const profileDir = this.getProfileDir(profile);
    mkdirSync(profileDir, { recursive: true, mode: 0o700 });

    const reclaimResult = await reclaimOrphanIsolatedProfile(
      profileDir,
      this.pidAliveCheck,
      this.killTree
    );
    if (reclaimResult.terminatedPids.length > 0 || reclaimResult.cleanedLocks) {
      this.onLog?.(
        'info',
        `Eliberat profil izolat ${profile} (procese oprite: ${reclaimResult.terminatedPids.join(', ') || 'niciunul'}).`
      );
    }

    const launchArgs = [...DEFAULT_LAUNCH_ARGS];
    // Explicitly guarantee zero localhost TCP remote debugging flags and remove
    // Playwright's default --enable-automation flag/infobar in the visible browser.
    const launchOptions: PersistentLaunchOptions = {
      headless: false,
      acceptDownloads: true,
      ignoreDefaultArgs: ['--enable-automation'],
      executablePath: discovery.executablePath,
      args: launchArgs
    };

    let context: BrowserContext;
    try {
      context = await this.launcher(profileDir, launchOptions);
    } catch (err) {
      const classified = classifyBrowserLaunchError(err);
      this.onLog?.('error', `Lansarea browserului pentru ${profile} a eșuat: ${classified.code}`);
      throw new BrowserLaunchError(classified);
    }

    const childPid = this.extractChildPid(context, profileDir);
    if (childPid !== null) {
      writeProfileLock(profileDir, {
        pid: childPid,
        profile,
        browserKind: discovery.browser,
        startedAt: new Date().toISOString()
      });
    }

    const entry: ActiveSessionEntry = {
      profile,
      profileDir,
      context,
      childPid,
      browserKind: discovery.browser,
      closing: false
    };
    this.activeSessions.set(profile, entry);

    context.once('close', () => {
      if (this.activeSessions.get(profile) === entry) {
        this.activeSessions.delete(profile);
      }
      removeProfileLock(profileDir);
    });

    const page = await this.getOrCreatePage(context);
    return this.toManagedSession(entry, page);
  }

  async closeProfile(profile: BrowserProfileName): Promise<void> {
    const stock = this.activeStockHandles.get(profile);
    if (stock) {
      await stock.terminate().catch(() => undefined);
    }

    const entry = this.activeSessions.get(profile);
    if (!entry) return;
    if (entry.closing) return;
    entry.closing = true;
    this.activeSessions.delete(profile);

    try {
      await entry.context.close();
    } catch {
      // Fall through to tracked PID tree cleanup
    }

    if (entry.childPid !== null && this.pidAliveCheck(entry.childPid)) {
      await this.killTree(entry.childPid);
    }

    removeProfileLock(entry.profileDir);
  }

  async closeAll(): Promise<void> {
    const profiles = new Set<BrowserProfileName>([
      ...this.activeSessions.keys(),
      ...this.activeStockHandles.keys()
    ]);
    await Promise.allSettled(Array.from(profiles).map((p) => this.closeProfile(p)));
  }

  private extractChildPid(context: BrowserContext, profileDir: string): number | null {
    // 1. Check Playwright runtime browser process handle when exposed by Node launcher
    try {
      const maybeBrowser = context.browser() as unknown as { process?: () => { pid?: number } | null } | null;
      const pid = maybeBrowser?.process?.()?.pid;
      if (typeof pid === 'number' && pid > 0) {
        return pid;
      }
    } catch {
      // Ignore missing process handle
    }

    // 2. Fallback: read Chromium's `SingletonLock` symlink target (`<hostname>-<pid>`)
    try {
      const lockPath = join(profileDir, 'SingletonLock');
      if (existsSync(lockPath)) {
        const target = readlinkSync(lockPath);
        const match = /-(\d+)$/.exec(target);
        if (match?.[1]) {
          const parsed = Number.parseInt(match[1], 10);
          if (Number.isInteger(parsed) && parsed > 0) return parsed;
        }
      }
    } catch {
      // Ignore non-symlink locks (e.g., Windows lockfile)
    }

    return null;
  }

  private async getOrCreatePage(context: BrowserContext): Promise<Page> {
    const pages = context.pages();
    const first = pages[0];
    if (first && !first.isClosed()) {
      return first;
    }
    return context.newPage();
  }

  private toManagedSession(entry: ActiveSessionEntry, page: Page): ManagedBrowserSession {
    return {
      profile: entry.profile,
      context: entry.context,
      page,
      browserKind: entry.browserKind,
      close: () => this.closeProfile(entry.profile)
    };
  }
}
