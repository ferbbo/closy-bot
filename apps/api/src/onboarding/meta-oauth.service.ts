import {
  Injectable,
  Logger,
  ConflictException,
  BadRequestException,
  NotFoundException,
  ForbiddenException,
} from '@nestjs/common';
import { randomInt, randomUUID } from 'crypto';
import { Prisma } from '@prisma/client';
import { MetaEmbeddedSignupProvider } from './providers/meta-embedded-signup.provider';
import { PrismaService } from '../persistence/prisma/prisma.service';
import { MetaPhoneNumber, MetaWabaInfo, WabaInfoDto } from './dto/waba-info.dto';
import { FeatureFlagsService } from '../common/feature-flags/feature-flags.service';
import type { TemplateProvisionReport } from '../verticals/delivery/messaging/whatsapp-template-provisioner';

interface ChannelCredentials {
  accessToken?: string;
  phoneNumberId?: string;
  wabaId?: string;
  appSecret?: string;
  businessId?: string;
  /** S6.1-T2: PIN de 2 pasos con el que se registró el número (`/register`). */
  registrationPin?: string;
  /** S6.1-T2: false si el último `/register` falló (el canal queda en `error`). */
  phoneRegistered?: boolean;
}

/** S6.1: datos del session info v5 + código de `FB.login`. */
export interface EmbeddedSignupInput {
  code: string;
  phoneNumberId: string;
  wabaId: string;
  businessId?: string;
  isOnBizApp?: boolean;
}

export interface OnboardedChannel {
  channelId: string;
  displayName: string;
  status: 'pending' | 'connected' | 'error';
  statusReason: string | null;
  webhookSubscribed: boolean;
  /** S6.1-T3: plantillas del catálogo; `null` si no aplica (vertical apagada o no restaurante). */
  templates: TemplateProvisionReport | null;
}

/**
 * Service for Meta OAuth flow and channel onboarding
 *
 * REQ-03: OAuth flow orchestration
 * REQ-06: Automatic webhook subscription
 * REQ-09: Idempotency for phone_number_id
 */
@Injectable()
export class MetaOAuthService {
  private readonly logger = new Logger(MetaOAuthService.name);
  private readonly redirectUri: string;
  private readonly webhookUrl: string;
  private readonly webhookVerifyToken: string;

  constructor(
    private readonly metaProvider: MetaEmbeddedSignupProvider,
    private readonly prisma: PrismaService,
    private readonly featureFlags: FeatureFlagsService,
  ) {
    // META_REDIRECT_URI is the full callback URL (not baseUrl)
    this.redirectUri =
      process.env.META_REDIRECT_URI || 'http://localhost:3000/onboarding/whatsapp/callback';
    // Extract base URL for webhook URL construction
    const baseUrl = this.redirectUri.replace(/\/onboarding\/whatsapp\/callback$/, '');
    this.webhookUrl = `${baseUrl}/webhooks/whatsapp`;
    this.webhookVerifyToken = process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN || 'default-verify-token';
  }

  /**
   * Start OAuth flow: generate state and authorization URL
   * REQ-04: Endpoint start with state cookie
   * AC-04: should redirect to Meta
   */
  startOnboarding(): { state: string; authUrl: string } {
    const state = randomUUID();
    const authUrl = this.metaProvider.getAuthorizationUrl(state, this.redirectUri);

    this.logger.log(`OAuth flow started with state: ${state.substring(0, 8)}...`);
    return { state, authUrl };
  }

  /**
   * S6.1: state (CSRF) + datos públicos para lanzar Embedded Signup v5 con el SDK de JS.
   */
  startEmbeddedSignup(): {
    state: string;
    appId: string;
    configId: string;
    graphApiVersion: string;
  } {
    return { state: randomUUID(), ...this.metaProvider.getEmbeddedSignupConfig() };
  }

  /**
   * Handle OAuth callback: exchange code, fetch WABA, create/update channel
   * REQ-05: Callback endpoint with exchange + create Channel
   * REQ-06: Automatic webhook subscription
   * REQ-09: Idempotency for phone_number_id
   * AC-06: exchange code and create Channel
   * AC-08: Channel includes wabaId, phoneNumberId, status=pending
   * AC-09: Webhook subscription updates webhookSubscribed=true
   * AC-12: phone_number_id duplicated for another merchant -> 409
   * AC-13: phone_number_id duplicated for same merchant -> update (idempotent)
   */
  async handleCallback(
    code: string,
    merchantId: string,
  ): Promise<{ channelId: string; displayName: string }> {
    this.logger.log(`Handling OAuth callback for merchant: ${merchantId}`);

    // 1. Exchange code for access token
    const tokenResponse = await this.metaProvider.exchangeCodeForToken(code, this.redirectUri);
    const accessToken = tokenResponse.access_token;

    // 2. Fetch WABA info
    const wabaInfo = await this.metaProvider.fetchWabaInfo(accessToken);

    if (!wabaInfo.phone_numbers || wabaInfo.phone_numbers.length === 0) {
      throw new BadRequestException('No phone numbers found in WABA');
    }

    // Use first phone number (legacy redirect flow; v5 uses the session-info phone_number_id)
    const phoneNumber = wabaInfo.phone_numbers[0];
    const { channelId, displayName } = await this.connectChannel(
      merchantId,
      this.toWabaData(wabaInfo, phoneNumber, accessToken),
    );
    return { channelId, displayName };
  }

  /**
   * S6.1 — Embedded Signup v5 (SDK de JS). Mismo canje y misma creación de canal que
   * `handleCallback`, pero con los IDs del session info (`phone_number_id`,
   * `messaging_account_ids[0]`) en lugar de `phone_numbers[0]`, y sin `redirect_uri`
   * (el código del SDK de JS no lo lleva).
   */
  async completeEmbeddedSignup(
    merchantId: string,
    input: EmbeddedSignupInput,
  ): Promise<OnboardedChannel> {
    this.logger.log(`Completing Embedded Signup v5 for merchant: ${merchantId}`);

    // S6.1-T2: coexistencia (número de la WhatsApp Business app) no soportada.
    if (input.isOnBizApp === true) {
      throw new BadRequestException({
        statusCode: 400,
        reason: 'coexistence_not_supported',
        message:
          'El número está en la WhatsApp Business app (coexistencia) y Closy no soporta coexistencia. Usa un número que no esté en la WhatsApp Business app.',
      });
    }

    const tokenResponse = await this.metaProvider.exchangeCodeForToken(input.code);
    const accessToken = tokenResponse.access_token;
    const wabaInfo = await this.metaProvider.fetchWabaInfo(accessToken, input.wabaId);

    const phoneNumber = wabaInfo.phone_numbers?.find((p) => p.id === input.phoneNumberId);
    if (!phoneNumber) {
      throw new BadRequestException(
        `phone_number_id ${input.phoneNumberId} not found in WABA ${input.wabaId}`,
      );
    }

    const { channelId } = await this.connectChannel(
      merchantId,
      this.toWabaData(wabaInfo, phoneNumber, accessToken),
      input.businessId ? { businessId: input.businessId } : {},
    );

    // S6.1-T2: paso 3 del Tech Provider, después de subscribed_apps.
    await this.attemptPhoneRegistration(channelId);
    // S6.1-T3: plantillas del catálogo en la WABA del cliente (solo vertical de domicilios).
    const templates = await this.provisionTemplates(merchantId, wabaInfo.id, accessToken);

    const channel = await this.prisma.channel.findUnique({ where: { id: channelId } });
    if (!channel) throw new NotFoundException('Channel not found after onboarding');
    return {
      channelId: channel.id,
      displayName: channel.displayName,
      status: channel.status,
      statusReason: channel.statusReason,
      webhookSubscribed: channel.webhookSubscribed,
      templates,
    };
  }

  /**
   * S6.1-T3: crea las plantillas utility del catálogo de domicilios en la WABA, idempotente.
   * Gated: `isDeliveryEnabled` (false en FEATURES_MODE=mvp) y `merchant.industry === 'restaurante'`.
   * Un error de Meta no rompe el alta: queda en `failed` y se puede repetir con el script.
   */
  private async provisionTemplates(
    merchantId: string,
    wabaId: string,
    accessToken: string,
  ): Promise<TemplateProvisionReport | null> {
    if (!this.featureFlags.isDeliveryEnabled) return null;
    const merchant = await this.prisma.merchant.findUnique({
      where: { id: merchantId },
      select: { industry: true },
    });
    if (merchant?.industry !== 'restaurante') return null;
    try {
      return await this.metaProvider.provisionCatalogTemplates(wabaId, accessToken);
    } catch (error) {
      this.logger.error(`Template provisioning failed: ${(error as Error).message}`);
      return {
        created: [],
        existing: [],
        failed: [{ name: '*', error: (error as Error).message }],
      };
    }
  }

  /**
   * S6.1-T2: `POST /{PHONE_NUMBER_ID}/register` con un PIN de 6 dígitos (crypto.randomInt).
   * El PIN se guarda en `credentials.registrationPin` antes de llamar a Meta, así el reintento
   * y una reconexión usan el mismo. Falla → status `error` + statusReason visible.
   */
  private async attemptPhoneRegistration(
    channelId: string,
  ): Promise<{ success: boolean; message: string }> {
    const channel = await this.prisma.channel.findUnique({ where: { id: channelId } });
    if (!channel) throw new NotFoundException('Channel not found');
    const credentials = (channel.credentials ?? {}) as ChannelCredentials;
    if (!credentials.accessToken) {
      throw new BadRequestException('Channel has no access token');
    }
    const pin = credentials.registrationPin ?? randomInt(0, 1_000_000).toString().padStart(6, '0');
    if (!credentials.registrationPin) {
      await this.saveCredentials(channelId, { ...credentials, registrationPin: pin });
    }

    const result = await this.metaProvider.registerPhoneNumber(
      channel.externalId,
      credentials.accessToken,
      pin,
    );

    if (result.success) {
      this.logger.log(`Phone number registered for channel: ${channelId}`);
      await this.prisma.channel.update({
        where: { id: channelId },
        data: {
          credentials: {
            ...credentials,
            registrationPin: pin,
            phoneRegistered: true,
          } as unknown as Prisma.InputJsonValue,
          status: 'connected',
          statusReason: channel.webhookSubscribed
            ? null
            : 'Webhook subscription pending: retry subscribe-webhook',
        },
      });
      return { success: true, message: 'Phone number registered' };
    }

    this.logger.warn(`Phone registration failed for channel ${channelId}: ${result.error}`);
    await this.prisma.channel.update({
      where: { id: channelId },
      data: {
        credentials: {
          ...credentials,
          registrationPin: pin,
          phoneRegistered: false,
        } as unknown as Prisma.InputJsonValue,
        status: 'error',
        statusReason: `Phone registration failed: ${result.error}`,
      },
    });
    return { success: false, message: result.error || 'Phone registration failed' };
  }

  private async saveCredentials(channelId: string, credentials: ChannelCredentials) {
    await this.prisma.channel.update({
      where: { id: channelId },
      data: { credentials: credentials as unknown as Prisma.InputJsonValue },
    });
  }

  /**
   * S6.1-T2: reintento manual del registro del número (análogo a subscribe-webhook).
   */
  async retryPhoneRegistration(
    channelId: string,
    merchantId: string,
  ): Promise<{ success: boolean; message: string }> {
    const channel = await this.prisma.channel.findFirst({ where: { id: channelId, merchantId } });
    if (!channel) {
      throw new NotFoundException('Channel not found or access denied');
    }
    this.logger.log(`Retrying phone registration for channel: ${channelId}`);
    return this.attemptPhoneRegistration(channelId);
  }

  private toWabaData(
    wabaInfo: MetaWabaInfo,
    phoneNumber: MetaPhoneNumber,
    accessToken: string,
  ): WabaInfoDto {
    return {
      wabaId: wabaInfo.id,
      wabaName: wabaInfo.name,
      phoneNumberId: phoneNumber.id,
      displayPhoneNumber: phoneNumber.display_phone_number,
      verifiedName: phoneNumber.verified_name,
      accessToken,
    };
  }

  /**
   * Shared by both flows: idempotency by phone_number_id, multi-channel gating, channel
   * create/update and automatic webhook subscription.
   * REQ-06, REQ-09, AC-08, AC-09, AC-12, AC-13
   */
  private async connectChannel(
    merchantId: string,
    wabaData: WabaInfoDto,
    extraCredentials: Partial<ChannelCredentials> = {},
  ): Promise<{ channelId: string; displayName: string }> {
    // 3. Check idempotency: phone_number_id already exists?
    const existingChannel = await this.prisma.channel.findUnique({
      where: {
        type_externalId: {
          type: 'WHATSAPP',
          externalId: wabaData.phoneNumberId,
        },
      },
      include: {
        merchant: true,
      },
    });

    // REQ-03 / AC-04 / AC-05: Gating — block second channel in MVP mode
    // Only check if this phone number is NOT already owned by this merchant (new channel)
    if (!existingChannel || existingChannel.merchantId !== merchantId) {
      if (!this.featureFlags.isMultiChannelEnabled) {
        const channelCount = await this.prisma.channel.count({
          where: { merchantId },
        });
        if (channelCount >= 1) {
          throw new ForbiddenException('Multi-channel requires enterprise plan');
        }
      }
    }

    // REQ-09: AC-12 - Different merchant owns this phone number
    if (existingChannel && existingChannel.merchantId !== merchantId) {
      this.logger.warn(
        `Phone number ${wabaData.phoneNumberId} already connected to merchant ${existingChannel.merchantId}`,
      );
      throw new ConflictException('Phone number already connected to another merchant');
    }

    // REQ-09: AC-13 - Same merchant, update credentials (idempotent)
    if (existingChannel && existingChannel.merchantId === merchantId) {
      this.logger.log(
        `Updating existing channel ${existingChannel.id} for merchant ${merchantId} (idempotent)`,
      );

      // S6.1-T2: conservar el PIN de registro (el número ya tiene ese PIN de 2 pasos).
      const previousPin = (existingChannel.credentials as ChannelCredentials | null)
        ?.registrationPin;
      const updatedChannel = await this.updateChannelCredentials(existingChannel.id, wabaData, {
        ...extraCredentials,
        ...(previousPin ? { registrationPin: previousPin } : {}),
      });

      // Attempt webhook subscription
      await this.attemptWebhookSubscription(updatedChannel.id, wabaData);

      return {
        channelId: updatedChannel.id,
        displayName: updatedChannel.displayName,
      };
    }

    // 4. Create new channel
    const channel = await this.prisma.channel.create({
      data: {
        merchantId,
        type: 'WHATSAPP',
        externalId: wabaData.phoneNumberId,
        displayName: wabaData.verifiedName,
        credentials: {
          accessToken: wabaData.accessToken,
          phoneNumberId: wabaData.phoneNumberId,
          wabaId: wabaData.wabaId,
          appSecret: process.env.META_APP_SECRET,
          ...extraCredentials,
        },
        wabaId: wabaData.wabaId,
        status: 'pending', // Initial status
        isActive: true,
      },
    });

    this.logger.log(`Channel created: ${channel.id} for merchant ${merchantId}`);

    // 5. Subscribe webhook automatically (REQ-06)
    await this.attemptWebhookSubscription(channel.id, wabaData);

    return {
      channelId: channel.id,
      displayName: channel.displayName,
    };
  }

  /**
   * Update existing channel credentials (idempotent flow)
   */
  private async updateChannelCredentials(
    channelId: string,
    wabaData: WabaInfoDto,
    extraCredentials: Partial<ChannelCredentials> = {},
  ) {
    return this.prisma.channel.update({
      where: { id: channelId },
      data: {
        credentials: {
          accessToken: wabaData.accessToken,
          phoneNumberId: wabaData.phoneNumberId,
          wabaId: wabaData.wabaId,
          appSecret: process.env.META_APP_SECRET,
          ...extraCredentials,
        },
        wabaId: wabaData.wabaId,
        displayName: wabaData.verifiedName,
        status: 'pending', // Reset to pending for re-subscription
        statusReason: null,
      },
    });
  }

  /**
   * Attempt webhook subscription and update channel status
   * AC-09: Webhook subscription updates webhookSubscribed=true on success
   * AC-15: Subscription failure sets status=connected but webhookSubscribed=false
   */
  private async attemptWebhookSubscription(
    channelId: string,
    wabaData: WabaInfoDto,
  ): Promise<void> {
    const subscriptionResult = await this.metaProvider.subscribeWebhook(
      wabaData.wabaId,
      wabaData.accessToken,
      this.webhookUrl,
      this.webhookVerifyToken,
    );

    if (subscriptionResult.success) {
      this.logger.log(`Webhook subscription successful for channel: ${channelId}`);
      await this.prisma.channel.update({
        where: { id: channelId },
        data: {
          status: 'connected',
          statusReason: null,
          webhookSubscribed: true,
          lastWebhookAt: new Date(),
        },
      });
    } else {
      this.logger.warn(
        `Webhook subscription failed for channel: ${channelId} - ${subscriptionResult.error}`,
      );
      await this.prisma.channel.update({
        where: { id: channelId },
        data: {
          status: 'connected', // Still connected, but webhook not subscribed
          statusReason: `Webhook subscription failed: ${subscriptionResult.error}`,
          webhookSubscribed: false,
        },
      });
    }
  }

  /**
   * Retry webhook subscription manually
   * REQ-07: Endpoint for manual retry
   * AC-10: Retry endpoint should work
   */
  async retryWebhookSubscription(
    channelId: string,
    merchantId: string,
  ): Promise<{ success: boolean; message: string }> {
    // Verify channel belongs to merchant
    const channel = await this.prisma.channel.findFirst({
      where: {
        id: channelId,
        merchantId,
      },
    });

    if (!channel) {
      throw new NotFoundException('Channel not found or access denied');
    }

    if (!channel.wabaId) {
      throw new BadRequestException('Channel has no WABA ID');
    }

    const credentials = channel.credentials as ChannelCredentials;
    if (!credentials.accessToken) {
      throw new BadRequestException('Channel has no access token');
    }

    this.logger.log(`Retrying webhook subscription for channel: ${channelId}`);

    const subscriptionResult = await this.metaProvider.subscribeWebhook(
      channel.wabaId,
      credentials.accessToken,
      this.webhookUrl,
      this.webhookVerifyToken,
    );

    if (subscriptionResult.success) {
      // S6.1-T2: si el registro del número falló, el canal sigue en error.
      const registrationFailed = credentials.phoneRegistered === false;
      await this.prisma.channel.update({
        where: { id: channelId },
        data: {
          status: registrationFailed ? 'error' : 'connected',
          statusReason: registrationFailed ? channel.statusReason : null,
          webhookSubscribed: true,
          lastWebhookAt: new Date(),
        },
      });

      return {
        success: true,
        message: 'Webhook subscription successful',
      };
    } else {
      await this.prisma.channel.update({
        where: { id: channelId },
        data: {
          statusReason: `Webhook subscription retry failed: ${subscriptionResult.error}`,
        },
      });

      return {
        success: false,
        message: subscriptionResult.error || 'Webhook subscription failed',
      };
    }
  }
}
