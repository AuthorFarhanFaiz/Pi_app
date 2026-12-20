import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = process.cwd();
const INCLUDE_RAW_MEDIA = process.argv.includes('--include-media');

const EXCLUDE_TOP = new Set([
  'node_modules',
  '.git',
  'dist',
  'dist-server',
  'coverage',
  'data',
  'SOURCE-CODE',
  'DOCUMENTATION',
  '.wrangler',
  '.aistudio',
  'PI-TRADE-CONNECT-COMPLETE.zip',
  'PI-TRADE-CONNECT-WOOCOMMERCE-PLUGIN.zip',
]);

const EXCLUDE_REL_PATHS = new Set([
  'public/assets/aistudio',
  ...(INCLUDE_RAW_MEDIA
    ? []
    : [
        'deliverables/final-video/assets',
        'deliverables/final-video/clips',
        'deliverables/final-video/frames',
        'deliverables/final-video/verify',
        'deliverables/final-video/audio/cues',
        'deliverables/final-video/audio/cues_final',
        'deliverables/final-video/audio/cues_trimmed',
        'deliverables/final-video/audio/bg_music_raw.wav',
        'deliverables/final-video/audio/narration_master.wav',
        'deliverables/final-video/TRADE_CONNECT_PI_FINAL_THUMBNAIL.png',
      ]),
]);

function copyFilteredDir(src: string, dest: string) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (EXCLUDE_TOP.has(entry.name)) continue;
    if (
      entry.name === '.env' ||
      (entry.name.startsWith('.env.') && !entry.name.endsWith('.example')) ||
      entry.name === '.dev.vars' ||
      entry.name.endsWith('.db') ||
      entry.name.endsWith('.db-wal') ||
      entry.name.endsWith('.db-shm') ||
      entry.name.endsWith('.zip') ||
      entry.name.endsWith('.log')
    ) {
      continue;
    }
    const sPath = path.join(src, entry.name);
    const relPath = path.relative(ROOT, sPath).replace(/\\/g, '/');
    if (EXCLUDE_REL_PATHS.has(relPath)) continue;
    const dPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyFilteredDir(sPath, dPath);
    } else {
      fs.copyFileSync(sPath, dPath);
    }
  }
}

function createZipFromDir(sourceDir: string, outZipPath: string, rootFolderInZip: string): number {
  const pyScript = `
import os, sys, zipfile
src, out_zip, prefix = sys.argv[1], sys.argv[2], sys.argv[3]
with zipfile.ZipFile(out_zip, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
    for root, dirs, files in os.walk(src):
        dirs.sort()
        for fname in sorted(files):
            full = os.path.join(root, fname)
            rel = os.path.relpath(full, src)
            arcname = os.path.join(prefix, rel) if prefix else rel
            zf.write(full, arcname)
`;
  execFileSync('python3', ['-c', pyScript, sourceDir, outZipPath, rootFolderInZip], {
    stdio: 'inherit',
  });
  return fs.statSync(outZipPath).size;
}

function main() {
  const sourceOut = path.join(ROOT, 'SOURCE-CODE');
  const docsOut = path.join(ROOT, 'DOCUMENTATION');

  fs.rmSync(sourceOut, { recursive: true, force: true });
  fs.rmSync(docsOut, { recursive: true, force: true });

  // 1. Populate clean SOURCE-CODE/
  copyFilteredDir(ROOT, sourceOut);

  // 2. Populate clean DOCUMENTATION/
  fs.mkdirSync(docsOut, { recursive: true });
  const docFiles = ['README.md', 'SECURITY.md', 'CHANGELOG.md', 'LICENSE'];
  for (const f of docFiles) {
    if (fs.existsSync(path.join(ROOT, f))) {
      fs.copyFileSync(path.join(ROOT, f), path.join(docsOut, f));
    }
  }
  const docsDir = path.join(ROOT, 'docs');
  if (fs.existsSync(docsDir)) {
    copyFilteredDir(docsDir, path.join(docsOut, 'docs'));
  }

  // 3. Build PI-TRADE-CONNECT-WOOCOMMERCE-PLUGIN.zip (installable in WordPress Admin -> Plugins -> Upload)
  const wcDir = path.join(ROOT, 'integrations', 'woocommerce');
  const wcZip = path.join(ROOT, 'PI-TRADE-CONNECT-WOOCOMMERCE-PLUGIN.zip');
  const wcBytes = createZipFromDir(wcDir, wcZip, 'pi-trade-connect');

  // 4. Build PI-TRADE-CONNECT-COMPLETE.zip from clean SOURCE-CODE snapshot
  const completeZip = path.join(ROOT, 'PI-TRADE-CONNECT-COMPLETE.zip');
  const completeBytes = createZipFromDir(sourceOut, completeZip, 'pi-trade-connect');

  console.log(`Built PI-TRADE-CONNECT-WOOCOMMERCE-PLUGIN.zip (${wcBytes} bytes)`);
  console.log(`Built PI-TRADE-CONNECT-COMPLETE.zip (${completeBytes} bytes)`);
}

main();
