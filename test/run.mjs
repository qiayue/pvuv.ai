#!/usr/bin/env node
/**
 * `npm test` — bundles the TypeScript tests with esbuild and runs them on
 * Node's built-in SQLite (node:sqlite, Node 22+). No Cloudflare account and
 * no network needed: D1 and the SiteStore Durable Object are simulated by
 * test/harness.ts on top of real SQLite databases.
 */
import { build } from 'esbuild';
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
process.env.PVUV_ROOT = path.dirname(HERE);
const out = mkdtempSync(path.join(tmpdir(), 'pvuv-test-'));
const files = readdirSync(HERE).filter((f) => f.endsWith('.test.ts')).sort();
let failed = 0;
for (const f of files) {
  const outfile = path.join(out, f.replace(/\.ts$/, '.mjs'));
  await build({
    entryPoints: [path.join(HERE, f)], bundle: true, platform: 'node', format: 'esm', target: 'node22',
    outfile, logLevel: 'error', alias: { 'cloudflare:workers': path.join(HERE, 'cf-shim.mjs') },
    external: ['node:*'],
  });
  console.log(`\n# ${f}`);
  try {
    const mod = await import(pathToFileURL(outfile).href);
    failed += await mod.default();
  } catch (e) {
    failed++;
    console.error(e);
  }
}
console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
