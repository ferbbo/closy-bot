import { IsBoolean, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

/**
 * S6.1 — Cuerpo de `POST /onboarding/whatsapp/complete`.
 *
 * El dashboard lo arma con el `code` que devuelve `FB.login` y el session info v5
 * (evento `WA_EMBEDDED_SIGNUP` / `FINISH`):
 *   phone_number_id          → phoneNumberId
 *   messaging_account_ids[0] → wabaId
 *   business_id              → businessId
 *   is_on_biz_app            → isOnBizApp
 * `state` es el valor que devolvió `GET /onboarding/whatsapp/embedded-signup/config`.
 */
export class CompleteEmbeddedSignupRequestDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(2048)
  code!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  phoneNumberId!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  wabaId!: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  businessId?: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  state!: string;

  @IsOptional()
  @IsBoolean()
  isOnBizApp?: boolean;
}

/** Respuesta de `POST /onboarding/whatsapp/complete`. */
export interface CompleteEmbeddedSignupResponseDto {
  channelId: string;
  displayName: string;
  status: 'pending' | 'connected' | 'error';
  /** Motivo visible si algo quedó pendiente (p. ej. "Phone registration failed: …"). */
  statusReason: string | null;
  webhookSubscribed: boolean;
  /**
   * Plantillas del catálogo creadas en la WABA (solo vertical de domicilios activa y comercio
   * `restaurante`); `null` si no aplica.
   */
  templates: {
    created: string[];
    existing: string[];
    failed: Array<{ name: string; error: string }>;
  } | null;
}

/** Respuesta de `GET /onboarding/whatsapp/embedded-signup/config` (datos para `FB.init`/`FB.login`). */
export interface EmbeddedSignupConfigResponseDto {
  appId: string;
  configId: string;
  graphApiVersion: string;
  state: string;
}
