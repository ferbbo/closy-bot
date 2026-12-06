import { Test, TestingModule } from '@nestjs/testing';
import { BadGatewayException, BadRequestException, ForbiddenException } from '@nestjs/common';
import { MetaOAuthController } from './meta-oauth.controller';
import { MetaOAuthService } from './meta-oauth.service';
import { SessionAuthGuard } from '../auth/guards/session-auth.guard';
import { AuthenticatedRequest } from '../auth/interfaces/authenticated-request.interface';
import type { Response } from 'express';

/**
 * Unit tests for MetaOAuthController (Embedded Signup v5, S6.1/S6.2).
 * El flujo por redirect (GET /start, GET /callback) se retiró en S6.2.
 */
describe('MetaOAuthController', () => {
  let controller: MetaOAuthController;

  const mockOAuthService = {
    startEmbeddedSignup: jest.fn(),
    completeEmbeddedSignup: jest.fn(),
    retryWebhookSubscription: jest.fn(),
    retryPhoneRegistration: jest.fn(),
  };

  const req = { merchant: { id: 'merchant-123' } } as unknown as AuthenticatedRequest;
  const makeRes = () =>
    ({ cookie: jest.fn(), clearCookie: jest.fn() }) as unknown as Response & {
      cookie: jest.Mock;
      clearCookie: jest.Mock;
    };
  const body = {
    code: 'sdk-code',
    phoneNumberId: 'phone-1',
    wabaId: 'waba-1',
    businessId: 'biz-1',
    state: 'state-1',
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [MetaOAuthController],
      providers: [{ provide: MetaOAuthService, useValue: mockOAuthService }],
    })
      .overrideGuard(SessionAuthGuard)
      .useValue({ canActivate: () => true }) // Bypass guard for unit tests
      .compile();

    controller = module.get<MetaOAuthController>(MetaOAuthController);
    jest.clearAllMocks();
  });

  it('does not expose the retired redirect endpoints (start, callback)', () => {
    expect((controller as unknown as Record<string, unknown>).start).toBeUndefined();
    expect((controller as unknown as Record<string, unknown>).callback).toBeUndefined();
  });

  describe('embeddedSignupConfig', () => {
    it('returns the launch data and sets the state cookie', () => {
      mockOAuthService.startEmbeddedSignup.mockReturnValue({
        state: 'state-1',
        appId: 'app',
        configId: 'cfg',
        graphApiVersion: 'v27.0',
      });
      const res = makeRes();

      const result = controller.embeddedSignupConfig(req, res);

      expect(result).toEqual({
        appId: 'app',
        configId: 'cfg',
        graphApiVersion: 'v27.0',
        state: 'state-1',
      });
      expect(res.cookie).toHaveBeenCalledWith(
        'meta_oauth_state',
        'state-1',
        expect.objectContaining({ httpOnly: true, sameSite: 'lax', maxAge: 5 * 60 * 1000 }),
      );
    });
  });

  describe('complete', () => {
    const reqWithState = (state?: string) =>
      ({
        merchant: { id: 'merchant-123' },
        cookies: { meta_oauth_state: state },
      }) as unknown as AuthenticatedRequest;

    it('rejects a state mismatch with 403 and does not call the service', async () => {
      const res = makeRes();
      await expect(controller.complete(body, reqWithState('other'), res)).rejects.toThrow(
        ForbiddenException,
      );
      await expect(controller.complete(body, reqWithState(undefined), res)).rejects.toThrow(
        ForbiddenException,
      );
      expect(mockOAuthService.completeEmbeddedSignup).not.toHaveBeenCalled();
      expect(res.clearCookie).toHaveBeenCalledWith('meta_oauth_state');
    });

    it('completes the signup and clears the state cookie', async () => {
      const result = { channelId: 'ch-1', displayName: 'X', status: 'connected' };
      mockOAuthService.completeEmbeddedSignup.mockResolvedValue(result);
      const res = makeRes();

      await expect(controller.complete(body, reqWithState('state-1'), res)).resolves.toBe(result);

      expect(mockOAuthService.completeEmbeddedSignup).toHaveBeenCalledWith('merchant-123', {
        code: 'sdk-code',
        phoneNumberId: 'phone-1',
        wabaId: 'waba-1',
        businessId: 'biz-1',
        isOnBizApp: undefined,
      });
      expect(res.clearCookie).toHaveBeenCalledWith('meta_oauth_state');
    });

    it('maps Meta errors to stable reasons (invalid_code → 400, waba_fetch_failed → 502)', async () => {
      mockOAuthService.completeEmbeddedSignup.mockRejectedValueOnce(
        new Error('Meta API token exchange failed: 400'),
      );
      await expect(
        controller.complete(body, reqWithState('state-1'), makeRes()),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ reason: 'invalid_code' }),
      });
      mockOAuthService.completeEmbeddedSignup.mockRejectedValueOnce(
        new Error('WABA fetch failed: 500'),
      );
      await expect(
        controller.complete(body, reqWithState('state-1'), makeRes()),
      ).rejects.toBeInstanceOf(BadGatewayException);
      mockOAuthService.completeEmbeddedSignup.mockRejectedValueOnce(
        new BadRequestException('phone_number_id nope not found in WABA waba-1'),
      );
      await expect(
        controller.complete(body, reqWithState('state-1'), makeRes()),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('retryPhoneRegistration', () => {
    it('delegates to the service with the merchant id', async () => {
      mockOAuthService.retryPhoneRegistration.mockResolvedValue({ success: true, message: 'ok' });

      const result = await controller.retryPhoneRegistration('channel-123', req);

      expect(result.success).toBe(true);
      expect(mockOAuthService.retryPhoneRegistration).toHaveBeenCalledWith(
        'channel-123',
        'merchant-123',
      );
    });
  });

  describe('retryWebhookSubscription', () => {
    it('should retry webhook subscription successfully', async () => {
      const mockReq = {
        merchant: { id: 'merchant-123' },
      } as unknown as AuthenticatedRequest;

      mockOAuthService.retryWebhookSubscription.mockResolvedValue({
        success: true,
        message: 'Webhook subscription successful',
      });

      const result = await controller.retryWebhookSubscription('channel-123', mockReq);

      expect(result.success).toBe(true);
      expect(mockOAuthService.retryWebhookSubscription).toHaveBeenCalledWith(
        'channel-123',
        'merchant-123',
      );
    });

    it('should throw if merchant not attached', async () => {
      const mockReq = {} as unknown as AuthenticatedRequest;

      await expect(controller.retryWebhookSubscription('channel-123', mockReq)).rejects.toThrow();
    });
  });
});
