import * as messagingModule from 'firebase-admin/messaging';
import type { OrderStatusChangedPayload } from '../events/order-status-changed.payload';
import { PrismaService } from '../prisma/prisma.service';
import { PushService } from './push.service';

jest.mock('firebase-admin/messaging', () => ({
  getMessaging: jest.fn(),
}));

describe('PushService', () => {
  const basePayload: OrderStatusChangedPayload = {
    order_id: '11111111-1111-1111-1111-111111111111',
    order_code: 'FG-2026-0001',
    status: 'accepted_by_store',
    previous_status: 'pending_store_acceptance',
    source: 'store',
    store_id: '22222222-2222-2222-2222-222222222222',
    merchant_id: '33333333-3333-3333-3333-333333333333',
    customer_user_id: '44444444-4444-4444-4444-444444444444',
    rider_user_id: null,
    changed_at: '2026-12-09T07:00:00.000Z',
    notes: null,
  };

  type RawSqlQuery = {
    strings: string[];
    values: unknown[];
  };

  let prisma: {
    $executeRaw: jest.Mock<Promise<number>, [RawSqlQuery]>;
    $queryRaw: jest.Mock<Promise<Array<{ token: string }>>, [RawSqlQuery]>;
  };
  let service: PushService;

  beforeEach(() => {
    jest.clearAllMocks();
    prisma = {
      $executeRaw: jest
        .fn<Promise<number>, [RawSqlQuery]>()
        .mockResolvedValue(1),
      $queryRaw: jest
        .fn<Promise<Array<{ token: string }>>, [RawSqlQuery]>()
        .mockResolvedValue([]),
    };
    service = new PushService(prisma as unknown as PrismaService);
  });

  describe('registerToken and unregisterToken', () => {
    it('upserts device token into user_device_tokens', async () => {
      const result = await service.registerToken(basePayload.customer_user_id, {
        token: 'fcm-token-123',
        platform: 'android',
        device_name: 'Pixel 8',
        app_version: '1.2.3',
      });

      expect(result).toEqual({ registered: true });
      expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
      const query = prisma.$executeRaw.mock.calls[0][0];
      const sql = query.strings.join(' ');
      expect(sql).toContain('INSERT INTO user_device_tokens');
      expect(sql).toContain('ON CONFLICT (token) DO UPDATE SET');
      expect(query.values).toEqual([
        basePayload.customer_user_id,
        'fcm-token-123',
        'android',
        'Pixel 8',
        '1.2.3',
      ]);
    });

    it('deactivates device token for the authenticated user', async () => {
      const result = await service.unregisterToken(
        basePayload.customer_user_id,
        'fcm-token-123',
      );

      expect(result).toEqual({ unregistered: true });
      expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
      const query = prisma.$executeRaw.mock.calls[0][0];
      const sql = query.strings.join(' ');
      expect(sql).toContain('UPDATE user_device_tokens');
      expect(sql).toContain('SET is_active = false');
      expect(query.values).toEqual([
        basePayload.customer_user_id,
        'fcm-token-123',
      ]);
    });
  });

  describe('buildCustomerOrderNotification', () => {
    const notifiableStatuses = [
      'accepted_by_store',
      'preparing',
      'ready_for_pickup',
      'rider_assigned',
      'picked_up',
      'on_the_way',
      'delivered',
      'cancelled',
      'rejected_by_store',
      'failed_delivery',
    ];

    it.each(notifiableStatuses)(
      'returns concise Spanish notification referencing order_code for %s',
      (status) => {
        const copy = service.buildCustomerOrderNotification({
          ...basePayload,
          status,
        });

        expect(copy).not.toBeNull();
        expect(copy?.title.length).toBeGreaterThan(0);
        expect(copy?.body).toContain(basePayload.order_code);
      },
    );

    it('returns null for non-notifiable statuses', () => {
      expect(
        service.buildCustomerOrderNotification({
          ...basePayload,
          status: 'created',
        }),
      ).toBeNull();
      expect(
        service.buildCustomerOrderNotification({
          ...basePayload,
          status: 'pending_store_acceptance',
        }),
      ).toBeNull();
    });
  });

  describe('dispatchOrderStatus', () => {
    const enableFirebase = (svc: PushService) => {
      (svc as unknown as { isInitialized: boolean }).isInitialized = true;
    };

    it('sends multicast and deactivates unregistered tokens in one batch', async () => {
      enableFirebase(service);
      const sendEachForMulticast = jest.fn().mockResolvedValue({
        successCount: 1,
        failureCount: 1,
        responses: [
          { success: true, messageId: 'msg-1' },
          {
            success: false,
            error: {
              code: 'messaging/registration-token-not-registered',
              message: 'Requested entity was not found.',
            },
          },
        ],
      });
      (messagingModule.getMessaging as jest.Mock).mockReturnValue({
        sendEachForMulticast,
      });

      prisma.$queryRaw.mockResolvedValueOnce([
        { token: 'valid-token' },
        { token: 'stale-token' },
      ]);

      await service.dispatchOrderStatus(basePayload);

      expect(sendEachForMulticast).toHaveBeenCalledTimes(1);
      expect(sendEachForMulticast).toHaveBeenCalledWith(
        expect.objectContaining({
          tokens: ['valid-token', 'stale-token'],
          notification: {
            title: 'Pedido aceptado',
            body: `Tu pedido ${basePayload.order_code} fue aceptado por la tienda.`,
          },
          data: {
            type: 'order_status_changed',
            order_id: basePayload.order_id,
            order_code: basePayload.order_code,
            status: basePayload.status,
          },
          android: {
            priority: 'high',
            notification: {
              channelId: 'fastgo_orders',
              sound: 'default',
            },
          },
          apns: {
            headers: { 'apns-priority': '10' },
            payload: {
              aps: {
                sound: 'default',
                badge: 1,
                'content-available': 1,
              },
            },
          },
        }),
      );

      expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
      const deactivateQuery = prisma.$executeRaw.mock.calls[0][0];
      expect(deactivateQuery.strings.join(' ')).toContain(
        'UPDATE user_device_tokens',
      );
      expect(deactivateQuery.strings.join(' ')).toContain('token = ANY(');
      expect(deactivateQuery.values).toEqual([['stale-token']]);
    });

    it('sends rider-pool notification when ready_for_pickup without assigned rider', async () => {
      enableFirebase(service);
      const sendEachForMulticast = jest.fn().mockResolvedValue({
        successCount: 1,
        failureCount: 0,
        responses: [{ success: true, messageId: 'msg-1' }],
      });
      (messagingModule.getMessaging as jest.Mock).mockReturnValue({
        sendEachForMulticast,
      });

      prisma.$queryRaw
        .mockResolvedValueOnce([{ token: 'customer-token' }])
        .mockResolvedValueOnce([{ token: 'rider-token-1' }]);

      await service.dispatchOrderStatus({
        ...basePayload,
        status: 'ready_for_pickup',
        rider_user_id: null,
      });

      expect(sendEachForMulticast).toHaveBeenCalledTimes(2);
      expect(sendEachForMulticast).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          tokens: ['rider-token-1'],
          notification: {
            title: 'Nuevo pedido listo para recoger',
            body: `Pedido ${basePayload.order_code} disponible para aceptar`,
          },
        }),
      );
    });

    it('no-ops cleanly without calling FCM when user has 0 active tokens', async () => {
      enableFirebase(service);
      const sendEachForMulticast = jest.fn();
      (messagingModule.getMessaging as jest.Mock).mockReturnValue({
        sendEachForMulticast,
      });
      prisma.$queryRaw.mockResolvedValueOnce([]);

      await expect(
        service.dispatchOrderStatus(basePayload),
      ).resolves.toBeUndefined();
      expect(sendEachForMulticast).not.toHaveBeenCalled();
      expect(prisma.$executeRaw).not.toHaveBeenCalled();
    });

    it('throws on transient FCM error so the outbox retries with backoff', async () => {
      enableFirebase(service);
      const sendEachForMulticast = jest.fn().mockResolvedValue({
        successCount: 0,
        failureCount: 1,
        responses: [
          {
            success: false,
            error: {
              code: 'messaging/server-unavailable',
              message: 'Service temporarily unavailable',
            },
          },
        ],
      });
      (messagingModule.getMessaging as jest.Mock).mockReturnValue({
        sendEachForMulticast,
      });
      prisma.$queryRaw.mockResolvedValueOnce([{ token: 'valid-token' }]);

      await expect(service.dispatchOrderStatus(basePayload)).rejects.toThrow(
        'messaging/server-unavailable',
      );
      expect(prisma.$executeRaw).not.toHaveBeenCalled();
    });
  });
});
