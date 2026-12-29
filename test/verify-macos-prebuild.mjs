// Exercise a local release candidate, not an already published package. No
// install lifecycle scripts, source-build fallback, or publication is allowed.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { extractTarball, sha256File } from '../scripts/lib/integrity.mjs';

const [archiveArg, arch] = process.argv.slice(2);
assert.ok(
  archiveArg && ['x64', 'arm64'].includes(arch),
  'usage: verify-macos-prebuild.mjs <tar.gz> <x64|arm64>',
);
assert.equal(process.platform, 'darwin');
assert.equal(process.arch, arch, 'Node must run natively on the target architecture');
const expected = arch === 'x64' ? 'x86_64' : 'arm64';
const host = execFileSync('uname', ['-m'], { encoding: 'utf8' }).trim();
assert.equal(host, expected);
if (process.env.RUNNER_ARCH) {
  assert.equal(process.env.RUNNER_ARCH, arch === 'x64' ? 'X64' : 'ARM64');
}
const root = resolve(import.meta.dirname, '..');
const archive = resolve(archiveArg);
const addon = 'build/Release/pdfium.node';
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const pinKey = `darwin-${arch}`;
assert.equal(basename(archive), `pdfium-v${pkg.version}-${pinKey}.tar.gz`);

function checkArchitecture(file) {
  const actual = execFileSync('lipo', ['-archs', file], { encoding: 'utf8' }).trim();
  assert.equal(actual, expected, `Unexpected architecture in ${file}`);
  console.log(`${file}: ${actual}`);
}

// Darwin release archives contain only the addon and all bundled dylibs.
const releaseDir = 'build/Release';
const files = [
  'pdfium.node',
  ...readdirSync(join(root, releaseDir))
    .filter((file) => file.endsWith('.dylib'))
    .sort(),
];
assert.ok(files.includes('libpdfium.dylib'), 'bundled PDFium library missing');

function checkBundle(dir) {
  const bundle = join(dir, releaseDir);
  for (const file of files) {
    checkArchitecture(join(bundle, file));
    const links = execFileSync('otool', ['-L', join(bundle, file)], { encoding: 'utf8' });
    console.log(links);
    const dependencies = links
      .trim()
      .split('\n')
      .slice(1)
      .map((line) => line.trim().split(' (')[0]);
    if (file === 'pdfium.node') {
      assert.ok(
        dependencies.includes('@loader_path/libpdfium.dylib'),
        'PDFium must resolve beside its addon',
      );
    }
    if (file === 'libpdfium.dylib') {
      assert.equal(
        dependencies[0],
        '@loader_path/libpdfium.dylib',
        'unexpected PDFium install name',
      );
    }
    for (const dependency of dependencies) {
      if (dependency.startsWith('/usr/lib/') || dependency.startsWith('/System/Library/')) continue;
      assert.ok(dependency.startsWith('@loader_path/'), `Unexpected load path: ${dependency}`);
      assert.ok(
        files.includes(dependency.slice('@loader_path/'.length)),
        `Missing bundled dependency: ${dependency}`,
      );
    }
  }
}

checkBundle(root);

const temp = mkdtempSync(join(tmpdir(), 'pdfium-prebuild-'));
const manifest = join(root, 'scripts', 'prebuilds.json');
const originalManifest = readFileSync(manifest);
try {
  const extracted = join(temp, 'extracted');
  extractTarball(archive, extracted);
  assert.deepEqual(readdirSync(join(extracted, releaseDir)).sort(), [...files].sort());
  checkBundle(extracted);
  const expectedHashes = new Map();
  for (const file of files) {
    const expectedHash = await sha256File(join(root, releaseDir, file));
    expectedHashes.set(file, expectedHash);
    assert.equal(await sha256File(join(extracted, releaseDir, file)), expectedHash);
  }

  // Compile the public JS API and pack the local candidate with its archive pin,
  // just as the release job does. Restore the checkout manifest even on failure.
  execFileSync('npm', ['run', 'build:ts'], { cwd: root, stdio: 'inherit' });
  let packed;
  try {
    writeFileSync(
      manifest,
      JSON.stringify({ [pinKey]: await sha256File(archive) }, null, 2) + '\n',
    );
    const output = execFileSync(
      'npm',
      ['pack', '--ignore-scripts', '--json', '--pack-destination', temp],
      { cwd: root, encoding: 'utf8' },
    );
    packed = join(temp, JSON.parse(output)[0].filename);
  } finally {
    writeFileSync(manifest, originalManifest);
  }
  const consumer = join(temp, 'consumer');
  // --ignore-scripts ensures the installer cannot download an earlier release
  // or silently compile a fallback.
  mkdirSync(consumer);
  writeFileSync(
    join(consumer, 'package.json'),
    '{"name":"prebuild-smoke","version":"1.0.0","private":true}\n',
  );
  execFileSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', packed], {
    cwd: consumer,
    stdio: 'inherit',
  });
  const installed = join(consumer, 'node_modules', pkg.name);
  assert.ok(!existsSync(join(installed, addon)), 'unexpected addon before extraction');
  const pins = JSON.parse(readFileSync(join(installed, 'scripts', 'prebuilds.json'), 'utf8'));
  const integrity = await import(
    pathToFileURL(join(installed, 'scripts', 'lib', 'integrity.mjs')).href
  );
  assert.equal(
    (await integrity.verifyPrebuild(archive, pinKey, pins)).ok,
    true,
    'archive pin mismatch',
  );
  integrity.extractTarball(archive, installed);
  for (const file of files) {
    assert.equal(
      await sha256File(join(installed, releaseDir, file)),
      expectedHashes.get(file),
      'installed binary differs from archive',
    );
  }
  checkBundle(installed);

  // Resolve the public import from a clean consumer, not from this checkout.
  const smoke = readFileSync(join(root, 'test', 'smoke-prebuild.mjs'));
  const entry = join(consumer, 'smoke.mjs');
  writeFileSync(entry, smoke);
  execFileSync(process.execPath, [entry], { cwd: consumer, stdio: 'inherit' });
  console.log(`Verified ${pinKey} release archive and installed public import`);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
