/**
 * Versión de Graph API (WhatsApp Cloud API + Embedded Signup) por defecto.
 *
 * Fuente única: env.validation, servicios y scripts la importan. Se sobreescribe con
 * `WHATSAPP_API_VERSION`. v18.0 fue retirada por Meta el 26-ene-2026; v27.0 salió el
 * 4-nov-2026 (https://developers.facebook.com/docs/graph-api/changelog). Al subirla, revisar el
 * changelog de WhatsApp y correr unit + e2e (Meta Sandbox) + prueba de humo con Closy-bot-qa.
 */
export const DEFAULT_WHATSAPP_API_VERSION = 'v27.0';
export const DEFAULT_WHATSAPP_API_URL = 'https://graph.facebook.com';

/** Versión efectiva (env o default). Para código que lee `process.env` fuera de ConfigService. */
export function whatsappApiVersion(env: NodeJS.ProcessEnv = process.env): string {
  return env.WHATSAPP_API_VERSION || DEFAULT_WHATSAPP_API_VERSION;
}

/** URL base efectiva sin "/" final (el Meta Sandbox la sobreescribe en tests). */
export function whatsappApiUrl(env: NodeJS.ProcessEnv = process.env): string {
  return (env.WHATSAPP_API_URL || DEFAULT_WHATSAPP_API_URL).replace(/\/$/, '');
}
