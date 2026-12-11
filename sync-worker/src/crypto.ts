export const CLIENT_PBKDF2_ITERATIONS = 300_000;
export const SERVER_PBKDF2_ITERATIONS = 10_000;
export const MAX_WORKER_PBKDF2_ITERATIONS = 100_000;
export const DEFAULT_JWT_TTL_SECONDS = 90 * 24 * 60 * 60; // 90 days

const DUMMY_SALT_B64 = 'AAAAAAAAAAAAAAAAAAAAAA==';
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export type UserRole = 'admin' | 'user';

export interface UserHashRecord {
  salt: string;
  hash: string;
  iterations: number;
}

export interface JwtPayload {
  sub: string;
  iat: number;
  exp: number;
  tv?: number;
  role?: UserRole;
}

export function base64Encode(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export function base64Decode(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function base64UrlEncode(bytes: Uint8Array): string {
  return base64Encode(bytes)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

export function base64UrlDecode(value: string): Uint8Array<ArrayBuffer> {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((value.length + 3) % 4);
  return base64Decode(padded);
}

export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export async function deriveClientAuthProof(userId: string, password: string): Promise<string> {
  const normalized = userId.trim().toLowerCase();
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    textEncoder.encode(password),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const salt = textEncoder.encode(`pwa-sync-auth:v1:${normalized}`);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: CLIENT_PBKDF2_ITERATIONS, hash: 'SHA-256' },
    keyMaterial,
    256,
  );
  return base64Encode(new Uint8Array(bits));
}

export async function deriveServerHash(
  authProof: string,
  saltB64: string,
  iterations: number,
): Promise<Uint8Array<ArrayBuffer>> {
  if (!Number.isInteger(iterations) || iterations < 1 || iterations > MAX_WORKER_PBKDF2_ITERATIONS) {
    throw new Error(`Invalid PBKDF2 iteration count: ${iterations}`);
  }
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    textEncoder.encode(authProof),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const salt = base64Decode(saltB64);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    keyMaterial,
    256,
  );
  return new Uint8Array(bits);
}

export async function verifyAuthProof(
  authProof: string,
  record: UserHashRecord | undefined,
): Promise<boolean> {
  if (!record || !authProof) {
    await deriveServerHash(authProof || 'dummy-proof', DUMMY_SALT_B64, SERVER_PBKDF2_ITERATIONS);
    return false;
  }
  try {
    const derived = await deriveServerHash(authProof, record.salt, record.iterations);
    const expected = base64Decode(record.hash);
    return constantTimeEqual(derived, expected);
  } catch {
    return false;
  }
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    textEncoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
}

export async function createServerPasswordRecord(authProof: string): Promise<UserHashRecord> {
  const saltBytes = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(16)));
  const salt = base64Encode(saltBytes);
  const hashBytes = await deriveServerHash(authProof, salt, SERVER_PBKDF2_ITERATIONS);
  return {
    salt,
    hash: base64Encode(hashBytes),
    iterations: SERVER_PBKDF2_ITERATIONS,
  };
}

export function normalizeInviteCode(code: string): string {
  return code.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(value));
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

const INVITE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function generateInviteCode(): string {
  const raw = crypto.getRandomValues(new Uint8Array(16));
  const chars: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    chars.push(INVITE_ALPHABET[raw[i] % INVITE_ALPHABET.length]);
  }
  return `${chars.slice(0, 4).join('')}-${chars.slice(4, 8).join('')}-${chars.slice(8, 12).join('')}-${chars.slice(12, 16).join('')}`;
}

export async function signJwt(
  userId: string,
  secret: string,
  ttlSeconds = DEFAULT_JWT_TTL_SECONDS,
  opts?: { tokenVersion?: number; role?: UserRole },
): Promise<{ token: string; expiresAt: number }> {
  const iat = Math.floor(Date.now() / 1000);
  const exp = iat + ttlSeconds;
  const tv = opts?.tokenVersion ?? 1;
  const role: UserRole = opts?.role === 'admin' ? 'admin' : 'user';
  const header = base64UrlEncode(textEncoder.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const payload = base64UrlEncode(
    textEncoder.encode(JSON.stringify({ sub: userId, iat, exp, tv, role } satisfies JwtPayload)),
  );
  const signingInput = `${header}.${payload}`;
  const key = await importHmacKey(secret);
  const signature = await crypto.subtle.sign('HMAC', key, textEncoder.encode(signingInput));
  return {
    token: `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`,
    expiresAt: exp * 1000,
  };
}

export async function verifyJwt(
  token: string,
  secret: string,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<JwtPayload | null> {
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some(p => p.length === 0)) return null;

  try {
    const header = JSON.parse(textDecoder.decode(base64UrlDecode(parts[0]))) as { alg?: string };
    if (header.alg !== 'HS256') return null;

    const key = await importHmacKey(secret);
    const expectedSig = new Uint8Array(
      await crypto.subtle.sign('HMAC', key, textEncoder.encode(`${parts[0]}.${parts[1]}`)),
    );
    const actualSig = base64UrlDecode(parts[2]);
    if (!constantTimeEqual(expectedSig, actualSig)) return null;

    const payload = JSON.parse(textDecoder.decode(base64UrlDecode(parts[1]))) as Partial<JwtPayload>;
    if (
      typeof payload.sub !== 'string' ||
      payload.sub.length === 0 ||
      typeof payload.iat !== 'number' ||
      typeof payload.exp !== 'number'
    ) {
      return null;
    }
    if (payload.exp <= nowSec) return null;

    const tv =
      typeof payload.tv === 'number' && Number.isInteger(payload.tv) && payload.tv >= 1
        ? payload.tv
        : 1;
    const role: UserRole | undefined =
      payload.role === 'admin' || payload.role === 'user' ? payload.role : undefined;

    return { sub: payload.sub, iat: payload.iat, exp: payload.exp, tv, ...(role ? { role } : {}) };
  } catch {
    return null;
  }
}
