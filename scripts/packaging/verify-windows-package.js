'use strict';

// JB-082: verify that a packaged Windows build carries both the flipped
// Electron fuses and the matching INTEGRITY/ELECTRONASAR PE resource for
// resources\app.asar. Without that PE resource, enableEmbeddedAsarIntegrityValidation
// makes Jenny.exe fail immediately at startup.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const asar = require('@electron/asar');
const { FuseV1Options, FuseVersion, getCurrentFuseWire } = require('@electron/fuses');
const { NtExecutable, NtExecutableResource } = require('resedit');

const FUSE_ENABLE = '1'.charCodeAt(0);
const FUSE_DISABLE = '0'.charCodeAt(0);

const EXPECTED_FUSES = Object.freeze([
  ['RunAsNode', FuseV1Options.RunAsNode, FUSE_ENABLE],
  ['EnableNodeOptionsEnvironmentVariable', FuseV1Options.EnableNodeOptionsEnvironmentVariable, FUSE_DISABLE],
  ['EnableNodeCliInspectArguments', FuseV1Options.EnableNodeCliInspectArguments, FUSE_DISABLE],
  ['EnableEmbeddedAsarIntegrityValidation', FuseV1Options.EnableEmbeddedAsarIntegrityValidation, FUSE_ENABLE],
  ['OnlyLoadAppFromAsar', FuseV1Options.OnlyLoadAppFromAsar, FUSE_ENABLE],
]);

function computeAsarHeaderSha256(asarPath) {
  const raw = asar.getRawHeader(asarPath);
  return crypto.createHash('sha256').update(raw.headerString).digest('hex');
}

function readEmbeddedAsarIntegrity(executablePath) {
  const buffer = fs.readFileSync(executablePath);
  // Signed Windows binaries carry a PE Certificate table; ignoreCert allows read-only
  // resource inspection after Authenticode / Azure Artifact Signing runs.
  const executable = NtExecutable.from(buffer, { ignoreCert: true });
  const resource = NtExecutableResource.from(executable);
  const entry = resource.entries.find(
    (item) => String(item.type).toUpperCase() === 'INTEGRITY'
      && String(item.id).toUpperCase() === 'ELECTRONASAR',
  );
  if (!entry || !entry.bin) {
    throw new Error(`Missing INTEGRITY/ELECTRONASAR resource in ${executablePath}`);
  }
  const text = Buffer.from(entry.bin).toString('utf8');
  const parsed = JSON.parse(text);
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error(`INTEGRITY/ELECTRONASAR resource is empty in ${executablePath}`);
  }
  return parsed;
}

async function verifyWindowsPackage(unpackedDir, { executableName = 'Jenny.exe' } = {}) {
  const exePath = path.join(unpackedDir, executableName);
  const asarPath = path.join(unpackedDir, 'resources', 'app.asar');
  if (!fs.existsSync(exePath)) {
    throw new Error(`Packaged Windows executable missing at ${exePath}`);
  }
  if (!fs.existsSync(asarPath)) {
    throw new Error(`Packaged app.asar missing at ${asarPath}`);
  }

  const expectedHash = computeAsarHeaderSha256(asarPath);
  const integrityEntries = readEmbeddedAsarIntegrity(exePath);
  const match = integrityEntries.find(
    (item) => item && typeof item.file === 'string'
      && path.win32.normalize(item.file).toLowerCase() === 'resources\\app.asar',
  );
  if (!match) {
    throw new Error(`INTEGRITY/ELECTRONASAR has no resources\\app.asar entry in ${exePath}`);
  }
  if (String(match.alg || '').toUpperCase() !== 'SHA256') {
    throw new Error(`Unexpected ASAR integrity algorithm ${match.alg} in ${exePath}`);
  }
  if (String(match.value || '').toLowerCase() !== expectedHash.toLowerCase()) {
    throw new Error(
      `ASAR integrity hash mismatch in ${exePath}: embedded=${match.value} actual=${expectedHash}`,
    );
  }

  const fuseWire = await getCurrentFuseWire(exePath);
  if (!fuseWire || fuseWire.version !== FuseVersion.V1) {
    throw new Error(`Missing Electron V1 fuse wire in ${exePath}`);
  }
  for (const [label, option, expectedState] of EXPECTED_FUSES) {
    if (fuseWire[option] !== expectedState) {
      throw new Error(
        `Electron fuse ${label} mismatch in ${exePath}: got ${fuseWire[option]}, expected ${expectedState}`,
      );
    }
  }
  return { ok: true, asarHash: expectedHash, exePath, asarPath };
}

function parseArgs(argv) {
  let distDir = path.resolve(process.cwd(), 'dist');
  let unpackedDir = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--dist' && argv[i + 1]) {
      distDir = path.resolve(argv[i + 1]);
      i += 1;
    } else if (argv[i] === '--unpacked' && argv[i + 1]) {
      unpackedDir = path.resolve(argv[i + 1]);
      i += 1;
    }
  }
  return unpackedDir || path.join(distDir, 'win-unpacked');
}

async function main() {
  const unpackedDir = parseArgs(process.argv.slice(2));
  const result = await verifyWindowsPackage(unpackedDir);
  process.stdout.write(
    `PASS: Windows package fuses and INTEGRITY/ELECTRONASAR verified (${result.asarHash.slice(0, 12)})\n`,
  );
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`FAIL: Windows package verification: ${error && error.message ? error.message : error}\n`);
    process.exit(1);
  });
}

module.exports = {
  EXPECTED_FUSES,
  computeAsarHeaderSha256,
  readEmbeddedAsarIntegrity,
  verifyWindowsPackage,
};
