import { createHash } from 'node:crypto';
import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { sha256File } from './lib/integrity.mjs';

// This inventory is the public prebuild contract, not inferred from whatever
// the current run happens to upload. Update it when adding/removing a target.
export const targets = [
  'darwin-arm64',
  'darwin-x64',
  'linux-arm',
  'linux-arm64',
  'linux-musl-arm64',
  'linux-musl-x64',
  'linux-ppc64',
  'linux-x64',
  'win32-arm64',
  'win32-x64',
];

export function validateTag(tag, version) {
  if (!/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(tag) || tag !== 'v' + version) {
    throw new Error('Release tag must be v<package.json version>: ' + tag);
  }
}

function requireExact(actual, expected, label) {
  if (
    actual.length !== expected.length ||
    new Set(actual).size !== actual.length ||
    actual.some((value) => !expected.includes(value))
  ) {
    throw new Error(
      'Unexpected ' + label + ': expected ' + expected.join(', ') + '; got ' + actual.join(', '),
    );
  }
}

export function assetName(tag, key) {
  return 'pdfium-' + tag + '-' + key + '.tar.gz';
}

export async function collectInventory(tag, source, output) {
  requireExact(
    readdirSync(source),
    targets.map((key) => 'prebuild-' + key),
    'artifact inventory',
  );
  const files = targets.map((key) => {
    const dir = join(source, 'prebuild-' + key);
    if (!lstatSync(dir).isDirectory()) throw new Error('Not an artifact directory: ' + dir);
    const name = assetName(tag, key);
    requireExact(readdirSync(dir), [name], 'files in ' + dir);
    const path = join(dir, name);
    const stat = lstatSync(path);
    if (!stat.isFile() || !stat.size) throw new Error('Invalid artifact: ' + path);
    return { key, name, path };
  });
  // Must be fresh; never intermingle prior or partially downloaded artifacts.
  mkdirSync(output);
  const pins = {};
  for (const { key, name, path } of files) {
    const dest = join(output, name);
    copyFileSync(path, dest);
    pins[key] = await sha256File(dest);
  }
  return pins;
}

export function validateRelease(tag, pins, release, draft) {
  requireExact(Object.keys(pins), targets, 'manifest keys');
  if (release.tag_name !== tag || release.draft !== draft || release.prerelease !== false) {
    throw new Error('Wrong release tag or publication state');
  }
  if (!draft && release.immutable !== true) {
    throw new Error('Published release is not immutable');
  }
  // GitHub's REST release response can omit assets for immutable releases.
  // The draft must have the complete inventory; public bytes are verified
  // separately after publication even if REST returns an empty asset list.
  if (!draft && Array.isArray(release.assets) && release.assets.length === 0) return;
  requireExact(
    release.assets.map((asset) => asset.name),
    targets.map((key) => assetName(tag, key)),
    'release assets',
  );
  for (const key of targets) {
    const name = assetName(tag, key);
    const asset = release.assets.find((entry) => entry.name === name);
    if (
      !/^[a-f0-9]{64}$/.test(pins[key]) ||
      asset.state !== 'uploaded' ||
      asset.digest !== 'sha256:' + pins[key] ||
      !Number.isSafeInteger(asset.size) ||
      asset.size <= 0
    ) {
      throw new Error('Release asset metadata does not match manifest: ' + name);
    }
  }
}

export async function verifyDownloads(tag, pins, fetchAsset = fetch) {
  requireExact(Object.keys(pins), targets, 'manifest keys');
  for (const key of targets) {
    const name = assetName(tag, key);
    const url =
      'https://github.com/xonaman/nodejs-pdfium-native/releases/download/' + tag + '/' + name;
    let lastError;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        // Use the same anonymous, stable URL as the installer; no token.
        const response = await fetchAsset(url, {
          signal: AbortSignal.timeout(120_000),
        });
        if (!response.ok || !response.body) {
          await response.body?.cancel();
          throw new Error('Download failed: ' + response.status);
        }
        const hash = createHash('sha256');
        for await (const chunk of response.body) hash.update(chunk);
        if (hash.digest('hex') !== pins[key]) throw new Error('SHA-256 mismatch');
        lastError = undefined;
        break;
      } catch (error) {
        lastError = error;
        if (attempt < 2) await sleep(1000 * (attempt + 1));
      }
    }
    if (lastError)
      throw new Error('Public prebuild verification failed: ' + name, {
        cause: lastError,
      });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [mode, tag, first, second] = process.argv.slice(2);
  const root = join(import.meta.dirname, '..');
  const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const manifest = join(root, 'scripts', 'prebuilds.json');
  validateTag(tag, version);
  switch (mode) {
    case 'preflight':
      break;
    case 'prepare': {
      const pins = await collectInventory(tag, first, second);
      writeFileSync(manifest, JSON.stringify(pins, null, 2) + '\n');
      break;
    }
    case 'draft':
    case 'verify': {
      const pins = JSON.parse(readFileSync(manifest, 'utf8'));
      const release = JSON.parse(readFileSync(first, 'utf8'));
      validateRelease(tag, pins, release, mode === 'draft');
      if (mode === 'verify') await verifyDownloads(tag, pins);
      break;
    }
    default:
      throw new Error('Unknown release inventory mode: ' + mode);
  }
}
