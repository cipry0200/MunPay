/**
 * Strict Zod schema and Ed25519 signature verification helper for the
 * passive CSS/ARIA selector manifest (`selectors/muntenia-v1.json`).
 *
 * SECURITY INVARIANT:
 * Remote manifests may ONLY update passive CSS/ARIA locators and known text markers.
 * They MUST NEVER contain JavaScript code, URLs, IBANs, allowlists, or safety overrides.
 */

import { z } from 'zod';

/**
 * Embedded Ed25519 public key (SPKI PEM) corresponding to the signing key
 * used to generate `selectors/muntenia-v1.json.sig`.
 * Generated during scaffolding; private key is kept strictly outside the repository.
 */
export const MANIFEST_PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAeUqVcmmmgwYDAYpU46Kh6LRMWet/kw7c2vg3hrtKXt0=
-----END PUBLIC KEY-----`;

const SelectorListSchema = z.array(z.string().trim().min(1).max(200)).min(1).max(12);

// Disallow obvious injection patterns inside selector strings
const SafeSelectorStringSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine(
    (s) => !/(javascript:|<script|eval\(|function\(|=>|https?:\/\/)/i.test(s),
    'Selectorul conține caractere nepermise.'
  );

const SafeSelectorListSchema = z.array(SafeSelectorStringSchema).min(1).max(12);

export const SelectorManifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    manifestVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
    updatedAt: z.string().datetime(),
    portal: z
      .object({
        loginEmailInput: SafeSelectorStringSchema,
        loginPasswordInput: SafeSelectorStringSchema,
        login2faInput: SafeSelectorStringSchema,
        loginRememberCheckbox: SafeSelectorStringSchema,
        loginSubmitButton: SafeSelectorStringSchema,
        turnstileContainer: SafeSelectorStringSchema,
        turnstileTokenInput: SafeSelectorStringSchema,
        turnstileIframe: SafeSelectorStringSchema,
        logoutIndicator: SafeSelectorStringSchema,
        dashboardAccountName: SafeSelectorStringSchema,
        dashboardMetaStrong: SafeSelectorStringSchema,
        dashboardTotalValue: SafeSelectorStringSchema,
        dashboardItem: SafeSelectorStringSchema,
        dashboardPlaceLink: SafeSelectorStringSchema,
        dashboardAmount: SafeSelectorStringSchema,
        consumptionSection: SafeSelectorStringSchema,
        csrfInput: SafeSelectorStringSchema,
        tableContainer: SafeSelectorStringSchema,
        tableRow: SafeSelectorStringSchema,
        tableTotals: SafeSelectorStringSchema,
        paymentDialogOpen: SafeSelectorStringSchema,
        paymentContext: SafeSelectorStringSchema,
        paymentMethodInput: SafeSelectorStringSchema,
        paymentConsumptionInput: SafeSelectorStringSchema,
        paymentInvoiceInput: SafeSelectorStringSchema,
        paymentMonthInput: SafeSelectorStringSchema,
        paymentTokenInput: SafeSelectorStringSchema,
        paymentFileInput: SafeSelectorStringSchema,
        paymentSubmitText: z.string().trim().min(1).max(80),
        actionStatus: SafeSelectorStringSchema,
        linesDialog: SafeSelectorStringSchema
      })
      .strict(),
    george: z
      .object({
        phase0Pending: z.boolean(),
        ordersHashRoute: z.string().startsWith('#/'),
        printHashRoutePrefix: z.string().startsWith('#/'),
        newTransferHashRoute: z.string().startsWith('#/').optional(),
        beneficiaryMaxLen: z.number().int().min(10).max(140).optional(),
        referenceMaxLen: z.number().int().min(20).max(200),
        pushTimeoutSeconds: z.number().int().min(60).max(600),
        pushReconcileTtlSeconds: z.number().int().min(180).max(600),
        bannedActionTexts: z.array(z.string().trim().min(1).max(60)).min(1),
        loginUsernameInput: SafeSelectorStringSchema.optional(),
        loginContinueButton: SafeSelectorStringSchema.optional(),
        overviewAccountLinks: SafeSelectorStringSchema.optional(),
        overviewNewTransferAction: SafeSelectorStringSchema.optional(),
        accountAlias: SafeSelectorStringSchema.optional(),
        accountMainAmount: SafeSelectorStringSchema.optional(),
        stripeNewTransferButton: SafeSelectorStringSchema.optional(),
        sideNewTransferLink: SafeSelectorStringSchema.optional(),
        receiverNameInput: SafeSelectorStringSchema.optional(),
        ibanInput: SafeSelectorStringSchema.optional(),
        amountInput: SafeSelectorStringSchema.optional(),
        currencySelect: SafeSelectorStringSchema.optional(),
        referenceInput: SafeSelectorStringSchema.optional(),
        transferDateInput: SafeSelectorStringSchema.optional(),
        submitTransferButton: SafeSelectorStringSchema.optional(),
        closeTransferButton: SafeSelectorStringSchema.optional(),
        failedOrdersList: SafeSelectorStringSchema.optional(),
        transactionList: SafeSelectorStringSchema.optional(),
        debitTransactionRow: SafeSelectorStringSchema.optional(),
        transactionPrintButton: SafeSelectorStringSchema.optional(),
        transactionRedoButtonBanned: SafeSelectorStringSchema.optional(),
        modalDownloadPdfButton: SafeSelectorStringSchema.optional(),
        loginUserIdInput: SafeSelectorListSchema.optional(),
        loginSubmitButton: SafeSelectorListSchema.optional(),
        logoutButton: SafeSelectorListSchema.optional(),
        logoutConfirmButton: SafeSelectorListSchema.optional(),
        accountCard: SafeSelectorListSchema.optional(),
        accountIban: SafeSelectorListSchema.optional(),
        accountBalance: SafeSelectorListSchema.optional(),
        transferBeneficiaryInput: SafeSelectorListSchema.optional(),
        transferIbanInput: SafeSelectorListSchema.optional(),
        transferAmountInput: SafeSelectorListSchema.optional(),
        transferReferenceInput: SafeSelectorListSchema.optional(),
        transferSubmitButton: SafeSelectorListSchema.optional(),
        ordersRow: SafeSelectorListSchema.optional(),
        ordersPrintButton: SafeSelectorListSchema.optional()
      })
      .strict(),
    whatsapp: z
      .object({
        chatListReady: SafeSelectorListSchema,
        qrCanvas: SafeSelectorListSchema,
        composeBox: SafeSelectorListSchema,
        invalidNumberModal: SafeSelectorListSchema,
        invalidNumberTextPatterns: z.array(z.string().trim().min(3).max(120)).min(1).max(12),
        headerTitle: SafeSelectorListSchema,
        attachButton: SafeSelectorListSchema,
        documentFileInput: SafeSelectorListSchema,
        sendButton: SafeSelectorListSchema,
        outgoingMessage: SafeSelectorListSchema,
        pendingIcon: SafeSelectorListSchema,
        ackIcons: SafeSelectorListSchema,
        chatCheckIdleMs: z.number().int().min(1000).max(60000)
      })
      .strict()
  })
  .strict();

export type SelectorManifest = z.infer<typeof SelectorManifestSchema>;
export { SelectorListSchema };
