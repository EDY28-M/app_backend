import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { OrdersService } from './orders.service';
import { PrismaService } from '../prisma/prisma.service';
import { LoyaltyService } from '../loyalty/loyalty.service';

describe('Checkout quote and order history', () => {
  const prisma = {
    carts: { findFirst: jest.fn(), updateMany: jest.fn() },
    cart_items: { update: jest.fn() },
    users: { findUnique: jest.fn() },
    stores: { update: jest.fn() },
    $transaction: jest.fn(),
    $queryRaw: jest.fn(),
    addresses: { findFirst: jest.fn() },
    orders: { findFirst: jest.fn() },
    order_status_history: { findMany: jest.fn() },
    delivery_zones: { findMany: jest.fn() },
  };
  const quoteCheckout = jest.fn();
  const redeemForOrder = jest.fn();
  const service = new OrdersService(
    prisma as unknown as PrismaService,
    new EventEmitter2(),
    { quoteCheckout, redeemForOrder } as unknown as LoyaltyService,
  );
  const dto = { cart_id: 'cart', delivery_address_id: 'address' };
  const item = {
    qty: 2,
    catalog_item_id: 'product',
    variant_id: null,
    catalog_items: {
      is_active: true,
      name: 'Product',
      is_on_offer: true,
      offer_price_amount: 8,
    },
    branch_catalog_items: {
      id: 'branch-item',
      branch_id: 'branch',
      catalog_item_id: 'product',
      variant_id: null,
      is_available: true,
      availability_mode: 'stock',
      stock_qty: 3,
      price_amount: 10,
    },
  };
  const cart = {
    id: 'cart',
    branch_id: 'branch',
    stores: { status: 'active', min_order_amount: 10 },
    store_branches: { status: 'active', accepts_orders: true },
    cart_items: [item],
  };

  beforeEach(() => {
    jest.resetAllMocks();
    prisma.$transaction.mockImplementation(
      (fn: (tx: typeof prisma) => Promise<unknown>) => fn(prisma),
    );
    prisma.users.findUnique.mockResolvedValue({
      first_name: 'Test',
      last_name: 'Customer',
    });
    prisma.carts.findFirst.mockResolvedValue(cart);
    prisma.addresses.findFirst.mockResolvedValue({ id: 'address' });
    prisma.delivery_zones.findMany.mockResolvedValue([]);
    quoteCheckout.mockResolvedValue({
      subtotal: 16,
      delivery_fee_amount: 5,
      discount_amount: 0,
      total_amount: 21,
      loyalty: { redeem_points: 0 },
    });
  });

  it('calculates offer price and delivery on the server', async () => {
    await expect(service.quote('customer', dto)).resolves.toMatchObject({
      subtotal: 16,
      total_amount: 21,
      coverage_verified: false,
      stock_reserved: false,
    });
    expect(quoteCheckout).toHaveBeenCalledWith('customer', 16, 0);
  });

  it('checks total quantity for repeated stock rows', async () => {
    prisma.carts.findFirst.mockResolvedValue({
      ...cart,
      cart_items: [item, item],
    });
    await expect(service.quote('customer', dto)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(quoteCheckout).not.toHaveBeenCalled();
  });

  it('rejects a changed checkout total before converting the cart and passes tx to loyalty quoting', async () => {
    await expect(
      service.create('customer', { ...dto, expected_total_amount: 20 }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(quoteCheckout).toHaveBeenCalledWith('customer', 16, 0, prisma);
    expect(prisma.carts.updateMany).not.toHaveBeenCalled();
  });

  it('rejects redeeming more points than the server allows before converting the cart', async () => {
    quoteCheckout.mockResolvedValue({
      subtotal: 16,
      delivery_fee_amount: 5,
      discount_amount: 3,
      total_amount: 18,
      loyalty: { redeem_points: 300 },
    });
    await expect(
      service.create('customer', { ...dto, redeem_points: 500 }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(quoteCheckout).toHaveBeenCalledWith('customer', 16, 500, prisma);
    expect(prisma.carts.updateMany).not.toHaveBeenCalled();
    expect(redeemForOrder).not.toHaveBeenCalled();
  });

  it('inserts a review and recalculates store rating inside a single transaction', async () => {
    const createdAt = new Date();
    prisma.orders.findFirst.mockResolvedValue({
      id: 'order-1',
      status: 'delivered',
      store_id: 'store-1',
    });
    prisma.$queryRaw
      .mockResolvedValueOnce([
        { rating: 5, comment: 'Great!', created_at: createdAt },
      ])
      .mockResolvedValueOnce([{ avg_rating: 4.75, total_reviews: 4 }]);
    prisma.stores.update.mockResolvedValue({ id: 'store-1' });

    const review = await service.review('customer', 'order-1', 5, 'Great!');

    expect(review).toEqual({
      rating: 5,
      comment: 'Great!',
      created_at: createdAt,
    });
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.stores.update).toHaveBeenCalledWith({
      where: { id: 'store-1' },
      data: { avg_rating: 4.75, total_reviews: 4 },
    });
  });

  it('rejects an address not owned by the customer', async () => {
    prisma.addresses.findFirst.mockResolvedValue(null);
    await expect(service.quote('customer', dto)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('does not expose another customer history', async () => {
    prisma.orders.findFirst.mockResolvedValue(null);
    await expect(service.history('customer', 'order')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(prisma.order_status_history.findMany).not.toHaveBeenCalled();
  });
});
