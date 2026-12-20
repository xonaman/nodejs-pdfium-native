import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { hasMatchingPdfium, installPdfium } from '../lib/pdfium-install.mjs';

// Derive the fixture's header set independently from the native source tree.
// A newly introduced PDFium include must also be validated by the installer.
const srcDir = join(import.meta.dirname, '..', '..', 'src');
const sourceHeaders = [
  ...new Set(
    readdirSync(srcDir, { recursive: true })
      .filter((name) => /\.(?:c|cc|cpp|h|hh|hpp)$/.test(name))
      .flatMap((name) =>
        Array.from(
          readFileSync(join(srcDir, name), 'utf8').matchAll(
            /^\s*#\s*include\s*[<"](fpdf[^>"]+\.h)[>"]/gm,
          ),
          (match) => match[1],
        ),
      ),
  ),
].sort();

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
    for (const header of sourceHeaders) writeFileSync(join(dest, 'include', header), 'header');
    writeFileSync(join(dest, 'lib', 'libpdfium.so'), 'library');
  };
  return { dir, calls, download, extract };
}

const pin = { version: dep.version, target: key, sha256: dep.targets[key].sha256 };

test('legacy unmarked install is replaced; matching complete pin is reused', async (t) => {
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

test('every required native header must exist before a matching pin can be reused', async (t) => {
  const f = fixture(t);
  assert.ok(sourceHeaders.includes('fpdf_catalog.h'));
  await installPdfium(f.dir, dep, key, f);
  for (const header of sourceHeaders) {
    rmSync(join(f.dir, 'include', header));
    assert.equal(hasMatchingPdfium(f.dir, pin), false, header);
    assert.equal(await installPdfium(f.dir, dep, key, f), true, header);
  }
  assert.equal(f.calls.length, sourceHeaders.length + 1);
});

test('missing non-primary header in staged archive never creates an installation marker', async (t) => {
  const f = fixture(t);
  await assert.rejects(
    installPdfium(f.dir, dep, key, {
      ...f,
      extract: (archive, dest) => {
        f.extract(archive, dest);
        rmSync(join(dest, 'include', 'fpdf_catalog.h'));
      },
    }),
    /Incomplete/,
  );
  assert.equal(existsSync(join(f.dir, '.pdfium-pin.json')), false);
  assert.equal(hasMatchingPdfium(f.dir, pin), false);
});

test('empty header or directory masquerading as a header triggers repair', async (t) => {
  const f = fixture(t);
  await installPdfium(f.dir, dep, key, f);
  const header = join(f.dir, 'include', 'fpdf_catalog.h');
  writeFileSync(header, '');
  assert.equal(await installPdfium(f.dir, dep, key, f), true);
  rmSync(header);
  mkdirSync(header);
  assert.equal(await installPdfium(f.dir, dep, key, f), true);
  assert.equal(f.calls.length, 3);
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
