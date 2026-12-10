import { ConfigService } from '@nestjs/config';
import { PushService } from '../notifications/push.service';
import { PrismaService } from '../prisma/prisma.service';
import { EventsGateway } from './events.gateway';
import type { OrderStatusChangedPayload } from './order-status-changed.payload';
import { OrderStatusListener } from './order-status.listener';

describe('OrderStatusListener decoupled locks and 3-phase admin/push relays', () => {
  const payload: OrderStatusChangedPayload = {
    order_id: 'order-1',
    order_code: 'FG-1',
    status: 'accepted_by_store',
    previous_status: null,
    source: 'system',
    store_id: 'store-1',
    merchant_id: 'merchant-1',
    customer_user_id: 'customer-1',
    rider_user_id: null,
    changed_at: new Date().toISOString(),
    notes: null,
  };

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('runs socket drain independently while admin relay is blocked', async () => {
    const previousEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development';

    let releaseAdminRelay!: () => void;
    const adminRelayBlocked = new Promise<void>((resolve) => {
      releaseAdminRelay = resolve;
    });

    const emitOrderStatusChanged = jest.fn();
    const dispatchOrderStatus = jest.fn().mockResolvedValue(undefined);
    let socketDrainedCount = 0;
    let adminClaimed = false;

    const prisma = {
      $transaction: jest.fn((fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          $queryRaw: jest.fn((query: { strings?: string[] }) => {
            const sql = (query.strings ?? []).join(' ');
            if (sql.includes('socket_next_attempt_at')) {
              if (socketDrainedCount < 2) {
                socketDrainedCount += 1;
                return Promise.resolve([
                  { id: BigInt(socketDrainedCount), payload, attempts: 0 },
                ]);
              }
              return Promise.resolve([]);
            }
            if (sql.includes('push_next_attempt_at')) {
              return Promise.resolve([]);
            }
            if (!adminClaimed) {
              adminClaimed = true;
              return Promise.resolve([
                { id: BigInt(10), payload, attempts: 0 },
              ]);
            }
            return Promise.resolve([]);
          }),
          $executeRaw: jest.fn().mockResolvedValue(1),
        }),
      ),
    };

    jest.spyOn(global, 'fetch').mockImplementation(async () => {
      await adminRelayBlocked;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const listener = new OrderStatusListener(
      { emitOrderStatusChanged } as unknown as EventsGateway,
      new ConfigService({
        ADMIN_BACKEND_INTERNAL_URL: 'http://localhost:3001',
        INTERNAL_EVENTS_SECRET: 'test-secret',
      }),
      prisma as unknown as PrismaService,
      { dispatchOrderStatus } as unknown as PushService,
    );

    try {
      listener.wake();
      // Wait for the first socket event to be emitted while admin fetch is still blocked.
      await new Promise((r) => setTimeout(r, 20));
      expect(emitOrderStatusChanged).toHaveBeenCalledTimes(2);
      expect(global.fetch).toHaveBeenCalledTimes(1);

      // A second wake() while admin is still blocked must not start a duplicate admin relay.
      listener.wake();
      await new Promise((r) => setTimeout(r, 20));
      expect(global.fetch).toHaveBeenCalledTimes(1);

      releaseAdminRelay();
      await listener.onModuleDestroy();
    } finally {
      if (previousEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousEnv;
    }
  });

  it('performs admin HTTP relay outside any database transaction', async () => {
    let activeTransactions = 0;
    let txActiveDuringFetch: boolean | null = null;
    let claimed = false;

    const executedSql: string[] = [];
    const prisma = {
      $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
        activeTransactions += 1;
        try {
          return await fn({
            $queryRaw: jest.fn(() => {
              if (!claimed) {
                claimed = true;
                return Promise.resolve([
                  { id: BigInt(1), payload, attempts: 0 },
                ]);
              }
              return Promise.resolve([]);
            }),
            $executeRaw: jest.fn((query: { strings?: string[] }) => {
              executedSql.push((query.strings ?? []).join(' '));
              return Promise.resolve(1);
            }),
          });
        } finally {
          activeTransactions -= 1;
        }
      }),
    };

    jest.spyOn(global, 'fetch').mockImplementation(() => {
      txActiveDuringFetch = activeTransactions > 0;
      return Promise.resolve(
        new Response(JSON.stringify({ ok: true }), { status: 200 }),
      );
    });

    const listener = new OrderStatusListener(
      { emitOrderStatusChanged: jest.fn() } as unknown as EventsGateway,
      new ConfigService({
        ADMIN_BACKEND_INTERNAL_URL: 'http://localhost:3001',
        INTERNAL_EVENTS_SECRET: 'test-secret',
      }),
      prisma as unknown as PrismaService,
      { dispatchOrderStatus: jest.fn() } as unknown as PushService,
    );

    await listener.drain('admin');
    expect(txActiveDuringFetch).toBe(false);
    // Phase 1 (claim/lease) + Phase 3 (record delivery) + loop exit check = 3 short txs.
    expect(prisma.$transaction).toHaveBeenCalledTimes(3);
    // Phase 3 update must guard with AND admin_sent_at IS NULL.
    const phase3Sql = executedSql.find((sql) =>
      sql.includes('SET admin_sent_at'),
    );
    expect(phase3Sql).toContain('AND admin_sent_at IS NULL');
  });

  it('performs push dispatch outside any database transaction and guards with push_sent_at IS NULL', async () => {
    let activeTransactions = 0;
    let txActiveDuringPush: boolean | null = null;
    let claimed = false;

    const executedSql: string[] = [];
    const prisma = {
      $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
        activeTransactions += 1;
        try {
          return await fn({
            $queryRaw: jest.fn(() => {
              if (!claimed) {
                claimed = true;
                return Promise.resolve([
                  { id: BigInt(42), payload, attempts: 0 },
                ]);
              }
              return Promise.resolve([]);
            }),
            $executeRaw: jest.fn((query: { strings?: string[] }) => {
              executedSql.push((query.strings ?? []).join(' '));
              return Promise.resolve(1);
            }),
          });
        } finally {
          activeTransactions -= 1;
        }
      }),
    };

    const dispatchOrderStatus = jest.fn(() => {
      txActiveDuringPush = activeTransactions > 0;
      return Promise.resolve();
    });

    const listener = new OrderStatusListener(
      { emitOrderStatusChanged: jest.fn() } as unknown as EventsGateway,
      new ConfigService({}),
      prisma as unknown as PrismaService,
      { dispatchOrderStatus } as unknown as PushService,
    );

    await listener.drain('push');
    expect(dispatchOrderStatus).toHaveBeenCalledTimes(1);
    expect(dispatchOrderStatus).toHaveBeenCalledWith(payload);
    expect(txActiveDuringPush).toBe(false);
    // Phase 1 (claim/lease) + Phase 3 (record delivery) + loop exit check = 3 short txs.
    expect(prisma.$transaction).toHaveBeenCalledTimes(3);
    const phase3Sql = executedSql.find((sql) =>
      sql.includes('SET push_sent_at'),
    );
    expect(phase3Sql).toContain('AND push_sent_at IS NULL');
  });

  it('prunes strictly on hourly cadence rather than every 100 polls', async () => {
    const previousEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development';

    let now = 1_700_000_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);

    const prisma = {
      $transaction: jest.fn((fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          $queryRaw: jest.fn().mockResolvedValue([]),
          $executeRaw: jest.fn().mockResolvedValue(0),
        }),
      ),
    };

    const listener = new OrderStatusListener(
      { emitOrderStatusChanged: jest.fn() } as unknown as EventsGateway,
      new ConfigService({}),
      prisma as unknown as PrismaService,
      { dispatchOrderStatus: jest.fn() } as unknown as PushService,
    );
    const pruneSpy = jest.spyOn(listener, 'pruneDelivered').mockResolvedValue();

    try {
      for (let i = 0; i < 250; i++) {
        now += 1000;
        listener.wake();
      }
      await new Promise((r) => setTimeout(r, 10));
      expect(pruneSpy).toHaveBeenCalledTimes(1);

      // Advancing past 1 hour triggers the next prune.
      now += 60 * 60 * 1000;
      listener.wake();
      await new Promise((r) => setTimeout(r, 10));
      expect(pruneSpy).toHaveBeenCalledTimes(2);

      await listener.onModuleDestroy();
    } finally {
      if (previousEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousEnv;
    }
  });

  it('re-drains immediately when a notification arrives mid-drain', async () => {
    const previousEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development';

    let releaseFirstTx!: () => void;
    const firstTxGate = new Promise<void>((resolve) => {
      releaseFirstTx = resolve;
    });
    const emitOrderStatusChanged = jest.fn();
    let socketQueries = 0;

    const prisma = {
      $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          $queryRaw: jest.fn(async (query: { strings?: string[] }) => {
            const sql = (query.strings ?? []).join(' ');
            if (!sql.includes('socket_next_attempt_at')) return [];
            socketQueries += 1;
            if (socketQueries === 1) {
              await firstTxGate;
              return [];
            }
            if (socketQueries === 2) {
              return [{ id: BigInt(99), payload, attempts: 0 }];
            }
            return [];
          }),
          $executeRaw: jest.fn().mockResolvedValue(1),
        }),
      ),
    };

    const listener = new OrderStatusListener(
      { emitOrderStatusChanged } as unknown as EventsGateway,
      new ConfigService({}),
      prisma as unknown as PrismaService,
      { dispatchOrderStatus: jest.fn() } as unknown as PushService,
    );

    try {
      listener.wake();
      await new Promise((r) => setTimeout(r, 10));
      // Second wake arrives while first drain is still in flight -> sets pendingSocket.
      listener.wake();
      releaseFirstTx();
      await new Promise((r) => setTimeout(r, 25));
      expect(emitOrderStatusChanged).toHaveBeenCalledTimes(1);
      await listener.onModuleDestroy();
    } finally {
      if (previousEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousEnv;
    }
  });
});
