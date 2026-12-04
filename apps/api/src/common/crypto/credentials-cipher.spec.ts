import { randomBytes } from 'crypto';
import {
  CredentialsCipher,
  CredentialsKeyError,
  ENCRYPTED_PREFIX,
  isEncryptedValue,
  parseCredentialsKey,
} from './credentials-cipher';

const keyB64 = () => randomBytes(32).toString('base64');

describe('CredentialsCipher (B5)', () => {
  const creds = { accessToken: 'EAAG-secret', appSecret: 'shh', phoneNumberId: '123', wabaId: '9' };

  it('parseCredentialsKey acepta base64 y hex de 32 bytes, vacío → null, otro → error', () => {
    expect(parseCredentialsKey(keyB64())?.length).toBe(32);
    expect(parseCredentialsKey(randomBytes(32).toString('hex'))?.length).toBe(32);
    expect(parseCredentialsKey('')).toBeNull();
    expect(parseCredentialsKey(undefined)).toBeNull();
    expect(() => parseCredentialsKey('dummy-test-value')).toThrow(CredentialsKeyError);
  });

  it('cifra solo los secretos, con IV aleatorio, y descifra al original', () => {
    const cipher = CredentialsCipher.fromEnv({ CHANNEL_CREDENTIALS_KEY: keyB64() });
    const enc = cipher.encryptSecrets(creds);
    expect(enc.accessToken.startsWith(ENCRYPTED_PREFIX)).toBe(true);
    expect(enc.appSecret.startsWith(ENCRYPTED_PREFIX)).toBe(true);
    expect(enc.accessToken).not.toContain('EAAG-secret');
    expect(enc.phoneNumberId).toBe('123');
    expect(enc.wabaId).toBe('9');
    expect(cipher.encryptSecrets(creds).accessToken).not.toBe(enc.accessToken);
    expect(cipher.decryptSecrets(enc)).toEqual(creds);
  });

  it('es idempotente: no re-cifra un valor ya cifrado', () => {
    const cipher = CredentialsCipher.fromEnv({ CHANNEL_CREDENTIALS_KEY: keyB64() });
    const once = cipher.encryptSecrets(creds);
    expect(cipher.encryptSecrets(once)).toEqual(once);
  });

  it('lee filas legacy en claro sin cambios', () => {
    const cipher = CredentialsCipher.fromEnv({ CHANNEL_CREDENTIALS_KEY: keyB64() });
    expect(cipher.decryptSecrets(creds)).toBe(creds);
  });

  it('sin clave: escribe en claro y falla con error claro si encuentra un valor cifrado', () => {
    const enc = CredentialsCipher.fromEnv({ CHANNEL_CREDENTIALS_KEY: keyB64() }).encryptSecrets(
      creds,
    );
    const noKey = CredentialsCipher.fromEnv({});
    expect(noKey.enabled).toBe(false);
    expect(noKey.encryptSecrets(creds)).toBe(creds);
    expect(() => noKey.decryptSecrets(enc)).toThrow(/CHANNEL_CREDENTIALS_KEY is not set/);
  });

  it('detecta manipulación (GCM) y clave equivocada', () => {
    const cipher = CredentialsCipher.fromEnv({ CHANNEL_CREDENTIALS_KEY: keyB64() });
    const enc = cipher.encryptValue('tok');
    const raw = Buffer.from(enc.slice(ENCRYPTED_PREFIX.length), 'base64');
    raw[raw.length - 1] ^= 0xff;
    expect(() => cipher.decryptValue(`${ENCRYPTED_PREFIX}${raw.toString('base64')}`)).toThrow(
      CredentialsKeyError,
    );
    const other = CredentialsCipher.fromEnv({ CHANNEL_CREDENTIALS_KEY: keyB64() });
    expect(() => other.decryptValue(enc)).toThrow(CredentialsKeyError);
  });

  it('rotación: descifra con la clave anterior y marca la fila para re-cifrar', () => {
    const oldKey = keyB64();
    const newKey = keyB64();
    const enc = CredentialsCipher.fromEnv({ CHANNEL_CREDENTIALS_KEY: oldKey }).encryptSecrets(
      creds,
    );
    const rotated = CredentialsCipher.fromEnv({
      CHANNEL_CREDENTIALS_KEY: newKey,
      CHANNEL_CREDENTIALS_KEY_PREVIOUS: oldKey,
    });
    expect(rotated.decryptSecrets(enc)).toEqual(creds);
    expect(rotated.needsReencryption(enc)).toBe(true);
    expect(rotated.needsReencryption(creds)).toBe(true);
    expect(rotated.needsReencryption(rotated.encryptSecrets(creds))).toBe(false);
  });

  it('S6.1: cifra el PIN de registro del número (registrationPin) y deja phoneRegistered en claro', () => {
    const cipher = CredentialsCipher.fromEnv({ CHANNEL_CREDENTIALS_KEY: keyB64() });
    const enc = cipher.encryptSecrets({
      ...creds,
      registrationPin: '123456',
      phoneRegistered: true,
    });
    expect(String(enc.registrationPin).startsWith(ENCRYPTED_PREFIX)).toBe(true);
    expect(enc.phoneRegistered).toBe(true);
    expect(cipher.decryptSecrets(enc)).toMatchObject({ registrationPin: '123456' });
  });

  it('isEncryptedValue', () => {
    expect(isEncryptedValue('enc:v1:abc')).toBe(true);
    expect(isEncryptedValue('EAAG')).toBe(false);
    expect(isEncryptedValue(3)).toBe(false);
  });
});
