import { BadRequestException, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { PaymentsService } from './payments.service';
import { LoyaltyService } from '../loyalty/loyalty.service';

describe('Pending cash payments', () => {
  const tx = {
    orders: { findFirst: jest.fn(), updateMany: jest.fn() },
    payment_methods: { findFirst: jest.fn() },
    payments: { findFirst: jest.fn(), create: jest.fn() },
  };
  const prisma = { $transaction: jest.fn() };
  const service = new PaymentsService(
    prisma as unknown as PrismaService,
    {} as LoyaltyService,
  );

  beforeEach(() => {
    jest.resetAllMocks();
    prisma.$transaction.mockImplementation(
      (fn: (client: typeof tx) => Promise<unknown>) => fn(tx),
    );
    tx.orders.findFirst.mockResolvedValue({
      id: 'order',
      status: 'accepted_by_store',
      payment_status: 'pending',
      total_amount: 21,
    });
    tx.orders.updateMany.mockResolvedValue({ count: 1 });
    tx.payment_methods.findFirst.mockResolvedValue({ id: 'cash' });
    tx.payments.findFirst.mockResolvedValue(null);
    tx.payments.create.mockResolvedValue({ id: 'payment', status: 'pending' });
  });

  it('creates a pending payment using the server total', async () => {
    await expect(
      service.selectCash('customer', 'order', 'cash'),
    ).resolves.toMatchObject({ status: 'pending' });
    expect(tx.payments.create).toHaveBeenCalledWith({
      data: {
        order_id: 'order',
        payment_method_id: 'cash',
        status: 'pending',
        amount: 21,
      },
    });
  });

  it('returns the existing pending record on retry', async () => {
    tx.payments.findFirst.mockResolvedValue({
      id: 'existing',
      payment_method_id: 'cash',
      status: 'pending',
    });
    await expect(
      service.selectCash('customer', 'order', 'cash'),
    ).resolves.toMatchObject({ id: 'existing' });
    expect(tx.payments.create).not.toHaveBeenCalled();
  });

  it('rejects unavailable payment methods', async () => {
    tx.payment_methods.findFirst.mockResolvedValue(null);
    await expect(
      service.selectCash('customer', 'order', 'card'),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(tx.payments.create).not.toHaveBeenCalled();
  });

  it('rejects orders the customer does not own', async () => {
    tx.orders.findFirst.mockResolvedValue(null);
    await expect(
      service.selectCash('customer', 'other-order', 'cash'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(tx.payments.create).not.toHaveBeenCalled();
  });
});
