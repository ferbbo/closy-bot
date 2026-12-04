import {
  Controller,
  Get,
  Post,
  Param,
  Res,
  Req,
  Body,
  HttpCode,
  UseGuards,
  ForbiddenException,
  BadRequestException,
  BadGatewayException,
  HttpException,
  Logger,
  HttpStatus,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Response } from 'express';
import { MetaOAuthService } from './meta-oauth.service';
import { SessionAuthGuard } from '../auth/guards/session-auth.guard';
import { AuthenticatedRequest } from '../auth/interfaces/authenticated-request.interface';
import {
  PhoneRegistrationResponseDto,
  WebhookSubscriptionResponseDto,
} from './dto/channel-onboarding.response.dto';
import {
  CompleteEmbeddedSignupRequestDto,
  CompleteEmbeddedSignupResponseDto,
  EmbeddedSignupConfigResponseDto,
} from './dto/complete-embedded-signup.request.dto';

/**
 * Controller for Meta Embedded Signup OAuth flow
 *
 * REQ-04: Start endpoint with redirect + state cookie
 * REQ-05: Callback endpoint with exchange + create Channel
 * REQ-07: Retry webhook subscription endpoint
 * REQ-08: SessionAuthGuard on all endpoints
 */
@Controller('onboarding/whatsapp')
@UseGuards(SessionAuthGuard) // REQ-08: AC-11 - All endpoints require auth
export class MetaOAuthController {
  private readonly logger = new Logger(MetaOAuthController.name);
  private readonly cookieName = 'meta_oauth_state';
  private readonly cookieTtlMs = 5 * 60 * 1000; // 5 minutes

  constructor(private readonly oauthService: MetaOAuthService) {}

  /**
   * S6.1 — Datos para lanzar Embedded Signup v5 con el SDK de JS (`FB.init` + `FB.login`).
   * Fija la misma cookie de state (CSRF) que `/start`; `/complete` la exige en el body.
   */
  @Get('embedded-signup/config')
  embeddedSignupConfig(
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) res: Response,
  ): EmbeddedSignupConfigResponseDto {
    const { state, appId, configId, graphApiVersion } = this.oauthService.startEmbeddedSignup();
    res.cookie(this.cookieName, state, this.stateCookieOptions());
    this.logger.log(`Embedded Signup v5 config issued for merchant ${req.merchant.id}`);
    return { appId, configId, graphApiVersion, state };
  }

  /**
   * S6.1 — Cierre de Embedded Signup v5. El dashboard envía el `code` de `FB.login` y los IDs
   * del session info (evento FINISH). Valida el state, canjea el código, crea o actualiza el
   * canal y suscribe la WABA (misma lógica que el callback legacy).
   *
   * Errores: 403 state inválido · 400 body inválido / `invalid_code` / número fuera de la WABA ·
   * 409 número de otro comercio · 502 `waba_fetch_failed`.
   */
  @Post('complete')
  @HttpCode(HttpStatus.OK)
  async complete(
    @Body() body: CompleteEmbeddedSignupRequestDto,
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) res: Response,
  ): Promise<CompleteEmbeddedSignupResponseDto> {
    const merchantId = req.merchant.id;
    const cookieState = req.cookies[this.cookieName] as string | undefined;
    res.clearCookie(this.cookieName);
    if (!cookieState || cookieState !== body.state) {
      this.logger.warn(`Embedded Signup state mismatch for merchant ${merchantId}`);
      throw new ForbiddenException('Invalid state parameter (CSRF protection)');
    }

    try {
      const result = await this.oauthService.completeEmbeddedSignup(merchantId, {
        code: body.code,
        phoneNumberId: body.phoneNumberId,
        wabaId: body.wabaId,
        businessId: body.businessId,
        isOnBizApp: body.isOnBizApp,
      });
      this.logger.log(
        `Embedded Signup v5 completed for merchant ${merchantId}, channel: ${result.channelId}`,
      );
      return result;
    } catch (error) {
      if (error instanceof HttpException) throw error;
      const message = (error as Error).message ?? String(error);
      this.logger.error(`Embedded Signup v5 error for merchant ${merchantId}: ${message}`);
      if (message.includes('exchange failed')) {
        throw new BadRequestException({
          statusCode: HttpStatus.BAD_REQUEST,
          reason: 'invalid_code',
          message: 'Meta rechazó el código de autorización. Vuelve a conectar WhatsApp.',
        });
      }
      if (message.includes('WABA')) {
        throw new BadGatewayException({
          statusCode: HttpStatus.BAD_GATEWAY,
          reason: 'waba_fetch_failed',
          message: 'No se pudo leer la cuenta de WhatsApp Business en Meta. Intenta de nuevo.',
        });
      }
      throw error;
    }
  }

  private stateCookieOptions() {
    return {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax' as const,
      maxAge: this.cookieTtlMs,
    };
  }

  /**
   * Retry webhook subscription manually
   * REQ-07: AC-10 - Retry endpoint should work
   * Rate limited to prevent abuse (5 requests per minute per merchant)
   */
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @Post(':channelId/subscribe-webhook')
  async retryWebhookSubscription(
    @Param('channelId') channelId: string,
    @Req() req: AuthenticatedRequest,
  ): Promise<WebhookSubscriptionResponseDto> {
    const merchantId = req.merchant.id;

    this.logger.log(
      `Webhook subscription retry for channel ${channelId} by merchant ${merchantId}`,
    );

    const result = await this.oauthService.retryWebhookSubscription(channelId, merchantId);
    return result;
  }

  /**
   * S6.1-T2: reintento manual del registro del número (`POST /{PHONE_NUMBER_ID}/register`).
   * Usa el PIN guardado en el canal. Mismo rate limit que subscribe-webhook.
   */
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @Post(':channelId/register-phone')
  async retryPhoneRegistration(
    @Param('channelId') channelId: string,
    @Req() req: AuthenticatedRequest,
  ): Promise<PhoneRegistrationResponseDto> {
    const merchantId = req.merchant.id;
    this.logger.log(`Phone registration retry for channel ${channelId} by merchant ${merchantId}`);
    return this.oauthService.retryPhoneRegistration(channelId, merchantId);
  }
}
