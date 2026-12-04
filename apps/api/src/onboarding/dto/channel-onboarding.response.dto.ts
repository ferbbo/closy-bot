/**
 * Response DTO for channel onboarding operations
 */
export interface ChannelOnboardingResponseDto {
  success: boolean;
  channelId?: string;
  message?: string;
  error?: string;
}

/**
 * Response for webhook subscription retry
 */
export interface WebhookSubscriptionResponseDto {
  success: boolean;
  message: string;
}

/**
 * S6.1-T2: respuesta del reintento de registro del número
 */
export interface PhoneRegistrationResponseDto {
  success: boolean;
  message: string;
}
