// Copied into a temporary consumer by verify-macos-prebuild.mjs.
import assert from 'node:assert/strict';
import { loadDocument } from 'pdfium-native';

// Self-contained one-page PDF with valid byte offsets and a Base14 font.
const stream = 'BT /F1 14 Tf 10 60 Td (Hello PDFium) Tj ET\n';
const objects = [
  '<< /Type /Catalog /Pages 2 0 R >>',
  '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
  '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 120 80] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
  '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream`,
];
let pdf = '%PDF-1.4\n';
const offsets = objects.map((object, index) => {
  const offset = Buffer.byteLength(pdf);
  pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  return offset;
});
const xref = Buffer.byteLength(pdf);
pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
for (const offset of offsets) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;

const doc = await loadDocument(Buffer.from(pdf));
try {
  const page = await doc.getPage(0);
  try {
    assert.match(await page.getText(), /Hello PDFium/);
    const png = await page.render({ scale: 1, format: 'png' });
    assert.ok(Buffer.isBuffer(png));
    assert.deepEqual(png.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    assert.equal(png.readUInt32BE(16), 120);
    assert.equal(png.readUInt32BE(20), 80);
    assert.ok(png.length > 64);
  } finally {
    page.close();
  }
} finally {
  doc.destroy();
}
