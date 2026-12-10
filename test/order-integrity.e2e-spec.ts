import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../src/prisma/prisma.service';
import { Prisma } from '@prisma/client';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { PaymentsService } from '../src/payments/payments.service';
import { LoyaltyService } from '../src/loyalty/loyalty.service';
import { OrdersService } from '../src/orders/orders.service';
import { OrderStatusListener } from '../src/events/order-status.listener';
import { EventsGateway } from '../src/events/events.gateway';
import { PushService } from '../src/notifications/push.service';

describe('Shared order integrity (PostgreSQL, rolled back)', () => {
  let prisma: PrismaService;
  const rollback = new Error('rollback integration fixture');

  beforeAll(async () => {
    prisma = new PrismaService();
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it('persists history events and restores only recorded stock once, atomically', async () => {
    const code = `TEST-${randomUUID().slice(0, 20)}`;
    let orderId = '';
    await expect(
      prisma.$transaction(
        async (tx) => {
          const template = await tx.orders.findFirstOrThrow({
            select: {
              customer_user_id: true,
              store_id: true,
              branch_id: true,
              delivery_address_id: true,
              business_category_snapshot: true,
            },
          });
          const item = await tx.branch_catalog_items.findFirstOrThrow({
            where: { branch_id: template.branch_id },
          });
          const method = await tx.payment_methods.findFirstOrThrow({
            where: { code: 'cash' },
          });
          const order = await tx.orders.create({
            data: {
              ...template,
              order_code: code,
              source_channel: 'app',
              order_type: 'delivery',
              status: 'accepted_by_store',
              payment_status: 'pending',
              fulfillment_status: 'preparing',
              subtotal_amount: 20,
              total_amount: 20,
              customer_name_snapshot: 'Test',
              customer_phone_snapshot: '',
            },
          });
          orderId = order.id;
          await tx.branch_catalog_items.update({
            where: { id: item.id },
            data: { availability_mode: 'stock', stock_qty: 8 },
          });
          await tx.$executeRaw`INSERT INTO order_stock_debits(order_id, branch_catalog_item_id, qty) VALUES (${order.id}::uuid, ${item.id}::uuid, 2)`;
          const payment = await tx.payments.create({
            data: {
              order_id: order.id,
              payment_method_id: method.id,
              status: 'pending',
              amount: 20,
            },
          });
          const history = await tx.order_status_history.create({
            data: {
              order_id: order.id,
              new_status: 'accepted_by_store',
              source: 'system',
            },
          });
          const [event] = await tx.$queryRaw<
            Array<{ payload: { event_id: string; status: string } }>
          >`SELECT payload FROM order_outbox_events WHERE history_id = ${history.id}::uuid`;
          expect(event.payload).toMatchObject({
            event_id: history.id,
            status: 'accepted_by_store',
          });
          const cancelled = await tx.orders.update({
            where: { id: order.id },
            data: { status: 'cancelled', fulfillment_status: 'cancelled' },
          });
          expect(cancelled.payment_status).toBe('failed');
          expect(
            (await tx.payments.findUniqueOrThrow({ where: { id: payment.id } }))
              .status,
          ).toBe('failed');
          expect(
            (
              await tx.branch_catalog_items.findUniqueOrThrow({
                where: { id: item.id },
              })
            ).stock_qty,
          ).toBe(10);
          await tx.orders.update({
            where: { id: order.id },
            data: { status: 'cancelled' },
          });
          expect(
            (
              await tx.branch_catalog_items.findUniqueOrThrow({
                where: { id: item.id },
              })
            ).stock_qty,
          ).toBe(10);
          await tx.order_status_history.create({
            data: {
              order_id: order.id,
              old_status: 'accepted_by_store',
              new_status: 'cancelled',
              source: 'admin',
            },
          });
          const events = await tx.$queryRaw<
            Array<{ status: string }>
          >`SELECT payload->>'status' AS status FROM order_outbox_events WHERE order_id = ${order.id}::uuid ORDER BY id`;
          expect(events.map((event) => event.status)).toEqual([
            'accepted_by_store',
            'cancelled',
          ]);
          // Exercise the real worker SQL using only fixture rows and fake transports.
          await tx.$executeRaw`UPDATE order_outbox_events SET socket_sent_at = now(), admin_sent_at = now() WHERE order_id <> ${order.id}::uuid`;
          const wrapper = {
            $transaction: (
              fn: (client: Prisma.TransactionClient) => Promise<unknown>,
            ) => fn(tx),
          } as unknown as PrismaService;
          const emit = jest.fn();
          const fetchMock = jest
            .spyOn(global, 'fetch')
            .mockResolvedValueOnce(new Response(null, { status: 503 }))
            .mockResolvedValue(new Response(null, { status: 200 }));
          try {
            const worker = new OrderStatusListener(
              { emitOrderStatusChanged: emit } as unknown as EventsGateway,
              new ConfigService({
                ADMIN_BACKEND_INTERNAL_URL: 'https://example.invalid',
                INTERNAL_EVENTS_SECRET: 'test',
              }),
              wrapper,
              {
                dispatchOrderStatus: jest.fn().mockResolvedValue(undefined),
              } as unknown as PushService,
            );
            await worker.drain('admin');
            await worker.drain('socket');
            expect(emit).toHaveBeenCalledTimes(2);
            const retry = await tx.$queryRaw<
              Array<{ attempts: number; admin_sent_at: Date | null }>
            >`SELECT attempts, admin_sent_at FROM order_outbox_events WHERE order_id = ${order.id}::uuid ORDER BY id`;
            expect(retry[0]).toMatchObject({
              attempts: 1,
              admin_sent_at: null,
            });
            expect(retry[1]).toMatchObject({
              attempts: 0,
              admin_sent_at: null,
            });
            await tx.$executeRaw`UPDATE order_outbox_events SET next_attempt_at = now() WHERE order_id = ${order.id}::uuid`;
            await worker.drain('admin');
            const [pending] = await tx.$queryRaw<
              Array<{ count: bigint }>
            >`SELECT count(*) AS count FROM order_outbox_events WHERE order_id = ${order.id}::uuid AND (admin_sent_at IS NULL OR socket_sent_at IS NULL)`;
            expect(pending.count).toBe(0n);
          } finally {
            fetchMock.mockRestore();
          }
          throw rollback;
        },
        { timeout: 15000 },
      ),
    ).rejects.toBe(rollback);
    expect(
      await prisma.orders.findUnique({ where: { id: orderId } }),
    ).toBeNull();
    expect(
      await prisma.$queryRaw`SELECT id FROM order_outbox_events WHERE order_id = ${orderId}::uuid`,
    ).toEqual([]);
  });

  it('confirms delivered cash only once, awards points, and accepts one review', async () => {
    await expect(
      prisma.$transaction(
        async (tx) => {
          const template = await tx.orders.findFirstOrThrow({
            select: {
              customer_user_id: true,
              store_id: true,
              branch_id: true,
              delivery_address_id: true,
              business_category_snapshot: true,
            },
          });
          const admin = await tx.user_roles.findFirstOrThrow({
            where: {
              scope_type: 'platform',
              roles: { code: 'admin' },
              users: { status: 'active' },
            },
            select: { user_id: true },
          });
          const cash = await tx.payment_methods.findFirstOrThrow({
            where: { code: 'cash' },
          });
          const order = await tx.orders.create({
            data: {
              ...template,
              order_code: `TEST-${randomUUID().slice(0, 20)}`,
              source_channel: 'app',
              order_type: 'delivery',
              status: 'delivered',
              fulfillment_status: 'delivered',
              payment_status: 'pending',
              subtotal_amount: 20,
              total_amount: 20,
              customer_name_snapshot: 'Test',
              customer_phone_snapshot: '',
            },
          });
          const payment = await tx.payments.create({
            data: {
              order_id: order.id,
              payment_method_id: cash.id,
              status: 'pending',
              amount: 20,
            },
          });
          const wrapper = {
            ...tx,
            $transaction: (
              fn: (client: Prisma.TransactionClient) => Promise<unknown>,
            ) => fn(tx),
            orders: tx.orders,
            $queryRaw: tx.$queryRaw.bind(
              tx,
            ) as Prisma.TransactionClient['$queryRaw'],
          } as unknown as PrismaService;
          const loyalty = new LoyaltyService(wrapper);
          const payments = new PaymentsService(wrapper, loyalty);
          const before = await tx.customer_loyalty_accounts.findUnique({
            where: { user_id: order.customer_user_id },
          });
          await expect(
            payments.confirmCash(admin.user_id, order.id, payment.id, 19),
          ).rejects.toThrow('monto');
          await expect(
            payments.confirmCash(admin.user_id, order.id, payment.id, 20),
          ).resolves.toMatchObject({ status: 'paid' });
          await expect(
            payments.confirmCash(admin.user_id, order.id, payment.id, 20),
          ).resolves.toMatchObject({ status: 'paid' });
          expect(
            await tx.loyalty_point_transactions.count({
              where: { order_id: order.id, type: 'earn' },
            }),
          ).toBe(1);
          const account = await tx.customer_loyalty_accounts.findUniqueOrThrow({
            where: { user_id: order.customer_user_id },
          });
          expect(account.points_balance).toBe(
            (before?.points_balance ?? 0) + 20,
          );
          const orders = new OrdersService(
            wrapper,
            new EventEmitter2(),
            loyalty,
          );
          await expect(
            orders.review(order.customer_user_id, order.id, 5, 'Test'),
          ).resolves.toMatchObject({ rating: 5 });
          await expect(
            orders.review(order.customer_user_id, order.id, 4),
          ).rejects.toThrow('valoración');
          await expect(
            orders.getReview(order.customer_user_id, order.id),
          ).resolves.toMatchObject({ rating: 5 });
          throw rollback;
        },
        { timeout: 15000 },
      ),
    ).rejects.toBe(rollback);
  });
});
