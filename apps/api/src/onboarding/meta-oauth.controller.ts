import {
  Controller,
  Get,
  Post,
  Param,
  Query,
  Res,
  Req,
  Body,
  HttpCode,
  UseGuards,
  ForbiddenException,
  ConflictException,
  BadRequestException,
  BadGatewayException,
  HttpException,
  Logger,
  HttpStatus,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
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

  constructor(
    private readonly oauthService: MetaOAuthService,
    private readonly configService: ConfigService,
  ) {}

  /**
   * Start OAuth flow
   * REQ-04: AC-04 - Redirect to Meta + set state cookie
   * AC-05: State cookie has correct attributes (httpOnly, Secure in prod, 5min TTL)
   */
  @Get('start')
  async start(@Req() req: AuthenticatedRequest, @Res() res: Response): Promise<void> {
    const merchantId = req.merchant.id;

    const { state, authUrl } = this.oauthService.startOnboarding();

    // Set state cookie (httpOnly, Secure in production)
    const isProduction = process.env.NODE_ENV === 'production';
    res.cookie(this.cookieName, state, {
      httpOnly: true,
      secure: isProduction,
      sameSite: 'lax',
      maxAge: this.cookieTtlMs,
    });

    this.logger.log(`OAuth start for merchant ${merchantId}, redirecting to Meta`);

    // Redirect to Meta OAuth
    res.redirect(HttpStatus.FOUND, authUrl);
  }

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
   * OAuth callback handler
   * REQ-05: AC-06 - Exchange code and create Channel
   * AC-07: State mismatch -> 403 Forbidden
   * REQ-06 (GAP-3): Respond with HTML inline that executes window.opener.postMessage + window.close
   * REQ-07 (GAP-3): Error path also returns HTML with whatsapp-error message
   * REQ-08 (GAP-3): Uses DASHBOARD_NEXT_PUBLIC_API_URL env var as targetOrigin (never '*')
   */
  @Get('callback')
  async callback(
    @Query('code') code: string,
    @Query('state') state: string,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const merchantId = req.merchant.id;
    const dashboardUrl = this.configService.get<string>('DASHBOARD_URL', 'http://localhost:3001');

    // Validate state (CSRF protection)
    const cookieState = req.cookies[this.cookieName] as string | undefined;
    if (!cookieState || cookieState !== state) {
      this.logger.warn(
        `State mismatch for merchant ${merchantId}: cookie=${cookieState}, query=${state}`,
      );
      // AC-07: State mismatch -> 403 Forbidden
      res.clearCookie(this.cookieName);
      throw new ForbiddenException('Invalid state parameter (CSRF protection)');
    }

    // Clear state cookie
    res.clearCookie(this.cookieName);

    if (!code) {
      this.logger.error(`No code provided in callback for merchant ${merchantId}`);
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res
        .status(HttpStatus.OK)
        .send(
          this.buildErrorHtml('no_code', 'No se recibió el código de autorización.', dashboardUrl),
        );
      return;
    }

    try {
      // Handle OAuth callback
      const result = await this.oauthService.handleCallback(code, merchantId);

      this.logger.log(
        `OAuth callback successful for merchant ${merchantId}, channel: ${result.channelId}`,
      );

      // REQ-06 (GAP-3): HTML inline with postMessage + window.close
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.status(HttpStatus.OK).send(this.buildSuccessHtml(result.channelId, dashboardUrl));
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.logger.error(
        `OAuth callback error for merchant ${merchantId}: ${err.message}`,
        err.stack,
      );

      // ConflictException (409) should not be swallowed - rethrow
      if (error instanceof ConflictException) {
        throw error;
      }

      // REQ-07 (GAP-3): Error path → HTML with whatsapp-error
      let reason = 'unknown_error';
      if (err.message.includes('exchange failed')) {
        reason = 'invalid_code';
      } else if (err.message.includes('WABA')) {
        reason = 'waba_fetch_failed';
      }

      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.status(HttpStatus.OK).send(this.buildErrorHtml(reason, err.message, dashboardUrl));
    }
  }

  // ─── HTML builders (REQ-06, REQ-07, REQ-08) ────────────────────────────────

  private buildSuccessHtml(channelId: string, dashboardUrl: string): string {
    const safeChannelId = channelId.replace(/[^a-zA-Z0-9_-]/g, '');
    const safeDashboardUrl = dashboardUrl.replace(/'/g, '');
    return `<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <title>Conectando WhatsApp...</title>
</head>
<body>
  <p>Conectando WhatsApp...</p>
  <script>
    if (window.opener) {
      window.opener.postMessage(
        { type: 'whatsapp-connected', channelId: '${safeChannelId}', timestamp: Date.now() },
        '${safeDashboardUrl}'
      );
      setTimeout(function() { window.close(); }, 500);
    } else {
      document.body.innerHTML = '<p>&#x2705; WhatsApp conectado. Vuelve al dashboard y refresca la p&aacute;gina.</p>';
    }
  </script>
</body>
</html>`;
  }

  private buildErrorHtml(reason: string, _message: string, dashboardUrl: string): string {
    const safeReason = reason.replace(/[^a-zA-Z0-9_]/g, '');
    const safeDashboardUrl = dashboardUrl.replace(/'/g, '');
    return `<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <title>Error al conectar WhatsApp</title>
</head>
<body>
  <p>Error al conectar WhatsApp.</p>
  <script>
    if (window.opener) {
      window.opener.postMessage(
        { type: 'whatsapp-error', reason: '${safeReason}', timestamp: Date.now() },
        '${safeDashboardUrl}'
      );
      setTimeout(function() { window.close(); }, 500);
    } else {
      document.body.innerHTML = '<p>&#x274C; Error al conectar WhatsApp. Cierra esta ventana y vuelve a intentarlo.</p>';
    }
  </script>
</body>
</html>`;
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
