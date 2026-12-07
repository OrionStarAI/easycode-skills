#!/usr/bin/env node
/**
 * Package marketplace-curator into a versioned ZIP for admin upload.
 *
 * This skill is admin-only and distributed through the marketplace itself
 * (GCS via the admin upload API), not through the public GitHub source.
 * The ZIP contains SKILL.md + scripts/; marketplace.json and tests are
 * repo-side metadata and excluded, mirroring the server-side sync packager.
 *
 * Usage: node scripts/package.mjs [--out <dir>]
 * Output: <outDir>/marketplace-curator_<version>.zip  (staged flat dir)
 */
import { cp, mkdir, mkdtemp, rm, stat, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const args = process.argv.slice(2);
const outIdx = args.indexOf('--out');
const outDir = outIdx >= 0 ? path.resolve(args[outIdx + 1]) : '/tmp/marketplace-curator-release';

const skillMd = await readFile(path.join(root, 'SKILL.md'), 'utf8');
const fm = skillMd.match(/^---\n([\s\S]*?)\n---/);
const version = fm?.[1]?.match(/^version:\s*(.+)$/m)?.[1]?.trim();
if (!version) {
  console.error('Cannot read version from SKILL.md frontmatter');
  process.exit(1);
}

const zipName = `marketplace-curator_${version}.zip`;
await mkdir(outDir, { recursive: true });
const localZip = path.join(outDir, zipName);
await rm(localZip, { force: true });

// Stage a flat copy (server expects marketplace-curator/SKILL.md at zip root)
const stage = await mkdtemp(path.join(tmpdir(), 'curator-pkg-'));
try {
  await cp(path.join(root, 'SKILL.md'), path.join(stage, 'marketplace-curator', 'SKILL.md'));
  await cp(path.join(root, 'scripts'), path.join(stage, 'marketplace-curator', 'scripts'), { recursive: true });
  const excludes = [
    'marketplace-curator/scripts/*.test.mjs',
    'marketplace-curator/scripts/package.mjs',
  ];
  await new Promise((resolve, reject) => {
    execFile('zip', ['-r', '-q', localZip, 'marketplace-curator', '-x', ...excludes],
      { cwd: stage }, (err) => (err ? reject(err) : resolve()));
  });
} finally {
  await rm(stage, { recursive: true, force: true });
}

const zipStat = await stat(localZip);
const digest = createHash('sha256').update(await readFile(localZip)).digest('hex');
console.log(JSON.stringify({ ok: true, zip: localZip, version, bytes: zipStat.size, sha256: digest }, null, 2));
