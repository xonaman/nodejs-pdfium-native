import { createHash } from 'node:crypto';
import {
  constants,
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

function isStableTag(tag) {
  return typeof tag === 'string' && /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(tag);
}

export function validateTag(tag, version) {
  if (!isStableTag(tag) || tag !== 'v' + version) {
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
  if (!isStableTag(tag) || !targets.includes(key)) throw new Error('Invalid release asset name');
  return 'pdfium-' + tag + '-' + key + '.tar.gz';
}

export async function collectInventory(tag, source, output) {
  if (!isStableTag(tag)) throw new Error('Invalid release tag');
  // lstat rejects symlinks at the artifact root as well as below it.
  if (!lstatSync(source).isDirectory()) throw new Error('Not an artifact directory: ' + source);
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
    copyFileSync(path, dest, constants.COPYFILE_EXCL);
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

// Only follow the single HTTPS release CDN redirect GitHub uses. Never send
// requests to arbitrary origins, including an unexpected second redirect.
export async function fetchPublicAsset(url, fetchAsset = fetch) {
  const request = new URL(url);
  if (
    request.origin !== 'https://github.com' ||
    request.username ||
    request.password ||
    !request.pathname.startsWith('/xonaman/nodejs-pdfium-native/releases/download/')
  ) {
    throw new Error('Unexpected public download URL');
  }
  const options = { signal: AbortSignal.timeout(120_000), redirect: 'manual' };
  const response = await fetchAsset(
    'https://github.com' + request.pathname + request.search,
    options,
  );
  if (response.status < 300 || response.status >= 400) return response;
  const location = response.headers.get('location');
  await response.body?.cancel();
  if (!location) throw new Error('Missing GitHub download redirect');
  const redirect = new URL(location);
  if (redirect.username || redirect.password)
    throw new Error('Unexpected GitHub download redirect');
  // Use fixed origins and retain the signed path/query exactly. The origin
  // check excludes alternate ports, HTTP, deceptive suffixes and userinfo.
  if (redirect.origin === 'https://release-assets.githubusercontent.com') {
    return fetchAsset(
      'https://release-assets.githubusercontent.com' + redirect.pathname + redirect.search,
      options,
    );
  }
  if (redirect.origin === 'https://objects.githubusercontent.com') {
    return fetchAsset(
      'https://objects.githubusercontent.com' + redirect.pathname + redirect.search,
      options,
    );
  }
  throw new Error('Unexpected GitHub download redirect');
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
        const response = await fetchPublicAsset(url, fetchAsset);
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
  const [mode, inputTag, ...unexpected] = process.argv.slice(2);
  if (unexpected.length) throw new Error('Unexpected release inventory arguments');
  const root = join(import.meta.dirname, '..');
  const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const manifest = join(root, 'scripts', 'prebuilds.json');
  validateTag(inputTag, version);
  // Treat command-line arguments as assertions, not as filesystem or network
  // destinations. The validated package version and checkout paths define both.
  const tag = 'v' + version;
  if (!isStableTag(tag)) throw new Error('Invalid package version');
  const source = join(root, 'artifacts');
  const output = join(root, 'artifacts-ready');
  const metadata = join(root, 'release-metadata.json');
  if (mode !== 'preflight' && !lstatSync(manifest).isFile())
    throw new Error('Invalid checksum manifest file');
  switch (mode) {
    case 'preflight':
      break;
    case 'prepare': {
      const pins = await collectInventory(tag, source, output);
      writeFileSync(manifest, JSON.stringify(pins, null, 2) + '\n');
      break;
    }
    case 'draft':
    case 'verify': {
      const pins = JSON.parse(readFileSync(manifest, 'utf8'));
      if (!lstatSync(metadata).isFile()) throw new Error('Invalid release metadata file');
      const release = JSON.parse(readFileSync(metadata, 'utf8'));
      validateRelease(tag, pins, release, mode === 'draft');
      if (mode === 'verify') await verifyDownloads(tag, pins);
      break;
    }
    default:
      throw new Error('Unknown release inventory mode: ' + mode);
  }
}
