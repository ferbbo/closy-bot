import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import cookieParser from 'cookie-parser';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/persistence/prisma/prisma.service';
import { MetaEmbeddedSignupProvider } from '../src/onboarding/providers/meta-embedded-signup.provider';
import {
  FakeGraphApi,
  SANDBOX_SIGNUP_CODE,
  SANDBOX_VERIFIED_NAME,
} from './meta-sandbox/fake-graph-api';
import { applySandboxEnv, SANDBOX_CONFIG_ID } from './meta-sandbox/env';
import { SANDBOX_APP } from './meta-sandbox/sandbox-app';
import { WHATSAPP_TEMPLATES } from '../src/verticals/delivery/messaging/whatsapp-templates.catalog';
import { FeatureFlagsService } from '../src/common/feature-flags/feature-flags.service';
import { ConfigService } from '@nestjs/config';

/**
 * E2E tests for WhatsApp Onboarding (Meta Embedded Signup)
 *
 * (S6.2: el flujo por redirect —GET /start y GET /callback— se retiró; sus casos viven en la
 *  suite de Embedded Signup v5 de este archivo, con el Meta Sandbox.)
 * AC-10: Retry webhook subscription endpoint works
 * AC-11: All endpoints require SessionAuthGuard (401 without session)
 * AC-12 / AC-13: duplicados por phone_number_id → suite de Embedded Signup v5 (abajo)
 */
describe('WhatsApp Onboarding E2E (PR-13)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let mockMetaProvider: jest.Mocked<MetaEmbeddedSignupProvider>;

  beforeAll(async () => {
    // Set dummy env vars for module compilation
    process.env.META_APP_ID = 'test-app-id';
    process.env.META_APP_SECRET = 'test-app-secret';
    process.env.META_CONFIG_ID = 'test-config-id';

    // Create mock for MetaEmbeddedSignupProvider
    mockMetaProvider = {
      subscribeWebhook: jest.fn(),
      registerPhoneNumber: jest.fn(),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any;

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(MetaEmbeddedSignupProvider)
      .useValue(mockMetaProvider)
      .compile();

    app = moduleFixture.createNestApplication();
    app.use(cookieParser());
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));
    await app.init();

    prisma = app.get<PrismaService>(PrismaService);
  });

  afterAll(async () => {
    if (prisma) {
      await prisma.$disconnect();
    }
    if (app) {
      await app.close();
    }
  });

  beforeEach(() => {
    // Reset all mocks before each test
    jest.clearAllMocks();

    mockMetaProvider.subscribeWebhook.mockResolvedValue({ success: true });
  });

  describe('AC-11: Authentication required', () => {
    it('should return 401 for retry endpoint without session', async () => {
      await request(app.getHttpServer())
        .post('/onboarding/whatsapp/channel-123/subscribe-webhook')
        .expect(401);
    });
  });

  describe('AC-10: Retry webhook subscription', () => {
    let sessionCookie: string;
    let channelId: string;

    beforeEach(async () => {
      const merchant = await prisma.merchant.create({
        data: {
          name: 'Merchant Retry',
          whatsappNumber: '+573007777777',
          apiKey: 'api-key-retry',
        },
      });

      await prisma.session.create({
        data: {
          sessionId: 'session-retry',
          merchantId: merchant.id,
          expiresAt: new Date(Date.now() + 86400000),
        },
      });
      sessionCookie = `session_id=session-retry`;

      const channel = await prisma.channel.create({
        data: {
          merchantId: merchant.id,
          type: 'WHATSAPP',
          externalId: 'phone-retry',
          displayName: 'RetryChannel',
          credentials: { accessToken: 'retry-token' },
          wabaId: 'waba-retry',
          status: 'connected',
          webhookSubscribed: false,
        },
      });
      channelId = channel.id;
    });

    afterEach(async () => {
      await prisma.channel.deleteMany({});
      await prisma.session.deleteMany({});
      await prisma.merchant.deleteMany({});
    });

    it('AC-10: should retry webhook subscription successfully', async () => {
      mockMetaProvider.subscribeWebhook.mockResolvedValueOnce({ success: true });

      const response = await request(app.getHttpServer())
        .post(`/onboarding/whatsapp/${channelId}/subscribe-webhook`)
        .set('Cookie', sessionCookie)
        .expect(201);

      expect(response.body.success).toBe(true);
      expect(response.body.message).toContain('successful');

      // Verify channel updated
      const updatedChannel = await prisma.channel.findUnique({
        where: { id: channelId },
      });
      expect(updatedChannel.webhookSubscribed).toBe(true);
    });

    it('should handle retry failure', async () => {
      mockMetaProvider.subscribeWebhook.mockResolvedValueOnce({
        success: false,
        error: 'Meta API error',
      });

      const response = await request(app.getHttpServer())
        .post(`/onboarding/whatsapp/${channelId}/subscribe-webhook`)
        .set('Cookie', sessionCookie)
        .expect(201);

      expect(response.body.success).toBe(false);
      expect(response.body.message).toContain('Meta API error');
    });

    it('should return 404 for channel not belonging to merchant', async () => {
      // Create different merchant and session
      const otherMerchant = await prisma.merchant.create({
        data: {
          name: 'Other Merchant',
          whatsappNumber: '+573008888888',
          apiKey: 'other-api-key',
        },
      });

      await prisma.session.create({
        data: {
          sessionId: 'other-session',
          merchantId: otherMerchant.id,
          expiresAt: new Date(Date.now() + 86400000),
        },
      });

      const response = await request(app.getHttpServer())
        .post(`/onboarding/whatsapp/${channelId}/subscribe-webhook`)
        .set('Cookie', `session_id=other-session`)
        .expect(404);

      expect(response.body.message).toContain('not found or access denied');
    });
  });
});

/**
 * S6.1 — Embedded Signup v5 (SDK de JS) contra el Meta Sandbox.
 *
 * El dashboard pide la configuración (`GET /embedded-signup/config`, que fija la cookie de
 * state), lanza `FB.login` con `extras.version = "v5"` y, con el evento FINISH, envía
 * `code` + IDs del session info a `POST /complete`. Aquí se verifica el efecto observable:
 * respuesta HTTP, llamadas al Graph API falso y la fila de `channels`.
 */
describe('WhatsApp Embedded Signup v5 E2E (S6.1, Meta Sandbox)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const graph = new FakeGraphApi();
  let restoreEnv: () => void;
  const SESSION = 'session-es-v5';
  let merchantId: string;

  beforeAll(async () => {
    const { baseUrl } = await graph.start();
    restoreEnv = applySandboxEnv(baseUrl);

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleFixture.createNestApplication();
    app.use(cookieParser());
    app.useGlobalPipes(
      new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }),
    );
    await app.init();
    prisma = app.get<PrismaService>(PrismaService);
  });

  afterAll(async () => {
    await prisma?.$disconnect();
    await app?.close();
    await graph.stop();
    restoreEnv?.();
  });

  beforeEach(async () => {
    graph.reset();
    const merchant = await prisma.merchant.create({
      data: { name: 'Burger Barrio v5', whatsappNumber: '+573009990001', apiKey: 'api-key-es-v5' },
    });
    merchantId = merchant.id;
    await prisma.session.create({
      data: { sessionId: SESSION, merchantId, expiresAt: new Date(Date.now() + 86400000) },
    });
  });

  afterEach(async () => {
    await prisma.channel.deleteMany({ where: { merchantId } });
    await prisma.session.deleteMany({ where: { merchantId } });
    await prisma.merchant.deleteMany({ where: { id: merchantId } });
  });

  async function getConfig(): Promise<{
    state: string;
    cookie: string;
    body: Record<string, unknown>;
  }> {
    const res = await request(app.getHttpServer())
      .get('/onboarding/whatsapp/embedded-signup/config')
      .set('Cookie', `session_id=${SESSION}`)
      .expect(200);
    const setCookie = ([] as string[]).concat(res.headers['set-cookie'] ?? []);
    const stateCookie = setCookie.find((c) => c.startsWith('meta_oauth_state='));
    expect(stateCookie).toBeDefined();
    return {
      state: res.body.state as string,
      cookie: stateCookie!.split(';')[0],
      body: res.body as Record<string, unknown>,
    };
  }

  function complete(cookie: string, body: Record<string, unknown>) {
    return request(app.getHttpServer())
      .post('/onboarding/whatsapp/complete')
      .set('Cookie', [`session_id=${SESSION}`, cookie])
      .send(body);
  }

  const finishBody = (state: string, extra: Record<string, unknown> = {}) => ({
    code: SANDBOX_SIGNUP_CODE,
    phoneNumberId: SANDBOX_APP.phoneNumberId,
    wabaId: SANDBOX_APP.wabaId,
    businessId: 'sandbox-business-id',
    state,
    ...extra,
  });

  it('S6.2: the retired redirect flow (GET /start and GET /callback) returns 404', async () => {
    await request(app.getHttpServer())
      .get('/onboarding/whatsapp/start')
      .set('Cookie', `session_id=${SESSION}`)
      .expect(404);
    await request(app.getHttpServer())
      .get('/onboarding/whatsapp/callback?code=x&state=y')
      .set('Cookie', [`session_id=${SESSION}`, 'meta_oauth_state=y'])
      .expect(404);
    expect(graph.calls()).toHaveLength(0);
  });

  it('AC-12: returns 409 if the phone number is already connected to another merchant', async () => {
    const other = await prisma.merchant.create({
      data: { name: 'Otro dueño', whatsappNumber: '+573009990004', apiKey: 'api-key-es-v5-owner' },
    });
    try {
      await prisma.channel.create({
        data: {
          merchantId: other.id,
          type: 'WHATSAPP',
          externalId: SANDBOX_APP.phoneNumberId,
          displayName: 'Ocupado',
          credentials: { accessToken: 'token-other' },
          wabaId: SANDBOX_APP.wabaId,
        },
      });
      const { state, cookie } = await getConfig();
      const res = await complete(cookie, finishBody(state)).expect(409);
      expect(res.body.message).toContain('already connected');
      expect(graph.calls().some((c) => c.path.endsWith('/register'))).toBe(false);
    } finally {
      await prisma.channel.deleteMany({ where: { merchantId: other.id } });
      await prisma.merchant.delete({ where: { id: other.id } });
    }
  });

  it('AC-13: the same merchant reconnecting updates the same channel (idempotent)', async () => {
    const initial = await prisma.channel.create({
      data: {
        merchantId,
        type: 'WHATSAPP',
        externalId: SANDBOX_APP.phoneNumberId,
        displayName: 'Nombre viejo',
        credentials: { accessToken: 'old-token' },
        wabaId: SANDBOX_APP.wabaId,
        status: 'connected',
      },
    });
    const { state, cookie } = await getConfig();
    const res = await complete(cookie, finishBody(state)).expect(200);

    expect(res.body.channelId).toBe(initial.id);
    expect(await prisma.channel.count({ where: { merchantId } })).toBe(1);
    const updated = await prisma.channel.findUnique({ where: { id: initial.id } });
    expect(updated?.displayName).toBe(SANDBOX_VERIFIED_NAME);
    expect((updated?.credentials as Record<string, unknown>).accessToken).toBe(
      SANDBOX_APP.accessToken,
    );
    expect(updated?.status).toBe('connected');
  });

  it('a second, different phone number is rejected in MVP mode (403 multi-channel)', async () => {
    await prisma.channel.create({
      data: {
        merchantId,
        type: 'WHATSAPP',
        externalId: 'another-phone',
        displayName: 'Primero',
        credentials: { accessToken: 'tok' },
        wabaId: 'another-waba',
      },
    });
    const { state, cookie } = await getConfig();
    const res = await complete(cookie, finishBody(state)).expect(403);
    expect(res.body.message).toContain('Multi-channel');
    expect(await prisma.channel.count({ where: { merchantId } })).toBe(1);
  });

  it('requires a session for config and complete (401)', async () => {
    await request(app.getHttpServer())
      .get('/onboarding/whatsapp/embedded-signup/config')
      .expect(401);
    await request(app.getHttpServer()).post('/onboarding/whatsapp/complete').send({}).expect(401);
  });

  it('GET /embedded-signup/config returns the SDK launch data and sets the state cookie', async () => {
    const { state, body, cookie } = await getConfig();
    expect(body).toEqual({
      appId: SANDBOX_APP.appId,
      configId: SANDBOX_CONFIG_ID,
      graphApiVersion: SANDBOX_APP.apiVersion,
      state,
    });
    expect(state).toMatch(/^[0-9a-f-]{36}$/);
    expect(cookie).toBe(`meta_oauth_state=${state}`);
  });

  it('POST /complete exchanges the code, uses the session-info IDs and creates the channel', async () => {
    const { state, cookie } = await getConfig();

    const res = await complete(cookie, finishBody(state)).expect(200);

    expect(res.body).toMatchObject({
      channelId: expect.any(String),
      displayName: SANDBOX_VERIFIED_NAME,
      status: 'connected',
      webhookSubscribed: true,
    });

    const calls = graph.calls();
    const exchange = calls.find((c) => c.path.endsWith('/oauth/access_token'));
    expect(exchange?.query).toMatchObject({
      client_id: SANDBOX_APP.appId,
      code: SANDBOX_SIGNUP_CODE,
    });
    // El código del SDK de JS se canjea sin redirect_uri.
    expect(exchange?.query.redirect_uri).toBeUndefined();
    expect(calls.some((c) => c.method === 'GET' && c.path.endsWith(`/${SANDBOX_APP.wabaId}`))).toBe(
      true,
    );
    expect(
      calls.some(
        (c) => c.method === 'POST' && c.path.endsWith(`/${SANDBOX_APP.wabaId}/subscribed_apps`),
      ),
    ).toBe(true);

    const channel = await prisma.channel.findUnique({ where: { id: res.body.channelId } });
    expect(channel).toMatchObject({
      merchantId,
      externalId: SANDBOX_APP.phoneNumberId,
      wabaId: SANDBOX_APP.wabaId,
      status: 'connected',
      webhookSubscribed: true,
    });
    const credentials = channel?.credentials as Record<string, unknown>;
    expect(credentials).toMatchObject({
      accessToken: SANDBOX_APP.accessToken,
      phoneNumberId: SANDBOX_APP.phoneNumberId,
      wabaId: SANDBOX_APP.wabaId,
      businessId: 'sandbox-business-id',
    });
  });

  it('POST /complete clears the state cookie (single use)', async () => {
    const { state, cookie } = await getConfig();
    const res = await complete(cookie, finishBody(state)).expect(200);
    const setCookie = ([] as string[]).concat(res.headers['set-cookie'] ?? []);
    expect(setCookie.some((c) => /^meta_oauth_state=;/.test(c))).toBe(true);
  });

  it('POST /complete rejects a state mismatch with 403 and calls nothing in Graph', async () => {
    const { cookie } = await getConfig();
    const res = await complete(cookie, finishBody('another-state')).expect(403);
    expect(res.body.message).toContain('Invalid state parameter');
    expect(graph.calls()).toHaveLength(0);
    expect(await prisma.channel.count({ where: { merchantId } })).toBe(0);
  });

  it('POST /complete rejects a phone_number_id that is not in the WABA (400, no channel)', async () => {
    const { state, cookie } = await getConfig();
    const res = await complete(cookie, finishBody(state, { phoneNumberId: 'other-phone' })).expect(
      400,
    );
    expect(res.body.message).toContain('phone_number_id');
    expect(await prisma.channel.count({ where: { merchantId } })).toBe(0);
  });

  it('POST /complete validates the body (400 when code is missing)', async () => {
    const { state, cookie } = await getConfig();
    const body: Record<string, unknown> = finishBody(state);
    delete body.code;
    await complete(cookie, body).expect(400);
    expect(graph.calls()).toHaveLength(0);
  });

  it('POST /complete maps an invalid code to 400 invalid_code without creating a channel', async () => {
    const { state, cookie } = await getConfig();
    const res = await complete(cookie, finishBody(state, { code: 'expired-code' })).expect(400);
    expect(res.body.reason).toBe('invalid_code');
    expect(await prisma.channel.count({ where: { merchantId } })).toBe(0);
  });
  // ─── S6.1-T2: registro del número (POST /{PHONE_NUMBER_ID}/register) ──────────

  const registerCalls = () =>
    graph.calls().filter((c) => c.method === 'POST' && c.path.endsWith('/register'));

  it('T2: registers the phone number after subscribed_apps with a 6-digit PIN saved in credentials', async () => {
    const { state, cookie } = await getConfig();
    const res = await complete(cookie, finishBody(state)).expect(200);

    const calls = graph.calls();
    const subscribeIdx = calls.findIndex((c) => c.path.endsWith('/subscribed_apps'));
    const registerIdx = calls.findIndex((c) => c.path.endsWith('/register'));
    expect(subscribeIdx).toBeGreaterThanOrEqual(0);
    expect(registerIdx).toBeGreaterThan(subscribeIdx);
    const register = calls[registerIdx];
    expect(register.path).toContain(`/${SANDBOX_APP.phoneNumberId}/register`);
    expect(register.body.messaging_product).toBe('whatsapp');
    expect(register.body.pin).toMatch(/^\d{6}$/);

    expect(res.body).toMatchObject({ status: 'connected', webhookSubscribed: true });
    const channel = await prisma.channel.findUnique({ where: { id: res.body.channelId } });
    const credentials = channel?.credentials as Record<string, unknown>;
    expect(credentials.registrationPin).toBe(register.body.pin);
    expect(credentials.phoneRegistered).toBe(true);
    expect(channel?.status).toBe('connected');
  });

  it('T2: a register failure leaves the channel in error with a visible reason, and the retry endpoint fixes it with the same PIN', async () => {
    graph.failNext('register', {
      httpStatus: 400,
      code: 133005,
      message: 'Two step verification PIN mismatch',
    });
    const { state, cookie } = await getConfig();
    const res = await complete(cookie, finishBody(state)).expect(200);

    expect(res.body.status).toBe('error');
    expect(res.body.statusReason).toContain('Phone registration failed');
    let channel = await prisma.channel.findUnique({ where: { id: res.body.channelId } });
    expect(channel?.status).toBe('error');
    expect(channel?.webhookSubscribed).toBe(true);
    const pin = (channel?.credentials as Record<string, unknown>).registrationPin;
    expect(pin).toMatch(/^\d{6}$/);
    expect((channel?.credentials as Record<string, unknown>).phoneRegistered).toBe(false);

    // Reintentar la suscripción del webhook no oculta el error de registro.
    await request(app.getHttpServer())
      .post(`/onboarding/whatsapp/${res.body.channelId}/subscribe-webhook`)
      .set('Cookie', `session_id=${SESSION}`)
      .expect(201);
    channel = await prisma.channel.findUnique({ where: { id: res.body.channelId } });
    expect(channel?.status).toBe('error');

    const retry = await request(app.getHttpServer())
      .post(`/onboarding/whatsapp/${res.body.channelId}/register-phone`)
      .set('Cookie', `session_id=${SESSION}`)
      .expect(201);
    expect(retry.body).toEqual({ success: true, message: 'Phone number registered' });
    const calls = registerCalls();
    expect(calls).toHaveLength(2);
    expect(calls[1].body.pin).toBe(pin);

    channel = await prisma.channel.findUnique({ where: { id: res.body.channelId } });
    expect(channel?.status).toBe('connected');
    expect(channel?.statusReason).toBeNull();
    expect((channel?.credentials as Record<string, unknown>).phoneRegistered).toBe(true);
  });

  it('T2: the register retry reports a failure without throwing and keeps the error state', async () => {
    graph.failNext('register', { httpStatus: 500, code: 1, message: 'Sandbox down' });
    const { state, cookie } = await getConfig();
    const res = await complete(cookie, finishBody(state)).expect(200);
    graph.failNext('register', { httpStatus: 500, code: 1, message: 'Sandbox down' });

    const retry = await request(app.getHttpServer())
      .post(`/onboarding/whatsapp/${res.body.channelId}/register-phone`)
      .set('Cookie', `session_id=${SESSION}`)
      .expect(201);
    expect(retry.body.success).toBe(false);
    expect(retry.body.message).toContain('500');
    const channel = await prisma.channel.findUnique({ where: { id: res.body.channelId } });
    expect(channel?.status).toBe('error');
  });

  it('T2: the register retry requires a session and the channel owner', async () => {
    const { state, cookie } = await getConfig();
    const res = await complete(cookie, finishBody(state)).expect(200);
    await request(app.getHttpServer())
      .post(`/onboarding/whatsapp/${res.body.channelId}/register-phone`)
      .expect(401);

    const other = await prisma.merchant.create({
      data: { name: 'Otro', whatsappNumber: '+573009990002', apiKey: 'api-key-es-v5-other' },
    });
    await prisma.session.create({
      data: {
        sessionId: 'session-es-v5-other',
        merchantId: other.id,
        expiresAt: new Date(Date.now() + 86400000),
      },
    });
    try {
      await request(app.getHttpServer())
        .post(`/onboarding/whatsapp/${res.body.channelId}/register-phone`)
        .set('Cookie', 'session_id=session-es-v5-other')
        .expect(404);
    } finally {
      await prisma.session.deleteMany({ where: { merchantId: other.id } });
      await prisma.merchant.delete({ where: { id: other.id } });
    }
  });

  it('T2: reconnecting the same number reuses the stored PIN', async () => {
    const first = await getConfig();
    await complete(first.cookie, finishBody(first.state)).expect(200);
    graph.issueSignupCode('second-code');
    const second = await getConfig();
    await complete(second.cookie, finishBody(second.state, { code: 'second-code' })).expect(200);

    const calls = registerCalls();
    expect(calls).toHaveLength(2);
    expect(calls[1].body.pin).toBe(calls[0].body.pin);
  });

  it('T2: rejects a WhatsApp Business app number (coexistence) without registering or creating a channel', async () => {
    const { state, cookie } = await getConfig();
    const res = await complete(cookie, finishBody(state, { isOnBizApp: true })).expect(400);
    expect(res.body.reason).toBe('coexistence_not_supported');
    expect(res.body.message).toContain('WhatsApp Business app');
    expect(graph.calls()).toHaveLength(0);
    expect(await prisma.channel.count({ where: { merchantId } })).toBe(0);
  });
});

/**
 * S6.1-T3 — Al terminar el alta, la API crea las 10 plantillas del catálogo en la WABA del
 * cliente (idempotente). Solo con la vertical activa (FEATURES_MODE != mvp, DELIVERY_ENABLED)
 * y `merchant.industry === 'restaurante'`.
 */
describe('WhatsApp Embedded Signup v5 — catalog templates (S6.1-T3, Meta Sandbox)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const graph = new FakeGraphApi();
  let restoreEnv: () => void;
  const prevFlags = { mode: process.env.FEATURES_MODE, enabled: process.env.DELIVERY_ENABLED };
  const SESSION = 'session-es-v5-tpl';
  let merchantId: string;

  beforeAll(async () => {
    const { baseUrl } = await graph.start();
    restoreEnv = applySandboxEnv(baseUrl);
    process.env.FEATURES_MODE = 'dev';
    process.env.DELIVERY_ENABLED = 'true';
    // ConfigModule ya leyó el entorno al importar AppModule: flags explícitos para esta suite.
    const flags = new FeatureFlagsService({
      get: (key: string) => ({ FEATURES_MODE: 'dev', DELIVERY_ENABLED: true })[key],
    } as unknown as ConfigService);
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(FeatureFlagsService)
      .useValue(flags)
      .compile();
    app = moduleFixture.createNestApplication();
    app.use(cookieParser());
    app.useGlobalPipes(
      new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }),
    );
    await app.init();
    prisma = app.get<PrismaService>(PrismaService);
  });

  afterAll(async () => {
    await prisma?.$disconnect();
    await app?.close();
    await graph.stop();
    restoreEnv?.();
    for (const [key, value] of [
      ['FEATURES_MODE', prevFlags.mode],
      ['DELIVERY_ENABLED', prevFlags.enabled],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  async function createMerchant(industry: string | null) {
    graph.reset();
    const merchant = await prisma.merchant.create({
      data: {
        name: 'Burger Barrio tpl',
        whatsappNumber: '+573009990003',
        apiKey: `api-key-es-v5-tpl-${industry ?? 'none'}`,
        industry,
      },
    });
    merchantId = merchant.id;
    await prisma.session.create({
      data: { sessionId: SESSION, merchantId, expiresAt: new Date(Date.now() + 86400000) },
    });
  }

  afterEach(async () => {
    await prisma.channel.deleteMany({ where: { merchantId } });
    await prisma.session.deleteMany({ where: { merchantId } });
    await prisma.merchant.deleteMany({ where: { id: merchantId } });
  });

  async function signup(code = SANDBOX_SIGNUP_CODE) {
    const cfg = await request(app.getHttpServer())
      .get('/onboarding/whatsapp/embedded-signup/config')
      .set('Cookie', `session_id=${SESSION}`)
      .expect(200);
    const cookie = ([] as string[])
      .concat(cfg.headers['set-cookie'] ?? [])
      .find((c) => c.startsWith('meta_oauth_state='))!
      .split(';')[0];
    return request(app.getHttpServer())
      .post('/onboarding/whatsapp/complete')
      .set('Cookie', [`session_id=${SESSION}`, cookie])
      .send({
        code,
        phoneNumberId: SANDBOX_APP.phoneNumberId,
        wabaId: SANDBOX_APP.wabaId,
        businessId: 'sandbox-business-id',
        state: cfg.body.state,
      })
      .expect(200);
  }

  it('creates the 10 catalog templates in the client WABA after registering the number', async () => {
    await createMerchant('restaurante');
    const res = await signup();

    expect(res.body.templates).toEqual({
      created: WHATSAPP_TEMPLATES.map((t) => t.name),
      existing: [],
      failed: [],
    });
    const registered = graph.registeredTemplates();
    expect(registered.map((t) => t.name).sort()).toEqual(
      WHATSAPP_TEMPLATES.map((t) => t.name).sort(),
    );
    expect(new Set(registered.map((t) => `${t.category}/${t.language}`))).toEqual(
      new Set(['UTILITY/es']),
    );
    const calls = graph.calls();
    const registerIdx = calls.findIndex((c) => c.path.endsWith('/register'));
    const firstTemplateIdx = calls.findIndex(
      (c) => c.method === 'POST' && c.path.endsWith('/message_templates'),
    );
    expect(firstTemplateIdx).toBeGreaterThan(registerIdx);
  });

  it('is idempotent: a second signup of the same WABA does not fail and creates nothing new', async () => {
    await createMerchant('restaurante');
    await signup();
    graph.issueSignupCode('again-code');
    const res = await signup('again-code');

    expect(res.body.templates.created).toEqual([]);
    expect(res.body.templates.existing).toHaveLength(10);
    expect(res.body.templates.failed).toEqual([]);
    expect(graph.registeredTemplates()).toHaveLength(10);
  });

  it('a template error does not break the signup and is reported', async () => {
    await createMerchant('restaurante');
    graph.failNext('templates', { httpStatus: 500, code: 1, message: 'Sandbox down' });
    const res = await signup();

    // el primer intento (listado) falla, el create detecta duplicados por sí mismo
    expect(res.body.status).toBe('connected');
    expect(res.body.templates.created).toHaveLength(10);
  });

  it('does not create templates for a merchant that is not a restaurant', async () => {
    await createMerchant(null);
    const res = await signup();

    expect(res.body.status).toBe('connected');
    expect(res.body.templates).toBeNull();
    expect(graph.calls().some((c) => c.path.endsWith('/message_templates'))).toBe(false);
  });

  it('sandbox: accepts a Template Library create (library_template_name, UTILITY only)', async () => {
    const { baseUrl } = await graph.start();
    const url = `${baseUrl}/${SANDBOX_APP.apiVersion}/${SANDBOX_APP.wabaId}/message_templates`;
    const headers = {
      Authorization: `Bearer ${SANDBOX_APP.accessToken}`,
      'Content-Type': 'application/json',
    };
    const ok = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'mi_actualizacion_entrega',
        language: 'es',
        category: 'UTILITY',
        library_template_name: 'sandbox_delivery_update',
      }),
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ status: 'APPROVED', category: 'UTILITY' });

    const marketing = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'otra',
        language: 'es',
        category: 'MARKETING',
        library_template_name: 'sandbox_delivery_update',
      }),
    });
    expect(marketing.status).toBe(400);
    const unknown = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'otra',
        language: 'es',
        category: 'UTILITY',
        library_template_name: 'does_not_exist',
      }),
    });
    expect(unknown.status).toBe(400);
  });
});
