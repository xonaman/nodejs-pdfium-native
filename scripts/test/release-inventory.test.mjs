import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  assetName,
  collectInventory,
  fetchPublicAsset,
  targets,
  validateRelease,
  validateTag,
  verifyDownloads,
} from '../validate-release-inventory.mjs';

const tag = 'v1.2.3';
const digest = (data) => createHash('sha256').update(data).digest('hex');

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'pdfium-inventory-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, 'artifacts');
  const output = join(root, 'ready');
  mkdirSync(source);
  for (const key of targets) {
    const dir = join(source, 'prebuild-' + key);
    mkdirSync(dir);
    writeFileSync(join(dir, assetName(tag, key)), key);
  }
  return { source, output };
}

test('rejects mismatched and malformed release tags', () => {
  validateTag(tag, '1.2.3');
  for (const wrong of ['v1.2.4', '1.2.3', 'v01.2.3', 'v1.2.3-rc.1']) {
    assert.throws(() => validateTag(wrong, '1.2.3'), /Release tag/);
  }
});

test('generates exactly ten matching pins and verifies draft and public release', async (t) => {
  const { source, output } = fixture(t);
  const pins = await collectInventory(tag, source, output);
  assert.deepEqual(pins, Object.fromEntries(targets.map((key) => [key, digest(key)])));
  const release = {
    tag_name: tag,
    draft: true,
    prerelease: false,
    immutable: false,
    assets: targets.map((key) => ({
      name: assetName(tag, key),
      digest: 'sha256:' + pins[key],
      state: 'uploaded',
      size: key.length,
    })),
  };
  validateRelease(tag, pins, release, true);
  assert.throws(() => validateRelease(tag, pins, release, false), /publication state/);
  release.draft = false;
  assert.throws(() => validateRelease(tag, pins, release, false), /not immutable/);
  release.immutable = true;
  validateRelease(tag, pins, release, false);
  validateRelease(tag, pins, { ...release, assets: [] }, false);
  assert.throws(
    () =>
      validateRelease(
        tag,
        pins,
        {
          ...release,
          assets: [release.assets[0], ...release.assets.slice(0, -1)],
        },
        false,
      ),
    /release assets/,
  );
  assert.throws(
    () =>
      validateRelease(
        tag,
        pins,
        {
          ...release,
          draft: true,
          assets: [{ ...release.assets[0], state: 'starter' }, ...release.assets.slice(1)],
        },
        true,
      ),
    /metadata/,
  );
  await verifyDownloads(tag, pins, async (url) => {
    const key = targets.find((target) => url.endsWith('/' + assetName(tag, target)));
    assert.ok(key);
    return new Response(key);
  });
  release.assets[0].digest = 'sha256:' + '0'.repeat(64);
  assert.throws(() => validateRelease(tag, pins, release, false), /metadata/);
  release.assets.pop();
  assert.throws(() => validateRelease(tag, pins, release, false), /release assets/);
});

test('rejects missing artifact directories', async (t) => {
  const { source, output } = fixture(t);
  rmSync(join(source, 'prebuild-' + targets[0]), { recursive: true });
  await assert.rejects(collectInventory(tag, source, output), /artifact inventory/);
});

test('rejects duplicate, wrong-version and extra files', async (t) => {
  const { source, output } = fixture(t);
  writeFileSync(join(source, 'prebuild-' + targets[0], assetName('v0.1.0', targets[0])), 'extra');
  await assert.rejects(collectInventory(tag, source, output), /files in/);
});

test('rejects empty artifacts', async (t) => {
  const { source, output } = fixture(t);
  writeFileSync(join(source, 'prebuild-' + targets[0], assetName(tag, targets[0])), '');
  await assert.rejects(collectInventory(tag, source, output), /Invalid artifact/);
});

test('wrong public download bytes prevent publication', async () => {
  const pins = Object.fromEntries(targets.map((key) => [key, digest(key)]));
  await assert.rejects(
    verifyDownloads(tag, pins, async () => new Response('wrong bytes')),
    /Public prebuild verification failed/,
  );
});

test('unavailable public download URL prevents publication', async () => {
  const pins = Object.fromEntries(targets.map((key) => [key, digest(key)]));
  await assert.rejects(
    verifyDownloads(tag, pins, async () => new Response(null, { status: 404 })),
    /Public prebuild verification failed/,
  );
});

test('rejects tag and platform traversal in asset names', async (t) => {
  for (const bad of ['v1.2.3/../../outside', 'https://example.test', 'v1.2.3%2f..']) {
    assert.throws(() => assetName(bad, targets[0]), /Invalid release asset name/);
  }
  assert.throws(() => assetName(tag, '../outside'), /Invalid release asset name/);
  const { source, output } = fixture(t);
  await assert.rejects(collectInventory('../outside', source, output), /Invalid release tag/);
});

test('rejects symlinks to artifact root, directory, archive and existing output', async (t) => {
  const { source, output } = fixture(t);
  const displaced = source + '-real';
  renameSync(source, displaced);
  symlinkSync(displaced, source, 'dir');
  await assert.rejects(collectInventory(tag, source, output), /Not an artifact directory/);
  rmSync(source);
  renameSync(displaced, source);
  const dir = join(source, 'prebuild-' + targets[0]);
  const displacedDir = source + '-outside';
  renameSync(dir, displacedDir);
  symlinkSync(displacedDir, dir, 'dir');
  await assert.rejects(collectInventory(tag, source, output), /Not an artifact directory/);
  rmSync(dir);
  renameSync(displacedDir, dir);
  const file = join(dir, assetName(tag, targets[0]));
  const displacedFile = source + '-file';
  renameSync(file, displacedFile);
  symlinkSync(displacedFile, file, 'file');
  await assert.rejects(collectInventory(tag, source, output), /Invalid artifact/);
  rmSync(file);
  renameSync(displacedFile, file);
  symlinkSync(source, output, 'dir');
  await assert.rejects(collectInventory(tag, source, output), /EEXIST/);
});

const publicURL =
  'https://github.com/xonaman/nodejs-pdfium-native/releases/download/v1.2.3/pdfium-v1.2.3-darwin-arm64.tar.gz';

test('downloads only from GitHub and its permitted HTTPS release CDN', async () => {
  const urls = [];
  const signed = 'https://release-assets.githubusercontent.com/path?token=a%2Bb';
  const response = await fetchPublicAsset(publicURL, async (url, options) => {
    urls.push(url);
    assert.equal(options.redirect, 'manual');
    return urls.length === 1 ? Response.redirect(signed) : new Response('asset');
  });
  assert.equal(await response.text(), 'asset');
  assert.deepEqual(urls, [publicURL, signed]);
});

test('rejects unexpected redirect origins and does not follow a second redirect', async () => {
  const malicious = [
    'http://release-assets.githubusercontent.com/path',
    'https://release-assets.githubusercontent.com.evil.test/path',
    'https://release-assets.githubusercontent.com:8443/path',
    'https://user@release-assets.githubusercontent.com/path',
    'http://127.0.0.1/path',
  ];
  for (const url of malicious) {
    let count = 0;
    await assert.rejects(
      fetchPublicAsset(publicURL, async () => {
        count++;
        return new Response(null, { status: 302, headers: { location: url } });
      }),
      /Unexpected GitHub download redirect/,
    );
    assert.equal(count, 1);
  }
  let count = 0;
  const response = await fetchPublicAsset(publicURL, async (_url, options) => {
    assert.equal(options.redirect, 'manual');
    count++;
    return Response.redirect(
      count === 1 ? 'https://objects.githubusercontent.com/asset' : 'http://127.0.0.1/',
    );
  });
  assert.equal(response.status, 302);
  assert.equal(count, 2);
  await assert.rejects(
    fetchPublicAsset('https://evil.test/path', async () => assert.fail('No fetch allowed')),
    /Unexpected public download URL/,
  );
});
