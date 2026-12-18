import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const EXT_DIR = path.resolve(new URL('../extension', import.meta.url).pathname);

async function listFiles(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listFiles(full)));
    } else {
      files.push(full);
    }
  }
  return files;
}

test('manifest.json is valid MV3 and all referenced files exist', async () => {
  const raw = await fs.readFile(path.join(EXT_DIR, 'manifest.json'), 'utf8');
  const manifest = JSON.parse(raw);

  assert.equal(manifest.manifest_version, 3);
  assert.ok(manifest.permissions.includes('proxy'));
  assert.ok(manifest.permissions.includes('privacy'));
  assert.ok(manifest.permissions.includes('storage'));
  assert.ok(manifest.permissions.includes('scripting'));
  assert.ok(manifest.permissions.includes('declarativeNetRequest'));
  // No static content_scripts spying on all URLs
  assert.equal(manifest.content_scripts, undefined);

  const referencedPaths = [
    manifest.background.service_worker,
    manifest.action.default_popup,
    manifest.options_page,
    ...Object.values(manifest.icons),
    ...Object.values(manifest.action.default_icon),
  ];

  for (const rel of referencedPaths) {
    await fs.access(path.join(EXT_DIR, rel));
  }
});

test('all JavaScript files under extension/ pass syntax check', async () => {
  const files = (await listFiles(EXT_DIR)).filter((f) => f.endsWith('.js'));
  assert.ok(files.length >= 6);
  for (const file of files) {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  }
});

test('zero telemetry, analytics, or external network requests exist in extension/', async () => {
  const files = (await listFiles(EXT_DIR)).filter((f) =>
    /\.(js|html|json|css)$/i.test(f)
  );

  const forbiddenPatterns = [
    /editcookie\.com/i,
    /page_statistics/i,
    /analytics\./i,
    /\bfetch\s*\(/,
    /\bXMLHttpRequest\b/,
    /\bsendBeacon\b/,
    /chrome\.storage\.sync/,
  ];

  for (const file of files) {
    const content = await fs.readFile(file, 'utf8');
    for (const pattern of forbiddenPatterns) {
      assert.equal(
        pattern.test(content),
        false,
        `Forbidden pattern ${pattern} found in ${path.relative(EXT_DIR, file)}`
      );
    }
  }
});
