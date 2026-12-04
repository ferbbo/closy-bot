/**
 * Registra el catálogo de plantillas utility de WhatsApp (SPEC §4.6a, RN-31) en un WABA.
 *
 * Uso:
 *   tsx scripts/register-whatsapp-templates.ts            # --dry-run (por defecto): imprime los payloads
 *   tsx scripts/register-whatsapp-templates.ts --apply    # crea vía Graph API las que falten
 *
 * --apply necesita el WABA y el token del canal, de una de estas dos formas:
 *   a) MERCHANT_ID + DATABASE_URL + CHANNEL_CREDENTIALS_KEY (recomendado): lee el canal WhatsApp
 *      activo del comercio y descifra el token en memoria (B5). El token nunca pasa por la terminal.
 *   b) WABA_ID + WHATSAPP_ACCESS_TOKEN explícitos (token con whatsapp_business_management).
 *   WHATSAPP_API_URL   (opcional)   por defecto https://graph.facebook.com (el Meta Sandbox lo sobreescribe)
 *   WHATSAPP_API_VERSION (opcional) por defecto DEFAULT_WHATSAPP_API_VERSION (v27.0)
 *   TEMPLATE_LANGUAGE  (opcional)   por defecto 'es'
 *
 * Nunca corre en CI: con CI=true y --apply aborta.
 *
 * --apply es idempotente (S6.1-T3): usa el mismo provisionador que el alta por Embedded
 * Signup, que lista las plantillas de la WABA y solo crea las que faltan. Desde S6.1 el alta
 * (`POST /onboarding/whatsapp/complete`) ya las crea sola; el script queda para WABAs
 * conectadas antes o para reintentar las que fallaron.
 */
import {
  WHATSAPP_TEMPLATES,
  toGraphTemplatePayload,
} from '../apps/api/src/verticals/delivery/messaging/whatsapp-templates.catalog';
import {
  whatsappApiUrl,
  whatsappApiVersion,
} from '../apps/api/src/common/config/whatsapp-api.config';
import { provisionWhatsAppTemplates } from '../apps/api/src/verticals/delivery/messaging/whatsapp-template-provisioner';

/** Opción (a): WABA y token del canal activo del comercio, descifrado con CHANNEL_CREDENTIALS_KEY. */
async function loadFromMerchant(
  merchantId: string,
): Promise<{ wabaId: string | null; token: string | null }> {
  const { PrismaClient } = await import('@prisma/client');
  const { CredentialsCipher } = await import('../apps/api/src/common/crypto/credentials-cipher');
  const prisma = new PrismaClient();
  try {
    const ch = await prisma.channel.findFirst({
      where: { merchantId, type: 'WHATSAPP', isActive: true },
      select: { wabaId: true, credentials: true },
    });
    if (!ch) return { wabaId: null, token: null };
    const creds = CredentialsCipher.fromEnv(process.env).decryptSecrets(
      (ch.credentials ?? {}) as Record<string, unknown>,
    );
    const wabaId = ch.wabaId ?? (typeof creds.wabaId === 'string' ? creds.wabaId : null);
    return { wabaId, token: typeof creds.accessToken === 'string' ? creds.accessToken : null };
  } finally {
    await prisma.$disconnect();
  }
}

async function main(): Promise<number> {
  const apply = process.argv.includes('--apply');
  const language = process.env.TEMPLATE_LANGUAGE || 'es';
  const apiUrl = whatsappApiUrl();
  const apiVersion = whatsappApiVersion();
  const merchantId = process.env.MERCHANT_ID;
  const fromMerchant = merchantId ? await loadFromMerchant(merchantId) : null;
  const wabaId = process.env.WABA_ID || fromMerchant?.wabaId || '{WABA_ID}';
  const payloads = WHATSAPP_TEMPLATES.map((t) => toGraphTemplatePayload(t, language));

  if (!apply) {
    console.log(
      `# DRY RUN — POST ${apiUrl}/${apiVersion}/${wabaId}/message_templates (${payloads.length} plantillas)`,
    );
    console.log(JSON.stringify(payloads, null, 2));
    return 0;
  }

  if (process.env.CI) {
    console.error('register-whatsapp-templates --apply no corre en CI.');
    return 1;
  }
  const token = process.env.WHATSAPP_ACCESS_TOKEN || fromMerchant?.token;
  if (wabaId === '{WABA_ID}' || !token) {
    console.error(
      '--apply requiere MERCHANT_ID (+ DATABASE_URL y CHANNEL_CREDENTIALS_KEY) o WABA_ID y WHATSAPP_ACCESS_TOKEN.',
    );
    return 1;
  }

  const report = await provisionWhatsAppTemplates({
    apiUrl,
    apiVersion,
    wabaId,
    accessToken: token,
    language,
  });
  for (const name of report.created) console.log(`OK     ${name}`);
  for (const name of report.existing) console.log(`EXISTS ${name}`);
  for (const { name, error } of report.failed) console.error(`FAIL   ${name}: ${error}`);
  return report.failed.length === 0 ? 0 : 1;
}

main()
  .then((code) => process.exit(code))
  .catch((error: unknown) => {
    console.error((error as Error).message);
    process.exit(1);
  });
