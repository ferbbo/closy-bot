import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../../persistence/prisma/prisma.service';
import type { FetchedMedia, MediaFetcher, MediaResult } from '../contracts';
import { DEFAULT_WHATSAPP_API_VERSION } from '../../../common/config/whatsapp-api.config';

const DOWNLOAD_TIMEOUT_MS = 10_000; // RN-24

/**
 * GraphMediaFetcher (S5.0-T2): descarga media de WhatsApp Cloud API en memoria.
 * GET /{media-id} → url temporal → GET url (ambas con el token del canal).
 * No persiste nada (RN-24): solo devuelve el buffer al llamador del turno.
 *
 * Token (multi-cliente): el del canal WhatsApp del comercio (`channels.credentials.accessToken`,
 * lo guarda el Embedded Signup). Con `channelId` se usa ese canal; sin él, el canal WhatsApp
 * activo más reciente del comercio. `WHATSAPP_ACCESS_TOKEN` queda solo como respaldo
 * (instalación de un solo comercio, Meta Sandbox), igual que el outbox dispatcher.
 */
@Injectable()
export class GraphMediaFetcher implements MediaFetcher {
  private readonly logger = new Logger(GraphMediaFetcher.name);

  constructor(
    private readonly configService: ConfigService,
    @Optional() private readonly prisma?: PrismaService,
  ) {}

  async fetch(
    merchantId: string,
    channelId: string | null,
    mediaId: string,
    limits: { maxBytes: number },
  ): Promise<MediaResult<FetchedMedia>> {
    const accessToken = await this.resolveAccessToken(merchantId, channelId);
    const apiUrl = this.configService.get<string>('WHATSAPP_API_URL', 'https://graph.facebook.com');
    const apiVersion = this.configService.get<string>(
      'WHATSAPP_API_VERSION',
      DEFAULT_WHATSAPP_API_VERSION,
    );

    if (!accessToken) {
      this.logger.warn(
        `No WhatsApp access token for merchant=${merchantId} (channel or WHATSAPP_ACCESS_TOKEN); media fetch skipped`,
      );
      return { ok: false, reason: 'PROVIDER_ERROR' };
    }

    try {
      const infoResponse = await this.withTimeout((signal) =>
        fetch(`${apiUrl}/${apiVersion}/${mediaId}`, {
          headers: { Authorization: `Bearer ${accessToken}` },
          signal,
        }),
      );
      if (!infoResponse.ok) {
        this.logger.warn(`Media info request failed with status ${infoResponse.status}`);
        return { ok: false, reason: 'DOWNLOAD_FAILED' };
      }
      const info = (await infoResponse.json()) as {
        url?: string;
        mime_type?: string;
        file_size?: number;
      };
      if (!info.url) {
        return { ok: false, reason: 'DOWNLOAD_FAILED' };
      }
      if (typeof info.file_size === 'number' && info.file_size > limits.maxBytes) {
        return { ok: false, reason: 'TOO_LARGE' };
      }

      const fileResponse = await this.withTimeout((signal) =>
        fetch(info.url as string, {
          headers: { Authorization: `Bearer ${accessToken}` },
          signal,
        }),
      );
      if (!fileResponse.ok) {
        return { ok: false, reason: 'DOWNLOAD_FAILED' };
      }
      const buffer = Buffer.from(await fileResponse.arrayBuffer());
      if (buffer.length === 0) {
        return { ok: false, reason: 'EMPTY' };
      }
      if (buffer.length > limits.maxBytes) {
        return { ok: false, reason: 'TOO_LARGE' };
      }

      return {
        ok: true,
        value: {
          buffer,
          mimeType: info.mime_type ?? 'application/octet-stream',
          sizeBytes: buffer.length,
        },
      };
    } catch (error) {
      if ((error as Error).name === 'AbortError') {
        return { ok: false, reason: 'TIMEOUT' };
      }
      this.logger.error(
        `Media fetch failed for merchant=${merchantId}: ${(error as Error).message}`,
      );
      return { ok: false, reason: 'PROVIDER_ERROR' };
    }
  }

  /** Token del canal del comercio; si no hay canal con token, el de la variable de entorno. */
  private async resolveAccessToken(merchantId: string, channelId: string | null): Promise<string> {
    const envToken = this.configService.get<string>('WHATSAPP_ACCESS_TOKEN', '') ?? '';
    if (!this.prisma) return envToken;
    try {
      const channel = await this.prisma.channel.findFirst({
        where: {
          merchantId,
          type: 'WHATSAPP',
          isActive: true,
          ...(channelId ? { id: channelId } : {}),
        },
        orderBy: { updatedAt: 'desc' },
        select: { credentials: true },
      });
      const token = (channel?.credentials as { accessToken?: unknown } | null)?.accessToken;
      if (typeof token === 'string' && token.trim() !== '') return token;
    } catch (error) {
      this.logger.warn(
        `Channel token lookup failed for merchant=${merchantId}: ${(error as Error).message}`,
      );
    }
    return envToken;
  }

  private async withTimeout(fn: (signal: AbortSignal) => Promise<Response>): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
    try {
      return await fn(controller.signal);
    } finally {
      clearTimeout(timer);
    }
  }
}
