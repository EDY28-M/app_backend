import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { CartsService } from './carts.service';
import { PrismaService } from '../prisma/prisma.service';

describe('CartsService.addItem variants', () => {
  const prisma = {
    store_branches: { findFirst: jest.fn() },
    branch_catalog_items: { findFirst: jest.fn() },
    catalog_item_variants: { findFirst: jest.fn() },
    carts: { findFirst: jest.fn(), create: jest.fn(), update: jest.fn() },
    $transaction: jest.fn(),
    cart_items: {
      findFirst: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
  };
  const service = new CartsService(prisma as unknown as PrismaService);
  const dto = {
    store_id: 'store',
    branch_id: 'branch',
    catalog_item_id: 'product',
    branch_catalog_item_id: 'branch-product',
    qty: 1,
  };

  beforeEach(() => {
    jest.resetAllMocks();
    prisma.$transaction.mockImplementation((arg: unknown) =>
      typeof arg === 'function'
        ? (arg as (tx: typeof prisma) => Promise<unknown>)(prisma)
        : Promise.all(arg as Promise<unknown>[]),
    );
    prisma.branch_catalog_items.findFirst.mockResolvedValue({
      variant_id: 'variant',
      price_amount: 10,
      catalog_items: { is_on_offer: false, offer_price_amount: null },
    });
  });

  it('rejects a variant from another catalog row before modifying the cart', async () => {
    await expect(
      service.addItem('user', { ...dto, variant_id: 'other' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.carts.findFirst).not.toHaveBeenCalled();
  });

  it('rejects an inactive or missing branch variant', async () => {
    prisma.catalog_item_variants.findFirst.mockResolvedValue(null);
    await expect(service.addItem('user', dto)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(prisma.carts.findFirst).not.toHaveBeenCalled();
  });

  it('uses the branch variant when the client omits its ID', async () => {
    prisma.catalog_item_variants.findFirst.mockResolvedValue({ id: 'variant' });
    prisma.carts.findFirst
      .mockResolvedValueOnce({ id: 'cart' })
      .mockResolvedValueOnce({
        id: 'cart',
        store_id: 'store',
        branch_id: 'branch',
        stores: { name: 'Store' },
        cart_items: [],
      });
    prisma.cart_items.findFirst.mockResolvedValue(null);

    const result = await service.addItem('user', dto);
    const [[call]] = prisma.cart_items.create.mock.calls as Array<
      [{ data: { variant_id: string } }]
    >;
    expect(call.data.variant_id).toBe('variant');
    expect(result.id).toBe('cart');
    expect(prisma.store_branches.findFirst).not.toHaveBeenCalled();
  });

  it('recovers from P2002 race in getOrCreateCart without duplicate cart fetches', async () => {
    const existingCart = {
      id: 'cart-winner',
      store_id: 'store',
      branch_id: 'branch',
      stores: { name: 'Store' },
      cart_items: [
        {
          id: 'item-1',
          catalog_item_id: 'product',
          variant_id: null,
          branch_catalog_item_id: 'branch-product',
          qty: 2,
          unit_price_amount: 10,
          notes: null,
          catalog_items: {
            id: 'product',
            name: 'Burger',
            image_url: null,
            is_on_offer: true,
            offer_price_amount: 8,
          },
          catalog_item_variants: null,
          branch_catalog_items: {
            id: 'branch-product',
            price_amount: 10,
            stock_qty: 5,
            availability_mode: 'stock',
          },
        },
      ],
    };

    prisma.store_branches.findFirst.mockResolvedValue({ id: 'branch' });
    prisma.carts.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(existingCart);
    prisma.carts.create.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: '5.0.0',
      }),
    );
    prisma.cart_items.update.mockResolvedValueOnce({ id: 'item-1' });

    const cart = await service.getOrCreateCart('user', 'store', 'branch');

    expect(cart.id).toBe('cart-winner');
    expect(cart.subtotal).toBe(16);
    expect(cart.items[0].unit_price).toBe(8);
    expect(prisma.carts.findFirst).toHaveBeenCalledTimes(2);
    expect(prisma.cart_items.update).toHaveBeenCalledWith({
      where: { id: 'item-1' },
      data: { unit_price_amount: 8 },
    });
  });
});
