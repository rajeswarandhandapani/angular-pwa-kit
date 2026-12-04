// Client-side Web Crypto helpers for zero-knowledge cloud auth proofs and E2EE backups.

export const CLIENT_PBKDF2_ITERATIONS = 300_000;
export const E2EE_PBKDF2_ITERATIONS = 300_000;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export interface EncryptedEnvelope {
  alg: 'AES-GCM';
  v: 1;
  iterations: number;
  salt: string;
  iv: string;
  data: string;
}

function encodeBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += String.fromCharCode(bytes[i]);
  }
  return btoa(out);
}

function decodeBase64(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function deriveAesKey(
  passphrase: string,
  salt: Uint8Array<ArrayBuffer>,
  iterations: number,
  usage: KeyUsage,
): Promise<CryptoKey> {
  const raw = await crypto.subtle.importKey(
    'raw',
    textEncoder.encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    raw,
    { name: 'AES-GCM', length: 256 },
    false,
    [usage],
  );
}

export async function deriveAuthProof(userId: string, password: string): Promise<string> {
  const normalized = userId.trim().toLowerCase();
  if (!normalized) throw new Error('User ID is required.');
  if (!password) throw new Error('Password is required.');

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
  return encodeBase64(new Uint8Array(bits));
}

export async function encryptJson(
  value: unknown,
  passphrase: string,
  iterations = E2EE_PBKDF2_ITERATIONS,
): Promise<string> {
  if (!passphrase) throw new Error('Encryption passphrase is required.');

  const salt = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(16)));
  const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
  const key = await deriveAesKey(passphrase, salt, iterations, 'encrypt');
  const plain = textEncoder.encode(JSON.stringify(value));
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain);

  const envelope: EncryptedEnvelope = {
    alg: 'AES-GCM',
    v: 1,
    iterations,
    salt: encodeBase64(salt),
    iv: encodeBase64(iv),
    data: encodeBase64(new Uint8Array(cipher)),
  };
  return JSON.stringify(envelope);
}

export async function decryptJson<T = unknown>(text: string, passphrase: string): Promise<T> {
  if (!passphrase) throw new Error('Encryption passphrase is required.');

  let parsed: Partial<EncryptedEnvelope>;
  try {
    parsed = JSON.parse(text) as Partial<EncryptedEnvelope>;
  } catch {
    throw new Error('Cloud backup payload is not valid JSON.');
  }

  if (
    !parsed ||
    parsed.alg !== 'AES-GCM' ||
    typeof parsed.salt !== 'string' ||
    typeof parsed.iv !== 'string' ||
    typeof parsed.data !== 'string' ||
    !Number.isInteger(parsed.iterations) ||
    (parsed.iterations ?? 0) < 1
  ) {
    throw new Error('Cloud backup payload is not a valid encrypted envelope.');
  }

  try {
    const key = await deriveAesKey(
      passphrase,
      decodeBase64(parsed.salt),
      parsed.iterations!,
      'decrypt',
    );
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: decodeBase64(parsed.iv) },
      key,
      decodeBase64(parsed.data),
    );
    return JSON.parse(textDecoder.decode(plain)) as T;
  } catch {
    throw new Error('Wrong encryption passphrase, or the cloud data is damaged.');
  }
}
