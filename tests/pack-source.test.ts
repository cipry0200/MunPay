import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const PACK_SCRIPT = resolve(process.cwd(), 'scripts/pack-source.mjs');

const ALLOWED_FIXTURE_FILES: Record<string, string> = {
  '.gitignore': 'node_modules/\n',
  'package.json': '{"name":"synthetic-fixture","private":true}\n',
  'tsconfig.json': '{"compilerOptions":{}}\n',
  'src/index.ts': 'export const ok = true;\n',
  'src/shared/types.ts': 'export type Id = string;\n',
  'docs/manifest-maintenance.md': '# Docs\n',
  'scripts/sign-manifest.mjs': 'console.log("synthetic");\n',
  'selectors/muntenia-v1.json': '{"schemaVersion":1}\n',
  'selectors/muntenia-v1.json.sig': 'AAAA\n'
};

const FORBIDDEN_DECOY_FILES: Record<string, string> = {
  'node_modules/pkg/index.js': 'module.exports = {};\n',
  'dist/bundle.js': 'console.log("dist");\n',
  'out/main/index.js': 'console.log("out");\n',
  '.git/config': '[core]\n',
  '.DS_Store': 'dsstore',
  'src/.DS_Store': 'dsstore-nested',
  'ledger.sqlite': 'sqlite',
  'ledger.sqlite-wal': 'sqlite-wal',
  'ledger.sqlite-shm': 'sqlite-shm',
  'local.db': 'db',
  'local.db-wal': 'db-wal',
  'vault.bin': 'secret-bytes',
  'private.pem': '-----BEGIN PRIVATE KEY-----\n',
  'signing.key': 'key-bytes',
  'proof.pdf': '%PDF-1.4\n',
  'stale.zip': 'PK',
  'bundle.tar.gz': 'gz',
  'Dovezi/2026/x.pdf': '%PDF-1.4\n',
  'staging/item.json': '{}\n',
  'backups/b.sqlite': 'sqlite-backup',
  'profiles/default/Cookies': 'cookie',
  'muntenia-portal/state.json': '{}\n',
  'bcr-george/state.json': '{}\n',
  'whatsapp-web/state.json': '{}\n',
  'selectors-cache/muntenia-remote.json': '{}\n',
  'SingletonLock': 'lock',
  'phase0_dump.json': '{}\n',
  '.env': 'TOKEN=synthetic\n',
  '.env.local': 'TOKEN=synthetic-local\n'
};

function writeFixtureTree(rootDir: string, files: Record<string, string>): void {
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = join(rootDir, relPath);
    mkdirSync(dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, 'utf8');
  }
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

describe.skipIf(process.platform === 'win32')('scripts/pack-source.mjs', () => {
  let tmpDir: string;
  let rootDir: string;
  let outDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'pack-source-test-'));
    rootDir = join(tmpDir, 'repo');
    outDir = join(tmpDir, 'out-artifacts');
    mkdirSync(rootDir, { recursive: true });
    mkdirSync(outDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('supports --dry-run without creating any archive and reports exact counts and bytes', () => {
    writeFixtureTree(rootDir, ALLOWED_FIXTURE_FILES);
    writeFixtureTree(rootDir, FORBIDDEN_DECOY_FILES);

    const outZip = join(outDir, 'dry.zip');
    const output = execFileSync('node', [PACK_SCRIPT, '--root', rootDir, '--out', outZip, '--dry-run'], {
      encoding: 'utf8'
    });

    const expectedBytes = Object.values(ALLOWED_FIXTURE_FILES).reduce(
      (sum, content) => sum + Buffer.byteLength(content, 'utf8'),
      0
    );

    expect(existsSync(outZip)).toBe(false);
    expect(output).toContain(`Included files: ${Object.keys(ALLOWED_FIXTURE_FILES).length}`);
    expect(output).toContain(`Total bytes: ${expectedBytes}`);

    const excludedMatch = output.match(/Excluded entries:\s*(\d+)/);
    expect(excludedMatch).not.toBeNull();
    expect(Number(excludedMatch?.[1])).toBeGreaterThan(0);
  });

  it('creates a clean zip with matching SHA-256 and zero forbidden artifacts', () => {
    writeFixtureTree(rootDir, ALLOWED_FIXTURE_FILES);
    writeFixtureTree(rootDir, FORBIDDEN_DECOY_FILES);

    const outsideSecret = join(tmpDir, 'outside-secret.txt');
    writeFileSync(outsideSecret, 'synthetic-outside', 'utf8');
    symlinkSync(outsideSecret, join(rootDir, 'src/linked-secret.ts'));

    const outZip = join(outDir, 'source.zip');
    const output = execFileSync('node', [PACK_SCRIPT, '--root', rootDir, '--out', outZip], {
      encoding: 'utf8'
    });

    expect(existsSync(outZip)).toBe(true);

    const expectedSha = sha256File(outZip);
    expect(output).toContain(`Included files: ${Object.keys(ALLOWED_FIXTURE_FILES).length}`);
    expect(output).toContain(`SHA-256: ${expectedSha}`);

    const zipEntries = execFileSync('unzip', ['-Z1', outZip], { encoding: 'utf8' })
      .split(/\r?\n/)
      .filter(Boolean)
      .sort();

    expect(zipEntries).toEqual(Object.keys(ALLOWED_FIXTURE_FILES).sort());

    const forbiddenChecks: RegExp[] = [
      /(^|\/)(node_modules|dist|out|\.git|Dovezi|staging|backups|profiles|muntenia-portal|bcr-george|whatsapp-web|selectors-cache)(\/|$)/i,
      /(^|\/)\.DS_Store$/,
      /\.sqlite/i,
      /\.db($|-)/i,
      /\.pdf$/i,
      /\.zip$/i,
      /\.tar\.gz$/i,
      /\.pem$/i,
      /\.key$/i,
      /(^|\/)vault\.bin$/i,
      /(^|\/)Singleton/i,
      /(^|\/)phase0_.*\.json$/i,
      /(^|\/)\.env/i,
      /linked-secret\.ts$/
    ];

    for (const entry of zipEntries) {
      for (const pattern of forbiddenChecks) {
        expect(entry, `Forbidden entry leaked into archive: ${entry}`).not.toMatch(pattern);
      }
    }
  });

  it('excludes an output zip written inside --root and never packs itself', () => {
    writeFixtureTree(rootDir, ALLOWED_FIXTURE_FILES);

    const outZip = join(rootDir, 'self-archive.zip');
    execFileSync('node', [PACK_SCRIPT, '--root', rootDir, '--out', outZip], {
      encoding: 'utf8'
    });

    const zipEntries = execFileSync('unzip', ['-Z1', outZip], { encoding: 'utf8' })
      .split(/\r?\n/)
      .filter(Boolean);

    expect(zipEntries.some((entry) => entry.endsWith('.zip') || entry.endsWith('.zip.tmp'))).toBe(false);
    expect(zipEntries.sort()).toEqual(Object.keys(ALLOWED_FIXTURE_FILES).sort());
  });

  it('fails cleanly when no allowed source files exist', () => {
    writeFixtureTree(rootDir, FORBIDDEN_DECOY_FILES);
    const outZip = join(outDir, 'empty.zip');

    expect(() =>
      execFileSync('node', [PACK_SCRIPT, '--root', rootDir, '--out', outZip], {
        encoding: 'utf8',
        stdio: 'pipe'
      })
    ).toThrow();
    expect(existsSync(outZip)).toBe(false);
  });
});
