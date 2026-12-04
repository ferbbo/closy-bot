import { Test, TestingModule } from '@nestjs/testing';
import { ConflictException, ForbiddenException } from '@nestjs/common';
import { MetaOAuthService } from './meta-oauth.service';
import { MetaEmbeddedSignupProvider } from './providers/meta-embedded-signup.provider';
import { PrismaService } from '../persistence/prisma/prisma.service';
import { FeatureFlagsService } from '../common/feature-flags/feature-flags.service';

/**
 * Unit tests for MetaOAuthService
 * AC-04, AC-05: Multi-channel gating (PR-MVP-01)
 * AC-14: should handle callback successfully
 * AC-15: subscription failure -> status=connected but webhookSubscribed=false
 */
describe('AC-14, AC-15: MetaOAuthService', () => {
  let service: MetaOAuthService;

  const mockPrismaService = {
    merchant: {
      findUnique: jest.fn(),
    },
    channel: {
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      findFirst: jest.fn(),
      count: jest.fn(),
    },
  };

  const mockMetaProvider = {
    getAuthorizationUrl: jest.fn(),
    exchangeCodeForToken: jest.fn(),
    fetchWabaInfo: jest.fn(),
    subscribeWebhook: jest.fn(),
    getEmbeddedSignupConfig: jest.fn(),
    registerPhoneNumber: jest.fn(),
    provisionCatalogTemplates: jest.fn(),
  };

  // Default: MVP mode (all B2 flags = false)
  const mockFeatureFlags = {
    isMultiChannelEnabled: false,
  };

  function buildModule(featureFlagsOverride?: Partial<typeof mockFeatureFlags>) {
    return Test.createTestingModule({
      providers: [
        MetaOAuthService,
        { provide: PrismaService, useValue: mockPrismaService },
        { provide: MetaEmbeddedSignupProvider, useValue: mockMetaProvider },
        {
          provide: FeatureFlagsService,
          useValue: { ...mockFeatureFlags, ...featureFlagsOverride },
        },
      ],
    }).compile();
  }

  beforeEach(async () => {
    const module: TestingModule = await buildModule();
    service = module.get<MetaOAuthService>(MetaOAuthService);
    jest.clearAllMocks();
  });

  describe('S6.1: completeEmbeddedSignup', () => {
    const input = {
      code: 'sdk-code',
      phoneNumberId: 'phone-2',
      wabaId: 'waba-1',
      businessId: 'biz-1',
    };

    beforeEach(() => {
      mockMetaProvider.exchangeCodeForToken.mockResolvedValue({
        access_token: 'tok',
        token_type: 'bearer',
      });
      mockMetaProvider.fetchWabaInfo.mockResolvedValue({
        id: 'waba-1',
        name: 'WABA',
        phone_numbers: [
          { id: 'phone-1', display_phone_number: '+571', verified_name: 'Primero' },
          { id: 'phone-2', display_phone_number: '+572', verified_name: 'Segundo' },
        ],
      });
      mockMetaProvider.subscribeWebhook.mockResolvedValue({ success: true });
      mockPrismaService.channel.count.mockResolvedValue(0);
      mockPrismaService.channel.create.mockResolvedValue({ id: 'ch-1', displayName: 'Segundo' });
      mockPrismaService.channel.update.mockResolvedValue({});
    });

    it('uses the session-info phone_number_id (not phone_numbers[0]) and the given WABA', async () => {
      mockMetaProvider.registerPhoneNumber.mockResolvedValue({ success: true });
      mockPrismaService.channel.findUnique
        .mockResolvedValueOnce(null) // idempotency lookup
        .mockResolvedValueOnce({
          id: 'ch-1',
          externalId: 'phone-2',
          credentials: { accessToken: 'tok' },
          webhookSubscribed: true,
        }) // registration
        .mockResolvedValueOnce({
          id: 'ch-1',
          displayName: 'Segundo',
          status: 'connected',
          statusReason: null,
          webhookSubscribed: true,
        });

      const result = await service.completeEmbeddedSignup('merchant-1', input);

      expect(mockMetaProvider.exchangeCodeForToken).toHaveBeenCalledWith('sdk-code');
      expect(mockMetaProvider.fetchWabaInfo).toHaveBeenCalledWith('tok', 'waba-1');
      expect(mockPrismaService.channel.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          externalId: 'phone-2',
          displayName: 'Segundo',
          wabaId: 'waba-1',
          credentials: expect.objectContaining({ phoneNumberId: 'phone-2', businessId: 'biz-1' }),
        }),
      });
      expect(result).toEqual({
        channelId: 'ch-1',
        displayName: 'Segundo',
        status: 'connected',
        statusReason: null,
        webhookSubscribed: true,
        templates: null, // MVP mode: delivery vertical off → no templates
      });
      expect(mockMetaProvider.provisionCatalogTemplates).not.toHaveBeenCalled();
      // T2: register con un PIN de 6 dígitos que se guarda en credentials.
      const pin = mockMetaProvider.registerPhoneNumber.mock.calls[0][2] as string;
      expect(mockMetaProvider.registerPhoneNumber).toHaveBeenCalledWith('phone-2', 'tok', pin);
      expect(pin).toMatch(/^\d{6}$/);
      expect(mockPrismaService.channel.update).toHaveBeenCalledWith({
        where: { id: 'ch-1' },
        data: expect.objectContaining({
          status: 'connected',
          credentials: expect.objectContaining({ registrationPin: pin, phoneRegistered: true }),
        }),
      });
    });

    it('T3: provisions catalog templates only for restaurants with the delivery vertical on', async () => {
      const module: TestingModule = await buildModule({
        isDeliveryEnabled: true,
      } as Partial<typeof mockFeatureFlags>);
      const svc = module.get<MetaOAuthService>(MetaOAuthService);
      const report = { created: ['pedido_confirmado'], existing: [], failed: [] };
      mockMetaProvider.registerPhoneNumber.mockResolvedValue({ success: true });
      mockMetaProvider.provisionCatalogTemplates.mockResolvedValue(report);
      const registration = {
        id: 'ch-1',
        externalId: 'phone-2',
        credentials: { accessToken: 'tok' },
        webhookSubscribed: true,
      };
      const final = {
        ...registration,
        displayName: 'Segundo',
        status: 'connected',
        statusReason: null,
      };

      mockPrismaService.merchant.findUnique.mockResolvedValueOnce({ industry: 'restaurante' });
      mockPrismaService.channel.findUnique
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(registration)
        .mockResolvedValueOnce(final);
      const result = await svc.completeEmbeddedSignup('merchant-1', input);
      expect(mockMetaProvider.provisionCatalogTemplates).toHaveBeenCalledWith('waba-1', 'tok');
      expect(result.templates).toEqual(report);

      mockPrismaService.merchant.findUnique.mockResolvedValueOnce({ industry: 'ropa' });
      mockPrismaService.channel.findUnique
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(registration)
        .mockResolvedValueOnce(final);
      const other = await svc.completeEmbeddedSignup('merchant-1', input);
      expect(other.templates).toBeNull();
      expect(mockMetaProvider.provisionCatalogTemplates).toHaveBeenCalledTimes(1);
    });

    it('T2: rejects coexistence (is_on_biz_app) before calling Meta', async () => {
      await expect(
        service.completeEmbeddedSignup('merchant-1', { ...input, isOnBizApp: true }),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ reason: 'coexistence_not_supported' }),
      });
      expect(mockMetaProvider.exchangeCodeForToken).not.toHaveBeenCalled();
      expect(mockMetaProvider.registerPhoneNumber).not.toHaveBeenCalled();
    });

    it('rejects a phone_number_id that is not in the WABA', async () => {
      await expect(
        service.completeEmbeddedSignup('merchant-1', { ...input, phoneNumberId: 'nope' }),
      ).rejects.toThrow('phone_number_id nope not found in WABA waba-1');
      expect(mockPrismaService.channel.create).not.toHaveBeenCalled();
    });
  });

  describe('completeEmbeddedSignup: channel lifecycle (AC-12, AC-13, AC-15, AC-04, AC-05)', () => {
    const input = (phoneNumberId = 'phone-1') => ({
      code: 'sdk-code',
      wabaId: 'waba-1',
      phoneNumberId,
    });
    const channelRow = {
      id: 'channel-1',
      externalId: 'phone-1',
      displayName: 'Test Business',
      credentials: { accessToken: 'tok' },
      status: 'connected',
      statusReason: null,
      webhookSubscribed: true,
    };

    /** `existing` responde la búsqueda por (type, externalId); lo demás, la fila del canal. */
    function stubLookup(existing: unknown) {
      mockPrismaService.channel.findUnique.mockImplementation(
        async ({ where }: { where: Record<string, unknown> }) =>
          where.type_externalId ? existing : channelRow,
      );
    }

    beforeEach(() => {
      mockMetaProvider.exchangeCodeForToken.mockResolvedValue({
        access_token: 'tok',
        token_type: 'bearer',
      });
      mockMetaProvider.fetchWabaInfo.mockResolvedValue({
        id: 'waba-1',
        name: 'Test WABA',
        phone_numbers: [
          { id: 'phone-1', display_phone_number: '+571', verified_name: 'Test Business' },
        ],
      });
      mockMetaProvider.subscribeWebhook.mockResolvedValue({ success: true });
      mockMetaProvider.registerPhoneNumber.mockResolvedValue({ success: true });
      mockPrismaService.channel.count.mockResolvedValue(0);
      mockPrismaService.channel.create.mockResolvedValue({
        id: 'channel-1',
        displayName: 'Test Business',
      });
      mockPrismaService.channel.update.mockResolvedValue({
        id: 'channel-1',
        displayName: 'Test Business',
      });
      mockPrismaService.merchant.findUnique.mockResolvedValue(null);
    });

    it('AC-15: a failed webhook subscription keeps the channel connected with webhookSubscribed=false', async () => {
      stubLookup(null);
      mockMetaProvider.subscribeWebhook.mockResolvedValue({
        success: false,
        error: 'Meta API error: 500',
      });

      await service.completeEmbeddedSignup('merchant-123', input());

      expect(mockPrismaService.channel.update).toHaveBeenCalledWith({
        where: { id: 'channel-1' },
        data: expect.objectContaining({
          status: 'connected',
          webhookSubscribed: false,
          statusReason: expect.stringContaining('Webhook subscription failed'),
        }),
      });
    });

    it('AC-12: throws ConflictException if the phone number belongs to another merchant', async () => {
      stubLookup({ id: 'existing', merchantId: 'other-merchant', externalId: 'phone-1' });

      await expect(service.completeEmbeddedSignup('merchant-123', input())).rejects.toThrow(
        ConflictException,
      );
      await expect(service.completeEmbeddedSignup('merchant-123', input())).rejects.toThrow(
        'already connected to another merchant',
      );
      expect(mockMetaProvider.registerPhoneNumber).not.toHaveBeenCalled();
    });

    it('AC-13: reconnecting the same number updates the channel (same id) and keeps the stored PIN', async () => {
      stubLookup({
        id: 'channel-1',
        merchantId: 'merchant-123',
        externalId: 'phone-1',
        credentials: { accessToken: 'old', registrationPin: '654321' },
      });
      mockPrismaService.channel.update.mockResolvedValue({
        id: 'channel-1',
        displayName: 'Test Business',
      });

      const result = await service.completeEmbeddedSignup('merchant-123', input());

      expect(result.channelId).toBe('channel-1');
      expect(mockPrismaService.channel.create).not.toHaveBeenCalled();
      expect(mockPrismaService.channel.update).toHaveBeenCalledWith({
        where: { id: 'channel-1' },
        data: expect.objectContaining({
          displayName: 'Test Business',
          credentials: expect.objectContaining({ accessToken: 'tok', registrationPin: '654321' }),
        }),
      });
    });

    it('AC-04: blocks a second channel when mode=mvp (merchant already has one)', async () => {
      stubLookup(null);
      mockPrismaService.channel.count.mockResolvedValue(1);

      await expect(service.completeEmbeddedSignup('merchant-123', input())).rejects.toThrow(
        ForbiddenException,
      );
      await expect(service.completeEmbeddedSignup('merchant-123', input())).rejects.toThrow(
        'Multi-channel requires enterprise plan',
      );
      expect(mockPrismaService.channel.create).not.toHaveBeenCalled();
    });

    it('AC-05: the gating check counts the merchant channels', async () => {
      stubLookup(null);
      mockPrismaService.channel.count.mockResolvedValue(2);

      await expect(service.completeEmbeddedSignup('merchant-abc', input())).rejects.toThrow(
        ForbiddenException,
      );
      expect(mockPrismaService.channel.count).toHaveBeenCalledWith({
        where: { merchantId: 'merchant-abc' },
      });
    });

    it('AC-04 (dev mode): allows a second channel when isMultiChannelEnabled=true', async () => {
      const module = await buildModule({ isMultiChannelEnabled: true });
      const devService = module.get<MetaOAuthService>(MetaOAuthService);
      stubLookup(null);
      mockPrismaService.channel.count.mockResolvedValue(3);

      const result = await devService.completeEmbeddedSignup('merchant-dev', input());

      expect(result.channelId).toBe('channel-1');
      expect(mockPrismaService.channel.count).not.toHaveBeenCalled();
    });
  });

  describe('retryWebhookSubscription', () => {
    it('should retry webhook subscription successfully', async () => {
      const channelId = 'channel-123';
      const merchantId = 'merchant-123';

      mockPrismaService.channel.findFirst.mockResolvedValue({
        id: channelId,
        merchantId,
        wabaId: 'waba-123',
        credentials: { accessToken: 'mock-token' },
      });

      mockMetaProvider.subscribeWebhook.mockResolvedValue({ success: true });
      mockPrismaService.channel.update.mockResolvedValue({
        id: channelId,
        webhookSubscribed: true,
      });

      const result = await service.retryWebhookSubscription(channelId, merchantId);

      expect(result.success).toBe(true);
      expect(mockPrismaService.channel.update).toHaveBeenCalledWith({
        where: { id: channelId },
        data: expect.objectContaining({
          webhookSubscribed: true,
        }),
      });
    });
  });

  // ──────────────────────────────────────────────────────────
  // AC-04 / AC-05: Multi-channel gating (PR-MVP-01)
  // ──────────────────────────────────────────────────────────
});
