import { createServer, IncomingMessage, Server, ServerResponse } from 'http';
import { AddressInfo } from 'net';
import { createHash } from 'crypto';
import type { FakeGraphApi as FakeGraphApiContract } from '../../src/verticals/delivery/contracts';
import { SANDBOX_APP } from './sandbox-app';
import {
  GraphError,
  metaErrorBody,
  RegisteredTemplate,
  SentMessage,
  validateMessage,
  validateTemplateCreate,
} from './graph-validation';

export type { RegisteredTemplate, SentMessage } from './graph-validation';

/**
 * Meta Sandbox (S1.5-T2) — Graph API falso de WhatsApp Cloud API.
 *
 * Servidor HTTP local (módulo `http` de Node, sin dependencias) en un puerto efímero.
 * Lo usan los e2e de la vertical (y la demo local con `pnpm meta:sandbox`). Ningún test
 * habla con graph.facebook.com.
 *
 * Endpoints (`:v` = versión, p. ej. v21.0):
 *   POST /:v/:phoneNumberId/messages        text | template | interactive → { messages:[{id:'wamid.SANDBOX…'}] }
 *   GET  /:v/:mediaId                        metadatos del media → { url, mime_type, file_size, sha256 }
 *   GET  /__media/:mediaId                   binario del media (requiere Bearer)
 *   POST /:v/:wabaId/message_templates       registro de plantilla (valida categoría, nombre, ejemplos) → APPROVED
 *   GET  /:v/:wabaId/message_templates       listado
 *   Embedded Signup (S6.1):
 *   GET  /:v/oauth/access_token              canje del código (client_id/secret de SANDBOX_APP, código de `issueSignupCode`)
 *   GET  /:v/:wabaId?fields=…                WABA + phone_numbers (solo `SANDBOX_APP.wabaId`)
 *   POST /:v/:wabaId/subscribed_apps         suscripción de la app → { success: true }
 *   POST /:v/:phoneNumberId/register         registro del número { messaging_product, pin(6 dígitos) } → { success: true }
 *   POST /__sandbox/fail-next                { endpoint, httpStatus, code, message } → la próxima llamada falla
 *   GET  /__sandbox/sent                     mensajes registrados
 *   GET  /__sandbox/templates                plantillas registradas
 *   GET  /__sandbox/calls                    llamadas de Embedded Signup y plantillas (método, ruta, query, body)
 *   POST /__sandbox/reset                    limpia mensajes, plantillas, llamadas y fallos
 *
 * Auth: como Graph, acepta `Authorization: Bearer` o `access_token` en query/body.
 */

export type SandboxEndpoint =
  | 'messages'
  | 'media'
  | 'templates'
  | 'oauth'
  | 'subscribed_apps'
  | 'register';
const SANDBOX_ENDPOINTS: SandboxEndpoint[] = [
  'messages',
  'media',
  'templates',
  'oauth',
  'subscribed_apps',
  'register',
];

/** Llamada registrada (solo endpoints de alta y plantillas; los tokens se enmascaran). */
export interface SandboxCall {
  method: string;
  path: string;
  query: Record<string, string>;
  body: Record<string, unknown>;
}

/** Código de Embedded Signup válido por defecto (lo que devuelve `FB.login` en el dashboard). */
export const SANDBOX_SIGNUP_CODE = 'sandbox-signup-code';
export const SANDBOX_DISPLAY_PHONE = '+57 300 0000001';
export const SANDBOX_VERIFIED_NAME = 'Burger Barrio Sandbox';
export interface SandboxError {
  httpStatus: number;
  code: number;
  message: string;
}

/** Bytes mínimos con las firmas de formato reales (OggS / JPEG SOI…EOI). */
export const FIXTURE_AUDIO_ID = 'sandbox-media-audio-1';
export const FIXTURE_IMAGE_ID = 'sandbox-media-image-1';
export const FIXTURE_AUDIO = Buffer.concat([Buffer.from('OggS', 'ascii'), Buffer.alloc(60, 1)]);
export const FIXTURE_IMAGE = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.alloc(60, 2),
  Buffer.from([0xff, 0xd9]),
]);

export class FakeGraphApi implements FakeGraphApiContract {
  private server: Server | null = null;
  private baseUrl = '';
  private messages: SentMessage[] = [];
  private templates: RegisteredTemplate[] = [];
  private media = new Map<string, { buffer: Buffer; mimeType: string }>();
  private failures = new Map<SandboxEndpoint, SandboxError>();
  private callLog: SandboxCall[] = [];
  private signupCodes = new Set<string>();
  private seq = 0;

  constructor(
    private readonly opts: {
      port?: number;
      accessToken?: string;
      preloadTemplates?: Array<Omit<RegisteredTemplate, 'id'>>;
    } = {},
  ) {
    this.reset();
  }

  async start(): Promise<{ baseUrl: string }> {
    if (this.server) return { baseUrl: this.baseUrl };
    this.server = createServer((req, res) => {
      void this.handle(req, res);
    });
    await new Promise<void>((resolve) =>
      this.server!.listen(this.opts.port ?? 0, '127.0.0.1', resolve),
    );
    const { port } = this.server.address() as AddressInfo;
    this.baseUrl = `http://127.0.0.1:${port}`;
    return { baseUrl: this.baseUrl };
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const server = this.server;
    this.server = null;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  reset(): void {
    this.messages = [];
    this.failures.clear();
    this.callLog = [];
    this.signupCodes = new Set([SANDBOX_SIGNUP_CODE]);
    this.templates = (this.opts.preloadTemplates ?? []).map((t) => ({
      ...t,
      id: this.nextId('tpl'),
    }));
    this.media.clear();
    this.media.set(FIXTURE_AUDIO_ID, { buffer: FIXTURE_AUDIO, mimeType: 'audio/ogg' });
    this.media.set(FIXTURE_IMAGE_ID, { buffer: FIXTURE_IMAGE, mimeType: 'image/jpeg' });
  }

  sent(): SentMessage[] {
    return [...this.messages];
  }

  registeredTemplates(): Array<{
    name: string;
    language: string;
    category: string;
    status: string;
  }> {
    return this.templates.map(({ name, language, category, status }) => ({
      name,
      language,
      category,
      status,
    }));
  }

  /** Llamadas de alta/plantillas registradas, en orden. */
  calls(): SandboxCall[] {
    return this.callLog.map((c) => ({ ...c, query: { ...c.query }, body: { ...c.body } }));
  }

  /** Habilita otro código de Embedded Signup (cada código se puede canjear una vez). */
  issueSignupCode(code: string): void {
    this.signupCodes.add(code);
  }

  failNext(endpoint: SandboxEndpoint, error: SandboxError): void {
    this.failures.set(endpoint, error);
  }

  putMedia(mediaId: string, file: { buffer: Buffer; mimeType: string }): void {
    this.media.set(mediaId, file);
  }

  // ---------------------------------------------------------------------------

  private nextId(prefix: string): string {
    return `${prefix}_${Date.now()}_${++this.seq}`;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? '/', 'http://sandbox');
      const parts = url.pathname.split('/').filter(Boolean);
      const method = req.method ?? 'GET';
      const body = method === 'POST' ? await this.readJson(req) : {};

      // Control endpoints (sin auth)
      if (parts[0] === '__sandbox') {
        return this.handleControl(method, parts[1], body, res);
      }
      const query = Object.fromEntries(url.searchParams.entries());
      if (parts.length === 3 && parts[1] === 'oauth' && parts[2] === 'access_token') {
        this.record(method, url.pathname, query, body);
        this.consumeFailure('oauth');
        return this.send(res, 200, this.handleCodeExchange(query));
      }
      this.assertAuth(req, query, body);

      if (parts.length === 2 && method === 'GET' && parts[1] === SANDBOX_APP.wabaId) {
        this.record(method, url.pathname, query, body);
        return this.send(res, 200, this.wabaInfo());
      }
      if (parts.length === 3 && parts[2] === 'subscribed_apps' && method === 'POST') {
        this.record(method, url.pathname, query, body);
        this.consumeFailure('subscribed_apps');
        if (parts[1] !== SANDBOX_APP.wabaId) throw new GraphError(400, 100, 'Unknown WABA');
        return this.send(res, 200, { success: true });
      }
      if (parts.length === 3 && parts[2] === 'register' && method === 'POST') {
        this.record(method, url.pathname, query, body);
        this.consumeFailure('register');
        return this.send(res, 200, this.handleRegister(parts[1], body));
      }

      if (parts[0] === '__media' && parts[1] && method === 'GET') {
        this.consumeFailure('media');
        const file = this.media.get(parts[1]);
        if (!file) throw new GraphError(404, 100, 'Media not found');
        res.writeHead(200, { 'Content-Type': file.mimeType, 'Content-Length': file.buffer.length });
        res.end(file.buffer);
        return;
      }
      if (parts.length === 3 && parts[2] === 'messages' && method === 'POST') {
        this.consumeFailure('messages');
        return this.send(res, 200, this.handleMessage(parts[1], body));
      }
      if (parts.length === 3 && parts[2] === 'message_templates') {
        this.record(method, url.pathname, query, body);
        this.consumeFailure('templates');
        if (method === 'POST') return this.send(res, 200, this.handleTemplateCreate(body));
        return this.send(res, 200, {
          data: this.templates.map(({ id, name, language, category, status }) => ({
            id,
            name,
            language,
            category,
            status,
          })),
        });
      }
      if (parts.length === 2 && method === 'GET') {
        this.consumeFailure('media');
        const file = this.media.get(parts[1]);
        if (!file)
          throw new GraphError(
            404,
            100,
            `Unsupported get request. Object with ID '${parts[1]}' does not exist`,
          );
        return this.send(res, 200, {
          messaging_product: 'whatsapp',
          id: parts[1],
          url: `${this.baseUrl}/__media/${encodeURIComponent(parts[1])}`,
          mime_type: file.mimeType,
          file_size: file.buffer.length,
          sha256: createHash('sha256').update(file.buffer).digest('hex'),
        });
      }
      throw new GraphError(404, 100, `Unknown path ${method} ${url.pathname}`);
    } catch (error) {
      if (error instanceof GraphError) {
        return this.send(res, error.httpStatus, metaErrorBody(error));
      }
      return this.send(res, 500, metaErrorBody({ code: 1, message: (error as Error).message }));
    }
  }

  private handleControl(
    method: string,
    action: string | undefined,
    body: Record<string, unknown>,
    res: ServerResponse,
  ): void {
    if (action === 'fail-next' && method === 'POST') {
      const endpoint = body.endpoint as SandboxEndpoint;
      if (!SANDBOX_ENDPOINTS.includes(endpoint)) throw new GraphError(400, 100, 'invalid endpoint');
      this.failNext(endpoint, {
        httpStatus: Number(body.httpStatus ?? 500),
        code: Number(body.code ?? 1),
        message: String(body.message ?? 'Sandbox forced failure'),
      });
      return this.send(res, 200, { ok: true });
    }
    if (action === 'sent' && method === 'GET') return this.send(res, 200, { data: this.sent() });
    if (action === 'templates' && method === 'GET')
      return this.send(res, 200, { data: this.registeredTemplates() });
    if (action === 'calls' && method === 'GET') return this.send(res, 200, { data: this.calls() });
    if (action === 'reset' && method === 'POST') {
      this.reset();
      return this.send(res, 200, { ok: true });
    }
    throw new GraphError(404, 100, `Unknown sandbox action ${action}`);
  }

  private assertAuth(
    req: IncomingMessage,
    query: Record<string, string> = {},
    body: Record<string, unknown> = {},
  ): void {
    const expected = this.opts.accessToken ?? SANDBOX_APP.accessToken;
    const token =
      req.headers.authorization === `Bearer ${expected}`
        ? expected
        : (query.access_token ?? (typeof body.access_token === 'string' ? body.access_token : ''));
    if (token !== expected) {
      throw new GraphError(401, 190, 'Invalid OAuth access token - Cannot parse access token');
    }
  }

  private consumeFailure(endpoint: SandboxEndpoint): void {
    const failure = this.failures.get(endpoint);
    if (!failure) return;
    this.failures.delete(endpoint);
    throw new GraphError(failure.httpStatus, failure.code, failure.message);
  }

  private handleMessage(
    phoneNumberId: string,
    body: Record<string, unknown>,
  ): Record<string, unknown> {
    const { to, type } = validateMessage(body, this.templates);
    const id = `wamid.SANDBOX_${phoneNumberId}_${++this.seq}`;
    this.messages.push({ id, to, type, payload: body, at: new Date() });
    return {
      messaging_product: 'whatsapp',
      contacts: [{ input: to, wa_id: to }],
      messages: [{ id }],
    };
  }

  private record(
    method: string,
    path: string,
    query: Record<string, string>,
    body: Record<string, unknown>,
  ): void {
    const mask = (v: unknown) => (typeof v === 'string' && v ? '***' : v);
    const q = { ...query };
    if ('access_token' in q) q.access_token = '***';
    if ('client_secret' in q) q.client_secret = '***';
    const b = { ...body };
    if ('access_token' in b) b.access_token = mask(b.access_token);
    this.callLog.push({ method, path, query: q, body: b });
  }

  private handleCodeExchange(query: Record<string, string>): Record<string, unknown> {
    if (query.client_id !== SANDBOX_APP.appId || query.client_secret !== SANDBOX_APP.appSecret) {
      throw new GraphError(400, 1, 'Error validating application. Invalid application ID.');
    }
    if (!query.code || !this.signupCodes.has(query.code)) {
      throw new GraphError(400, 100, 'Invalid verification code format.');
    }
    this.signupCodes.delete(query.code);
    return { access_token: this.opts.accessToken ?? SANDBOX_APP.accessToken, token_type: 'bearer' };
  }

  private wabaInfo(): Record<string, unknown> {
    return {
      id: SANDBOX_APP.wabaId,
      name: 'Sandbox WABA',
      phone_numbers: {
        data: [
          {
            id: SANDBOX_APP.phoneNumberId,
            display_phone_number: SANDBOX_DISPLAY_PHONE,
            verified_name: SANDBOX_VERIFIED_NAME,
          },
        ],
      },
    };
  }

  private handleRegister(phoneNumberId: string, body: Record<string, unknown>) {
    if (phoneNumberId !== SANDBOX_APP.phoneNumberId) {
      throw new GraphError(400, 100, `Object with ID '${phoneNumberId}' does not exist`);
    }
    if (body.messaging_product !== 'whatsapp') {
      throw new GraphError(400, 100, '(#100) The parameter messaging_product is required.');
    }
    if (typeof body.pin !== 'string' || !/^\d{6}$/.test(body.pin)) {
      throw new GraphError(400, 100, '(#100) Param pin must be a 6-digit string');
    }
    return { success: true };
  }

  private handleTemplateCreate(body: Record<string, unknown>): Record<string, unknown> {
    const valid = validateTemplateCreate(body, this.templates);
    const tpl: RegisteredTemplate = { ...valid, id: this.nextId('tpl'), status: 'APPROVED' };
    this.templates.push(tpl);
    return { id: tpl.id, status: tpl.status, category: tpl.category };
  }

  private async readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    if (!raw) return {};
    try {
      return JSON.parse(raw) as Record<string, unknown>;
    } catch {
      throw new GraphError(400, 100, 'Invalid JSON body');
    }
  }

  private send(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  }
}
