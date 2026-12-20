/** Check and refresh the locally extracted PDFium dependency. */
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { downloadFile, extractTarball } from './integrity.mjs';

const PIN_FILE = '.pdfium-pin.json';

// The PDFium C headers used by src/ (including their PDFium header dependencies).
// The installer regression tests check this contract against the native sources.
const REQUIRED_HEADERS = [
  'fpdf_annot.h',
  'fpdf_attachment.h',
  'fpdf_catalog.h',
  'fpdf_doc.h',
  'fpdf_edit.h',
  'fpdf_flatten.h',
  'fpdf_formfill.h',
  'fpdf_javascript.h',
  'fpdf_ppo.h',
  'fpdf_save.h',
  'fpdf_signature.h',
  'fpdf_structtree.h',
  'fpdf_text.h',
  'fpdf_transformpage.h',
  'fpdfview.h',
];

function completeInstall(dir, key) {
  const required = REQUIRED_HEADERS.map((header) => join('include', header));
  if (key.startsWith('win32-')) required.push('bin/pdfium.dll', 'lib/pdfium.dll.lib');
  else if (key.startsWith('darwin-')) required.push('lib/libpdfium.dylib');
  else if (key.startsWith('linux-')) required.push('lib/libpdfium.so');
  else return false;
  return required.every((file) => {
    const stat = statSync(join(dir, file), { throwIfNoEntry: false });
    return stat?.isFile() && stat.size > 0;
  });
}

export function hasMatchingPdfium(dir, pin) {
  try {
    const installed = JSON.parse(readFileSync(join(dir, PIN_FILE), 'utf8'));
    return (
      installed.version === pin.version &&
      installed.target === pin.target &&
      installed.sha256 === pin.sha256 &&
      completeInstall(dir, pin.target)
    );
  } catch {
    // Includes installs from before the pin marker was introduced.
    return false;
  }
}

/**
 * A marker is written only after a checksum-verified download and complete
 * extraction into a fresh staging directory. Never overlay a different or
 * partially extracted version on top of existing files.
 */
export async function installPdfium(
  depsDir,
  dep,
  key,
  { download = downloadFile, extract = extractTarball } = {},
) {
  const entry = dep.targets[key];
  if (!entry || !/^[a-f0-9]{64}$/.test(entry.sha256)) {
    throw new Error(`Invalid or missing PDFium pin: ${key}`);
  }
  const pin = { version: dep.version, target: key, sha256: entry.sha256 };
  if (hasMatchingPdfium(depsDir, pin)) {
    console.log(`PDFium ${pin.version} for ${key} already downloaded, skipping.`);
    return false;
  }

  const parent = dirname(depsDir);
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, '.pdfium-download-'));
  const archive = join(dir, 'archive.tgz');
  const staged = join(dir, 'extracted');
  try {
    const url = `${dep.baseUrl}/${encodeURIComponent(dep.version)}/${encodeURIComponent(entry.asset)}`;
    console.log(`Downloading PDFium ${pin.version} for ${key}...`);
    await download(url, archive, { expectedSha256: entry.sha256, allowedOrigin: dep.origin });
    console.log('Checksum verified. Extracting...');
    extract(archive, staged);
    if (!completeInstall(staged, key)) {
      throw new Error(`Incomplete PDFium archive for ${key}`);
    }
    writeFileSync(join(staged, PIN_FILE), `${JSON.stringify(pin, null, 2)}\n`, { flag: 'wx' });
    rmSync(depsDir, { recursive: true, force: true });
    renameSync(staged, depsDir);
    console.log(`PDFium installed to ${depsDir}`);
    return true;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
