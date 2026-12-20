import { parseArgs } from 'node:util';
import { loadManifest } from './lib/integrity.mjs';
import { validateManifest, verifyPdfium } from './lib/pdfium-provenance.mjs';

// Fail closed on unknown dependencies, downgrades, missing/mismatched assets,
// untrusted signers and verifier errors. Workflows pass a trusted baseline.
const { values } = parseArgs({ options: { baseline: { type: 'string' } } });
if (process.env.GITHUB_ACTIONS === 'true' && !values.baseline) {
  throw new Error('A trusted PDFium baseline is required in GitHub Actions');
}
const pdfium = validateManifest(loadManifest());
const targets = await verifyPdfium(pdfium, { baseline: values.baseline });
console.log(`All ${Object.keys(targets).length} PDFium provenance checks passed.`);
