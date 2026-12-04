import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';

/**
 * Cifrado a nivel de aplicación de los secretos de `channels.credentials` (B5).
 *
 * - AES-256-GCM, IV aleatorio de 12 bytes, tag de 16 bytes, AAD fija.
 * - Formato de un valor cifrado: `enc:v1:<base64(iv | tag | ciphertext)>`.
 * - Solo se cifran los campos secretos (claves que contienen token/secret/password o terminan en
 *   `pin`, como `registrationPin`). Los
 *   identificadores (`phoneNumberId`, `wabaId`, `businessAccountId`) quedan en claro porque se
 *   usan en filtros JSON (`template-webhook.handler`) y no dan acceso por sí solos.
 * - Lectura tolerante: un valor sin prefijo `enc:v1:` se devuelve tal cual (filas legacy en claro
 *   hasta correr `scripts/encrypt-channel-credentials.ts`).
 * - Rotación: `previousKey` solo se usa para descifrar; todo lo nuevo se cifra con `currentKey`.
 */
export const ENCRYPTED_PREFIX = 'enc:v1:';
const AAD = Buffer.from('closy:channel-credentials:v1');
const IV_BYTES = 12;
const TAG_BYTES = 16;
// `pin$`: PIN de verificación en dos pasos del número (`registrationPin`, S6.1).
const SECRET_KEY_RE = /(token|secret|password|pin$)/i;

export class CredentialsKeyError extends Error {}

/**
 * Acepta 32 bytes en base64 (`openssl rand -base64 32`) o en hex (64 caracteres).
 * Vacío/undefined → null (sin cifrado). Cualquier otro valor lanza.
 */
export function parseCredentialsKey(raw: string | undefined | null): Buffer | null {
  const value = raw?.trim();
  if (!value) return null;
  const key = /^[0-9a-fA-F]{64}$/.test(value)
    ? Buffer.from(value, 'hex')
    : Buffer.from(value, 'base64');
  if (key.length !== 32) {
    throw new CredentialsKeyError(
      'CHANNEL_CREDENTIALS_KEY must be 32 bytes (base64 from `openssl rand -base64 32` or 64 hex chars)',
    );
  }
  return key;
}

export function isEncryptedValue(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(ENCRYPTED_PREFIX);
}

export function isSecretField(key: string): boolean {
  return SECRET_KEY_RE.test(key);
}

export class CredentialsCipher {
  constructor(
    private readonly currentKey: Buffer | null,
    private readonly previousKey: Buffer | null = null,
  ) {}

  static fromEnv(env: Record<string, string | undefined>): CredentialsCipher {
    return new CredentialsCipher(
      parseCredentialsKey(env.CHANNEL_CREDENTIALS_KEY),
      parseCredentialsKey(env.CHANNEL_CREDENTIALS_KEY_PREVIOUS),
    );
  }

  get enabled(): boolean {
    return this.currentKey !== null;
  }

  encryptValue(plain: string): string {
    if (!this.currentKey) throw new CredentialsKeyError('CHANNEL_CREDENTIALS_KEY is not set');
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.currentKey, iv);
    cipher.setAAD(AAD);
    const ciphertext = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    const payload = Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64');
    return `${ENCRYPTED_PREFIX}${payload}`;
  }

  decryptValue(value: string): string {
    if (!isEncryptedValue(value)) return value;
    const keys = [this.currentKey, this.previousKey].filter((k): k is Buffer => k !== null);
    if (keys.length === 0) {
      throw new CredentialsKeyError(
        'Encrypted channel credentials found but CHANNEL_CREDENTIALS_KEY is not set',
      );
    }
    const raw = Buffer.from(value.slice(ENCRYPTED_PREFIX.length), 'base64');
    const iv = raw.subarray(0, IV_BYTES);
    const tag = raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
    const ciphertext = raw.subarray(IV_BYTES + TAG_BYTES);
    for (const key of keys) {
      try {
        const decipher = createDecipheriv('aes-256-gcm', key, iv);
        decipher.setAAD(AAD);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
      } catch {
        // probar la siguiente clave (rotación)
      }
    }
    throw new CredentialsKeyError(
      'Cannot decrypt channel credentials with CHANNEL_CREDENTIALS_KEY(_PREVIOUS)',
    );
  }

  /** Cifra los campos secretos en claro de un objeto de credenciales. Sin clave: sin cambios. */
  encryptSecrets<T>(credentials: T): T {
    if (!this.enabled || !isPlainObject(credentials)) return credentials;
    const out: Record<string, unknown> = { ...credentials };
    for (const [k, v] of Object.entries(out)) {
      if (isSecretField(k) && typeof v === 'string' && v && !isEncryptedValue(v)) {
        out[k] = this.encryptValue(v);
      }
    }
    return out as T;
  }

  /** Descifra los campos `enc:v1:`; los valores en claro (legacy) pasan tal cual. */
  decryptSecrets<T>(credentials: T): T {
    if (!isPlainObject(credentials)) return credentials;
    let out: Record<string, unknown> | null = null;
    for (const [k, v] of Object.entries(credentials)) {
      if (isEncryptedValue(v)) {
        out ??= { ...credentials };
        out[k] = this.decryptValue(v);
      }
    }
    return (out ?? credentials) as T;
  }

  /** true si el objeto tiene algún secreto en claro o cifrado con una clave distinta a la actual. */
  needsReencryption(credentials: unknown): boolean {
    if (!this.enabled || !isPlainObject(credentials)) return false;
    return Object.entries(credentials).some(([k, v]) => {
      if (!isSecretField(k) || typeof v !== 'string' || !v) return false;
      if (!isEncryptedValue(v)) return true;
      try {
        new CredentialsCipher(this.currentKey).decryptValue(v);
        return false;
      } catch {
        return true;
      }
    });
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
