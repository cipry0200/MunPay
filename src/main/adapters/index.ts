export {
  CHROME_LIKE_USER_AGENT,
  DEFAULT_CLEAN_LOGIN_POLL_INTERVAL_MS,
  DEFAULT_CLEAN_LOGIN_SILENT_WAIT_MS,
  DEFAULT_CLEAN_LOGIN_TIMEOUT_MS,
  DEFAULT_TURNSTILE_TIMEOUT_MS,
  MAX_PORTAL_UPLOAD_BYTES,
  MUNTENIA_ALLOWED_COOKIE_HOSTS,
  MUNTENIA_PORTAL_BASE_URL,
  MunteniaEUtilitatiAdapter,
  PortalAuthError,
  PortalUploadError,
  annotateSharedSiblings,
  buildCookieHeader,
  createNodeFetchHttpClient,
  deriveUploadMonth,
  filterMunteniaCookies,
  isAllowedMunteniaCookieDomain,
  mergeSetCookieHeaders,
  parseConsumptionPageHtml,
  parseDashboardHtml,
  parseDashboardInfoRawJson,
  type MunteniaEUtilitatiAdapterOptions,
  type ParsedConsumptionMeta,
  type ParsedDashboardData,
  type ParsedDashboardInfoResult,
  type PortalCookie,
  type PortalCookieStore,
  type PortalHttpClient,
  type PortalHttpResponse,
  type RawPortalInvoiceRow
} from './portal/muntenia-eutilitati';

export {
  BannedBankActionError,
  BcrGeorgeAdapter,
  GEORGE_BASE_URL,
  GEORGE_DEFAULT_BANNED_ACTIONS,
  GEORGE_DEFAULT_BENEFICIARY_MAX_LEN,
  GEORGE_MAX_PDF_BYTES,
  GEORGE_PRINT_PDF_BASE_OPTIONS,
  GEORGE_PRINT_PDF_RETRY_OPTIONS,
  Phase0SelectorsPendingError,
  assertNotBannedAction,
  assertNotBannedSelector,
  buildPrintFooterTemplate,
  buildPrintPdfParams,
  evaluateSigningScreenState,
  extractDrIdFromDataCy,
  extractTransferAccountIdFromHref,
  isGeorgePostLoginUrl,
  isValidPdfBuffer,
  sanitizeGeorgeUserId,
  verifyOfficialModalDom,
  type BcrGeorgeAdapterOptions,
  type ExtendedBankTransferExecutionOutcome,
  type GeorgeProofCaptureMethod,
  type Phase0DomInspection
} from './bank/bcr-george';

export {
  IMAGE_DOWNSCALE_THRESHOLD_BYTES,
  MANUAL_PROOF_MAX_BYTES,
  ManualAttachAdapter,
  ManualProofValidationError,
  type ImageResizerFn,
  type ManualAttachAdapterOptions
} from './bank/manual-attach';

export {
  WHATSAPP_ACK_TIMEOUT_MS,
  WHATSAPP_DEDUP_BUBBLE_COUNT,
  WhatsAppMessenger,
  detectDuplicateInBubbles,
  headerMatchesPhoneDigits,
  matchesInvalidNumberText,
  type WhatsAppMessengerOptions
} from './messenger/whatsapp';
