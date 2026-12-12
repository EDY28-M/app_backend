import { ConflictException } from '@nestjs/common';
import { LoyaltyService } from './loyalty.service';

describe('LoyaltyService.resolveDeliveryFee', () => {
  const service = new LoyaltyService({} as never);

  it('cobra S/ 5 cuando no hay exención', () => {
    expect(
      service.resolveDeliveryFee(20, {
        level: 'bronce',
        is_new_user_shipping_active: false,
      }),
    ).toBe(5);
  });

  it('es gratis para cliente nuevo, Platino y Oro desde S/ 35', () => {
    expect(
      service.resolveDeliveryFee(10, {
        level: 'bronce',
        is_new_user_shipping_active: true,
      }),
    ).toBe(0);
    expect(
      service.resolveDeliveryFee(10, {
        level: 'platino',
        is_new_user_shipping_active: false,
      }),
    ).toBe(0);
    expect(
      service.resolveDeliveryFee(35, {
        level: 'oro',
        is_new_user_shipping_active: false,
      }),
    ).toBe(0);
  });

  it('Oro por debajo de S/ 35 paga la tarifa estándar', () => {
    expect(
      service.resolveDeliveryFee(34.99, {
        level: 'oro',
        is_new_user_shipping_active: false,
      }),
    ).toBe(5);
  });
});

describe('LoyaltyService.planRedemption', () => {
  const service = new LoyaltyService({} as never);

  it('limita el canje al saldo disponible', () => {
    expect(service.planRedemption(250, 40, 1000)).toEqual({
      max_redeem_points: 250,
      redeem_points: 250,
      discount_amount: 2.5,
    });
  });

  it('limita el canje al subtotal (el envío no se paga con puntos)', () => {
    expect(service.planRedemption(5000, 12.29, 5000)).toEqual({
      max_redeem_points: 1229,
      redeem_points: 1229,
      discount_amount: 12.29,
    });
  });

  it('ignora solicitudes negativas o fraccionarias', () => {
    expect(service.planRedemption(500, 20, -10).redeem_points).toBe(0);
    expect(service.planRedemption(500, 20, 99.9).redeem_points).toBe(99);
  });
});

describe('LoyaltyService.quoteCheckout', () => {
  it('descuenta los puntos del subtotal y calcula lo que ganará el pedido', async () => {
    const account = {
      user_id: 'u1',
      points_balance: 600,
      lifetime_points: 600,
      level: 'bronce',
      new_user_shipping_free_until: null,
      created_at: new Date('2026-01-01'),
    };
    const prisma = {
      customer_loyalty_accounts: {
        findUnique: jest.fn().mockResolvedValue(account),
      },
      users: { findUnique: jest.fn().mockResolvedValue(null) },
    };
    const service = new LoyaltyService(prisma as never);

    const quote = await service.quoteCheckout('u1', 32, 500);

    expect(quote).toMatchObject({
      subtotal: 32,
      delivery_fee_amount: 5,
      discount_amount: 5,
      total_amount: 32,
      loyalty: {
        points_balance: 600,
        max_redeem_points: 600,
        redeem_points: 500,
        earn_points: 20,
      },
    });
  });
});

describe('LoyaltyService.redeemForOrder', () => {
  const tx = {
    customer_loyalty_accounts: { updateMany: jest.fn() },
    loyalty_point_transactions: { create: jest.fn() },
  };
  const service = new LoyaltyService({} as never);

  beforeEach(() => jest.resetAllMocks());

  it('descuenta el saldo y registra el canje negativo ligado al pedido', async () => {
    tx.customer_loyalty_accounts.updateMany.mockResolvedValue({ count: 1 });

    await service.redeemForOrder(tx as never, 'u1', 'o1', 250);

    expect(tx.customer_loyalty_accounts.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { user_id: 'u1', points_balance: { gte: 250 } },
      }),
    );
    const [[created]] = tx.loyalty_point_transactions.create.mock.calls as [
      [{ data: Record<string, unknown> }],
    ];
    expect(created.data).toMatchObject({
      user_id: 'u1',
      order_id: 'o1',
      type: 'redeem',
      points: -250,
    });
  });

  it('rechaza el canje si el saldo ya no alcanza', async () => {
    tx.customer_loyalty_accounts.updateMany.mockResolvedValue({ count: 0 });

    await expect(
      service.redeemForOrder(tx as never, 'u1', 'o1', 250),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(tx.loyalty_point_transactions.create).not.toHaveBeenCalled();
  });

  it('no hace nada si no se canjean puntos', async () => {
    await service.redeemForOrder(tx as never, 'u1', 'o1', 0);
    expect(tx.customer_loyalty_accounts.updateMany).not.toHaveBeenCalled();
  });
});
