import { Decimal } from '@prisma/client/runtime/library';
import { OrderStatus } from '@prisma/client';
import type { PrismaService } from '../../../../persistence/prisma/prisma.service';
import type { CartService } from '../../../../services/cart.service';
import type { CheckoutService } from '../../../../services/checkout.service';
import type { CheckoutDraftStore } from '../../checkout/checkout-draft.store';
import { buildRestauranteDefaults } from '../../config/restaurante.defaults';
import type {
  CheckoutDraft,
  DeliveryTurnContext,
  ShippingQuote,
  ShippingQuoteProvider,
} from '../../contracts';
import type { AmountLimitGuard } from '../../handler/guards/amount-limit.guard';
import type { BusinessMessengerService } from '../../messaging/business-messenger.service';
import { CartPresenter } from '../../presenters/cart.presenter';
import { OrderSummaryPresenter } from '../../presenters/order-summary.presenter';
import type { OrderSinkRunner } from '../../sinks/whatsapp-kitchen.sink';
import { ConfirmTools, isAffirmative, SUMMARY_TTL_MS } from './confirm.tools';

/**
 * Unit spec dedicado de `resumen_pedido` / `confirmar_pedido` (deuda S3.3, RN-12, AC-14, AC-24).
 * El e2e `delivery-checkout` cubre el flujo integrado; aquí se fijan las ramas de error y las
 * dos salidas de la confirmación (COD → confirmed + comanda; transferencia → pending_payment).
 */

const T0 = new Date('2026-11-29T15:00:00.000Z');

const cart = (price = 16000, quantity = 2) => ({
  id: 'cart-1',
  items: [
    {
      id: 'i-1',
      cartId: 'cart-1',
      variantId: 'v-1',
      notes: '',
      quantity,
      priceSnapshot: new Decimal(price),
      variant: { id: 'v-1', name: 'Única', product: { id: 'p-1', name: 'Hamburguesa' } },
    },
  ],
});

const QUOTE: ShippingQuote = {
  ok: true,
  zoneId: 'cabecera',
  zoneName: 'Cabecera',
  fee: 4000,
  etaMinutes: 30,
  fulfillment: 'delivery',
};

describe('isAffirmative', () => {
  it.each(['sí', 'si, dale', 'listo', 'confírmalo', 'de una', 'ok'])('"%s" → true', (t) =>
    expect(isAffirmative(t)).toBe(true),
  );
  it.each(['no', 'sí pero espera', 'mejor no', 'cambia la dirección', 'hola'])(
    '"%s" → false',
    (t) => expect(isAffirmative(t)).toBe(false),
  );
});

describe('ConfirmTools (S3.3-T1)', () => {
  let draft: CheckoutDraft | null;
  let currentCart: ReturnType<typeof cart>;
  let prisma: {
    customer: { findUnique: jest.Mock };
    merchant: { findUnique: jest.Mock };
    order: { update: jest.Mock };
    conversation: { update: jest.Mock };
  };
  let checkoutService: { createOrder: jest.Mock };
  let quotes: { quote: jest.Mock };
  let messenger: { notify: jest.Mock };
  let sinks: { publish: jest.Mock };
  let amountLimit: { exceeds: jest.Mock; escalate: jest.Mock };
  let tools: ConfirmTools;

  const ctx = (text: string, now: Date): DeliveryTurnContext => ({
    merchantId: 'm1',
    customerId: 'c1',
    conversationId: 'conv1',
    customerPhone: '+573001234567',
    text,
    config: buildRestauranteDefaults(),
    now,
    seenVariantIds: new Set(),
  });

  const handlers = () => tools.handlers();
  const summarize = (now = T0) => handlers().resumen_pedido({}, ctx('ver resumen', now));
  const confirm = (
    token: unknown,
    text = 'sí, confírmalo',
    now = new Date(T0.getTime() + 60_000),
  ) => handlers().confirmar_pedido({ confirmationToken: token }, ctx(text, now));

  beforeEach(() => {
    draft = {
      cartId: 'cart-1',
      fulfillment: 'delivery',
      paymentMethod: 'cod',
      address: 'Cra 1 # 2-3',
    };
    currentCart = cart();
    prisma = {
      customer: { findUnique: jest.fn().mockResolvedValue({ name: 'Ana' }) },
      merchant: { findUnique: jest.fn().mockResolvedValue({ name: 'Burger Demo' }) },
      order: { update: jest.fn().mockResolvedValue({}) },
      conversation: { update: jest.fn().mockResolvedValue({}) },
    };
    const cartService = {
      createOrGetActiveCart: jest.fn().mockImplementation(async () => currentCart),
    };
    checkoutService = {
      createOrder: jest.fn().mockResolvedValue({ orderId: 'o-1', orderCode: 'ABC123' }),
    };
    const drafts = {
      get: jest.fn().mockImplementation(async () => (draft ? { ...draft } : null)),
      patch: jest.fn().mockImplementation(async (_id: string, partial: Partial<CheckoutDraft>) => {
        const merged: Record<string, unknown> = { ...(draft ?? {}), ...partial };
        for (const k of Object.keys(merged)) if (merged[k] === undefined) delete merged[k];
        draft = merged as unknown as CheckoutDraft;
        return draft;
      }),
    };
    quotes = { quote: jest.fn().mockResolvedValue(QUOTE) };
    messenger = { notify: jest.fn().mockResolvedValue(undefined) };
    sinks = { publish: jest.fn().mockResolvedValue(undefined) };
    amountLimit = {
      exceeds: jest.fn().mockReturnValue(false),
      escalate: jest.fn().mockResolvedValue({ response: 'Un asesor revisa tu pedido.' }),
    };
    tools = new ConfirmTools(
      prisma as unknown as PrismaService,
      cartService as unknown as CartService,
      checkoutService as unknown as CheckoutService,
      new CartPresenter(),
      new OrderSummaryPresenter(),
      drafts as unknown as CheckoutDraftStore,
      quotes as unknown as ShippingQuoteProvider,
      messenger as unknown as BusinessMessengerService,
      sinks as unknown as OrderSinkRunner,
      amountLimit as unknown as AmountLimitGuard,
    );
  });

  it('expone resumen_pedido y confirmar_pedido', () => {
    expect(tools.definitions.map((d) => d.name)).toEqual(['resumen_pedido', 'confirmar_pedido']);
    expect(Object.keys(handlers())).toEqual(['resumen_pedido', 'confirmar_pedido']);
  });

  describe('resumen_pedido', () => {
    it('re-cotiza con el subtotal vivo y devuelve el bloque exacto + token (RN-00, RN-12)', async () => {
      const res = await summarize();
      expect(res.ok).toBe(true);
      expect(quotes.quote).toHaveBeenCalledWith(
        expect.objectContaining({ merchantId: 'm1', subtotal: 32000, fulfillment: 'delivery' }),
      );
      const data = res.data as { text: string; total: number; confirmationToken: string };
      expect(data.total).toBe(36000);
      expect(data.text).toContain('$36.000');
      expect(data.confirmationToken).toEqual(expect.any(String));
      expect(draft?.summary).toMatchObject({
        token: data.confirmationToken,
        issuedAt: T0.toISOString(),
      });
    });

    it('carrito vacío → CART_EMPTY', async () => {
      currentCart = { id: 'cart-1', items: [] };
      expect(await summarize()).toEqual({ ok: false, error: 'CART_EMPTY' });
    });

    it('sin medio de pago → NEEDS_PAYMENT', async () => {
      draft = { cartId: 'cart-1', fulfillment: 'delivery' };
      expect(await summarize()).toEqual({ ok: false, error: 'NEEDS_PAYMENT' });
    });

    it('cotización fallida → devuelve el motivo y las cifras de la BD, sin resumen', async () => {
      quotes.quote.mockResolvedValue({
        ok: false,
        reason: 'BELOW_MIN_ORDER',
        minOrder: 40000,
        missing: 8000,
      });
      const res = await summarize();
      expect(res).toEqual({
        ok: true,
        data: { status: 'BELOW_MIN_ORDER', minimo: 40000, faltante: 8000 },
      });
      expect(draft?.summary).toBeUndefined();
    });

    it('efectivo con monto menor al total → CASH_BELOW_TOTAL', async () => {
      draft = { ...(draft as CheckoutDraft), cashChangeFor: 20000 };
      expect(await summarize()).toEqual({ ok: false, error: 'CASH_BELOW_TOTAL' });
    });
  });

  describe('confirmar_pedido', () => {
    const tokenFromSummary = async () =>
      ((await summarize()).data as { confirmationToken: string }).confirmationToken;

    it('sin resumen previo → NEEDS_SUMMARY', async () => {
      expect(await confirm('x')).toEqual({ ok: false, error: 'NEEDS_SUMMARY' });
    });

    it('token distinto → INVALID_TOKEN', async () => {
      await tokenFromSummary();
      expect(await confirm('otro')).toEqual({ ok: false, error: 'INVALID_TOKEN' });
    });

    it('mismo turno del resumen → SUMMARY_SAME_TURN', async () => {
      const token = await tokenFromSummary();
      expect(await confirm(token, 'sí', T0)).toEqual({ ok: false, error: 'SUMMARY_SAME_TURN' });
    });

    it('más de 15 min → SUMMARY_EXPIRED', async () => {
      const token = await tokenFromSummary();
      const late = new Date(T0.getTime() + SUMMARY_TTL_MS + 1);
      expect(await confirm(token, 'sí', late)).toEqual({ ok: false, error: 'SUMMARY_EXPIRED' });
    });

    it('respuesta no afirmativa → NOT_AFFIRMATIVE y no crea pedido', async () => {
      const token = await tokenFromSummary();
      expect(await confirm(token, 'mejor no')).toEqual({ ok: false, error: 'NOT_AFFIRMATIVE' });
      expect(checkoutService.createOrder).not.toHaveBeenCalled();
    });

    it('el carrito cambió tras el resumen → SUMMARY_CHANGED e invalida el resumen', async () => {
      const token = await tokenFromSummary();
      currentCart = cart(16000, 3);
      expect(await confirm(token)).toEqual({ ok: false, error: 'SUMMARY_CHANGED' });
      expect(draft?.summary).toBeUndefined();
      expect(checkoutService.createOrder).not.toHaveBeenCalled();
    });

    it('COD afirmativo → crea, confirma, notifica pedido_confirmado y publica la comanda', async () => {
      const token = await tokenFromSummary();
      const res = await confirm(token);
      expect(res).toEqual({
        ok: true,
        data: {
          orderCode: 'ABC123',
          estado: 'confirmed',
          total: 36000,
          revisionHumana: false,
          mensajeRevision: null,
        },
      });
      expect(checkoutService.createOrder).toHaveBeenCalledWith(
        expect.objectContaining({ cartId: 'cart-1', paymentMethod: 'cod', customerName: 'Ana' }),
        expect.objectContaining({ shippingCost: 4000, deliveryZone: 'Cabecera', etaMinutes: 30 }),
      );
      expect(prisma.order.update).toHaveBeenCalledWith({
        where: { id: 'o-1' },
        data: expect.objectContaining({ status: OrderStatus.confirmed }),
      });
      expect(messenger.notify).toHaveBeenCalledWith(
        expect.objectContaining({
          template: 'pedido_confirmado',
          params: expect.objectContaining({ order_code: 'ABC123', total: '$36.000' }),
          dedupeKey: 'order:o-1:status:confirmed',
        }),
      );
      const ticket = sinks.publish.mock.calls[0][1];
      expect(ticket).toMatchObject({ orderCode: 'ABC123', total: 36000, customerName: 'Ana' });
      expect(ticket.customerPhoneMasked).not.toContain('3001234567');
      expect(draft?.summary).toBeUndefined();
      expect(draft?.quote).toBeUndefined();
    });

    it('transferencia → pending_payment, plantilla pago_pendiente y sin comanda', async () => {
      draft = { ...(draft as CheckoutDraft), paymentMethod: 'transfer' };
      const token = await tokenFromSummary();
      const res = await confirm(token);
      expect(res.data).toMatchObject({ estado: 'pending_payment', revisionHumana: false });
      expect(prisma.order.update).not.toHaveBeenCalled();
      expect(messenger.notify).toHaveBeenCalledWith(
        expect.objectContaining({
          template: 'pago_pendiente',
          dedupeKey: 'order:o-1:status:pending_payment',
        }),
      );
      expect(sinks.publish).not.toHaveBeenCalled();
    });

    it('monto sobre el límite → escala a humano sin confirmar ni publicar (AC-24)', async () => {
      amountLimit.exceeds.mockReturnValue(true);
      const token = await tokenFromSummary();
      const res = await confirm(token);
      expect(res.data).toMatchObject({
        estado: 'pending_payment',
        revisionHumana: true,
        mensajeRevision: 'Un asesor revisa tu pedido.',
      });
      expect(amountLimit.escalate).toHaveBeenCalled();
      expect(prisma.order.update).not.toHaveBeenCalled();
      expect(messenger.notify).not.toHaveBeenCalled();
      expect(sinks.publish).not.toHaveBeenCalled();
    });

    it('error inesperado → CONFIRM_ERROR (nunca lanza)', async () => {
      const token = await tokenFromSummary();
      checkoutService.createOrder.mockRejectedValue(new Error('boom'));
      expect(await confirm(token)).toEqual({ ok: false, error: 'CONFIRM_ERROR' });
    });
  });
});
