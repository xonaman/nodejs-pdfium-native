/**
 * Update the PDFium pin only after verifying all release assets and their
 * SLSA build provenance. New native dependencies require their own trust policy;
 * do not fall back to trust-on-first-download for unknown dependencies.
 */
import { appendFileSync, readFileSync, renameSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  CHECKSUM_SOURCE,
  fetchPdfiumRelease,
  validatePdfium,
  verifyPdfium,
} from './lib/pdfium-provenance.mjs';

const manifestPath = join(import.meta.dirname, 'native-deps.json');
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
if (Object.keys(manifest).length !== 1 || !manifest.pdfium) {
  throw new Error('An explicit provenance policy is required for each native dependency');
}
const dep = manifest.pdfium;
validatePdfium(dep);
const release = await fetchPdfiumRelease();
const tag = release.tag_name;

if (tag === dep.version) {
  console.log(`PDFium is up to date (${tag}).`);
} else {
  if (BigInt(tag.split('/')[1]) <= BigInt(dep.version.split('/')[1])) {
    throw new Error(`Refusing a PDFium downgrade: ${dep.version} -> ${tag}`);
  }
  const candidate = { ...dep, version: tag };
  candidate.targets = await verifyPdfium(candidate, { release, comparePins: false });
  candidate.checksumSource = CHECKSUM_SOURCE;

  // Commit the new pins atomically only after every target has passed.
  const tempPath = `${manifestPath}.${process.pid}.tmp`;
  try {
    writeFileSync(tempPath, `${JSON.stringify({ pdfium: candidate }, null, 2)}\n`, { flag: 'wx' });
    renameSync(tempPath, manifestPath);
  } finally {
    rmSync(tempPath, { force: true });
  }
  const summary = `- **pdfium**: \`${dep.version}\` → \`${tag}\``;
  console.log(summary);
  if (process.env.GITHUB_OUTPUT) {
    const body = [
      'Automated native dependency update.',
      '',
      summary,
      '',
      'All PDFium assets passed immutable release and Sigstore SLSA provenance verification.',
    ].join('\n');
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `changed=true\nbody<<PR_BODY_EOF\n${body}\nPR_BODY_EOF\n`,
    );
  }
}
