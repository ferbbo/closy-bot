import type { TemplateDefinition } from '../contracts';
import { WHATSAPP_TEMPLATES, toGraphTemplatePayload } from './whatsapp-templates.catalog';

/**
 * S6.1-T3 — Crea las plantillas del catálogo (`WHATSAPP_TEMPLATES`) en la WABA de un cliente,
 * de forma idempotente: lista las existentes (`GET /{waba}/message_templates`) y solo crea las
 * que faltan en ese idioma. Si Meta responde "ya existe" en una carrera, cuenta como existente.
 *
 * Lo usan el alta de Embedded Signup (`MetaOAuthService`) y `scripts/register-whatsapp-templates.ts`.
 * Función pura (sin Nest): recibe URL, versión, token y un `fetch` inyectable para los tests.
 * Nunca incluye el token en el reporte ni en los errores.
 */
export interface TemplateProvisionReport {
  created: string[];
  existing: string[];
  failed: Array<{ name: string; error: string }>;
}

export interface ProvisionOptions {
  apiUrl: string;
  apiVersion: string;
  wabaId: string;
  accessToken: string;
  /** Idioma de registro; por defecto el de cada definición del catálogo (`es`). */
  language?: string;
  templates?: readonly TemplateDefinition[];
  fetchImpl?: typeof fetch;
}

/** Subcódigo de Graph para "Content in this language already exists". */
const DUPLICATE_SUBCODE = 2388024;
const MAX_LIST_PAGES = 10;

interface GraphErrorBody {
  error?: { message?: string; error_subcode?: number; error_user_msg?: string };
}

export async function provisionWhatsAppTemplates(
  opts: ProvisionOptions,
): Promise<TemplateProvisionReport> {
  const doFetch = opts.fetchImpl ?? fetch;
  const base = `${opts.apiUrl.replace(/\/$/, '')}/${opts.apiVersion}/${opts.wabaId}/message_templates`;
  const headers = {
    Authorization: `Bearer ${opts.accessToken}`,
    'Content-Type': 'application/json',
  };
  const templates = opts.templates ?? WHATSAPP_TEMPLATES;
  const existingKeys = await listExisting(doFetch, base, headers);

  const report: TemplateProvisionReport = { created: [], existing: [], failed: [] };
  for (const def of templates) {
    const payload = toGraphTemplatePayload(def, opts.language ?? def.language);
    if (existingKeys.has(key(payload.name, payload.language))) {
      report.existing.push(def.name);
      continue;
    }
    try {
      const res = await doFetch(base, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      });
      if (res.ok) {
        report.created.push(def.name);
        continue;
      }
      const body = (await res.json().catch(() => ({}))) as GraphErrorBody;
      if (isDuplicate(body)) {
        report.existing.push(def.name);
      } else {
        const message = (body.error?.message ?? 'unknown error').slice(0, 200);
        report.failed.push({ name: def.name, error: `HTTP ${res.status}: ${message}` });
      }
    } catch (error) {
      report.failed.push({ name: def.name, error: (error as Error).message.slice(0, 200) });
    }
  }
  return report;
}

const key = (name: string, language: string) => `${name}::${language}`;

function isDuplicate(body: GraphErrorBody): boolean {
  const e = body.error;
  if (!e) return false;
  if (e.error_subcode === DUPLICATE_SUBCODE) return true;
  return /already exists/i.test(`${e.error_user_msg ?? ''} ${e.message ?? ''}`);
}

/** Nombres+idioma ya registrados. Si el listado falla, devuelve lo leído (el create detecta duplicados). */
async function listExisting(
  doFetch: typeof fetch,
  base: string,
  headers: Record<string, string>,
): Promise<Set<string>> {
  const keys = new Set<string>();
  let url: string | null = `${base}?fields=name,language,status&limit=100`;
  for (let page = 0; url && page < MAX_LIST_PAGES; page++) {
    try {
      const res: Response = await doFetch(url, { method: 'GET', headers });
      if (!res.ok) break;
      const body = (await res.json()) as {
        data?: Array<{ name?: string; language?: string }>;
        paging?: { next?: string };
      };
      for (const t of body.data ?? []) {
        if (t.name && t.language) keys.add(key(t.name, t.language));
      }
      url = body.paging?.next ?? null;
    } catch {
      break;
    }
  }
  return keys;
}
