import { ConfigService } from '@nestjs/config';
import type { PrismaService } from '../../../persistence/prisma/prisma.service';
import { GraphMediaFetcher } from './media-fetcher.service';

describe('GraphMediaFetcher (S5.0-T2)', () => {
  const config = {
    get: jest.fn((key: string, fallback?: unknown) => {
      if (key === 'WHATSAPP_ACCESS_TOKEN') return 'test-token';
      if (key === 'WHATSAPP_API_URL') return 'https://graph.example';
      if (key === 'WHATSAPP_API_VERSION') return 'v18.0';
      return fallback;
    }),
  } as unknown as ConfigService;

  let fetcher: GraphMediaFetcher;
  const originalFetch = global.fetch;

  beforeEach(() => {
    fetcher = new GraphMediaFetcher(config);
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('downloads the media and returns buffer + mimeType', async () => {
    // TextEncoder gives an exact-size ArrayBuffer (unlike Buffer.from, which can be pool-backed)
    const bytes = new TextEncoder().encode('hola');
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          url: 'https://graph.example/file',
          mime_type: 'audio/ogg',
          file_size: bytes.length,
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        arrayBuffer: async () => bytes.buffer,
      }) as unknown as typeof fetch;

    const result = await fetcher.fetch('merchant-1', null, 'media-1', { maxBytes: 1_000 });

    expect(result).toEqual({
      ok: true,
      value: { buffer: Buffer.from(bytes), mimeType: 'audio/ogg', sizeBytes: bytes.length },
    });
  });

  it('returns TOO_LARGE when file_size exceeds the limit', async () => {
    global.fetch = jest.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({ url: 'https://graph.example/file', file_size: 999_999 }),
    }) as unknown as typeof fetch;

    const result = await fetcher.fetch('merchant-1', null, 'media-1', { maxBytes: 10 });

    expect(result).toEqual({ ok: false, reason: 'TOO_LARGE' });
  });

  it('returns DOWNLOAD_FAILED when the media info request fails', async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 404 }) as unknown as typeof fetch;

    const result = await fetcher.fetch('merchant-1', null, 'media-1', { maxBytes: 1_000 });

    expect(result).toEqual({ ok: false, reason: 'DOWNLOAD_FAILED' });
  });

  it('returns EMPTY when the downloaded buffer has zero bytes', async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ url: 'https://graph.example/file' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        arrayBuffer: async () => new ArrayBuffer(0),
      }) as unknown as typeof fetch;

    const result = await fetcher.fetch('merchant-1', null, 'media-1', { maxBytes: 1_000 });

    expect(result).toEqual({ ok: false, reason: 'EMPTY' });
  });

  it('returns TIMEOUT when the request aborts', async () => {
    global.fetch = jest.fn().mockImplementation(() => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      return Promise.reject(err);
    }) as unknown as typeof fetch;

    const result = await fetcher.fetch('merchant-1', null, 'media-1', { maxBytes: 1_000 });

    expect(result).toEqual({ ok: false, reason: 'TIMEOUT' });
  });

  it('returns PROVIDER_ERROR when WHATSAPP_ACCESS_TOKEN is missing', async () => {
    const emptyConfig = {
      get: jest.fn((_key: string, fallback?: unknown) => fallback),
    } as unknown as ConfigService;
    const fetcherWithoutToken = new GraphMediaFetcher(emptyConfig);

    const result = await fetcherWithoutToken.fetch('merchant-1', null, 'media-1', {
      maxBytes: 1_000,
    });

    expect(result).toEqual({ ok: false, reason: 'PROVIDER_ERROR' });
  });

  describe('token por canal (multi-cliente)', () => {
    const okFetch = () =>
      jest
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ url: 'https://graph.example/file', mime_type: 'image/jpeg' }),
        })
        .mockResolvedValueOnce({
          ok: true,
          arrayBuffer: async () => new TextEncoder().encode('img').buffer,
        });
    const authOf = (mock: jest.Mock, call: number): string =>
      (mock.mock.calls[call][1] as { headers: Record<string, string> }).headers.Authorization;
    const prismaWith = (findFirst: jest.Mock) =>
      ({ channel: { findFirst } }) as unknown as PrismaService;

    it('uses the access token of the merchant WhatsApp channel, not the env token', async () => {
      const findFirst = jest
        .fn()
        .mockResolvedValue({ credentials: { accessToken: 'channel-token-B' } });
      const mock = okFetch();
      global.fetch = mock as unknown as typeof fetch;

      const result = await new GraphMediaFetcher(config, prismaWith(findFirst)).fetch(
        'merchant-B',
        null,
        'media-1',
        { maxBytes: 1_000 },
      );

      expect(result.ok).toBe(true);
      expect(findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { merchantId: 'merchant-B', type: 'WHATSAPP', isActive: true },
        }),
      );
      expect(authOf(mock, 0)).toBe('Bearer channel-token-B');
      expect(authOf(mock, 1)).toBe('Bearer channel-token-B');
    });

    it('scopes the lookup to channelId when the caller knows it', async () => {
      const findFirst = jest.fn().mockResolvedValue({ credentials: { accessToken: 'tok-ch-9' } });
      global.fetch = okFetch() as unknown as typeof fetch;

      await new GraphMediaFetcher(config, prismaWith(findFirst)).fetch('m-1', 'ch-9', 'media-1', {
        maxBytes: 1_000,
      });

      expect(findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { merchantId: 'm-1', type: 'WHATSAPP', isActive: true, id: 'ch-9' },
        }),
      );
    });

    it('falls back to WHATSAPP_ACCESS_TOKEN when the merchant has no channel with token', async () => {
      const findFirst = jest.fn().mockResolvedValue({ credentials: {} });
      const mock = okFetch();
      global.fetch = mock as unknown as typeof fetch;

      await new GraphMediaFetcher(config, prismaWith(findFirst)).fetch('m-1', null, 'media-1', {
        maxBytes: 1_000,
      });

      expect(authOf(mock, 0)).toBe('Bearer test-token');
    });

    it('falls back to WHATSAPP_ACCESS_TOKEN when the channel lookup fails', async () => {
      const findFirst = jest.fn().mockRejectedValue(new Error('db down'));
      const mock = okFetch();
      global.fetch = mock as unknown as typeof fetch;

      const result = await new GraphMediaFetcher(config, prismaWith(findFirst)).fetch(
        'm-1',
        null,
        'media-1',
        { maxBytes: 1_000 },
      );

      expect(result.ok).toBe(true);
      expect(authOf(mock, 0)).toBe('Bearer test-token');
    });
  });
});
