import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { loadManifest } from './lib/integrity.mjs';
import { installPdfium } from './lib/pdfium-install.mjs';
import { validateManifest } from './lib/pdfium-provenance.mjs';

const pdfium = validateManifest(loadManifest());

// detect musl libc (Alpine, Void, etc.)
function isMusl() {
  if (process.platform !== 'linux') return false;
  try {
    const ldd = execSync('ldd --version 2>&1 || true', { encoding: 'utf8' });
    return ldd.toLowerCase().includes('musl');
  } catch {
    return (
      existsSync('/lib/ld-musl-x86_64.so.1') ||
      existsSync('/lib/ld-musl-aarch64.so.1') ||
      existsSync('/lib/ld-musl-armhf.so.1')
    );
  }
}

const platform = process.platform;
// support cross-compilation via npm_config_arch (e.g. win32 x64 → arm64)
const arch = process.env.npm_config_arch || process.arch;
const musl = isMusl();
const key = musl ? `${platform}-musl-${arch}` : `${platform}-${arch}`;
const entry = pdfium.targets[key];

if (!entry) {
  console.error(`Unsupported platform: ${key}`);
  console.error(`Supported: ${Object.keys(pdfium.targets).join(', ')}`);
  process.exit(1);
}

const depsDir = join(import.meta.dirname, '..', 'deps', 'pdfium');

await installPdfium(depsDir, pdfium, key);
