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
 * AC-04: GET /onboarding/whatsapp/start -> 302 + state cookie
 * AC-05: State cookie has correct attributes
 * AC-06: Callback with valid state creates Channel
 * AC-07: Callback with state mismatch -> 403 (redirect with error)
 * AC-08: Channel includes wabaId, phoneNumberId, status
 * AC-10: Retry webhook subscription endpoint works
 * AC-11: All endpoints require SessionAuthGuard (401 without session)
 * AC-12: phone_number_id duplicated for another merchant -> 409
 * AC-13: phone_number_id duplicated for same merchant -> update (idempotent)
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
      getAuthorizationUrl: jest.fn(),
      exchangeCodeForToken: jest.fn(),
      fetchWabaInfo: jest.fn(),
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

    // Setup default mock responses
    mockMetaProvider.getAuthorizationUrl.mockReturnValue(
      'https://www.facebook.com/v18.0/dialog/oauth?client_id=123&redirect_uri=http://test&state=abc',
    );

    mockMetaProvider.exchangeCodeForToken.mockResolvedValue({
      access_token: 'mock-access-token',
      token_type: 'bearer',
    });

    mockMetaProvider.fetchWabaInfo.mockResolvedValue({
      id: 'waba-123',
      name: 'Test Business',
      phone_numbers: [
        {
          id: 'phone-456',
          display_phone_number: '+573001234567',
          verified_name: 'Test Business',
        },
      ],
    });

    mockMetaProvider.subscribeWebhook.mockResolvedValue({ success: true });
  });

  describe('AC-11: Authentication required', () => {
    it('should return 401 for /start without session', async () => {
      await request(app.getHttpServer()).get('/onboarding/whatsapp/start').expect(401);
    });

    it('should return 401 for retry endpoint without session', async () => {
      await request(app.getHttpServer())
        .post('/onboarding/whatsapp/channel-123/subscribe-webhook')
        .expect(401);
    });
  });

  describe('AC-04, AC-05: Start OAuth flow', () => {
    let sessionCookie: string;

    beforeEach(async () => {
      // Create merchant + session for auth
      const merchant = await prisma.merchant.create({
        data: {
          name: 'Test Merchant',
          whatsappNumber: '+573001111111',
          apiKey: 'test-api-key',
        },
      });

      await prisma.session.create({
        data: {
          sessionId: 'test-session-id',
          merchantId: merchant.id,
          expiresAt: new Date(Date.now() + 86400000), // 24h
        },
      });

      sessionCookie = `session_id=test-session-id`;
    });

    afterEach(async () => {
      await prisma.session.deleteMany({});
      await prisma.merchant.deleteMany({});
    });

    it('AC-04: should redirect to Meta and set state cookie', async () => {
      const response = await request(app.getHttpServer())
        .get('/onboarding/whatsapp/start')
        .set('Cookie', sessionCookie)
        .expect(302);

      // Check redirect location
      expect(response.headers.location).toContain('facebook.com');
      expect(response.headers.location).toContain('oauth');

      // AC-05: Check state cookie attributes
      const cookies = response.headers['set-cookie'];
      expect(cookies).toBeDefined();
      const stateCookie = cookies.find((c: string) => c.startsWith('meta_oauth_state'));
      expect(stateCookie).toBeDefined();
      expect(stateCookie).toContain('HttpOnly');
      expect(stateCookie).toContain('SameSite=Lax');
    });
  });

  describe('AC-06, AC-07, AC-08: OAuth callback', () => {
    let sessionCookie: string;
    let merchantId: string;

    beforeEach(async () => {
      const merchant = await prisma.merchant.create({
        data: {
          name: 'Test Merchant CB',
          whatsappNumber: '+573002222222',
          apiKey: 'test-api-key-cb',
        },
      });
      merchantId = merchant.id;

      await prisma.session.create({
        data: {
          sessionId: 'test-session-cb',
          merchantId: merchant.id,
          expiresAt: new Date(Date.now() + 86400000),
        },
      });

      sessionCookie = `session_id=test-session-cb`;
    });

    afterEach(async () => {
      await prisma.channel.deleteMany({});
      await prisma.session.deleteMany({});
      await prisma.merchant.deleteMany({});
    });

    it('AC-06, AC-08: should create Channel on successful callback', async () => {
      const state = 'test-state-uuid';
      const code = 'test-auth-code';

      const response = await request(app.getHttpServer())
        .get(`/onboarding/whatsapp/callback?code=${code}&state=${state}`)
        .set('Cookie', [sessionCookie, `meta_oauth_state=${state}`])
        .expect(302);

      expect(response.headers.location).toContain('status=success');
      expect(response.headers.location).toContain('channelId=');

      // Verify channel created in DB
      const channel = await prisma.channel.findFirst({
        where: {
          merchantId,
          type: 'WHATSAPP',
          externalId: 'phone-456',
        },
      });

      expect(channel).toBeDefined();
      expect(channel.wabaId).toBe('waba-123');
      expect(channel.status).toBe('connected'); // After webhook subscription
      expect(channel.webhookSubscribed).toBe(true);
      expect(channel.displayName).toBe('Test Business');

      const credentials = channel.credentials as Record<string, unknown>;
      expect(credentials.accessToken).toBe('mock-access-token');
      expect(credentials.phoneNumberId).toBe('phone-456');
      expect(credentials.wabaId).toBe('waba-123');
    });

    it('AC-07: should reject callback with state mismatch (403 Forbidden)', async () => {
      const cookieState = 'state-1';
      const queryState = 'state-2';
      const code = 'test-auth-code';

      const response = await request(app.getHttpServer())
        .get(`/onboarding/whatsapp/callback?code=${code}&state=${queryState}`)
        .set('Cookie', [sessionCookie, `meta_oauth_state=${cookieState}`])
        .expect(403);

      expect(response.body.message).toContain('Invalid state parameter');

      // Verify NO channel created
      const channelCount = await prisma.channel.count({
        where: { merchantId },
      });
      expect(channelCount).toBe(0);
    });
    it('S6.1: legacy redirect callback keeps its behavior (redirect_uri, phone_numbers[0], no register)', async () => {
      const state = 'legacy-state';
      const response = await request(app.getHttpServer())
        .get(`/onboarding/whatsapp/callback?code=legacy-code&state=${state}`)
        .set('Cookie', [sessionCookie, `meta_oauth_state=${state}`])
        .expect(200);

      expect(response.text).toContain("type: 'whatsapp-connected'");
      expect(mockMetaProvider.exchangeCodeForToken).toHaveBeenCalledWith(
        'legacy-code',
        expect.stringContaining('/onboarding/whatsapp/callback'),
      );
      expect(mockMetaProvider.fetchWabaInfo).toHaveBeenCalledWith('mock-access-token');
      expect(mockMetaProvider.subscribeWebhook).toHaveBeenCalledTimes(1);
      expect(mockMetaProvider.registerPhoneNumber).not.toHaveBeenCalled();

      const channel = await prisma.channel.findFirst({ where: { merchantId } });
      expect(channel?.externalId).toBe('phone-456');
      expect(channel?.status).toBe('connected');
      const credentials = channel?.credentials as Record<string, unknown>;
      expect(credentials.registrationPin).toBeUndefined();
    });
  });

  describe('AC-12, AC-13: Phone number idempotency', () => {
    let merchant1Id: string;
    let sessionCookie1: string;
    let sessionCookie2: string;

    beforeEach(async () => {
      // Merchant 1
      const merchant1 = await prisma.merchant.create({
        data: {
          name: 'Merchant 1',
          whatsappNumber: '+573003333333',
          apiKey: 'api-key-1',
        },
      });
      merchant1Id = merchant1.id;

      await prisma.session.create({
        data: {
          sessionId: 'session-1',
          merchantId: merchant1.id,
          expiresAt: new Date(Date.now() + 86400000),
        },
      });
      sessionCookie1 = `session_id=session-1`;

      // Merchant 2
      const merchant2 = await prisma.merchant.create({
        data: {
          name: 'Merchant 2',
          whatsappNumber: '+573004444444',
          apiKey: 'api-key-2',
        },
      });

      await prisma.session.create({
        data: {
          sessionId: 'session-2',
          merchantId: merchant2.id,
          expiresAt: new Date(Date.now() + 86400000),
        },
      });
      sessionCookie2 = `session_id=session-2`;
    });

    afterEach(async () => {
      await prisma.channel.deleteMany({});
      await prisma.session.deleteMany({});
      await prisma.merchant.deleteMany({});
    });

    it('AC-12: should return 409 if phone number already connected to another merchant', async () => {
      // Create channel for merchant 1
      await prisma.channel.create({
        data: {
          merchantId: merchant1Id,
          type: 'WHATSAPP',
          externalId: 'phone-shared',
          displayName: 'Shared Phone',
          credentials: { accessToken: 'token-1' },
          wabaId: 'waba-shared',
        },
      });

      // Merchant 2 tries to connect same phone number
      mockMetaProvider.fetchWabaInfo.mockResolvedValueOnce({
        id: 'waba-shared',
        name: 'Shared WABA',
        phone_numbers: [
          {
            id: 'phone-shared',
            display_phone_number: '+573005555555',
            verified_name: 'Shared Business',
          },
        ],
      });

      const state = 'test-state-merchant-2';
      const response = await request(app.getHttpServer())
        .get(`/onboarding/whatsapp/callback?code=test-code&state=${state}`)
        .set('Cookie', [sessionCookie2, `meta_oauth_state=${state}`])
        .expect(409);

      expect(response.body.message).toContain('already connected');
    });

    it('AC-13: should update credentials if same merchant reconnects (idempotent)', async () => {
      // Create initial channel for merchant 1
      const initialChannel = await prisma.channel.create({
        data: {
          merchantId: merchant1Id,
          type: 'WHATSAPP',
          externalId: 'phone-reconnect',
          displayName: 'Initial Name',
          credentials: { accessToken: 'old-token' },
          wabaId: 'waba-reconnect',
          status: 'connected',
        },
      });

      // Merchant 1 reconnects same phone number
      mockMetaProvider.fetchWabaInfo.mockResolvedValueOnce({
        id: 'waba-reconnect',
        name: 'Reconnect WABA',
        phone_numbers: [
          {
            id: 'phone-reconnect',
            display_phone_number: '+573006666666',
            verified_name: 'Updated Name',
          },
        ],
      });

      mockMetaProvider.exchangeCodeForToken.mockResolvedValueOnce({
        access_token: 'new-token',
        token_type: 'bearer',
      });

      const state = 'test-state-reconnect';
      const response = await request(app.getHttpServer())
        .get(`/onboarding/whatsapp/callback?code=test-code&state=${state}`)
        .set('Cookie', [sessionCookie1, `meta_oauth_state=${state}`])
        .expect(302);

      expect(response.headers.location).toContain('status=success');
      expect(response.headers.location).toContain(`channelId=${initialChannel.id}`);

      // Verify channel updated (same ID)
      const updatedChannel = await prisma.channel.findUnique({
        where: { id: initialChannel.id },
      });

      expect(updatedChannel).toBeDefined();
      expect(updatedChannel.displayName).toBe('Updated Name');
      const credentials = updatedChannel.credentials as Record<string, unknown>;
      expect(credentials.accessToken).toBe('new-token');
      expect(updatedChannel.status).toBe('connected');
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
