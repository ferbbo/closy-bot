import { Prisma } from '@prisma/client';
import { CredentialsCipher } from '../../common/crypto/credentials-cipher';

const READ_RESULT_ACTIONS = new Set([
  'findUnique',
  'findUniqueOrThrow',
  'findFirst',
  'findFirstOrThrow',
  'findMany',
  'create',
  'update',
  'upsert',
  'delete',
]);

type Args = Record<string, unknown>;

/**
 * B5: cifra los secretos de `Channel.credentials` al escribir y los descifra al leer, de forma
 * transparente para todos los servicios (onboarding, outbox, health, media, delivery).
 * Sin `CHANNEL_CREDENTIALS_KEY` (dev/test) escribe en claro; en producción la clave es obligatoria
 * (env.validation). Solo aplica al modelo Channel; las relaciones anidadas desde otros modelos no
 * seleccionan `credentials` en el código actual.
 */
export function createChannelCredentialsMiddleware(cipher: CredentialsCipher): Prisma.Middleware {
  const encryptData = (data: unknown): unknown => {
    if (Array.isArray(data)) return data.map(encryptData);
    if (!data || typeof data !== 'object') return data;
    const d = data as Args;
    if (!('credentials' in d)) return d;
    return { ...d, credentials: cipher.encryptSecrets(d.credentials) };
  };

  const decryptRow = (row: unknown): unknown => {
    if (!row || typeof row !== 'object' || !('credentials' in (row as Args))) return row;
    const r = row as Args;
    r.credentials = cipher.decryptSecrets(r.credentials);
    return r;
  };

  return async (params, next) => {
    if (params.model !== 'Channel') return next(params);

    const args = (params.args ?? {}) as Args;
    switch (params.action) {
      case 'create':
      case 'update':
      case 'createMany':
      case 'updateMany':
        if (args.data) args.data = encryptData(args.data);
        break;
      case 'upsert':
        if (args.create) args.create = encryptData(args.create);
        if (args.update) args.update = encryptData(args.update);
        break;
      default:
        break;
    }

    const result = await next(params);
    if (!READ_RESULT_ACTIONS.has(params.action)) return result;
    return Array.isArray(result) ? result.map(decryptRow) : decryptRow(result);
  };
}
