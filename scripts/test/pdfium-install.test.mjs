import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { hasMatchingPdfium, installPdfium } from '../lib/pdfium-install.mjs';

const key = 'linux-x64';
const dep = {
  version: 'chromium/8206',
  origin: 'https://github.com',
  baseUrl: 'https://github.com/bblanchon/pdfium-binaries/releases/download',
  targets: { [key]: { asset: 'pdfium-linux-x64.tgz', sha256: 'a'.repeat(64) } },
};

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'pdfium-install-test-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const dir = join(root, 'pdfium');
  const calls = [];
  const download = async (url, dest, options) => {
    calls.push({ url, options });
    writeFileSync(dest, 'mock archive');
  };
  const extract = (_archive, dest) => {
    mkdirSync(join(dest, 'include'), { recursive: true });
    mkdirSync(join(dest, 'lib'), { recursive: true });
    writeFileSync(join(dest, 'include', 'fpdfview.h'), 'header');
    writeFileSync(join(dest, 'lib', 'libpdfium.so'), 'library');
  };
  return { dir, calls, download, extract };
}

const pin = { version: dep.version, target: key, sha256: dep.targets[key].sha256 };

test('legacy header-only install is replaced; matching complete pin is reused', async (t) => {
  const f = fixture(t);
  f.extract('', f.dir);
  writeFileSync(join(f.dir, 'obsolete-file'), 'old');
  assert.equal(await installPdfium(f.dir, dep, key, f), true);
  assert.equal(existsSync(join(f.dir, 'obsolete-file')), false);
  assert.deepEqual(JSON.parse(readFileSync(join(f.dir, '.pdfium-pin.json'), 'utf8')), pin);
  assert.equal(f.calls[0].options.expectedSha256, pin.sha256);
  assert.equal(await installPdfium(f.dir, dep, key, f), false);
  assert.equal(f.calls.length, 1);
});

test('changed version, target or digest and missing library all force redownload', async (t) => {
  const f = fixture(t);
  await installPdfium(f.dir, dep, key, f);
  for (const mismatch of [
    { version: 'chromium/8179' },
    { target: 'linux-arm64' },
    { sha256: 'b'.repeat(64) },
  ]) {
    writeFileSync(join(f.dir, '.pdfium-pin.json'), JSON.stringify({ ...pin, ...mismatch }));
    assert.equal(await installPdfium(f.dir, dep, key, f), true);
  }
  rmSync(join(f.dir, 'lib', 'libpdfium.so'));
  assert.equal(await installPdfium(f.dir, dep, key, f), true);
  assert.equal(f.calls.length, 5);
});

test('failed or incomplete extraction never marks the desired pin installed', async (t) => {
  const f = fixture(t);
  const old = { ...pin, version: 'chromium/8179' };
  f.extract('', f.dir);
  writeFileSync(join(f.dir, '.pdfium-pin.json'), JSON.stringify(old));
  await assert.rejects(
    installPdfium(f.dir, dep, key, {
      ...f,
      extract: () => {
        throw new Error('extract failed');
      },
    }),
    /extract failed/,
  );
  assert.equal(hasMatchingPdfium(f.dir, pin), false);
  assert.equal(hasMatchingPdfium(f.dir, old), true);
  await assert.rejects(installPdfium(f.dir, dep, key, { ...f, extract: () => {} }), /Incomplete/);
  assert.equal(hasMatchingPdfium(f.dir, pin), false);
  assert.equal(hasMatchingPdfium(f.dir, old), true);
});
