import { scrypt as nodeScrypt, timingSafeEqual as nodeTimingSafeEqual } from 'node:crypto';
import QRCode from 'qrcode';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim();
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) {
    throw new Error('Invalid hex string');
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < clean.length; i += 2) {
    out[i / 2] = parseInt(clean.slice(i, i + 2), 16);
  }
  return out;
}

export function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export function base64ToUint8Array(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function generateOpaqueToken(bytes = 32): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return bytesToHex(buf);
}

export function generateId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '')}`;
}

export async function sha256BytesAsync(input: string | Uint8Array): Promise<Uint8Array> {
  const data = typeof input === 'string' ? encoder.encode(input) : new Uint8Array(input);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return new Uint8Array(digest);
}

export async function sha256HexAsync(input: string): Promise<string> {
  return bytesToHex(await sha256BytesAsync(input));
}

export async function hmacSha256HexAsync(secret: string, input: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(input));
  return bytesToHex(new Uint8Array(sig));
}

export function constantTimeBytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export async function timingSafeStringEqualAsync(a: string, b: string): Promise<boolean> {
  const [hashA, hashB] = await Promise.all([sha256BytesAsync(a), sha256BytesAsync(b)]);
  return constantTimeBytesEqual(hashA, hashB);
}

/**
 * Hardware-accelerated Web Crypto PBKDF2-SHA256 hashing for Cloudflare Workers isolates.
 * Fast in V8 (never trips free-tier 10ms JS CPU limit) while storing standard random 16-byte salt.
 */
export async function hashPasswordAsync(password: string): Promise<string> {
  if (!password || password.length < 8) {
    throw new Error('Password must be at least 8 characters long');
  }
  const saltHex = generateOpaqueToken(16);
  const iterations = 100_000;
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    encoder.encode(password),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      hash: 'SHA-256',
      salt: encoder.encode(saltHex),
      iterations,
    },
    keyMaterial,
    512
  );
  return `pbkdf2$sha256$${iterations}$${saltHex}$${bytesToHex(new Uint8Array(bits))}`;
}

/**
 * Verifies BOTH native Workers PBKDF2 hashes AND legacy Node SQLite `scrypt$N$r$p$salt$hash` rows
 * so imported users from `data/pi-trade-connect.db` continue signing in seamlessly.
 */
export async function verifyPasswordAsync(password: string, storedHash: string): Promise<boolean> {
  if (!password || !storedHash) return false;
  const parts = storedHash.split('$');

  if (parts.length === 5 && parts[0] === 'pbkdf2' && parts[1] === 'sha256') {
    const iterations = Number(parts[2]);
    const saltHex = parts[3];
    const expectedHex = parts[4];
    if (!Number.isFinite(iterations) || iterations < 10_000 || !saltHex || !expectedHex) {
      return false;
    }
    try {
      const expectedBytes = hexToBytes(expectedHex);
      const keyMaterial = await crypto.subtle.importKey(
        'raw',
        encoder.encode(password),
        'PBKDF2',
        false,
        ['deriveBits']
      );
      const bits = await crypto.subtle.deriveBits(
        {
          name: 'PBKDF2',
          hash: 'SHA-256',
          salt: encoder.encode(saltHex),
          iterations,
        },
        keyMaterial,
        expectedBytes.length * 8
      );
      return constantTimeBytesEqual(new Uint8Array(bits), expectedBytes);
    } catch {
      return false;
    }
  }

  // Legacy scrypt format from Node SQLite (`scrypt$16384$8$1$salt$hex`)
  if (parts.length === 6 && parts[0] === 'scrypt') {
    const N = Number(parts[1]);
    const r = Number(parts[2]);
    const p = Number(parts[3]);
    const salt = parts[4];
    const expectedHex = parts[5];
    try {
      const expectedBuf = Buffer.from(expectedHex, 'hex');
      const derived = await new Promise<Buffer>((resolve, reject) => {
        nodeScrypt(password, salt, expectedBuf.length, { N, r, p }, (err, key) => {
          if (err) reject(err);
          else resolve(key);
        });
      });
      return derived.length === expectedBuf.length && nodeTimingSafeEqual(derived, expectedBuf);
    } catch {
      return false;
    }
  }

  return false;
}

export async function generateApiKeyPairAsync(mode: 'test' | 'live'): Promise<{
  plaintextKey: string;
  keyPrefix: string;
  keyHash: string;
}> {
  const randomPart = generateOpaqueToken(24);
  const prefix = mode === 'live' ? 'ptc_live_' : 'ptc_test_';
  const plaintextKey = `${prefix}${randomPart}`;
  return {
    plaintextKey,
    keyPrefix: plaintextKey.slice(0, 16),
    keyHash: await sha256HexAsync(plaintextKey),
  };
}

export async function signHmacPayloadAsync(
  secret: string,
  timestampSec: number,
  rawBody: string
): Promise<string> {
  return hmacSha256HexAsync(secret, `${timestampSec}.${rawBody}`);
}

export async function verifyHmacSignatureAsync(
  secret: string,
  timestampHeader: string | undefined,
  signatureHeader: string | undefined,
  rawBody: string,
  maxSkewSeconds = 300
): Promise<{ valid: boolean; reason?: string }> {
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

  const expectedHex = await signHmacPayloadAsync(secret, ts, rawBody);
  const actualHex = signatureHeader.replace(/^sha256=/, '').trim();
  try {
    const expectedBytes = hexToBytes(expectedHex);
    const actualBytes = hexToBytes(actualHex);
    if (expectedBytes.length !== actualBytes.length) {
      return { valid: false, reason: 'Signature length mismatch' };
    }
    if (!constantTimeBytesEqual(expectedBytes, actualBytes)) {
      return { valid: false, reason: 'Invalid HMAC signature' };
    }
    return { valid: true };
  } catch {
    return { valid: false, reason: 'Malformed signature hex' };
  }
}

// RFC 6238 TOTP (Web Crypto HMAC-SHA1)
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function generateTotpSecret(bytes = 20): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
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

function decodeBase32(secret: string): Uint8Array {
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
  return new Uint8Array(out);
}

export async function generateTotpCodeAsync(secret: string, timeStepOffset = 0): Promise<string> {
  const keyBytes = decodeBase32(secret);
  const counter = BigInt(Math.floor(Date.now() / 1000 / 30) + timeStepOffset);
  const counterBuf = new Uint8Array(8);
  new DataView(counterBuf.buffer).setBigUint64(0, counter, false);

  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    new Uint8Array(keyBytes),
    { name: 'HMAC', hash: 'SHA-1' },
    false,
    ['sign']
  );
  const hmac = new Uint8Array(await crypto.subtle.sign('HMAC', cryptoKey, counterBuf));
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(binary % 1_000_000).padStart(6, '0');
}

export async function verifyTotpCodeWithStepAsync(
  secret: string,
  code: string,
  lastUsedStep?: number | null
): Promise<{ valid: boolean; matchedStep: number | null; replayed?: boolean }> {
  const cleaned = code.trim();
  if (!/^\d{6}$/.test(cleaned)) {
    return { valid: false, matchedStep: null };
  }
  const baseStep = Math.floor(Date.now() / 1000 / 30);
  for (const offset of [-1, 0, 1]) {
    const expected = await generateTotpCodeAsync(secret, offset);
    if (constantTimeBytesEqual(encoder.encode(expected), encoder.encode(cleaned))) {
      const matchedStep = baseStep + offset;
      if (typeof lastUsedStep === 'number' && Number.isFinite(lastUsedStep) && matchedStep <= lastUsedStep) {
        return { valid: false, matchedStep, replayed: true };
      }
      return { valid: true, matchedStep };
    }
  }
  return { valid: false, matchedStep: null };
}

export async function verifyTotpCodeAsync(secret: string, code: string): Promise<boolean> {
  return (await verifyTotpCodeWithStepAsync(secret, code)).valid;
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
    const bytes = new Uint8Array(8);
    crypto.getRandomValues(bytes);
    let raw = '';
    for (let j = 0; j < 8; j++) {
      raw += RECOVERY_CODE_ALPHABET[bytes[j] & 31];
    }
    codes.push(`${raw.slice(0, 4)}-${raw.slice(4)}`);
  }
  return codes;
}

export async function hashMfaRecoveryCodesAsync(codes: string[]): Promise<StoredMfaRecoveryCode[]> {
  return Promise.all(
    codes.map(async (c) => ({
      hash: await sha256HexAsync(normalizeRecoveryCode(c)),
      usedAt: null,
    }))
  );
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

export async function consumeMfaRecoveryCodeAsync(
  jsonStr: string | null | undefined,
  candidateCode: string
): Promise<{ valid: boolean; updatedJson: string | null; remaining: number }> {
  const list = parseStoredRecoveryCodes(jsonStr);
  const normalized = normalizeRecoveryCode(candidateCode);
  if (normalized.length !== 8 || list.length === 0) {
    return { valid: false, updatedJson: null, remaining: list.filter((c) => !c.usedAt).length };
  }
  const candidateHash = await sha256HexAsync(normalized);
  const nowIso = new Date().toISOString();
  let matchedIndex = -1;
  for (let i = 0; i < list.length; i++) {
    if (!list[i].usedAt && (await timingSafeStringEqualAsync(list[i].hash, candidateHash))) {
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

export async function encryptMfaSecretAsync(
  secret: string,
  env: Record<string, unknown>
): Promise<string> {
  return encryptSecretAsync(secret, env);
}

export async function decryptMfaSecretAsync(
  stored: string | null | undefined,
  env: Record<string, unknown>
): Promise<string | null> {
  if (!stored) return null;
  const trimmed = stored.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('v1.')) {
    return decryptSecretAsync(trimmed, env);
  }
  if (/^[A-Z2-7=\s]+$/i.test(trimmed)) {
    return trimmed.toUpperCase().replace(/\s+/g, '');
  }
  return null;
}

export async function generateQrSvgDataUrl(text: string): Promise<string> {
  const svg = await QRCode.toString(text, { type: 'svg', width: 220, margin: 1 });
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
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
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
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

async function getEncryptionKeyCandidatesAsync(
  env: Record<string, unknown>
): Promise<{ primary: Uint8Array; fallbacks: Uint8Array[] }> {
  const str = (k: string) => (typeof env[k] === 'string' ? (env[k] as string).trim() : '');
  const processNodeEnv =
    typeof globalThis !== 'undefined' &&
    typeof (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.NODE_ENV === 'string'
      ? (globalThis as { process?: { env?: Record<string, string | undefined> } }).process!.env!.NODE_ENV!.trim().toLowerCase()
      : '';
  const envEnvironment = str('ENVIRONMENT').toLowerCase() || str('NODE_ENV').toLowerCase() || processNodeEnv;
  const isProductionCrypto = envEnvironment ? envEnvironment === 'production' : true;

  const dedicated = str('CREDENTIAL_ENCRYPTION_KEY');
  const hasValidDedicated = Boolean(
    dedicated && dedicated.length >= 16 && !isPlaceholderSecretValue(dedicated)
  );

  const legacyList = str('CREDENTIAL_ENCRYPTION_LEGACY_KEYS')
    .split(',')
    .map((k) => k.trim())
    .filter((k) => Boolean(k) && !isPlaceholderSecretValue(k));

  const deriveDedicated = (raw: string) => sha256BytesAsync(`ptc:cred-enc:v1:${raw}`);
  const deriveLegacy = (raw: string) => sha256BytesAsync(raw);

  if (isProductionCrypto) {
    if (!hasValidDedicated) {
      throw new Error(
        'CREDENTIAL_ENCRYPTION_KEY_REQUIRED: CREDENTIAL_ENCRYPTION_KEY (minimum 16 characters) must be configured in production.'
      );
    }
    const primary = await deriveDedicated(dedicated);
    const fallbacks: Uint8Array[] = [];
    for (const lk of legacyList) {
      fallbacks.push(await deriveDedicated(lk));
      fallbacks.push(await deriveLegacy(lk));
    }
    return { primary, fallbacks };
  }

  const legacySecretFallbacks = [
    str('WEBHOOK_SIGNING_SECRET'),
    str('SESSION_SECRET'),
    str('COOKIE_SECRET'),
    'ptc-dev-webhook-cipher-key',
  ].filter((v) => Boolean(v) && !isPlaceholderSecretValue(v));

  const primary = hasValidDedicated
    ? await deriveDedicated(dedicated)
    : await deriveLegacy(legacySecretFallbacks[0] || 'ptc-dev-webhook-cipher-key');

  const fallbacks: Uint8Array[] = [];
  for (const lk of legacyList) {
    fallbacks.push(await deriveDedicated(lk));
    fallbacks.push(await deriveLegacy(lk));
  }
  for (const lf of legacySecretFallbacks) {
    const buf = await deriveLegacy(lf);
    if (!constantTimeBytesEqual(buf, primary)) {
      fallbacks.push(buf);
    }
  }

  return { primary, fallbacks };
}

/**
 * Encrypts plaintext into `v1.<ivHex>.<tagHex>.<ciphertextHex>` using Web Crypto AES-256-GCM,
 * 100% interoperable byte-for-byte with Node `crypto` AES-256-GCM in `packages/security/src/crypto.ts`.
 */
export async function encryptSecretAsync(
  plaintext: string,
  env: Record<string, unknown>
): Promise<string> {
  const { primary } = await getEncryptionKeyCandidatesAsync(env);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);

  const key = await crypto.subtle.importKey(
    'raw',
    new Uint8Array(primary),
    { name: 'AES-GCM' },
    false,
    ['encrypt']
  );

  const combined = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, tagLength: 128 },
      key,
      encoder.encode(plaintext)
    )
  );

  // Web Crypto AES-GCM appends the 16-byte authentication tag at the end
  const ciphertext = combined.slice(0, combined.length - 16);
  const tag = combined.slice(combined.length - 16);

  return `v1.${bytesToHex(iv)}.${bytesToHex(tag)}.${bytesToHex(ciphertext)}`;
}

export async function decryptSecretAsync(
  encoded: string,
  env: Record<string, unknown>
): Promise<string | null> {
  if (!encoded) return null;
  const parts = encoded.split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') return null;

  let iv: Uint8Array;
  let tag: Uint8Array;
  let ciphertext: Uint8Array;
  try {
    iv = hexToBytes(parts[1]);
    tag = hexToBytes(parts[2]);
    ciphertext = hexToBytes(parts[3]);
  } catch {
    return null;
  }

  const combined = new Uint8Array(ciphertext.length + tag.length);
  combined.set(ciphertext, 0);
  combined.set(tag, ciphertext.length);

  const { primary, fallbacks } = await getEncryptionKeyCandidatesAsync(env);
  for (const rawKey of [primary, ...fallbacks]) {
    try {
      const key = await crypto.subtle.importKey(
        'raw',
        new Uint8Array(rawKey),
        { name: 'AES-GCM' },
        false,
        ['decrypt']
      );
      const plainBuf = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: new Uint8Array(iv), tagLength: 128 },
        key,
        combined
      );
      return decoder.decode(plainBuf);
    } catch {
      // Try next fallback key (zero-downtime key rotation compatibility)
    }
  }
  return null;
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

function encodeBase64Url(input: string): string {
  return uint8ArrayToBase64(encoder.encode(input))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function decodeBase64Url(b64u: string): string {
  const pad = '='.repeat((4 - (b64u.length % 4)) % 4);
  const b64 = b64u.replace(/-/g, '+').replace(/_/g, '/') + pad;
  return decoder.decode(base64ToUint8Array(b64));
}

export async function createGuestCheckoutTokenAsync(
  orderId: string,
  merchantId: string,
  secret: string,
  ttlMs = 24 * 60 * 60 * 1000
): Promise<string> {
  const payloadB64 = encodeBase64Url(
    JSON.stringify({
      orderId,
      merchantId,
      exp: Date.now() + ttlMs,
    })
  );
  const sigHex = await hmacSha256HexAsync(secret, `gct.v1.${payloadB64}`);
  return `gct_${payloadB64}.${sigHex}`;
}

export async function inspectAndVerifyGuestCheckoutTokenAsync(
  token: string | undefined | null,
  secret: string
): Promise<{ valid: boolean; orderId?: string; merchantId?: string }> {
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
    const expectedSig = await hmacSha256HexAsync(secret, `gct.v1.${payloadB64}`);
    if (!constantTimeBytesEqual(hexToBytes(sigHex.toLowerCase()), hexToBytes(expectedSig.toLowerCase()))) {
      return { valid: false };
    }
    const parsed = JSON.parse(decodeBase64Url(payloadB64)) as {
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

export async function verifyGuestCheckoutTokenAsync(
  token: string | undefined | null,
  expectedOrderId: string,
  secret: string
): Promise<{ valid: boolean; orderId?: string; merchantId?: string }> {
  const inspected = await inspectAndVerifyGuestCheckoutTokenAsync(token, secret);
  if (!inspected.valid || inspected.orderId !== expectedOrderId) {
    return { valid: false };
  }
  return inspected;
}

