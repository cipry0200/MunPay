/**
 * Cross-platform Edge/Chrome auto-discovery and launch error classification.
 *
 * Discovery order:
 * - Windows 10/11: msedge -> chrome (standard ProgramFiles / LocalAppData paths)
 * - macOS: chrome -> msedge (/Applications and ~/Applications)
 * - Linux fallback: google-chrome -> chromium -> microsoft-edge
 * - Optional custom path override checked first.
 */

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { BrowserDiscoveryResult } from '../../shared/types';

export const OFFICIAL_CHROME_DOWNLOAD_URL = 'https://www.google.com/chrome/';

export interface BrowserDiscoveryOptions {
  customPath?: string;
  platform?: NodeJS.Platform;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  fileExists?: (path: string) => boolean;
}

interface CandidatePath {
  browser: 'chrome' | 'msedge';
  channel: 'chrome' | 'msedge';
  path: string;
}

function buildCandidates(platform: NodeJS.Platform, homeDir: string, env: NodeJS.ProcessEnv): CandidatePath[] {
  if (platform === 'win32') {
    const programFilesX86 = env['ProgramFiles(x86)'] ?? env.PROGRAMFILESX86 ?? 'C:\\Program Files (x86)';
    const programFiles = env.ProgramFiles ?? env.PROGRAMFILES ?? 'C:\\Program Files';
    const localAppData = env.LOCALAPPDATA ?? join(homeDir, 'AppData', 'Local');

    return [
      {
        browser: 'msedge',
        channel: 'msedge',
        path: join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe')
      },
      {
        browser: 'msedge',
        channel: 'msedge',
        path: join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe')
      },
      {
        browser: 'msedge',
        channel: 'msedge',
        path: join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe')
      },
      {
        browser: 'chrome',
        channel: 'chrome',
        path: join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe')
      },
      {
        browser: 'chrome',
        channel: 'chrome',
        path: join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe')
      },
      {
        browser: 'chrome',
        channel: 'chrome',
        path: join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe')
      }
    ];
  }

  if (platform === 'darwin') {
    return [
      {
        browser: 'chrome',
        channel: 'chrome',
        path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
      },
      {
        browser: 'chrome',
        channel: 'chrome',
        path: join(homeDir, 'Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome')
      },
      {
        browser: 'msedge',
        channel: 'msedge',
        path: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
      },
      {
        browser: 'msedge',
        channel: 'msedge',
        path: join(homeDir, 'Applications', 'Microsoft Edge.app', 'Contents', 'MacOS', 'Microsoft Edge')
      }
    ];
  }

  // Linux fallback (useful for CI/dev machines)
  return [
    { browser: 'chrome', channel: 'chrome', path: '/usr/bin/google-chrome' },
    { browser: 'chrome', channel: 'chrome', path: '/usr/bin/google-chrome-stable' },
    { browser: 'chrome', channel: 'chrome', path: '/usr/bin/chromium' },
    { browser: 'chrome', channel: 'chrome', path: '/usr/bin/chromium-browser' },
    { browser: 'msedge', channel: 'msedge', path: '/usr/bin/microsoft-edge' }
  ];
}

export function discoverBrowser(options: BrowserDiscoveryOptions = {}): BrowserDiscoveryResult {
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? homedir();
  const env = options.env ?? process.env;
  const fileExists = options.fileExists ?? existsSync;
  const checkedPaths: string[] = [];

  const trimmedCustom = options.customPath?.trim();
  if (trimmedCustom) {
    checkedPaths.push(trimmedCustom);
    if (fileExists(trimmedCustom)) {
      return {
        found: true,
        browser: 'custom',
        executablePath: trimmedCustom,
        channel: null,
        checkedPaths
      };
    }
  }

  const candidates = buildCandidates(platform, homeDir, env);
  for (const candidate of candidates) {
    checkedPaths.push(candidate.path);
    if (fileExists(candidate.path)) {
      return {
        found: true,
        browser: candidate.browser,
        executablePath: candidate.path,
        channel: candidate.channel,
        checkedPaths
      };
    }
  }

  return {
    found: false,
    browser: null,
    executablePath: null,
    channel: null,
    checkedPaths
  };
}

export interface BrowserLaunchErrorClassification {
  code:
    | 'POLICY_OR_AV_BLOCKED'
    | 'BROWSER_NOT_FOUND'
    | 'PROFILE_LOCKED'
    | 'LAUNCH_FAILED';
  isPolicyBlocked: boolean;
  suggestManualAttach: boolean;
  messageRo: string;
  technical: string;
}

const POLICY_ERROR_RE =
  /(RemoteDebuggingAllowed|remote[\s_-]?debugging.*(?:disabl|block|denied|policy|not allowed)|EACCES|EPERM|ERR_ACCESS_DENIED|blocked by (?:your )?(?:administrator|policy|antivirus)|permission denied|DevToolsActivePort|pipe.*(?:denied|closed|EACCES))/i;

const MISSING_BINARY_RE = /(ENOENT|executable doesn't exist|cannot find (?:the )?(?:file|browser)|no such file)/i;

const PROFILE_LOCK_RE =
  /(SingletonLock|ProcessSingleton|user data directory is already in use|profile appears to be in use)/i;

/**
 * Classifies Chromium/Playwright launch errors so enterprise policies (RemoteDebuggingAllowed=0)
 * or antivirus blocks (EACCES) route cleanly to the manual PDF attach flow without retry loops.
 */
export function classifyBrowserLaunchError(err: unknown): BrowserLaunchErrorClassification {
  const rawMessage = err instanceof Error ? `${err.name}: ${err.message}` : String(err);

  if (POLICY_ERROR_RE.test(rawMessage)) {
    return {
      code: 'POLICY_OR_AV_BLOCKED',
      isPolicyBlocked: true,
      suggestManualAttach: true,
      messageRo:
        'Un antivirus sau o politică de sistem blochează deschiderea controlată a browserului. Poți continua imediat folosind opțiunea „Am plătit deja — atașează dovada”.',
      technical: rawMessage
    };
  }

  if (MISSING_BINARY_RE.test(rawMessage)) {
    return {
      code: 'BROWSER_NOT_FOUND',
      isPolicyBlocked: false,
      suggestManualAttach: true,
      messageRo:
        'Nu am găsit Google Chrome sau Microsoft Edge pe acest calculator. Instalează Google Chrome sau alege manual calea către browser în Setări.',
      technical: rawMessage
    };
  }

  if (PROFILE_LOCK_RE.test(rawMessage)) {
    return {
      code: 'PROFILE_LOCKED',
      isPolicyBlocked: false,
      suggestManualAttach: false,
      messageRo:
        'Profilul izolat al browserului este deja deschis. Închide fereastra deschisă de aplicație și încearcă din nou.',
      technical: rawMessage
    };
  }

  return {
    code: 'LAUNCH_FAILED',
    isPolicyBlocked: false,
    suggestManualAttach: true,
    messageRo:
      'Browserul nu a putut fi pornit în acest moment. Verifică Setări sau continuă cu „Am plătit deja — atașează dovada”.',
    technical: rawMessage
  };
}
