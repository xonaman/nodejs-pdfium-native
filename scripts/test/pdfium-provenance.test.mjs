import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import test from 'node:test';
import {
  assertMinimumPdfiumVersion,
  requireVerifier,
  validateManifest,
  verifyPdfium,
} from '../lib/pdfium-provenance.mjs';

const oid = 'https://token.actions.githubusercontent.com';
const identity =
  'https://github.com/bblanchon/pdfium-binaries/.github/workflows/build-all.yml@refs/heads/master';
const predicateType = 'https://slsa.dev/provenance/v1';
const digest = (data) => createHash('sha256').update(data).digest('hex');
const tag = 'chromium/8206';
const commit = 'e'.repeat(40);
const bundle = 'pdfium-attestation.json';

function fixture() {
  const { pdfium: dep } = JSON.parse(readFileSync(new URL('../native-deps.json', import.meta.url)));
  dep.version = tag;
  for (const target of Object.values(dep.targets)) target.sha256 = digest(target.asset);
  const assets = [bundle, ...Object.values(dep.targets).map((target) => target.asset)].map(
    (name) => ({
      name,
      state: 'uploaded',
      digest: `sha256:${digest(name)}`,
    }),
  );
  const release = {
    tag_name: tag,
    target_commitish: commit,
    immutable: true,
    draft: false,
    prerelease: false,
    assets,
  };
  const calls = [];
  const paths = [];
  const download = async (url, dest) => {
    assert.equal(url, `${dep.baseUrl}/${encodeURIComponent(tag)}/${basename(dest)}`);
    writeFileSync(dest, basename(dest));
    paths.push(dest);
  };
  const runGh = (args) => {
    calls.push(args);
    if (args[0] === '--version') return 'gh version 2.102.0 (2026-09-30)\n';
    if (args[0] === 'release') return '';
    assert.equal(args[0], 'attestation');
    const name = basename(args[2]);
    return JSON.stringify([
      {
        verificationResult: {
          signature: {
            certificate: {
              sourceRepositoryIdentifier: '103962638',
              sourceRepositoryOwnerIdentifier: '5462433',
            },
          },
          statement: {
            _type: 'https://in-toto.io/Statement/v1',
            predicateType,
            subject: [{ name, digest: { sha256: digest(name) } }],
          },
        },
      },
    ]);
  };
  return { dep, release, calls, paths, download, runGh };
}

test('verifies all 10 targets and the bundle against the exact release and signer', async () => {
  const f = fixture();
  const result = await verifyPdfium(f.dep, f);
  assert.deepEqual(result, f.dep.targets);
  const releaseCalls = f.calls.filter((args) => args[0] === 'release');
  assert.equal(releaseCalls.length, 11);
  for (const args of releaseCalls) {
    assert.deepEqual(args.slice(0, 3), ['release', 'verify-asset', tag]);
    assert.deepEqual(args.slice(-2), ['--repo', 'bblanchon/pdfium-binaries']);
  }
  const checks = f.calls.filter((args) => args[0] === 'attestation');
  assert.equal(checks.length, 10);
  for (const args of checks) {
    for (const [flag, expected] of [
      ['--repo', 'bblanchon/pdfium-binaries'],
      ['--cert-identity', identity],
      ['--cert-oidc-issuer', oid],
      ['--source-ref', 'refs/heads/master'],
      ['--source-digest', commit],
      ['--predicate-type', predicateType],
    ]) {
      assert.equal(args[args.indexOf(flag) + 1], expected);
    }
    assert.ok(args.includes('--deny-self-hosted-runners'));
    assert.equal(basename(args[args.indexOf('--bundle') + 1]), bundle);
  }
  assert.equal(existsSync(dirname(f.paths[0])), false);
});

test('update mode accepts new verified pins, check mode rejects mismatched pins', async () => {
  const f = fixture();
  f.dep.targets['darwin-arm64'].sha256 = 'f'.repeat(64);
  await assert.rejects(verifyPdfium(f.dep, f), /Pinned SHA-256/);
  const result = await verifyPdfium(f.dep, { ...f, comparePins: false });
  assert.equal(result['darwin-arm64'].sha256, digest('pdfium-mac-arm64.tgz'));
});

test('rejects mutable or wrong release', async () => {
  const f = fixture();
  f.release.immutable = false;
  await assert.rejects(verifyPdfium(f.dep, f), /immutable/);
  f.release.immutable = true;
  f.release.tag_name = 'chromium/8179';
  await assert.rejects(verifyPdfium(f.dep, f), /immutable/);
});

test('rejects missing targets and substituted source or asset names', async () => {
  const f = fixture();
  delete f.dep.targets['linux-arm'];
  await assert.rejects(verifyPdfium(f.dep, f), /target count/);
  const g = fixture();
  g.dep.baseUrl = 'https://github.com/another/repo/releases/download';
  await assert.rejects(verifyPdfium(g.dep, g), /manifest source/);
  const h = fixture();
  h.dep.targets['linux-arm'].asset = '../other.tgz';
  await assert.rejects(verifyPdfium(h.dep, h), /Invalid or missing/);
});

test('rejects missing, duplicate and modified assets', async () => {
  const f = fixture();
  f.release.assets.shift();
  await assert.rejects(verifyPdfium(f.dep, f), /Missing or invalid release asset/);
  const g = fixture();
  g.release.assets.push(g.release.assets[0]);
  await assert.rejects(verifyPdfium(g.dep, g), /Missing or invalid release asset/);
  const h = fixture();
  h.download = async (_url, dest) => writeFileSync(dest, 'modified bytes');
  await assert.rejects(verifyPdfium(h.dep, h), /Digest mismatch/);
});

test('rejects command failures even during update (no unsigned fallback)', async () => {
  const f = fixture();
  const runGh = f.runGh;
  f.runGh = (args) => {
    if (args[0] === 'attestation') throw new Error('untrusted signer or invalid signature');
    return runGh(args);
  };
  await assert.rejects(verifyPdfium(f.dep, { ...f, comparePins: false }), /invalid signature/);
  assert.equal(existsSync(dirname(f.paths[0])), false);
  const g = fixture();
  g.runGh = (args) => {
    if (args[0] === 'release') throw new Error('asset does not belong to release');
    return runGh(args);
  };
  await assert.rejects(verifyPdfium(g.dep, g), /does not belong/);
});

test('rejects a successful verifier output without matching subject name and digest', async () => {
  for (const mismatch of ['name', 'digest', 'predicateType', 'repositoryId']) {
    const f = fixture();
    const runGh = f.runGh;
    f.runGh = (args) => {
      const output = runGh(args);
      if (args[0] !== 'attestation') return output;
      const result = JSON.parse(output);
      const statement = result[0].verificationResult.statement;
      if (mismatch === 'name') statement.subject[0].name = 'other.tgz';
      if (mismatch === 'digest') statement.subject[0].digest.sha256 = '0'.repeat(64);
      if (mismatch === 'predicateType') statement.predicateType = 'unknown';
      if (mismatch === 'repositoryId') {
        result[0].verificationResult.signature.certificate.sourceRepositoryIdentifier = '0';
      }
      return JSON.stringify(result);
    };
    await assert.rejects(verifyPdfium(f.dep, f), /No verified SLSA subject/);
  }
});

test('rejects obsolete or nonstable CLI versions before fetching assets', () => {
  for (const version of ['2.46.0', '2.101.0', '2.102.0-rc.1', 'unrecognized']) {
    assert.throws(() => requireVerifier(() => `gh version ${version}\n`), /2.102.0/);
  }
  assert.doesNotThrow(() => requireVerifier(() => 'gh version 2.102.0\n'));
});

test('rejects unknown manifest keys before any provenance verification', () => {
  const f = fixture();
  assert.equal(validateManifest({ pdfium: f.dep }), f.dep);
  assert.throws(() => validateManifest({ pdfium: f.dep, other: {} }), /explicit provenance policy/);
  assert.throws(() => validateManifest({ other: {} }), /explicit provenance policy/);
});

test('rejects downgrades below the policy minimum or trusted base version before invoking gh', async () => {
  const a = fixture();
  a.dep.version = 'chromium/8179';
  a.release.tag_name = a.dep.version;
  await assert.rejects(verifyPdfium(a.dep, a), /PDFium downgrade/);
  assert.deepEqual(a.calls, []);
  const b = fixture();
  await assert.rejects(
    verifyPdfium(b.dep, { ...b, baseline: 'chromium/8218' }),
    /PDFium downgrade/,
  );
  assert.deepEqual(b.calls, []);
  assert.doesNotThrow(() => assertMinimumPdfiumVersion('chromium/8206', 'chromium/8179'));
  assert.doesNotThrow(() => assertMinimumPdfiumVersion('chromium/8206', 'chromium/8206'));
  assert.throws(
    () => assertMinimumPdfiumVersion('chromium/8206', 'invalid'),
    /Invalid PDFium version/,
  );
});
