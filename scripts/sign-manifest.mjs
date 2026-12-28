#!/usr/bin/env node
/**
 * Ed25519 manifest signing helper.
 *
 * Usage:
 *   1. Generate a keypair outside the repo:
 *      node scripts/sign-manifest.mjs --keygen /path/outside/repo/manifest-private.pem
 *      (Copy the printed public key PEM into src/shared/selector-schema.ts)
 *   2. Sign selectors/muntenia-v1.json:
 *      node scripts/sign-manifest.mjs --sign /path/outside/repo/manifest-private.pem selectors/muntenia-v1.json
 *   3. Verify:
 *      node scripts/sign-manifest.mjs --verify /path/to/public.pem selectors/muntenia-v1.json selectors/muntenia-v1.json.sig
 */

import { generateKeyPairSync, sign, verify } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const args = process.argv.slice(2);
const mode = args[0];

if (mode === '--keygen') {
  const privOut = args[1];
  if (!privOut) {
    console.error('Usage: node scripts/sign-manifest.mjs --keygen <privateKeyOutPath>');
    process.exit(1);
  }
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const privPem = privateKey.export({ format: 'pem', type: 'pkcs8' });
  const pubPem = publicKey.export({ format: 'pem', type: 'spki' });
  writeFileSync(resolve(privOut), privPem, { mode: 0o600 });
  console.log('Private key written outside repo to:', resolve(privOut));
  console.log('Public key PEM (embed in src/shared/selector-schema.ts):');
  console.log(pubPem);
} else if (mode === '--sign') {
  const privPath = args[1];
  const manifestPath = args[2] ?? 'selectors/muntenia-v1.json';
  const sigPath = args[3] ?? `${manifestPath}.sig`;
  if (!privPath) {
    console.error('Usage: node scripts/sign-manifest.mjs --sign <privateKeyPath> [manifestPath] [sigPath]');
    process.exit(1);
  }
  const privPem = readFileSync(resolve(privPath), 'utf8');
  const content = readFileSync(resolve(manifestPath));
  const signature = sign(null, content, privPem).toString('base64');
  writeFileSync(resolve(sigPath), signature + '\n', 'utf8');
  console.log('Signed:', resolve(manifestPath), '->', resolve(sigPath));
} else if (mode === '--verify') {
  const pubPath = args[1];
  const manifestPath = args[2] ?? 'selectors/muntenia-v1.json';
  const sigPath = args[3] ?? `${manifestPath}.sig`;
  if (!pubPath) {
    console.error('Usage: node scripts/sign-manifest.mjs --verify <publicKeyPath> [manifestPath] [sigPath]');
    process.exit(1);
  }
  const pubPem = readFileSync(resolve(pubPath), 'utf8');
  const content = readFileSync(resolve(manifestPath));
  const signature = Buffer.from(readFileSync(resolve(sigPath), 'utf8').trim(), 'base64');
  const ok = verify(null, content, pubPem, signature);
  if (!ok) {
    console.error('Signature verification FAILED');
    process.exit(1);
  }
  console.log('Signature verification OK');
} else {
  console.error('Unknown flag. Use --keygen, --sign, or --verify.');
  process.exit(1);
}
