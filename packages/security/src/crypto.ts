import crypto from 'node:crypto';

const SCRYPT_KEYLEN = 64;
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 };

/**
 * Memory-hard scrypt password hashing with random 16-byte salt.
 */
export function hashPassword(password: string): string {
  if (!password || password.length < 8) {
    throw new Error('Password must be at least 8 characters long');
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, SCRYPT_KEYLEN, SCRYPT_PARAMS).toString('hex');
  return `scrypt$16384$8$1$${salt}$${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') {
    return false;
  }
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  const salt = parts[4];
  const expectedHex = parts[5];

  const derived = crypto.scryptSync(password, salt, SCRYPT_KEYLEN, { N, r, p });
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (derived.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(derived, expectedBuf);
}

export function generateOpaqueToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('hex');
}

export function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

export function generateApiKeyPair(mode: 'test' | 'live'): {
  plaintextKey: string;
  keyPrefix: string;
  keyHash: string;
} {
  const randomPart = crypto.randomBytes(24).toString('hex');
  const prefix = mode === 'live' ? 'ptc_live_' : 'ptc_test_';
  const plaintextKey = `${prefix}${randomPart}`;
  return {
    plaintextKey,
    keyPrefix: plaintextKey.slice(0, 16),
    keyHash: sha256Hex(plaintextKey),
  };
}

export function signHmacPayload(
  secret: string,
  timestampSec: number,
  rawBody: string
): string {
  const signedContent = `${timestampSec}.${rawBody}`;
  return crypto.createHmac('sha256', secret).update(signedContent, 'utf8').digest('hex');
}

export function verifyHmacSignature(
  secret: string,
  timestampHeader: string | undefined,
  signatureHeader: string | undefined,
  rawBody: string,
  maxSkewSeconds = 300
): { valid: boolean; reason?: string } {
  if (!timestampHeader || !signatureHeader) {
    return { valid: false, reason: 'Missing timestamp or signature header' };
  }

  const ts = Number(timestampHeader);
  if (!Number.isFinite(ts)) {
    return { valid: false, reason: 'Invalid timestamp header' };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - ts) > maxSkewSeconds) {
    return { valid: false, reason: 'Signature timestamp outside allowed replay window' };
  }

  const expected = signHmacPayload(secret, ts, rawBody);
  const actual = signatureHeader.replace(/^sha256=/, '').trim();
  const expectedBuf = Buffer.from(expected, 'hex');
  const actualBuf = Buffer.from(actual, 'hex');

  if (expectedBuf.length !== actualBuf.length) {
    return { valid: false, reason: 'Signature length mismatch' };
  }

  if (!crypto.timingSafeEqual(expectedBuf, actualBuf)) {
    return { valid: false, reason: 'Invalid HMAC signature' };
  }

  return { valid: true };
}

// RFC 6238 TOTP helper for privileged account MFA
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function generateTotpSecret(bytes = 20): string {
  const buf = crypto.randomBytes(bytes);
  let output = '';
  let bits = 0;
  let value = 0;
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

function decodeBase32(secret: string): Buffer {
  const cleaned = secret.toUpperCase().replace(/=+$/, '').replace(/\s+/g, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of cleaned) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) throw new Error('Invalid base32 character in MFA secret');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function generateTotpCode(secret: string, timeStepOffset = 0): string {
  const key = decodeBase32(secret);
  const counter = Math.floor(Date.now() / 1000 / 30) + timeStepOffset;
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(BigInt(counter));
  const hmac = crypto.createHmac('sha1', key).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(binary % 1_000_000).padStart(6, '0');
}

export function verifyTotpCodeWithStep(
  secret: string,
  code: string,
  lastUsedStep?: number | null
): { valid: boolean; matchedStep: number | null; replayed?: boolean } {
  const cleaned = code.trim();
  if (!/^\d{6}$/.test(cleaned)) {
    return { valid: false, matchedStep: null };
  }
  const baseStep = Math.floor(Date.now() / 1000 / 30);
  for (const offset of [-1, 0, 1]) {
    const expected = generateTotpCode(secret, offset);
    if (crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(cleaned))) {
      const matchedStep = baseStep + offset;
      if (typeof lastUsedStep === 'number' && Number.isFinite(lastUsedStep) && matchedStep <= lastUsedStep) {
        return { valid: false, matchedStep, replayed: true };
      }
      return { valid: true, matchedStep };
    }
  }
  return { valid: false, matchedStep: null };
}

export function verifyTotpCode(secret: string, code: string): boolean {
  return verifyTotpCodeWithStep(secret, code).valid;
}

const RECOVERY_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export interface StoredMfaRecoveryCode {
  hash: string;
  usedAt: string | null;
}

export function normalizeRecoveryCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function generateMfaRecoveryCodes(count = 10): string[] {
  const codes: string[] = [];
  for (let i = 0; i < count; i++) {
    const bytes = crypto.randomBytes(8);
    let raw = '';
    for (let j = 0; j < 8; j++) {
      raw += RECOVERY_CODE_ALPHABET[bytes[j] & 31];
    }
    codes.push(`${raw.slice(0, 4)}-${raw.slice(4)}`);
  }
  return codes;
}

export function hashMfaRecoveryCodes(codes: string[]): StoredMfaRecoveryCode[] {
  return codes.map((c) => ({
    hash: sha256Hex(normalizeRecoveryCode(c)),
    usedAt: null,
  }));
}

export function parseStoredRecoveryCodes(jsonStr: string | null | undefined): StoredMfaRecoveryCode[] {
  if (!jsonStr) return [];
  try {
    const parsed = JSON.parse(jsonStr);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is StoredMfaRecoveryCode =>
        Boolean(item && typeof item === 'object' && typeof item.hash === 'string')
    );
  } catch {
    return [];
  }
}

export function countRemainingRecoveryCodes(jsonStr: string | null | undefined): number {
  return parseStoredRecoveryCodes(jsonStr).filter((c) => !c.usedAt).length;
}

export function consumeMfaRecoveryCode(
  jsonStr: string | null | undefined,
  candidateCode: string
): { valid: boolean; updatedJson: string | null; remaining: number } {
  const list = parseStoredRecoveryCodes(jsonStr);
  const normalized = normalizeRecoveryCode(candidateCode);
  if (normalized.length !== 8 || list.length === 0) {
    return { valid: false, updatedJson: null, remaining: list.filter((c) => !c.usedAt).length };
  }
  const candidateHash = sha256Hex(normalized);
  const nowIso = new Date().toISOString();
  let matchedIndex = -1;
  for (let i = 0; i < list.length; i++) {
    if (!list[i].usedAt && timingSafeStringEqual(list[i].hash, candidateHash)) {
      matchedIndex = i;
      break;
    }
  }
  if (matchedIndex === -1) {
    return { valid: false, updatedJson: null, remaining: list.filter((c) => !c.usedAt).length };
  }
  const updated = list.map((item, idx) => (idx === matchedIndex ? { ...item, usedAt: nowIso } : item));
  return {
    valid: true,
    updatedJson: JSON.stringify(updated),
    remaining: updated.filter((c) => !c.usedAt).length,
  };
}

export function encryptMfaSecret(secret: string): string {
  return encryptSecret(secret);
}

export function decryptMfaSecret(stored: string | null | undefined): string | null {
  if (!stored) return null;
  const trimmed = stored.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('v1.')) {
    return decryptSecret(trimmed);
  }
  if (/^[A-Z2-7=\s]+$/i.test(trimmed)) {
    return trimmed.toUpperCase().replace(/\s+/g, '');
  }
  return null;
}

export function redactSensitiveText(input: string): string {
  return input
    .replace(/\bS[A-Z2-7]{55}\b/g, '[REDACTED_WALLET_SEED]')
    .replace(/\bptc_live_[0-9a-f]{24,}\b/gi, '[REDACTED_API_KEY]')
    .replace(/\b(Bearer|Key)\s+[A-Za-z0-9._-]{16,}\b/gi, '$1 [REDACTED_CREDENTIAL]');
}

export function redactSecrets<T extends Record<string, unknown>>(obj: T): Record<string, unknown> {
  const sensitiveKeys = [
    'password',
    'password_hash',
    'api_key',
    'apiKey',
    'secret',
    'webhook_secret',
    'passphrase',
    'wallet_seed',
    'walletSeed',
    'private_seed',
    'privateSeed',
    'signing_seed',
    'token',
    'authorization',
    'mfa_secret',
    'mfa_pending',
    'recoverycode',
    'recovery_code',
    'reset_token',
    'resettoken',
  ];
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (sensitiveKeys.some((s) => k.toLowerCase().includes(s.toLowerCase()))) {
      out[k] = '[REDACTED]';
    } else if (typeof v === 'string') {
      out[k] = redactSensitiveText(v);
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = redactSecrets(v as Record<string, unknown>);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function timingSafeStringEqual(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

const COMMON_WEAK_PASSWORDS = new Set([
  'password',
  'password1',
  'password123',
  '12345678',
  '123456789',
  'qwerty123',
  'admin123',
  'letmein123',
  'welcome123',
]);

export function validatePasswordStrength(password: string): { valid: boolean; reason?: string } {
  if (!password || password.length < 8) {
    return { valid: false, reason: 'Password must be at least 8 characters long.' };
  }
  if (password.length > 128) {
    return { valid: false, reason: 'Password must not exceed 128 characters.' };
  }
  if (COMMON_WEAK_PASSWORDS.has(password.toLowerCase())) {
    return { valid: false, reason: 'Choose a stronger password that is not commonly guessed.' };
  }
  if (!/[a-z]/.test(password) || !/[A-Z]/.test(password) || !/\d/.test(password)) {
    return {
      valid: false,
      reason: 'Password must contain at least one uppercase letter, one lowercase letter, and one number.',
    };
  }
  return { valid: true };
}

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a >= 224) return true; // Multicast & reserved
  return false;
}

export function isSafeWebhookUrl(rawUrl: string, allowLocalhost = false): { valid: boolean; reason?: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { valid: false, reason: 'Invalid webhook URL syntax.' };
  }

  if (parsed.username || parsed.password) {
    return { valid: false, reason: 'Webhook URLs must not contain embedded credentials.' };
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const isLocalHost = hostname === 'localhost' || hostname === '127.0.0.1';

  if (parsed.protocol !== 'https:') {
    if (!(allowLocalhost && isLocalHost && parsed.protocol === 'http:')) {
      return { valid: false, reason: 'Only HTTPS webhook URLs are allowed.' };
    }
  }

  if (isLocalHost) {
    return allowLocalhost
      ? { valid: true }
      : { valid: false, reason: 'Loopback webhook destinations are disabled in production.' };
  }

  if (
    hostname === '::1' ||
    hostname === '0.0.0.0' ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    hostname.endsWith('.localhost') ||
    hostname === 'metadata.google.internal' ||
    hostname === 'metadata' ||
    hostname.startsWith('fc') ||
    hostname.startsWith('fd') ||
    hostname.startsWith('fe80:')
  ) {
    return { valid: false, reason: 'Internal, metadata, and link-local webhook hosts are blocked.' };
  }

  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) && isPrivateOrReservedIpv4(hostname)) {
    return { valid: false, reason: 'Private or reserved IPv4 webhook destinations are blocked.' };
  }

  return { valid: true };
}

export function hmacSha256Hex(secret: string, input: string): string {
  return crypto.createHmac('sha256', secret).update(input, 'utf8').digest('hex');
}

export function isPlaceholderSecretValue(value: string | undefined | null): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return false;
  return (
    (normalized.startsWith('<') && normalized.endsWith('>')) ||
    normalized.startsWith('replace-with-') ||
    normalized.startsWith('change-me') ||
    normalized.startsWith('your-') ||
    normalized === 'changeme' ||
    normalized === 'placeholder' ||
    normalized === 'secret' ||
    normalized.includes('example-secret')
  );
}

export function isMissingSchemaError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err || '');
  return /no such (?:column|table):/i.test(msg);
}

function getEncryptionKeyCandidates(): { primary: Buffer; fallbacks: Buffer[] } {
  const nodeEnv = (process.env.NODE_ENV || 'development').trim().toLowerCase();
  const isProductionCrypto = nodeEnv === 'production';

  const dedicated = process.env.CREDENTIAL_ENCRYPTION_KEY?.trim() || '';
  const hasValidDedicated = Boolean(
    dedicated && dedicated.length >= 16 && !isPlaceholderSecretValue(dedicated)
  );

  const legacyList = (process.env.CREDENTIAL_ENCRYPTION_LEGACY_KEYS || '')
    .split(',')
    .map((k: string) => k.trim())
    .filter((k: string) => Boolean(k) && !isPlaceholderSecretValue(k));

  const deriveDedicated = (raw: string) =>
    crypto.createHash('sha256').update(`ptc:cred-enc:v1:${raw}`, 'utf8').digest();
  const deriveLegacy = (raw: string) =>
    crypto.createHash('sha256').update(raw, 'utf8').digest();

  if (isProductionCrypto) {
    if (!hasValidDedicated) {
      throw new Error(
        'CREDENTIAL_ENCRYPTION_KEY_REQUIRED: CREDENTIAL_ENCRYPTION_KEY (minimum 16 characters) must be configured in production.'
      );
    }
    const primary = deriveDedicated(dedicated);
    const fallbacks: Buffer[] = [];
    for (const lk of legacyList) {
      fallbacks.push(deriveDedicated(lk));
      fallbacks.push(deriveLegacy(lk));
    }
    return { primary, fallbacks };
  }

  const legacySecretFallbacks = [
    process.env.WEBHOOK_SIGNING_SECRET,
    process.env.SESSION_SECRET,
    process.env.COOKIE_SECRET,
    'ptc-dev-webhook-cipher-key',
  ]
    .map((v) => v?.trim() || '')
    .filter((v) => Boolean(v) && !isPlaceholderSecretValue(v));

  const primary = hasValidDedicated
    ? deriveDedicated(dedicated)
    : deriveLegacy(legacySecretFallbacks[0] || 'ptc-dev-webhook-cipher-key');

  const fallbacks: Buffer[] = [];
  for (const lk of legacyList) {
    fallbacks.push(deriveDedicated(lk));
    fallbacks.push(deriveLegacy(lk));
  }
  for (const lf of legacySecretFallbacks) {
    const buf = deriveLegacy(lf);
    if (!buf.equals(primary)) {
      fallbacks.push(buf);
    }
  }

  return { primary, fallbacks };
}

export function encryptSecret(plaintext: string): string {
  const { primary } = getEncryptionKeyCandidates();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', primary, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${iv.toString('hex')}.${tag.toString('hex')}.${ciphertext.toString('hex')}`;
}

export function decryptSecret(encoded: string): string | null {
  if (!encoded) return null;
  const parts = encoded.split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') return null;

  const { primary, fallbacks } = getEncryptionKeyCandidates();
  const iv = Buffer.from(parts[1], 'hex');
  const tag = Buffer.from(parts[2], 'hex');
  const ciphertext = Buffer.from(parts[3], 'hex');

  for (const key of [primary, ...fallbacks]) {
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      return plaintext.toString('utf8');
    } catch {
      // Try next key candidate (supports rotating CREDENTIAL_ENCRYPTION_KEY cleanly)
    }
  }
  return null;
}

export function reencryptSecret(encoded: string): string | null {
  const plaintext = decryptSecret(encoded);
  if (plaintext === null) return null;
  return encryptSecret(plaintext);
}

export const AUTHORIZED_SUPER_ADMIN_EMAIL = 'author.farhanfaiz@gmail.com';

export function isSafeHttpUrl(rawUrl: string): { valid: boolean; reason?: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { valid: false, reason: 'Invalid URL syntax.' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { valid: false, reason: 'Only http:// and https:// URLs are allowed.' };
  }
  if (parsed.username || parsed.password) {
    return { valid: false, reason: 'URLs must not contain embedded credentials.' };
  }
  return { valid: true };
}

export function isSafeEvidenceRefOrUrl(rawValue: string): { valid: boolean; reason?: string } {
  const trimmed = rawValue.trim();
  if (!trimmed) return { valid: true };
  if (trimmed.startsWith('//') || trimmed.startsWith('\\\\')) {
    return { valid: false, reason: 'Protocol-relative evidence URLs are not allowed.' };
  }
  const compact = trimmed.replace(/[\s\u0000-\u001f]+/g, '');
  const schemeMatch = compact.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):/);
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme !== 'http' && scheme !== 'https') {
      return { valid: false, reason: `Unsafe URL scheme "${scheme}:" is not allowed in evidence references.` };
    }
    return isSafeHttpUrl(trimmed);
  }
  return { valid: true };
}

export function createGuestCheckoutToken(
  orderId: string,
  merchantId: string,
  secret: string,
  ttlMs = 24 * 60 * 60 * 1000
): string {
  const payloadB64 = Buffer.from(
    JSON.stringify({
      orderId,
      merchantId,
      exp: Date.now() + ttlMs,
    }),
    'utf8'
  ).toString('base64url');
  const sigHex = hmacSha256Hex(secret, `gct.v1.${payloadB64}`);
  return `gct_${payloadB64}.${sigHex}`;
}

export function inspectAndVerifyGuestCheckoutToken(
  token: string | undefined | null,
  secret: string
): { valid: boolean; orderId?: string; merchantId?: string } {
  if (!token || typeof token !== 'string' || !token.startsWith('gct_')) {
    return { valid: false };
  }
  const body = token.slice(4);
  const dotIdx = body.indexOf('.');
  if (dotIdx <= 0) return { valid: false };
  const payloadB64 = body.slice(0, dotIdx);
  const sigHex = body.slice(dotIdx + 1);
  if (!payloadB64 || !/^[0-9a-fA-F]{64}$/.test(sigHex)) {
    return { valid: false };
  }

  try {
    const expectedSig = hmacSha256Hex(secret, `gct.v1.${payloadB64}`);
    const actualBuf = Buffer.from(sigHex.toLowerCase(), 'hex');
    const expectedBuf = Buffer.from(expectedSig.toLowerCase(), 'hex');
    if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) {
      return { valid: false };
    }
    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as {
      orderId?: string;
      merchantId?: string;
      exp?: number;
    };
    if (!parsed.orderId || typeof parsed.exp !== 'number' || parsed.exp < Date.now()) {
      return { valid: false };
    }
    return { valid: true, orderId: parsed.orderId, merchantId: parsed.merchantId };
  } catch {
    return { valid: false };
  }
}

export function verifyGuestCheckoutToken(
  token: string | undefined | null,
  expectedOrderId: string,
  secret: string
): { valid: boolean; orderId?: string; merchantId?: string } {
  const inspected = inspectAndVerifyGuestCheckoutToken(token, secret);
  if (!inspected.valid || inspected.orderId !== expectedOrderId) {
    return { valid: false };
  }
  return inspected;
}

