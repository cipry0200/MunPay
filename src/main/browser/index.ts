export {
  OFFICIAL_CHROME_DOWNLOAD_URL,
  classifyBrowserLaunchError,
  discoverBrowser,
  type BrowserDiscoveryOptions,
  type BrowserLaunchErrorClassification
} from './discovery';

export {
  BrowserLaunchError,
  BrowserProfileLockedError,
  BrowserSessionSupervisor,
  DEFAULT_LAUNCH_ARGS,
  buildCleanStockChromeArgs,
  isPidAlive,
  readSingletonLockPid,
  reclaimOrphanIsolatedProfile,
  reconcileProfileLock,
  reserveFreeLoopbackPort,
  type BrowserSessionSupervisorOptions,
  type CleanStockBrowserHandle,
  type CleanStockBrowserOptions,
  type CleanStockBrowserTab,
  type PersistentLauncher,
  type ProfileAppLock,
  type ReconcileLockResult,
  type StockProcessSpawner
} from './session-supervisor';

export {
  ManifestVerificationError,
  SelectorManifestService,
  type SelectorManifestServiceOptions
} from './selector-manifest';
