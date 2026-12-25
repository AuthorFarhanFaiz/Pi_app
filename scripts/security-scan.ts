import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const IGNORE_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'data',
  'SOURCE-CODE',
  'DOCUMENTATION',
  '.wrangler',
]);
const SECRET_PATTERNS: Array<{ name: string; regex: RegExp }> = [
  { name: 'Private Key Header', regex: /-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
  { name: 'AWS Secret Access Key', regex: /AKIA[0-9A-Z]{16}/ },
  { name: 'Hardcoded Live API Key', regex: /ptc_live_[0-9a-f]{32,}/ },
  { name: 'Pi Wallet Seed Phrase Pattern', regex: /"passphrase"\s*:\s*"[a-z]+\s+[a-z]+\s+[a-z]+/i },
  { name: 'Stellar/Pi Private Wallet Seed', regex: /\bS[A-Z2-7]{55}\b/ },
];

const findings: string[] = [];

function walk(dir: string) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORE_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full);
      continue;
    }
    if (entry.name === '.env' || entry.name === '.dev.vars' || entry.name.endsWith('.db') || entry.name.endsWith('.zip')) continue;
    if (!/\.(ts|tsx|js|jsx|php|json|md|sql|yml|yaml|html|css|txt)$/.test(entry.name)) continue;
    const rel = path.relative(ROOT, full);
    if (rel === 'scripts/security-scan.ts') continue;

    const content = fs.readFileSync(full, 'utf8');
    for (const pat of SECRET_PATTERNS) {
      if (pat.regex.test(content)) {
        findings.push(`${rel}: matched ${pat.name}`);
      }
    }
  }
}

walk(ROOT);

if (findings.length > 0) {
  console.error('SECURITY SCAN FAILED:\n' + findings.join('\n'));
  process.exit(1);
}

console.log('SECURITY SCAN PASSED: 0 hardcoded secrets or private keys detected across source files.');
