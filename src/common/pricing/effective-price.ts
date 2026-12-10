import type { Prisma } from '@prisma/client';

export function effectivePrice(input: {
  basePrice: number | Prisma.Decimal;
  isOnOffer: boolean;
  offerPrice: number | Prisma.Decimal | null;
}): number {
  const base = Number(input.basePrice);
  const offer = input.offerPrice === null ? null : Number(input.offerPrice);
  const price =
    input.isOnOffer && offer !== null && offer > 0 && offer < base
      ? offer
      : base;
  return Number(price.toFixed(2));
}
