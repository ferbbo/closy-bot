import { randomBytes } from 'crypto';
import { Prisma } from '@prisma/client';
import { CredentialsCipher, ENCRYPTED_PREFIX } from '../../common/crypto/credentials-cipher';
import { createChannelCredentialsMiddleware } from './channel-credentials.middleware';

const cipher = CredentialsCipher.fromEnv({
  CHANNEL_CREDENTIALS_KEY: randomBytes(32).toString('base64'),
});
const mw = createChannelCredentialsMiddleware(cipher);
const creds = { accessToken: 'EAAG-secret', phoneNumberId: '123', wabaId: '9' };

const params = (action: string, args: unknown, model = 'Channel') =>
  ({
    model,
    action,
    args,
    dataPath: [],
    runInTransaction: false,
  }) as unknown as Prisma.MiddlewareParams;

describe('createChannelCredentialsMiddleware (B5)', () => {
  it('create: guarda el token cifrado y devuelve la fila descifrada', async () => {
    let stored: Record<string, unknown> = {};
    const next = jest.fn(async (p: Prisma.MiddlewareParams) => {
      stored = { id: 'ch1', ...(p.args.data as Record<string, unknown>) };
      return { ...stored, credentials: { ...(stored.credentials as object) } };
    });
    const result = await mw(
      params('create', { data: { merchantId: 'm', credentials: creds } }),
      next,
    );
    const saved = stored.credentials as Record<string, string>;
    expect(saved.accessToken.startsWith(ENCRYPTED_PREFIX)).toBe(true);
    expect(saved.phoneNumberId).toBe('123');
    expect((result as { credentials: unknown }).credentials).toEqual(creds);
  });

  it('upsert y update: cifra create/update/data', async () => {
    const seen: Prisma.MiddlewareParams[] = [];
    const next = jest.fn(async (p: Prisma.MiddlewareParams) => {
      seen.push(p);
      return null;
    });
    await mw(
      params('upsert', {
        where: {},
        create: { credentials: creds },
        update: { credentials: creds },
      }),
      next,
    );
    await mw(params('update', { where: {}, data: { credentials: creds } }), next);
    await mw(params('updateMany', { where: {}, data: { credentials: creds } }), next);
    await mw(params('createMany', { data: [{ credentials: creds }] }), next);
    const tokens = [
      seen[0].args.create.credentials.accessToken,
      seen[0].args.update.credentials.accessToken,
      seen[1].args.data.credentials.accessToken,
      seen[2].args.data.credentials.accessToken,
      seen[3].args.data[0].credentials.accessToken,
    ];
    for (const t of tokens) expect(t.startsWith(ENCRYPTED_PREFIX)).toBe(true);
  });

  it('update sin credentials: no toca data', async () => {
    const next = jest.fn(async () => ({ id: 'ch1', status: 'connected' }));
    const args = { where: { id: 'ch1' }, data: { status: 'connected' } };
    await mw(params('update', args), next);
    expect(args.data).toEqual({ status: 'connected' });
  });

  it('findMany / findFirst / select: descifra; filas legacy en claro pasan igual', async () => {
    const enc = cipher.encryptSecrets(creds);
    const many = await mw(
      params('findMany', {}),
      jest.fn(async () => [
        { id: 'a', credentials: enc },
        { id: 'b', credentials: creds },
      ]),
    );
    expect(many).toEqual([
      { id: 'a', credentials: creds },
      { id: 'b', credentials: creds },
    ]);
    const one = await mw(
      params('findFirst', { select: { credentials: true } }),
      jest.fn(async () => ({ credentials: enc })),
    );
    expect(one).toEqual({ credentials: creds });
    expect(
      await mw(
        params('findUnique', {}),
        jest.fn(async () => null),
      ),
    ).toBeNull();
  });

  it('otros modelos: pasa sin tocar', async () => {
    const args = { data: { credentials: creds } };
    const next = jest.fn(async () => ({ credentials: 'x' }));
    await mw(params('create', args, 'Merchant'), next);
    expect(args.data.credentials).toBe(creds);
  });
});
