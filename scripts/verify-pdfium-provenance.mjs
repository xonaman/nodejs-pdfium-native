import { loadManifest } from './lib/integrity.mjs';
import { verifyPdfium } from './lib/pdfium-provenance.mjs';

// Fail closed on any missing/mismatched asset, untrusted signer or verifier
// error. All targets are always checked, independent of the runner platform.
const { pdfium } = loadManifest();
const targets = await verifyPdfium(pdfium);
console.log(`All ${Object.keys(targets).length} PDFium provenance checks passed.`);
