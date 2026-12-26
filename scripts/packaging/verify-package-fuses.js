'use strict';

// JB-293: verify that the unpacked Linux and macOS packages carry the same flipped
// Electron fuses as the Windows package (electron-builder.yml `electronFuses` sets them
// for every platform). The Windows-only INTEGRITY/ELECTRONASAR PE check stays in
// verify-windows-package.js, and the macOS Info.plist ElectronAsarIntegrity check lives in
// verify_macos_release.py, which asks this script for the asar header hash.
//
//   node scripts/packaging/verify-package-fuses.js --platform linux|mac [--dist dist] [--target <path>]
//   node scripts/packaging/verify-package-fuses.js --asar-hash <app.asar>

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const asar = require('@electron/asar');
const { FuseV1Options, FuseVersion, getCurrentFuseWire } = require('@electron/fuses');

const FUSE_ENABLE = '1'.charCodeAt(0);
const FUSE_DISABLE = '0'.charCodeAt(0);

const EXPECTED_FUSES = Object.freeze([
  ['RunAsNode', FuseV1Options.RunAsNode, FUSE_ENABLE],
  ['EnableNodeOptionsEnvironmentVariable', FuseV1Options.EnableNodeOptionsEnvironmentVariable, FUSE_DISABLE],
  ['EnableNodeCliInspectArguments', FuseV1Options.EnableNodeCliInspectArguments, FUSE_DISABLE],
  ['EnableEmbeddedAsarIntegrityValidation', FuseV1Options.EnableEmbeddedAsarIntegrityValidation, FUSE_ENABLE],
  ['OnlyLoadAppFromAsar', FuseV1Options.OnlyLoadAppFromAsar, FUSE_ENABLE],
]);

// Unpacked output of `electron-builder --dir`, as [directory, ...executable names]: the Linux
// executable (`executableName: jenny` in electron-builder.yml; `Jenny` is the fallback spelling)
// or the .app bundle, which @electron/fuses resolves to the Electron Framework binary that
// holds the fuse wire.
const TARGET_CANDIDATES = Object.freeze({
  linux: [
    ['linux-unpacked', 'jenny', 'Jenny'],
    ['linux-arm64-unpacked', 'jenny', 'Jenny'],
  ],
  mac: [
    ['mac', 'Jenny.app'],
    ['mac-arm64', 'Jenny.app'],
    ['mac-universal', 'Jenny.app'],
  ],
});

function computeAsarHeaderSha256(asarPath) {
  const raw = asar.getRawHeader(asarPath);
  return crypto.createHash('sha256').update(raw.headerString).digest('hex');
}

async function verifyElectronFuses(targetPath) {
  const fuseWire = await getCurrentFuseWire(targetPath);
  if (!fuseWire || fuseWire.version !== FuseVersion.V1) {
    throw new Error(`Missing Electron V1 fuse wire in ${targetPath}`);
  }
  for (const [label, option, expectedState] of EXPECTED_FUSES) {
    if (fuseWire[option] !== expectedState) {
      throw new Error(
        `Electron fuse ${label} mismatch in ${targetPath}: got ${fuseWire[option]}, expected ${expectedState}`,
      );
    }
  }
}

function resolveUnpackedTarget(platform, distDir) {
  const candidates = TARGET_CANDIDATES[platform];
  if (!candidates) {
    throw new Error(`Unsupported platform ${platform}; expected linux or mac`);
  }
  const paths = [];
  const matches = [];
  for (const [directory, ...names] of candidates) {
    const options = names.map((name) => path.join(distDir, directory, name));
    paths.push(options[0]);
    // Per directory the first spelling that exists wins: Windows file systems fold case.
    const found = options.find((candidate) => fs.existsSync(candidate));
    if (found) matches.push(found);
  }
  if (matches.length === 0) {
    throw new Error(`unable to locate the packaged ${platform} app; expected one of: ${paths.join(', ')}`);
  }
  if (matches.length > 1) {
    throw new Error(`ambiguous packaged ${platform} app: ${matches.join(', ')}`);
  }
  return matches[0];
}

function parseArgs(argv) {
  const options = { platform: null, dist: path.resolve(process.cwd(), 'dist'), target: null, asarHash: null };
  const flags = { '--platform': 'platform', '--dist': 'dist', '--target': 'target', '--asar-hash': 'asarHash' };
  for (let i = 0; i < argv.length; i += 1) {
    const key = flags[argv[i]];
    if (!key || !argv[i + 1]) {
      throw new Error(`Unknown or incomplete argument ${argv[i]}`);
    }
    options[key] = key === 'platform' ? argv[i + 1] : path.resolve(argv[i + 1]);
    i += 1;
  }
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.asarHash) {
    process.stdout.write(`${computeAsarHeaderSha256(options.asarHash)}\n`);
    return;
  }
  if (!options.platform) {
    throw new Error('Pass --platform linux|mac or --asar-hash <app.asar>');
  }
  const target = options.target || resolveUnpackedTarget(options.platform, options.dist);
  await verifyElectronFuses(target);
  process.stdout.write(`PASS: ${options.platform} package Electron fuses verified (${target})\n`);
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`FAIL: package fuse verification: ${error && error.message ? error.message : error}\n`);
    process.exit(1);
  });
}

module.exports = {
  EXPECTED_FUSES,
  computeAsarHeaderSha256,
  resolveUnpackedTarget,
  verifyElectronFuses,
};
