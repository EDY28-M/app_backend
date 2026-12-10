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
