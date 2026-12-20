/**
 * Maintainer/CI-only trust policy for bblanchon/pdfium-binaries.
 * Never execute or extract the archives here. The installer continues to use
 * the reviewed SHA-256 pins and does not require the GitHub CLI.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { downloadFile, sha256File } from './integrity.mjs';

const REPO = 'bblanchon/pdfium-binaries';
// Stable GitHub identities, also present in the verified certificate.
const REPO_ID = '103962638';
const OWNER_ID = '5462433';
const ORIGIN = 'https://github.com';
const BASE_URL = `${ORIGIN}/${REPO}/releases/download`;
const REF = 'refs/heads/master';
const IDENTITY = `${ORIGIN}/${REPO}/.github/workflows/build-all.yml@${REF}`;
const PREDICATE = 'https://slsa.dev/provenance/v1';
const BUNDLE = 'pdfium-attestation.json';
const SHA256 = /^[a-f0-9]{64}$/;
const TAG = /^chromium\/[0-9]+$/;

// Trust policy is independent of the manifest; an omitted or substituted target
// must not silently reduce the set of checked release assets.
const TARGETS = {
  'darwin-arm64': 'pdfium-mac-arm64.tgz',
  'darwin-x64': 'pdfium-mac-x64.tgz',
  'linux-x64': 'pdfium-linux-x64.tgz',
  'linux-arm64': 'pdfium-linux-arm64.tgz',
  'linux-arm': 'pdfium-linux-arm.tgz',
  'linux-ppc64': 'pdfium-linux-ppc64.tgz',
  'linux-musl-x64': 'pdfium-linux-musl-x64.tgz',
  'linux-musl-arm64': 'pdfium-linux-musl-arm64.tgz',
  'win32-x64': 'pdfium-win-x64.tgz',
  'win32-arm64': 'pdfium-win-arm64.tgz',
};

export const CHECKSUM_SOURCE =
  'Required: Sigstore SLSA build provenance (pdfium-attestation.json) and immutable GitHub release attestation';

export function validatePdfium(dep) {
  if (
    dep?.origin !== ORIGIN ||
    dep.baseUrl !== BASE_URL ||
    !TAG.test(dep.version) ||
    Object.keys(dep.targets ?? {}).length !== Object.keys(TARGETS).length
  ) {
    throw new Error('Unexpected PDFium manifest source, version or target count');
  }
  for (const [key, asset] of Object.entries(TARGETS)) {
    const target = dep.targets[key];
    if (target?.asset !== asset || !SHA256.test(target.sha256)) {
      throw new Error(`Invalid or missing PDFium pin: ${key}`);
    }
  }
}

// Independent minimum for local verification. CI and releases additionally
// supply a baseline from trusted repository history, not the candidate pin.
export const MIN_PDFIUM_VERSION = 'chromium/8206';

export function validateManifest(manifest) {
  if (
    !manifest ||
    typeof manifest !== 'object' ||
    Array.isArray(manifest) ||
    Object.keys(manifest).length !== 1 ||
    !Object.hasOwn(manifest, 'pdfium')
  ) {
    throw new Error('An explicit provenance policy is required for each native dependency');
  }
  validatePdfium(manifest.pdfium);
  return manifest.pdfium;
}

export function assertMinimumPdfiumVersion(version, baseline = MIN_PDFIUM_VERSION) {
  if (
    typeof version !== 'string' ||
    typeof baseline !== 'string' ||
    !TAG.test(version) ||
    !TAG.test(baseline)
  ) {
    throw new Error('Invalid PDFium version or trusted baseline');
  }
  const value = BigInt(version.split('/')[1]);
  if (value < BigInt(baseline.split('/')[1]) || value < BigInt(MIN_PDFIUM_VERSION.split('/')[1])) {
    throw new Error(
      `Refusing a PDFium downgrade: ${version} (baseline ${baseline}, minimum ${MIN_PDFIUM_VERSION})`,
    );
  }
}

export function validateRelease(release, tag) {
  if (
    !TAG.test(tag) ||
    release?.tag_name !== tag ||
    release.immutable !== true ||
    release.draft !== false ||
    release.prerelease !== false ||
    !/^[a-f0-9]{40}$/.test(release.target_commitish ?? '') ||
    !Array.isArray(release.assets)
  ) {
    throw new Error(`Expected immutable, stable PDFium release at ${tag} with a full commit SHA`);
  }
}

export async function fetchPdfiumRelease(tag) {
  if (tag !== undefined && !TAG.test(tag)) throw new Error('Invalid PDFium release tag');
  const endpoint = tag === undefined ? 'latest' : `tags/${encodeURIComponent(tag)}`;
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  const res = await fetch(`https://api.github.com/repos/${REPO}/releases/${endpoint}`, {
    headers: {
      accept: 'application/vnd.github+json',
      'user-agent': 'pdfium-provenance',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    redirect: 'error',
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`PDFium release lookup failed: HTTP ${res.status}`);
  const release = await res.json();
  validateRelease(release, tag ?? release.tag_name);
  return release;
}

function gitHubCli(args) {
  return execFileSync('gh', args, {
    encoding: 'utf8',
    env: { ...process.env, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1' },
    timeout: 120000,
    maxBuffer: 8 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
}

// 2.102.0 fixes, among others, incomplete signer-workflow matching and
// case-insensitive source-ref matching. Do not silently use older verifiers.
export function requireVerifier(runGh = gitHubCli) {
  const match = /^gh version (\d+)\.(\d+)\.(\d+)(?:\s|$)/.exec(runGh(['--version']));
  if (!match || Number(match[1]) < 2 || (Number(match[1]) === 2 && Number(match[2]) < 102)) {
    throw new Error('GitHub CLI >= 2.102.0 is required for provenance verification');
  }
}

function releaseDigest(release, asset) {
  const entries = release.assets.filter((entry) => entry.name === asset);
  const digest = entries[0]?.digest;
  if (
    entries.length !== 1 ||
    entries[0].state !== 'uploaded' ||
    !/^sha256:[a-f0-9]{64}$/.test(digest)
  ) {
    throw new Error(`Missing or invalid release asset digest: ${asset}`);
  }
  return digest.slice('sha256:'.length);
}

// Only use statements returned by a successful cryptographic verification.
// A digest alone could match a differently named subject; require the exact
// asset name and digest in the verified in-toto SLSA statement.
export function verifiedSubject(output, asset, digest) {
  const results = JSON.parse(output);
  if (!Array.isArray(results)) throw new Error('Unexpected gh attestation output');
  for (const result of results) {
    const statement = result.verificationResult?.statement;
    const certificate = result.verificationResult?.signature?.certificate;
    if (
      certificate?.sourceRepositoryIdentifier !== REPO_ID ||
      certificate.sourceRepositoryOwnerIdentifier !== OWNER_ID ||
      statement?._type !== 'https://in-toto.io/Statement/v1' ||
      statement.predicateType !== PREDICATE ||
      !Array.isArray(statement.subject)
    ) {
      continue;
    }
    const matches = statement.subject.filter((subject) => subject.name === asset);
    if (matches.length === 1 && matches[0].digest?.sha256 === digest) return digest;
  }
  throw new Error(`No verified SLSA subject for ${asset} with SHA-256 ${digest}`);
}

/**
 * Verify every target against BOTH attestations: GitHub's immutable-release
 * attestation binds the bytes to the requested tag; the upstream SLSA bundle
 * identifies the build workflow and its source commit (not the PDFium source
 * commit). The returned pins are derived only from verified subjects.
 *
 * The second parameter supplies test doubles in offline unit tests only.
 */
export async function verifyPdfium(
  dep,
  {
    release,
    baseline = MIN_PDFIUM_VERSION,
    comparePins = true,
    runGh = gitHubCli,
    download = downloadFile,
  } = {},
) {
  validatePdfium(dep);
  assertMinimumPdfiumVersion(dep.version, baseline);
  requireVerifier(runGh);
  release ??= await fetchPdfiumRelease(dep.version);
  validateRelease(release, dep.version);

  const dir = mkdtempSync(join(tmpdir(), 'pdfium-provenance-'));
  const verified = {};
  async function fetchAsset(asset) {
    const expected = releaseDigest(release, asset);
    const path = join(dir, asset);
    await download(`${BASE_URL}/${encodeURIComponent(dep.version)}/${asset}`, path, {
      allowedOrigin: ORIGIN,
      expectedSha256: expected,
    });
    if ((await sha256File(path)) !== expected) throw new Error(`Digest mismatch: ${asset}`);
    // This verifies the actual downloaded file against the release's signed
    // asset list, not just against the unsigned REST API digest.
    runGh(['release', 'verify-asset', dep.version, path, '--repo', REPO]);
    return { path, digest: expected };
  }

  try {
    const bundle = await fetchAsset(BUNDLE);
    for (const [key, asset] of Object.entries(TARGETS)) {
      const expected = releaseDigest(release, asset);
      if (comparePins && dep.targets[key].sha256 !== expected) {
        throw new Error(`Pinned SHA-256 does not match release asset: ${asset}`);
      }
      const { path, digest } = await fetchAsset(asset);
      const output = runGh([
        'attestation',
        'verify',
        path,
        '--repo',
        REPO,
        '--bundle',
        bundle.path,
        '--cert-identity',
        IDENTITY,
        '--cert-oidc-issuer',
        'https://token.actions.githubusercontent.com',
        '--source-ref',
        REF,
        '--source-digest',
        release.target_commitish,
        '--deny-self-hosted-runners',
        '--predicate-type',
        PREDICATE,
        '--format',
        'json',
      ]);
      verified[key] = { asset, sha256: verifiedSubject(output, asset, digest) };
      console.log(`Verified PDFium ${dep.version}: ${key}`);
    }
    return verified;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
