import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OrdersService } from './orders.service';
import { PrismaService } from '../prisma/prisma.service';
import { EventsGateway } from '../events/events.gateway';
import { order_status_type } from '@prisma/client';

describe('OrdersService.cancel', () => {
  let service: OrdersService;
  let prisma: {
    orders: { findFirst: jest.Mock };
    $transaction: jest.Mock;
  };

  beforeEach(async () => {
    prisma = {
      orders: { findFirst: jest.fn() },
      $transaction: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        OrdersService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: EventsGateway,
          useValue: { emitOrderStatusChanged: jest.fn() },
        },
        { provide: ConfigService, useValue: { get: jest.fn() } },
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
  });
});
