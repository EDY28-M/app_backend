import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { OrdersService } from './orders.service';
import { PrismaService } from '../prisma/prisma.service';
import { LoyaltyService } from '../loyalty/loyalty.service';
import { order_status_type } from '@prisma/client';
import { ORDER_STATUS_CHANGED } from '../events/order-status-changed.payload';

describe('OrdersService.cancel', () => {
  let service: OrdersService;
  let emit: jest.Mock;
  let prisma: {
    orders: { findFirst: jest.Mock; findMany: jest.Mock };
    $transaction: jest.Mock;
  };

  beforeEach(async () => {
    emit = jest.fn();
    prisma = {
      orders: { findFirst: jest.fn(), findMany: jest.fn() },
      $transaction: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        OrdersService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: EventEmitter2,
          useValue: { emit },
        },
        {
          provide: LoyaltyService,
          useValue: {
            standardDeliveryFee: 5,
            quoteDeliveryFee: jest.fn(),
          },
        },
      ],
    }).compile();

    service = module.get(OrdersService);
  });

  it('throws NotFoundException when the order does not exist', async () => {
    prisma.orders.findFirst.mockResolvedValue(null);

    await expect(
      service.cancel('order-1', 'customer-1', 'no longer needed'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it('throws NotFoundException when the order belongs to another customer', async () => {
    prisma.orders.findFirst.mockResolvedValue({
      id: 'order-1',
      customer_user_id: 'someone-else',
      status: order_status_type.pending_store_acceptance,
    });

    await expect(
      service.cancel('order-1', 'customer-1'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('throws BadRequestException when the order is already being prepared', async () => {
    prisma.orders.findFirst.mockResolvedValue({
      id: 'order-1',
      customer_user_id: 'customer-1',
      status: order_status_type.preparing,
    });

    await expect(
      service.cancel('order-1', 'customer-1'),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('allows cancelling an auto-accepted order before preparation starts', async () => {
    prisma.orders.findFirst.mockResolvedValue({
      id: 'order-1',
      order_code: 'FG-TEST',
      customer_user_id: 'customer-1',
      store_id: 'store-1',
      rider_user_id: null,
      status: order_status_type.accepted_by_store,
      stores: { merchant_id: 'merchant-1' },
    });
    prisma.$transaction.mockResolvedValue({
      id: 'order-1',
      order_code: 'FG-TEST',
      status: order_status_type.cancelled,
      store_id: 'store-1',
      customer_user_id: 'customer-1',
      rider_user_id: null,
      cancelled_at: new Date(),
    });

    await expect(
      service.cancel('order-1', 'customer-1', 'ya no lo necesito'),
    ).resolves.toMatchObject({ status: order_status_type.cancelled });
    expect(emit).toHaveBeenCalledTimes(1);
    const [[event, payload]] = emit.mock.calls as Array<
      [string, { status: string; order_id: string }]
    >;
    expect(event).toBe(ORDER_STATUS_CHANGED);
    expect(payload).toMatchObject({ status: 'cancelled', order_id: 'order-1' });
  });

  it('does not publish when the cancellation transaction fails', async () => {
    prisma.orders.findFirst.mockResolvedValue({
      id: 'order-1',
      customer_user_id: 'customer-1',
      status: 'accepted_by_store',
    });
    prisma.$transaction.mockRejectedValue(new Error('transaction failed'));
    await expect(service.cancel('order-1', 'customer-1')).rejects.toThrow(
      'transaction failed',
    );
    expect(emit).not.toHaveBeenCalled();
  });

  it('includes live store, delivery, and fresh rider coordinates on active orders only', async () => {
    const now = new Date();
    const assignedAt = new Date(now.getTime() - 60_000);
    const recordedAt = new Date(now.getTime() - 10_000);

    prisma.orders.findMany.mockResolvedValueOnce([
      {
        id: 'order-active',
        order_code: 'FG-ACTIVE',
        store_id: 'store-1',
        branch_id: 'branch-1',
        status: 'on_the_way',
        payment_status: 'pending',
        fulfillment_status: 'delivering',
        subtotal_amount: 40,
        total_amount: 45,
        created_at: assignedAt,
        rider_assigned_at: assignedAt,
        business_category_snapshot: 'restaurant',
        order_items: [],
        stores: {
          name: 'Pollería Sol',
          logo_url: null,
          cover_image_url: null,
          status: 'active',
        },
        store_branches: {
          name: 'Centro',
          status: 'active',
          accepts_orders: true,
          addresses: { latitude: -9.295, longitude: -75.998 },
        },
        addresses: {
          latitude: -9.299,
          longitude: -76.001,
          address_line1: 'Av. Alameda Perú 450',
          address_line2: null,
          label: 'Casa',
        },
        deliveries: {
          status: 'in_transit',
          estimated_minutes: 8,
          rider_profiles: {
            users: {
              first_name: 'Jose',
              last_name: 'Tello',
              photo_url: null,
            },
            rating_avg: 4.9,
            vehicle_plate: 'TM-4821',
            rider_locations: [
              {
                latitude: -9.297,
                longitude: -75.9995,
                heading: 180,
                speed_kph: 26,
                accuracy_meters: 6,
                recorded_at: recordedAt,
              },
            ],
          },
        },
      },
    ]);

    const active = await service.findMyOrders('customer-1', 'active');
    expect(active).toHaveLength(1);
    expect(active[0]).toMatchObject({
      store_location: { lat: -9.295, lng: -75.998 },
      delivery_location: { lat: -9.299, lng: -76.001 },
      rider_location: {
        lat: -9.297,
        lng: -75.9995,
        heading: 180,
        speed_kph: 26,
        accuracy_meters: 6,
        recorded_at: recordedAt.toISOString(),
      },
    });
    const activeCall = prisma.orders.findMany.mock.calls[0][0] as {
      include: Record<string, unknown>;
    };
    expect(activeCall.include.addresses).toBeDefined();

    prisma.orders.findMany.mockResolvedValueOnce([]);
    await service.findMyOrders('customer-1', 'history');
    const historyCall = prisma.orders.findMany.mock.calls[1][0] as {
      include: Record<string, unknown>;
    };
    expect(historyCall.include.addresses).toBeUndefined();
  });
});
