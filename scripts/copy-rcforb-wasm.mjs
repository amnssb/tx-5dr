#!/usr/bin/env node
// Copies the vendored RCForb Speex wasm (and its build provenance) from src
// into dist after tsc: tsc only emits .js/.d.ts, so the binary assets need an
// explicit copy. Hashes are verified against BUILD_INFO.json on every build.
import { copyFile, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const serverRoot = path.resolve(here, '..', 'packages', 'server');
const srcDir = path.join(serverRoot, 'src', 'radio', 'connections', 'rcforb-speex-wasm');
const outDir = path.join(serverRoot, 'dist', 'radio', 'connections', 'rcforb-speex-wasm');

const info = JSON.parse(await readFile(path.join(srcDir, 'BUILD_INFO.json'), 'utf8'));
const expected = info.files ?? {};
let failures = 0;
for (const [name, meta] of Object.entries(expected)) {
  const source = path.join(srcDir, name);
  const hash = createHash('sha256').update(await readFile(source)).digest('hex');
  if (hash !== meta.sha256) {
    console.error(`rcforb-speex-wasm: ${name} sha256 mismatch (expected ${meta.sha256}, got ${hash})`);
    failures += 1;
    continue;
  }
  await copyFile(source, path.join(outDir, name));
  console.log(`rcforb-speex-wasm: copied ${name} (sha256 verified)`);
}
if (failures > 0) process.exit(1);
