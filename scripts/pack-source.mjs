#!/usr/bin/env node
/**
 * Safe source-archive packager for utilitati-muntenia.
 *
 * Usage:
 *   node scripts/pack-source.mjs [--root <dir>] [--out <path>] [--dry-run]
 *
 * Security invariants:
 * - Strict allowlist + denylist excluding build outputs, VCS internals, secrets,
 *   local profiles, databases, PDFs, archives, keys, and user data folders.
 * - Does not follow symlinks.
 * - Built-in pre-pack hygiene check fails closed if any forbidden path slips through.
 * - Invokes `zip` via `execFileSync` with array arguments (never via a shell).
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync
} from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';

const FORBIDDEN_DIR_NAMES = new Set([
  'node_modules',
  'dist',
  'out',
  '.git',
  'dovezi',
  'staging',
  'backups',
  'profiles',
  'muntenia-portal',
  'bcr-george',
  'whatsapp-web',
  'selectors-cache',
  'release',
  'secrets',
  'coverage',
  'tmp-manual'
]);

const FORBIDDEN_BASENAME_PATTERNS = [
  /^\.DS_Store$/,
  /^Thumbs\.db$/i,
  /^vault\.bin$/i,
  /^Singleton/i,
  /^phase0_.*\.json$/i,
  /^\.env(\..+)?$/i,
  /\.sqlite([^/]*)$/i,
  /\.db([^/]*)$/i,
  /\.pdf$/i,
  /\.zip$/i,
  /\.tar\.gz$/i,
  /\.pem$/i,
  /\.key$/i,
  /\.muntenia-backup$/i,
  /\.dmg$/i,
  /\.exe$/i,
  /\.blockmap$/i,
  /\.AppImage$/i,
  /\.log$/i,
  /\.bak$/i
];

const ALLOWED_EXACT_NAMES = new Set([
  '.gitignore',
  '.gitattributes',
  '.editorconfig',
  '.nvmrc',
  '.prettierrc',
  '.eslintrc',
  'LICENSE',
  'NOTICE',
  'Dockerfile',
  'Makefile'
]);

const ALLOWED_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.json',
  '.sig',
  '.md',
  '.yml',
  '.yaml',
  '.toml',
  '.html',
  '.css',
  '.scss',
  '.svg',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.ico',
  '.icns',
  '.txt',
  '.sh',
  '.xml'
]);

function parseArgs(argv) {
  let root = process.cwd();
  let out = undefined;
  let dryRun = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--out') {
      const value = argv[++i];
      if (!value) {
        throw new Error('Missing value for --out');
      }
      out = value;
    } else if (arg === '--root') {
      const value = argv[++i];
      if (!value) {
        throw new Error('Missing value for --root');
      }
      root = value;
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/pack-source.mjs [--root <dir>] [--out <path>] [--dry-run]');
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  const rootDir = resolve(root);
  const outPath = resolve(out ?? join(process.cwd(), 'utilitati-muntenia-source.zip'));
  return { rootDir, outPath, dryRun };
}

function isForbiddenDirName(name) {
  return FORBIDDEN_DIR_NAMES.has(name.toLowerCase());
}

function isForbiddenFileName(name) {
  return FORBIDDEN_BASENAME_PATTERNS.some((re) => re.test(name));
}

function isForbiddenRelativePath(relPosixPath) {
  const segments = relPosixPath.split('/');
  for (let i = 0; i < segments.length - 1; i++) {
    if (isForbiddenDirName(segments[i])) {
      return `forbidden directory "${segments[i]}"`;
    }
  }
  const fileName = segments[segments.length - 1];
  if (isForbiddenDirName(fileName)) {
    return `forbidden directory "${fileName}"`;
  }
  if (isForbiddenFileName(fileName)) {
    return `forbidden filename "${fileName}"`;
  }
  return null;
}

function isAllowedFileName(fileName) {
  if (ALLOWED_EXACT_NAMES.has(fileName)) {
    return true;
  }
  return ALLOWED_EXTENSIONS.has(extname(fileName).toLowerCase());
}

function collectFiles(rootDir) {
  const included = [];
  let totalBytes = 0;
  let excludedCount = 0;

  function walk(absDir, relDir) {
    const entries = readdirSync(absDir).sort((a, b) => a.localeCompare(b));
    for (const entry of entries) {
      const absPath = join(absDir, entry);
      const relPosix = relDir ? `${relDir}/${entry}` : entry;
      const lstat = lstatSync(absPath);

      if (lstat.isSymbolicLink()) {
        excludedCount++;
        continue;
      }

      if (lstat.isDirectory()) {
        if (isForbiddenDirName(entry)) {
          excludedCount++;
          continue;
        }
        walk(absPath, relPosix);
        continue;
      }

      if (!lstat.isFile()) {
        excludedCount++;
        continue;
      }

      if (isForbiddenFileName(entry) || !isAllowedFileName(entry)) {
        excludedCount++;
        continue;
      }

      included.push(relPosix);
      totalBytes += lstat.size;
    }
  }

  walk(rootDir, '');
  return { included, totalBytes, excludedCount };
}

function assertHygiene(files) {
  const violations = [];
  for (const relPosix of files) {
    const reason = isForbiddenRelativePath(relPosix);
    if (reason) {
      violations.push(`${relPosix} (${reason})`);
    }
  }
  if (violations.length > 0) {
    throw new Error(
      `Pre-pack hygiene check FAILED — forbidden entries detected:\n  - ${violations.join('\n  - ')}`
    );
  }
}

function createZipArchive(rootDir, outPath, files) {
  const outDir = dirname(outPath);
  mkdirSync(outDir, { recursive: true });
  const tmpZipPath = join(outDir, `.pack-source-${process.pid}-${Date.now()}.zip.tmp`);
  const inputList = files.join('\n') + '\n';

  try {
    execFileSync('zip', ['-q', '-X', tmpZipPath, '-@'], {
      cwd: rootDir,
      input: inputList,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    renameSync(tmpZipPath, outPath);
  } catch (err) {
    if (existsSync(tmpZipPath)) {
      rmSync(tmpZipPath, { force: true });
    }
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
      throw new Error('The `zip` CLI tool was not found in PATH.');
    }
    throw err;
  }
}

function sha256File(filePath) {
  const hash = createHash('sha256');
  hash.update(readFileSync(filePath));
  return hash.digest('hex');
}

function main() {
  const { rootDir, outPath, dryRun } = parseArgs(process.argv.slice(2));
  if (!existsSync(rootDir) || !statSync(rootDir).isDirectory()) {
    throw new Error(`Root directory does not exist or is not a directory: ${rootDir}`);
  }

  const { included, totalBytes, excludedCount } = collectFiles(rootDir);

  // Second independent line of defense: fail closed if any forbidden path slipped through.
  assertHygiene(included);

  if (dryRun) {
    console.log('Dry run: no archive written.');
    console.log(`Root: ${rootDir}`);
    console.log(`Included files: ${included.length}`);
    console.log(`Total bytes: ${totalBytes}`);
    console.log(`Excluded entries: ${excludedCount}`);
    return;
  }

  if (included.length === 0) {
    throw new Error('No allowed source files found to package.');
  }

  createZipArchive(rootDir, outPath, included);
  const archiveBytes = statSync(outPath).size;
  const digest = sha256File(outPath);

  console.log(`Archive: ${outPath}`);
  console.log(`Included files: ${included.length}`);
  console.log(`Total bytes: ${totalBytes}`);
  console.log(`Excluded entries: ${excludedCount}`);
  console.log(`Archive bytes: ${archiveBytes}`);
  console.log(`SHA-256: ${digest}`);
}

try {
  main();
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
