import { Prisma } from '@prisma/client';
import { effectivePrice } from './effective-price';

describe('effectivePrice', () => {
  it.each([
    [true, 7.25, 7.25],
    [true, 11, 10],
    [true, 0, 10],
    [true, null, 10],
    [false, 7.25, 10],
  ])(
    'calculates the same price for cart and checkout (%s, %s)',
    (isOnOffer, offerPrice, expected) => {
      expect(
        effectivePrice({
          basePrice: new Prisma.Decimal(10),
          isOnOffer,
          offerPrice,
        }),
      ).toBe(expected);
    },
  );
});
