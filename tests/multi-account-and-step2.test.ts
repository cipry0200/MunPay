/**
 * Milestone 1 tests: Active Account Switcher (`biserici` vs `personal`),
 * per-account Chrome profile isolation, Backup V2 portalAccounts metadata,
 * SQLite v10 migration (`TRACK_ADVANCE -> BANK_TRANSFER`), multi-account batch
 * hard-block, per-account source IBAN isolation, and simplified Onboarding Step 2.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BrowserSessionSupervisor,
  resolvePortalProfileName
} from '../src/main/browser/session-supervisor';
import { SelectorManifestService } from '../src/main/browser/selector-manifest';
import { PaymentOrchestrator, PortalHistoryImporter } from '../src/main/core';
import { applyLedgerMigrations, LATEST_SCHEMA_VERSION } from '../src/main/storage/ledger-schema';
import { LedgerStore } from '../src/main/storage';
import type {
  BackupPayloadV2,
  IBcrGeorgeAdapter,
  IManualAttachAdapter,
  IPortalAdapter,
  ISecretVault,
  IWhatsAppMessenger
} from '../src/main/interfaces';
import { Sidebar } from '../src/renderer/src/components/Sidebar';
import { FacturiScreen } from '../src/renderer/src/screens/FacturiScreen';
import { OnboardingSheet } from '../src/renderer/src/screens/OnboardingSheet';
import { SetariScreen } from '../src/renderer/src/screens/SetariScreen';
import { registerIpcHandlers } from '../src/main/ipc/handlers';
import { IPC_CHANNELS } from '../src/shared/ipc-contracts';
import { MUNTENIA_CONFERENCE_IBAN } from '../src/shared/iban';
import type {
  AdvanceSource,
  AppSettings,
  ChurchLocation,
  DashboardSnapshot,
  InvoiceRecord,
  PortalAccount
} from '../src/shared/types';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `munpay-m1-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const SYNTH_CHURCH_ACCOUNT: PortalAccount = {
  id: 'acc_district',
  label: 'District Nord',
  email: 'district@exemplu.ro',
  kind: 'biserici',
  hasStoredPassword: true,
  lastSyncAt: '2026-12-28T10:00:00.000Z',
  lastAnafSyncAt: '2026-12-28T09:00:00.000Z',
  createdAt: '2026-12-01T10:00:00.000Z',
  updatedAt: '2026-12-28T10:00:00.000Z'
};

const SYNTH_PERSONAL_ACCOUNT: PortalAccount = {
  id: 'acc_personal',
  label: 'Casa Parohială',
  email: 'personal@exemplu.ro',
  kind: 'personal',
  hasStoredPassword: true,
  lastSyncAt: '2026-12-28T10:00:00.000Z',
  lastAnafSyncAt: '2026-12-28T09:00:00.000Z',
  createdAt: '2026-12-01T10:00:00.000Z',
  updatedAt: '2026-12-28T10:00:00.000Z'
};

function makeSynthInvoice(
  portalAccountId: string,
  consumptionId: string,
  invoiceId: string,
  overrides?: Partial<InvoiceRecord>
): InvoiceRecord {
  return {
    id: `${portalAccountId}:${consumptionId}:${invoiceId}`,
    portalAccountId,
    consumptionId,
    invoiceId,
    locationName: portalAccountId === 'acc_personal' ? 'Casa Parohială' : 'Biserica Nord',
    providerName: 'ENGIE EXEMPLU SA',
    cif: 'RO123456',
    invoiceNumber: `INV-${invoiceId}`,
    referintaConferinta: `ENGIE/${consumptionId}/INV-${invoiceId}`,
    issueDate: '2026-12-05',
    dueDate: '2027-01-05',
    sumaBani: '10000',
    paidAmountBani: '0',
    remainingBani: '10000',
    currencyId: 'RON',
    paidFlag: false,
    paymentStatus: 0,
    isPaid: false,
    documentsBlobId: null,
    hasAttachment: false,
    opNumber: null,
    opDate: null,
    classification: 'PAYABLE',
    blockingReason: null,
    sharedSiblingLocations: [],
    offsettingPairInvoiceIds: [],
    destinationIban: MUNTENIA_CONFERENCE_IBAN,
    payEnabled: true,
    activeTransferId: null,
    activeTransferStatus: null,
    updatedAt: '2026-12-28T10:00:00.000Z',
    ...overrides
  };
}

describe('Per-account Chrome profile isolation', () => {
  it('resolves distinct sanitized Chrome profile directories per portalAccountId', () => {
    const userDataDir = makeTempDir('profiles');
    const sup = new BrowserSessionSupervisor({ userDataDir });

    expect(resolvePortalProfileName(null)).toBe('muntenia-portal');
    expect(resolvePortalProfileName('')).toBe('muntenia-portal');
    expect(resolvePortalProfileName('acc-district')).toBe('muntenia-portal-acc-district');
    expect(resolvePortalProfileName('acc-personal')).toBe('muntenia-portal-acc-personal');
    expect(resolvePortalProfileName('../evil/path')).toBe('muntenia-portal-evil_path');

    const dirDistrict = sup.getProfileDir(resolvePortalProfileName('acc-district'));
    const dirPersonal = sup.getProfileDir(resolvePortalProfileName('acc-personal'));
    expect(dirDistrict).not.toBe(dirPersonal);
    expect(dirDistrict).toContain('muntenia-portal-acc-district');
    expect(dirPersonal).toContain('muntenia-portal-acc-personal');
    expect(sup.getProfileDir('bcr-george')).toContain('george-bcr');
    expect(sup.getProfileDir('whatsapp-web')).toContain('whatsapp-web');
  });
});

describe('SQLite v10 migration & Backup V2 portalAccounts metadata', () => {
  it('migrates legacy TRACK_ADVANCE locations to BANK_TRANSFER on v9 -> v10 upgrade', () => {
    const dir = makeTempDir('mig-v10');
    const dbPath = join(dir, 'ledger.sqlite');
    const db = new DatabaseSync(dbPath, { readBigInts: true });
    applyLedgerMigrations(db, 0);
    db.exec(`INSERT INTO portal_accounts (id, label, email, kind, created_at, updated_at)
             VALUES ('acc1', 'District', 'd@exemplu.ro', 'biserici', '2026-01-01', '2026-01-01');`);
    db.exec(`INSERT INTO church_locations (portal_account_id, consumption_id, name, rule, updated_at)
             VALUES ('acc1', '101', 'Biserica Test', 'TRACK_ADVANCE', '2026-01-01');`);
    db.exec('PRAGMA user_version = 9;');

    applyLedgerMigrations(db, 9);
    const ver = db.prepare('PRAGMA user_version;').get() as { user_version: bigint };
    const row = db
      .prepare('SELECT rule FROM church_locations WHERE portal_account_id = ? AND consumption_id = ?')
      .get('acc1', '101') as { rule: string };

    expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(10);
    expect(Number(ver.user_version)).toBe(LATEST_SCHEMA_VERSION);
    expect(row.rule).toBe('BANK_TRANSFER');
    db.close();
  });

  it('exports portalAccounts metadata in Backup V2 and restores kind + normalizes TRACK_ADVANCE', () => {
    const srcDir = makeTempDir('bkp-src');
    const dstDir = makeTempDir('bkp-dst');
    const srcLedger = new LedgerStore(join(srcDir, 'ledger.sqlite'));
    srcLedger.open();
    srcLedger.upsertPortalAccount({
      id: SYNTH_CHURCH_ACCOUNT.id,
      label: SYNTH_CHURCH_ACCOUNT.label,
      email: SYNTH_CHURCH_ACCOUNT.email,
      kind: 'biserici'
    });
    srcLedger.upsertPortalAccount({
      id: SYNTH_PERSONAL_ACCOUNT.id,
      label: SYNTH_PERSONAL_ACCOUNT.label,
      email: SYNTH_PERSONAL_ACCOUNT.email,
      kind: 'personal'
    });
    srcLedger.upsertLocationFromSync({
      portalAccountId: SYNTH_PERSONAL_ACCOUNT.id,
      consumptionId: '901',
      name: 'Casa Parohială',
      iban: MUNTENIA_CONFERENCE_IBAN,
      payEnabled: true,
      payOpEnabled: false,
      dashboardBalanceBani: '0',
      computedBalanceBani: '0',
      balanceReconciled: true,
      lastSyncAt: '2026-12-28T10:00:00.000Z'
    });

    const exported = srcLedger.exportBackupPayload({ formatVersion: 2 }) as BackupPayloadV2;
    expect(exported.portalAccounts).toEqual(
      expect.arrayContaining([
        { id: 'acc_district', label: 'District Nord', kind: 'biserici' },
        { id: 'acc_personal', label: 'Casa Parohială', kind: 'personal' }
      ])
    );

    // Inject a legacy TRACK_ADVANCE rule in the incoming payload to verify normalization
    const modifiedPayload: BackupPayloadV2 = {
      ...exported,
      locations: [
        ...exported.locations,
        {
          portalAccountId: 'acc_district',
          consumptionId: '202',
          name: 'Biserica Legacy',
          iban: MUNTENIA_CONFERENCE_IBAN,
          payEnabled: true,
          payOpEnabled: false,
          rule: 'TRACK_ADVANCE',
          cashierName: '',
          cashierPhoneE164: '',
          formality: 'tu',
          sendReimbursementTemplate: false,
          dashboardBalanceBani: '0',
          computedBalanceBani: '0',
          balanceReconciled: true,
          lastSyncAt: '2026-12-28T10:00:00.000Z',
          updatedAt: '2026-12-28T10:00:00.000Z'
        }
      ]
    };

    const dstLedger = new LedgerStore(join(dstDir, 'ledger.sqlite'));
    dstLedger.open();
    const summary = dstLedger.mergeBackupPayload(modifiedPayload);
    expect(summary.warnings.some((w) => w.includes('TRACK_ADVANCE'))).toBe(true);
    expect(dstLedger.getPortalAccount('acc_personal')?.kind).toBe('personal');
    expect(dstLedger.getPortalAccount('acc_personal')?.label).toBe('Casa Parohială');
    expect(dstLedger.getLocation('acc_district', '202')?.rule).toBe('BANK_TRANSFER');

    srcLedger.close();
    dstLedger.close();
  });
});

describe('PaymentOrchestrator multi-account guards & scoped PortalHistoryImporter', () => {
  it('hard-blocks mixed-account batches and prevents church IBAN leaking into personal payments', () => {
    const dir = makeTempDir('orch-multi');
    mkdirSync(dir, { recursive: true });
    const ledger = new LedgerStore(join(dir, 'ledger.sqlite'));
    ledger.open();
    ledger.upsertPortalAccount({ id: 'acc_district', label: 'District', email: 'd@exemplu.ro', kind: 'biserici' });
    ledger.upsertPortalAccount({ id: 'acc_personal', label: 'Personal', email: 'p@exemplu.ro', kind: 'personal' });
    ledger.upsertLocationFromSync({
      portalAccountId: 'acc_district',
      consumptionId: '101',
      name: 'Biserica Nord',
      iban: MUNTENIA_CONFERENCE_IBAN,
      payEnabled: true,
      payOpEnabled: false,
      dashboardBalanceBani: '10000',
      computedBalanceBani: '10000',
      balanceReconciled: true,
      lastSyncAt: '2026-12-28T10:00:00.000Z'
    });
    ledger.upsertLocationFromSync({
      portalAccountId: 'acc_personal',
      consumptionId: '901',
      name: 'Casa Parohială',
      iban: MUNTENIA_CONFERENCE_IBAN,
      payEnabled: true,
      payOpEnabled: false,
      dashboardBalanceBani: '10000',
      computedBalanceBani: '10000',
      balanceReconciled: true,
      lastSyncAt: '2026-12-28T10:00:00.000Z'
    });
    ledger.replaceInvoicesForAccount('acc_district', [makeSynthInvoice('acc_district', '101', '1')]);
    ledger.replaceInvoicesForAccount('acc_personal', [makeSynthInvoice('acc_personal', '901', '2')]);
    ledger.updateSettings({
      defaultSourceIban: 'RO49AAAA1B31007593840000',
      defaultSourceLabel: 'Cont District'
    });

    const manifest = new SelectorManifestService({
      bundledManifestPath: join(process.cwd(), 'selectors/muntenia-v1.json')
    });
    const orch = new PaymentOrchestrator({
      ledger,
      vault: {} as ISecretVault,
      archiveFs: {} as never,
      pdfVerifier: {} as never,
      portalAdapter: {} as IPortalAdapter,
      georgeAdapter: {} as IBcrGeorgeAdapter,
      manualAttachAdapter: {} as IManualAttachAdapter,
      whatsappMessenger: {} as IWhatsAppMessenger,
      selectorManifest: manifest,
      redactor: { record: () => {}, redactString: (s: string) => s, buildReport: () => ({ redactedText: '' }) } as never
    });

    const mixed = orch.prepareBatch(['acc_district:101:1', 'acc_personal:901:2']);
    expect(mixed.every((p) => p.hardBlocks.some((b) => b.includes('conturi diferite')))).toBe(true);

    // Personal account must NOT inherit church defaultSourceIban when its own isn't configured
    const [personalPreview] = orch.prepareBatch(['acc_personal:901:2']);
    expect(personalPreview!.sourceIban).toBe('');
    expect(personalPreview!.isPersonalLocation).toBe(true);

    // Per-account source IBAN works cleanly
    ledger.updateSettings({
      sourceIbanByAccountId: {
        acc_personal: { iban: 'RO66BACX0000001234567890', label: 'Cont Personal' }
      }
    });
    const [personalPreview2] = orch.prepareBatch(['acc_personal:901:2']);
    expect(personalPreview2!.sourceIban).toBe('RO66BACX0000001234567890');

    // PortalHistoryImporter respects portalAccountId filter
    ledger.replaceInvoicesForAccount('acc_district', [
      makeSynthInvoice('acc_district', '101', '10', { isPaid: true, paidFlag: true, paidAmountBani: '5000', remainingBani: '0', classification: 'PAID' })
    ]);
    ledger.replaceInvoicesForAccount('acc_personal', [
      makeSynthInvoice('acc_personal', '901', '20', { isPaid: true, paidFlag: true, paidAmountBani: '7000', remainingBani: '0', classification: 'PAID' })
    ]);
    const importer = new PortalHistoryImporter({ ledger });
    expect(importer.preview('all', 'acc_personal').newToImportCount).toBe(1);
    expect(importer.preview('all', 'acc_personal').totalAmountBani).toBe('7000');
    expect(importer.preview('all', 'acc_district').newToImportCount).toBe(1);
    expect(importer.preview('all', 'acc_district').totalAmountBani).toBe('5000');

    ledger.close();
  });
});

describe('Sidebar switcher & OnboardingSheet Step 2 SSR checks', () => {
  it('renders adaptive Sidebar switcher for 1, 2 (with attention dot), and 3+ accounts', () => {
    const baseProps = {
      activeTab: 'facturi' as const,
      onSelectTab: () => {},
      payableCount: 3,
      attentionCount: 0,
      activeBatch: null,
      onOpenActiveBatch: () => {},
      browserStatus: null,
      whatsappMode: 'wa_me_manual' as const,
      isDemoMode: false
    };

    const html1 = renderToStaticMarkup(
      React.createElement(Sidebar, {
        ...baseProps,
        portalAccounts: [SYNTH_CHURCH_ACCOUNT],
        activePortalAccountId: 'acc_district',
        onAddPortalAccount: () => {}
      })
    );
    expect(html1).toContain('sidebar-account-single');
    expect(html1).toContain('sidebar-account-add-row');
    expect(html1).toContain('Adaugă cont personal');
    expect(html1).toContain('District Nord');

    const html2 = renderToStaticMarkup(
      React.createElement(Sidebar, {
        ...baseProps,
        portalAccounts: [SYNTH_CHURCH_ACCOUNT, SYNTH_PERSONAL_ACCOUNT],
        activePortalAccountId: 'acc_district',
        attentionCountByAccountId: { acc_personal: 2 }
      })
    );
    expect(html2).toContain('sidebar-account-seg');
    expect(html2).toContain('Biserici');
    expect(html2).toContain('Personal');
    expect(html2).toContain('account-attention-dot');

    const html3 = renderToStaticMarkup(
      React.createElement(Sidebar, {
        ...baseProps,
        portalAccounts: [
          SYNTH_CHURCH_ACCOUNT,
          { ...SYNTH_CHURCH_ACCOUNT, id: 'acc_south', label: 'District Sud' },
          SYNTH_PERSONAL_ACCOUNT
        ],
        activePortalAccountId: 'acc_district'
      })
    );
    expect(html3).toContain('sidebar-account-multi');
    expect(html3).toContain('<optgroup label="Biserici / District">');
    expect(html3).toContain('<optgroup label="Personal">');
  });

  it('renders clean Apple-style OnboardingSheet Step 2 with zero dropdowns, compact personal/external-fund cards, and external-fund action in Facturi menu', () => {
    const locations: ChurchLocation[] = [
      {
        portalAccountId: 'acc_district',
        consumptionId: '101',
        name: 'Biserica Normală',
        iban: MUNTENIA_CONFERENCE_IBAN,
        payEnabled: true,
        payOpEnabled: false,
        rule: 'BANK_TRANSFER',
        cashierName: 'Fr. Test',
        cashierPhoneE164: '+40740111222',
        formality: 'tu',
        sendReimbursementTemplate: false,
        dashboardBalanceBani: '0',
        computedBalanceBani: '0',
        balanceReconciled: true,
        lastSyncAt: '2026-12-28T10:00:00.000Z',
        updatedAt: '2026-12-28T10:00:00.000Z'
      },
      {
        portalAccountId: 'acc_district',
        consumptionId: '102',
        name: 'Librăria Externă',
        iban: MUNTENIA_CONFERENCE_IBAN,
        payEnabled: true,
        payOpEnabled: false,
        rule: 'SKIP_EXTERNAL_FUND',
        cashierName: 'Should Be Hidden',
        cashierPhoneE164: '+40740999888',
        formality: 'tu',
        sendReimbursementTemplate: false,
        dashboardBalanceBani: '0',
        computedBalanceBani: '0',
        balanceReconciled: true,
        lastSyncAt: '2026-12-28T10:00:00.000Z',
        updatedAt: '2026-12-28T10:00:00.000Z'
      },
      {
        portalAccountId: 'acc_personal',
        consumptionId: '201',
        name: 'Casa Parohială',
        iban: MUNTENIA_CONFERENCE_IBAN,
        payEnabled: true,
        payOpEnabled: false,
        rule: 'PERSONAL_NO_CASHIER',
        cashierName: 'Personal Hidden',
        cashierPhoneE164: '+40740000111',
        formality: 'tu',
        sendReimbursementTemplate: false,
        dashboardBalanceBani: '0',
        computedBalanceBani: '0',
        balanceReconciled: true,
        lastSyncAt: '2026-12-28T10:00:00.000Z',
        updatedAt: '2026-12-28T10:00:00.000Z'
      }
    ];

    const html = renderToStaticMarkup(
      React.createElement(OnboardingSheet, {
        portalAccounts: [SYNTH_CHURCH_ACCOUNT, SYNTH_PERSONAL_ACCOUNT],
        locations,
        initialStep: 2,
        settings: {
          defaultSourceIban: '',
          defaultSourceLabel: '',
          allowedConferenceIbans: [MUNTENIA_CONFERENCE_IBAN],
          amountWarningBani: '50000',
          amountHardBlockBani: '1500000',
          whatsappMode: 'wa_me_manual',
          whatsappAutoSendTosAccepted: false,
          customBrowserPath: '',
          remoteManifestEnabled: false,
          remoteManifestUrl: '',
          proofTemplateTu: '',
          proofTemplatePolite: '',
          reimbursementTemplateTu: '',
          reimbursementTemplatePolite: '',
          hasStoredGeorgeUserId: false,
          hasCompletedOnboarding: false,
          manifestVersion: '1.0.0',
          manifestGeorgeReady: true,
          localProofRetentionDays: 30
        } as AppSettings,
        syncProgress: null,
        onSavePortalAndSync: async () => {},
        onUpdateLocation: async () => {},
        onSaveBankAndWhatsApp: async () => {},
        onComplete: async () => {},
        onEnterDemoMode: () => {}
      })
    );

    // Zero <select> dropdowns and zero old rule labels
    expect(html).not.toContain('<select');
    expect(html).not.toContain('onboard-loc-select');
    expect(html).not.toContain('Plătesc și anunț casierul');
    expect(html).not.toContain('Uz personal (fără casier)');
    expect(html).not.toContain('Plătit din alt fond (nu intră la mine)');
    expect(html).not.toContain('TRACK_ADVANCE');
    expect(html).not.toContain('Evidență avans');

    // Clean Apple Settings cards, symmetry & compact non-cashier variants
    expect(html).toContain('onboard-loc-card');
    expect(html).toContain('onboard-loc-card is-compact');
    expect(html).toContain('onboard-loc-grid');
    expect(html).toContain('onboard-loc-addressing');
    expect(html).toContain('onboard-status-pill is-filled');
    expect(html).toContain('Completat');
    expect(html).toContain('Cont personal');
    expect(html).toContain('Alt fond');
    expect(html).toContain('Per-tu (Salut!)');
    expect(html).toContain('Politețe (Bună ziua!)');

    // Cashier fields rendered ONLY ONCE (for Biserica Normală, NOT for Librăria Externă or Casa Parohială!)
    expect(html.match(/Nume casier/g)?.length).toBe(1);
    expect(html).not.toContain('Should Be Hidden');
    expect(html).not.toContain('Personal Hidden');

    // SetariScreen removes the 3-option location rule dropdown; FacturiScreen exposes external-fund menu action
    const setariSrc = readFileSync(
      join(process.cwd(), 'src/renderer/src/screens/SetariScreen.tsx'),
      'utf8'
    );
    expect(setariSrc).not.toContain('Regulă locație');
    expect(setariSrc).not.toContain('Plătesc și anunț casierul');
    expect(setariSrc).toContain('Plătită din alt fond (exclude întreaga locație din „De plată”)');

    const facturiSrc = readFileSync(
      join(process.cwd(), 'src/renderer/src/screens/FacturiScreen.tsx'),
      'utf8'
    );
    expect(facturiSrc).toContain('Plătită din alt fond (Conferință / alt cont)');
    expect(facturiSrc).toContain("onSetInvoiceHidden(inv.id, true, 'Plătită din alt fond')");
  });

  it('renders clean single-account OnboardingSheet Step 1 with calm personal-account hint and preserves re-entry chips', () => {
    const baseSettings = {
      defaultSourceIban: '',
      defaultSourceLabel: '',
      allowedConferenceIbans: [MUNTENIA_CONFERENCE_IBAN],
      amountWarningBani: '50000',
      amountHardBlockBani: '1500000',
      whatsappMode: 'wa_me_manual',
      whatsappAutoSendTosAccepted: false,
      customBrowserPath: '',
      remoteManifestEnabled: false,
      remoteManifestUrl: '',
      proofTemplateTu: '',
      proofTemplatePolite: '',
      reimbursementTemplateTu: '',
      reimbursementTemplatePolite: '',
      hasStoredGeorgeUserId: false,
      hasCompletedOnboarding: false,
      manifestVersion: '1.0.0',
      manifestGeorgeReady: true,
      localProofRetentionDays: 30
    } as AppSettings;

    const htmlStep1Single = renderToStaticMarkup(
      React.createElement(OnboardingSheet, {
        portalAccounts: [],
        locations: [],
        initialStep: 1,
        settings: baseSettings,
        syncProgress: null,
        onSavePortalAndSync: async () => {},
        onUpdateLocation: async () => {},
        onSaveBankAndWhatsApp: async () => {},
        onComplete: async () => {},
        onEnterDemoMode: () => {}
      })
    );
    expect(htmlStep1Single).toContain('value="Districtul meu"');
    expect(htmlStep1Single).toContain('onboard-personal-hint');
    expect(htmlStep1Single).toContain('+ Adaugă cont personal');
    expect(htmlStep1Single).toContain('Casă Parohială');
    expect(htmlStep1Single).toContain('Conectează și continuă');
    expect(htmlStep1Single).toContain('Configurez mai târziu');
    expect(htmlStep1Single).not.toContain('Câte conturi e-utilitati vrei să conectezi?');
    expect(htmlStep1Single).not.toContain('Două conturi (District + Personal)');
    expect(htmlStep1Single).not.toContain('1A. Cont Biserici / District');
    expect(htmlStep1Single).not.toContain('1B. Cont Personal / Casă Parohială');
    expect(htmlStep1Single).not.toContain('Continui doar cu 1 cont');
    expect(htmlStep1Single).not.toContain('Tip cont');

    const htmlStep1Reentry = renderToStaticMarkup(
      React.createElement(OnboardingSheet, {
        portalAccounts: [SYNTH_CHURCH_ACCOUNT],
        locations: [
          {
            portalAccountId: 'acc_district',
            consumptionId: '101',
            name: 'Biserica Nord',
            iban: MUNTENIA_CONFERENCE_IBAN,
            payEnabled: true,
            payOpEnabled: false,
            rule: 'BANK_TRANSFER',
            cashierName: 'Fr. Test',
            cashierPhoneE164: '+40740111222',
            formality: 'tu',
            sendReimbursementTemplate: false,
            dashboardBalanceBani: '0',
            computedBalanceBani: '0',
            balanceReconciled: true,
            lastSyncAt: '2026-12-28T10:00:00.000Z',
            updatedAt: '2026-12-28T10:00:00.000Z'
          }
        ],
        initialStep: 1,
        settings: baseSettings,
        syncProgress: null,
        onSavePortalAndSync: async () => {},
        onUpdateLocation: async () => {},
        onSaveBankAndWhatsApp: async () => {},
        onComplete: async () => {},
        onEnterDemoMode: () => {}
      })
    );
    expect(htmlStep1Reentry).toContain('onboard-connected-chip');
    expect(htmlStep1Reentry).toContain('District Nord');
    expect(htmlStep1Reentry).toContain('Continuă la biserici');
  });

  it('groups OnboardingSheet Step 2 locations by account when 2 accounts exist and hides personal cashier fields', () => {
    const locations: ChurchLocation[] = [
      {
        portalAccountId: 'acc_district',
        consumptionId: '101',
        name: 'Biserica Nord',
        iban: MUNTENIA_CONFERENCE_IBAN,
        payEnabled: true,
        payOpEnabled: false,
        rule: 'BANK_TRANSFER',
        cashierName: 'Fr. Test',
        cashierPhoneE164: '+40740111222',
        formality: 'tu',
        sendReimbursementTemplate: false,
        dashboardBalanceBani: '0',
        computedBalanceBani: '0',
        balanceReconciled: true,
        lastSyncAt: '2026-12-28T10:00:00.000Z',
        updatedAt: '2026-12-28T10:00:00.000Z'
      },
      {
        portalAccountId: 'acc_personal',
        consumptionId: '901',
        name: 'Casa Parohială Loc',
        iban: MUNTENIA_CONFERENCE_IBAN,
        payEnabled: true,
        payOpEnabled: false,
        rule: 'PERSONAL_NO_CASHIER',
        cashierName: 'Hidden Personal Cashier',
        cashierPhoneE164: '+40740999777',
        formality: 'tu',
        sendReimbursementTemplate: false,
        dashboardBalanceBani: '0',
        computedBalanceBani: '0',
        balanceReconciled: true,
        lastSyncAt: '2026-12-28T10:00:00.000Z',
        updatedAt: '2026-12-28T10:00:00.000Z'
      }
    ];

    const html = renderToStaticMarkup(
      React.createElement(OnboardingSheet, {
        portalAccounts: [SYNTH_CHURCH_ACCOUNT, SYNTH_PERSONAL_ACCOUNT],
        locations,
        initialStep: 2,
        settings: {
          defaultSourceIban: '',
          defaultSourceLabel: '',
          allowedConferenceIbans: [MUNTENIA_CONFERENCE_IBAN],
          amountWarningBani: '50000',
          amountHardBlockBani: '1500000',
          whatsappMode: 'wa_me_manual',
          whatsappAutoSendTosAccepted: false,
          customBrowserPath: '',
          remoteManifestEnabled: false,
          remoteManifestUrl: '',
          proofTemplateTu: '',
          proofTemplatePolite: '',
          reimbursementTemplateTu: '',
          reimbursementTemplatePolite: '',
          hasStoredGeorgeUserId: false,
          hasCompletedOnboarding: false,
          manifestVersion: '1.0.0',
          manifestGeorgeReady: true,
          localProofRetentionDays: 30
        } as AppSettings,
        syncProgress: null,
        onSavePortalAndSync: async () => {},
        onUpdateLocation: async () => {},
        onSaveBankAndWhatsApp: async () => {},
        onComplete: async () => {},
        onEnterDemoMode: () => {}
      })
    );

    expect(html.match(/onboard-account-group-header/g)?.length).toBe(2);
    expect(html).toContain('District Nord');
    expect(html).toContain('Casa Parohială');
    expect(html).toContain('Personal / Casă Parohială');
    expect(html.match(/Nume casier/g)?.length).toBe(1);
    expect(html).not.toContain('Hidden Personal Cashier');
  });
});

describe('IPC portalSaveAccount hardening & SetariScreen / FacturiScreen unsynced account UX', () => {
  function createPortalSaveHarness() {
    const dir = makeTempDir('ipc-portal');
    const ledger = new LedgerStore(join(dir, 'ledger.sqlite'));
    ledger.open();
    const passwords = new Map<string, string>();
    const cookies = new Map<string, string>();
    const deletedCookieIds: string[] = [];
    const registeredSecrets: string[] = [];
    let throwOnSetPassword = false;

    const handlers = new Map<string, (event: unknown, arg: unknown) => Promise<unknown>>();
    const unregister = registerIpcHandlers({
      ipcMain: {
        handle: (channel, listener) => {
          handlers.set(channel, listener as (event: unknown, arg: unknown) => Promise<unknown>);
        },
        removeHandler: (channel) => {
          handlers.delete(channel);
        }
      },
      getMainWindow: () => null,
      appVersion: '0.4.2',
      ledger,
      vault: {
        initAfterAppReady: () => {},
        isAvailable: () => true,
        needsReauth: () => false,
        setPortalPassword: (id, pw) => {
          if (throwOnSetPassword) throw new Error('Keychain locked');
          passwords.set(id, pw);
        },
        getPortalPassword: (id) => passwords.get(id) ?? null,
        hasPortalPassword: (id) => passwords.has(id),
        deletePortalPassword: (id) => {
          passwords.delete(id);
          cookies.delete(id);
        },
        deletePortalCookies: (id) => {
          deletedCookieIds.push(id);
          cookies.delete(id);
        },
        setGeorgeUserId: () => {},
        getGeorgeUserId: () => null,
        hasGeorgeUserId: () => false,
        clearGeorgeUserId: () => {}
      },
      backupCrypto: {} as never,
      browserSupervisor: { discoverBrowser: () => ({ found: false }) } as never,
      selectorManifest: {
        getSourceInfo: () => ({ version: '1.0.0', source: 'bundled' }),
        getManifest: () => ({ george: { phase0Pending: false } })
      } as never,
      portalAdapter: {} as never,
      georgeAdapter: {} as never,
      manualAttachAdapter: {} as never,
      whatsappMessenger: {} as never,
      orchestrator: { isRunning: () => false } as never,
      redactor: {
        record: () => {},
        redactString: (s: string) => s,
        buildReport: () => ({ redactedText: '' }),
        registerSensitiveValue: (value: string | null | undefined, kind?: 'secret' | 'name') => {
          if (kind === 'secret' && value) registeredSecrets.push(value);
        }
      } as never,
      osActions: {} as never,
      onCloseGuardResponse: () => {}
    });

    const invoke = async <T,>(channel: string, arg: unknown): Promise<T> => {
      const fn = handlers.get(channel);
      if (!fn) throw new Error(`Missing handler for ${channel}`);
      return (await fn({}, arg)) as T;
    };

    return {
      ledger,
      passwords,
      cookies,
      deletedCookieIds,
      registeredSecrets,
      setThrowOnSetPassword: (v: boolean) => {
        throwOnSetPassword = v;
      },
      invoke,
      cleanup: () => {
        unregister();
        ledger.close();
      }
    };
  }

  it('rejects duplicate emails, clears stale cookies on email change, registers secret, and rolls back orphan rows on vault failure', async () => {
    const h = createPortalSaveHarness();
    try {
      const first = await h.invoke<PortalAccount>(IPC_CHANNELS.portalSaveAccount, {
        label: 'District Nord',
        email: 'district@exemplu.ro',
        password: 'synth-password-1',
        kind: 'biserici'
      });
      expect(h.passwords.get(first.id)).toBe('synth-password-1');
      expect(h.registeredSecrets).toContain('synth-password-1');
      h.cookies.set(first.id, 'session=old-cookie');

      // Case-insensitive duplicate email rejected for another account
      await expect(
        h.invoke(IPC_CHANNELS.portalSaveAccount, {
          label: 'Duplicat',
          email: 'DISTRICT@exemplu.ro',
          password: 'synth-password-2',
          kind: 'personal'
        })
      ).rejects.toThrow(/deja configurat/i);

      // Editing label/kind without changing email keeps existing cookies
      await h.invoke(IPC_CHANNELS.portalSaveAccount, {
        id: first.id,
        label: 'District Nord Actualizat',
        email: 'district@exemplu.ro',
        kind: 'biserici'
      });
      expect(h.deletedCookieIds).toHaveLength(0);
      expect(h.cookies.get(first.id)).toBe('session=old-cookie');

      // Editing email clears stale cookies
      await h.invoke(IPC_CHANNELS.portalSaveAccount, {
        id: first.id,
        label: 'District Nord Nou',
        email: 'district-nou@exemplu.ro',
        kind: 'biserici'
      });
      expect(h.deletedCookieIds).toEqual([first.id]);
      expect(h.cookies.has(first.id)).toBe(false);

      // Vault failure while creating a NEW account cleans up the newly created ledger row
      h.setThrowOnSetPassword(true);
      await expect(
        h.invoke(IPC_CHANNELS.portalSaveAccount, {
          label: 'Cont Orfan',
          email: 'orfan@exemplu.ro',
          password: 'synth-password-3',
          kind: 'personal'
        })
      ).rejects.toThrow(/Keychain locked/);
      expect(h.ledger.listPortalAccounts()).toHaveLength(1);
    } finally {
      h.cleanup();
    }
  });

  it('renders SetariScreen unsynced account CTA, add-form PortalLoginHelpDisclosure, and FacturiScreen initial-sync empty state', () => {
    const unsyncedPersonal: PortalAccount = {
      ...SYNTH_PERSONAL_ACCOUNT,
      lastSyncAt: null,
      lastAnafSyncAt: null
    };
    const baseSettings = {
      defaultSourceIban: '',
      defaultSourceLabel: '',
      allowedConferenceIbans: [MUNTENIA_CONFERENCE_IBAN],
      amountWarningBani: '50000',
      amountHardBlockBani: '1500000',
      whatsappMode: 'wa_me_manual',
      whatsappAutoSendTosAccepted: false,
      customBrowserPath: '',
      remoteManifestEnabled: false,
      remoteManifestUrl: '',
      proofTemplateTu: '',
      proofTemplatePolite: '',
      reimbursementTemplateTu: '',
      reimbursementTemplatePolite: '',
      hasStoredGeorgeUserId: false,
      hasCompletedOnboarding: true,
      manifestVersion: '1.0.0',
      manifestGeorgeReady: true,
      localProofRetentionDays: 30
    } as AppSettings;

    const setariHtml = renderToStaticMarkup(
      React.createElement(SetariScreen, {
        portalAccounts: [SYNTH_CHURCH_ACCOUNT, unsyncedPersonal],
        locations: [],
        settings: baseSettings,
        sourceAccounts: [],
        browserStatus: null,
        whatsappStatus: null,
        needsKeychainReauth: false,
        initialShowAddPortal: true,
        theme: 'system',
        isDemoMode: false,
        onChangeTheme: () => {},
        onSavePortalAccount: async () => {},
        onConnectPortalAccount: async () => {},
        onDeletePortalAccount: async () => {},
        onUpdateLocation: async () => {},
        onSaveGeorgeUserId: async () => {},
        onDiscoverSourceAccounts: async () => {},
        onUpdateSettings: async () => {},
        onCheckBrowser: async () => {},
        onCheckWhatsApp: async () => {},
        onOpenBackupModal: () => {},
        onCopyDiagnostics: async () => {},
        onToggleDemoMode: () => {}
      })
    );
    expect(setariHtml).toContain('Neconectat încă');
    expect(setariHtml).toContain('Conectează acum');
    expect(setariHtml).toContain('Conectează și sincronizează');
    expect(setariHtml).toContain('Cum decurge prima conectare la e-utilități?');
    expect(setariHtml).toContain('Ex: Casa Parohială');

    const facturiSnapshot: DashboardSnapshot = {
      portalAccounts: [SYNTH_CHURCH_ACCOUNT, unsyncedPersonal],
      locations: [],
      invoices: [],
      attentionItems: [],
      totalPayableBani: '0',
      totalDashboardBalanceBani: '0',
      allBalancesReconciled: true,
      truncatedLocationIds: [],
      lastAnafSyncAt: null,
      lastLocalSyncAt: null,
      needsKeychainReauth: false,
      hasCompletedOnboarding: true
    };
    const facturiHtml = renderToStaticMarkup(
      React.createElement(FacturiScreen, {
        snapshot: facturiSnapshot,
        syncing: false,
        syncProgress: null,
        busyTransferId: null,
        isDemoMode: false,
        needsInitialSync: true,
        onSync: async () => {},
        onStartPaySelected: () => {},
        onOpenManualAttach: () => {},
        onOpenPortalAlreadyPaidCashierOnly: () => {},
        onLoadInvoiceLines: async () => [],
        onAutoReconcile: () => {},
        onResumePartial: () => {},
        onManualResolve: async () => {},
        onPickProofFile: async () => null,
        onGoToSettings: () => {},
        onEnterDemoMode: () => {}
      })
    );
    expect(facturiHtml).toContain('Cont salvat, dar neconectat încă');
    expect(facturiHtml).toContain('Conectează și sincronizează acum');
    expect(facturiHtml).not.toContain('Nu ai facturi neachitate de plată');
  });
});

describe('FacturiScreen default Pe biserici, advance strip, reordering & action menus', () => {
  const baseFacturiProps = {
    syncing: false,
    syncProgress: null,
    busyTransferId: null,
    isDemoMode: false,
    onSync: async () => {},
    onStartPaySelected: () => {},
    onOpenManualAttach: () => {},
    onOpenPortalAlreadyPaidCashierOnly: () => {},
    onLoadInvoiceLines: async () => [],
    onAutoReconcile: () => {},
    onResumePartial: () => {},
    onManualResolve: async () => {},
    onPickProofFile: async () => null,
    onGoToSettings: () => {},
    onEnterDemoMode: () => {}
  };

  function makeLocation(consumptionId: string, name: string): ChurchLocation {
    return {
      portalAccountId: SYNTH_CHURCH_ACCOUNT.id,
      consumptionId,
      name,
      iban: MUNTENIA_CONFERENCE_IBAN,
      payEnabled: true,
      payOpEnabled: false,
      rule: 'BANK_TRANSFER',
      cashierName: `Casier ${name}`,
      cashierPhoneE164: '+40740111222',
      formality: 'tu',
      sendReimbursementTemplate: false,
      dashboardBalanceBani: '0',
      computedBalanceBani: '0',
      balanceReconciled: true,
      lastSyncAt: '2026-12-28T10:00:00.000Z',
      updatedAt: '2026-12-28T10:00:00.000Z'
    };
  }

  function makeAdvanceSource(overrides: Partial<AdvanceSource>): AdvanceSource {
    return {
      id: 'adv_1',
      portalAccountId: SYNTH_CHURCH_ACCOUNT.id,
      consumptionId: '101',
      locationName: 'Biserica Alfa',
      providerName: 'ENGIE',
      sourceKind: 'manual_credit',
      sourceInvoiceRecordId: null,
      sourceInvoiceNumber: '',
      sourceTransferId: null,
      initialAmountBani: '50000',
      consumedBani: '10000',
      remainingBani: '40000',
      note: '',
      status: 'active',
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-01T10:00:00.000Z',
      ...overrides
    };
  }

  it('defaults to Pe biserici (listed before Pe luni) and renders permanent top advance strip even with 0 unpaid invoices', () => {
    const paidOnlyInvoice = makeSynthInvoice(SYNTH_CHURCH_ACCOUNT.id, '101', 'inv_paid', {
      locationName: 'Biserica Alfa',
      isPaid: true,
      paidFlag: true,
      paidAmountBani: '10000',
      remainingBani: '0',
      classification: 'PAID'
    });

    const snapshot: DashboardSnapshot = {
      portalAccounts: [SYNTH_CHURCH_ACCOUNT],
      locations: [makeLocation('101', 'Biserica Alfa')],
      invoices: [paidOnlyInvoice],
      advanceSources: [
        makeAdvanceSource({
          id: 'adv_active',
          locationName: 'Biserica Alfa',
          providerName: 'ENGIE',
          remainingBani: '97636'
        }),
        makeAdvanceSource({
          id: 'adv_zero',
          locationName: 'Biserica Zero',
          remainingBani: '0'
        }),
        makeAdvanceSource({
          id: 'adv_archived',
          locationName: 'Biserica Arhivată',
          remainingBani: '15000',
          status: 'archived'
        })
      ],
      attentionItems: [],
      totalPayableBani: '0',
      totalDashboardBalanceBani: '0',
      allBalancesReconciled: true,
      truncatedLocationIds: [],
      lastAnafSyncAt: '2026-12-28T09:00:00.000Z',
      lastLocalSyncAt: '2026-12-28T10:00:00.000Z',
      needsKeychainReauth: false,
      hasCompletedOnboarding: true
    };

    const html = renderToStaticMarkup(
      React.createElement(FacturiScreen, {
        ...baseFacturiProps,
        snapshot,
        onOpenAdvanceManageLocation: () => {}
      })
    );

    // Permanent advance balance strip rendered even though "De plată" has 0 unpaid invoices
    expect(html).toContain('facturi-advance-strip');
    expect(html).toContain('facturi-advance-pill');
    expect(html).toContain('Disponibil din avans · Biserica Alfa (ENGIE)');
    expect(html).toContain('976,36');
    expect(html).toContain('Avans · Biserica Zero (ENGIE)');
    expect(html).toContain('is-exhausted');
    expect(html).toContain('epuizat');
    expect(html).not.toContain('Biserica Arhivată');
    expect(html).toContain('Toate bisericile sunt la zi — nu ai facturi noi de plată');
    expect(html).toContain('Situația este la zi — nu sunt facturi noi de plată');

    // Pe biserici is active by default and appears BEFORE Pe luni in the segmented control
    const htmlWithPayable = renderToStaticMarkup(
      React.createElement(FacturiScreen, {
        ...baseFacturiProps,
        snapshot: {
          ...snapshot,
          invoices: [
            makeSynthInvoice(SYNTH_CHURCH_ACCOUNT.id, '101', 'inv_1', {
              locationName: 'Biserica Alfa'
            })
          ],
          totalPayableBani: '10000'
        }
      })
    );
    const idxBiserici = htmlWithPayable.indexOf('Pe biserici');
    const idxLuni = htmlWithPayable.indexOf('Pe luni');
    expect(idxBiserici).toBeGreaterThan(-1);
    expect(idxLuni).toBeGreaterThan(idxBiserici);
    expect(htmlWithPayable).toMatch(/segmented-btn row active[^>]*>[\s\S]*?Pe biserici/);
    // Single church => no drag handle, but still has church action menu button
    expect(htmlWithPayable).not.toContain('church-drag-handle');
    expect(htmlWithPayable).toContain('aria-label="Acțiuni biserică Biserica Alfa"');
  });

  it('respects saved locationOrder in Pe biserici view and renders drag handles when >= 2 churches', () => {
    const locAlfa = makeLocation('101', 'Biserica Alfa');
    const locBeta = makeLocation('102', 'Biserica Beta');
    const locGama = makeLocation('103', 'Biserica Gama');
    const snapshot: DashboardSnapshot = {
      portalAccounts: [SYNTH_CHURCH_ACCOUNT],
      locations: [locAlfa, locBeta, locGama],
      invoices: [
        makeSynthInvoice(SYNTH_CHURCH_ACCOUNT.id, '101', 'i1', { locationName: 'Biserica Alfa' }),
        makeSynthInvoice(SYNTH_CHURCH_ACCOUNT.id, '102', 'i2', { locationName: 'Biserica Beta' }),
        makeSynthInvoice(SYNTH_CHURCH_ACCOUNT.id, '103', 'i3', { locationName: 'Biserica Gama' })
      ],
      attentionItems: [],
      totalPayableBani: '30000',
      totalDashboardBalanceBani: '0',
      allBalancesReconciled: true,
      truncatedLocationIds: [],
      lastAnafSyncAt: '2026-12-28T09:00:00.000Z',
      lastLocalSyncAt: '2026-12-28T10:00:00.000Z',
      needsKeychainReauth: false,
      hasCompletedOnboarding: true
    };

    const html = renderToStaticMarkup(
      React.createElement(FacturiScreen, {
        ...baseFacturiProps,
        snapshot,
        locationOrder: ['103'], // Gama first, then Alfa, Beta alphabetically
        onReorderLocations: () => {}
      })
    );

    const posGama = html.indexOf('aria-label="Acțiuni biserică Biserica Gama"');
    const posAlfa = html.indexOf('aria-label="Acțiuni biserică Biserica Alfa"');
    const posBeta = html.indexOf('aria-label="Acțiuni biserică Biserica Beta"');
    expect(posGama).toBeGreaterThan(-1);
    expect(posAlfa).toBeGreaterThan(posGama);
    expect(posBeta).toBeGreaterThan(posAlfa);
    expect(html.match(/church-drag-handle/g)?.length).toBe(3);
  });

  it('includes church menu actions, bulk selection ••• menu actions, and App.tsx wiring', () => {
    const facturiSrc = readFileSync(
      join(process.cwd(), 'src/renderer/src/screens/FacturiScreen.tsx'),
      'utf8'
    );
    expect(facturiSrc).toContain('Exclude biserica (Alt fond / Conferință)');
    expect(facturiSrc).toContain('Readu biserica în „De plată”');
    expect(facturiSrc).toContain('Ascunde facturile afișate');
    expect(facturiSrc).toContain('Gestionează avansuri');
    expect(facturiSrc).toContain('Mută mai sus');
    expect(facturiSrc).toContain('Mută mai jos');
    expect(facturiSrc).toContain('Configurează casierul în Setări');
    expect(facturiSrc).toContain('Mai multe acțiuni pentru selecție');
    expect(facturiSrc).toContain('Acoperă din avans (');
    expect(facturiSrc).toContain('Selectează facturi dintr-o singură biserică');
    expect(facturiSrc).toContain('Plătite din alt fond (');
    expect(facturiSrc).toContain('Ascunde — biserică inactivă (');

    const appSrc = readFileSync(
      join(process.cwd(), 'src/renderer/src/App.tsx'),
      'utf8'
    );
    expect(appSrc).toContain('window.api.recordAdvanceCheckpoint');
    expect(appSrc).toContain('window.api.uploadAdvancePortalProof');
    expect(appSrc).toContain('window.api.allocateAdvanceBatch');
    expect(appSrc).toContain("invoicesGroupBy={settings.invoicesGroupBy ?? 'churches'}");
    expect(appSrc).toContain('onChangeInvoicesGroupBy={handleChangeInvoicesGroupBy}');
    expect(appSrc).toContain('onReorderLocations={handleReorderLocations}');
    expect(appSrc).toContain('onToggleLocationExternalFund={handleToggleLocationExternalFund}');
    expect(appSrc).toContain("kind: 'allocate_batch'");
  });
});
