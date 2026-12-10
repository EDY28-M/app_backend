import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OnEvent } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';
import { Client as PgClient } from 'pg';
import { PushService } from '../notifications/push.service';
import { PrismaService } from '../prisma/prisma.service';
import { EventsGateway } from './events.gateway';
import {
  ORDER_STATUS_CHANGED,
  type OrderStatusChangedPayload,
} from './order-status-changed.payload';

type OutboxRow = {
  id: bigint;
  payload: OrderStatusChangedPayload;
  attempts: number;
};
type Destination = 'socket' | 'admin' | 'push';

const MAX_OUTBOX_ATTEMPTS = 20;
const ADMIN_LEASE_SECONDS = 15;
const PUSH_LEASE_SECONDS = 15;
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const OUTBOX_NOTIFY_CHANNEL = 'order_outbox_events';
const FALLBACK_POLL_MS = 5000;
const LISTEN_RECONNECT_BASE_MS = 1000;
const LISTEN_RECONNECT_MAX_MS = 30000;

@Injectable()
export class OrderStatusListener
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(OrderStatusListener.name);
  private timer?: ReturnType<typeof setInterval>;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private listenClient?: PgClient;
  private reconnectAttempt = 0;
  private runningSocket?: Promise<void>;
  private runningAdmin?: Promise<void>;
  private runningPush?: Promise<void>;
  private pendingSocket = false;
  private pendingAdmin = false;
  private pendingPush = false;
  private pruning?: Promise<void>;
  private lastPrunedAt = 0;
  private stopped = false;

  constructor(
    private readonly eventsGateway: EventsGateway,
    private readonly configService: ConfigService,
    private readonly prisma: PrismaService,
    private readonly pushService: PushService,
  ) {}

  async onApplicationBootstrap() {
    // Fail fast if the required additive migrations were not applied.
    await this.prisma
      .$queryRaw`SELECT id, socket_next_attempt_at, push_next_attempt_at FROM order_outbox_events LIMIT 0`;
    if (process.env.NODE_ENV === 'test') return;
    void this.startPgListener();
    // Safety-net sweep for scheduled retry backoffs and LISTEN reconnect gaps.
    this.timer = setInterval(() => this.wake(), FALLBACK_POLL_MS);
    this.timer.unref();
    this.wake();
  }

  async onModuleDestroy() {
    this.stopped = true;
    clearInterval(this.timer);
    clearTimeout(this.reconnectTimer);
    const client = this.listenClient;
    this.listenClient = undefined;
    if (client) {
      await client.end().catch(() => undefined);
    }
    await Promise.allSettled([
      this.runningSocket,
      this.runningAdmin,
      this.runningPush,
      this.pruning,
    ]);
  }

  private async startPgListener(): Promise<void> {
    if (this.stopped || process.env.NODE_ENV === 'test') return;
    const connectionString =
      this.configService.get<string>('DATABASE_URL') ??
      process.env.DATABASE_URL;
    if (!connectionString) return;

    const client = new PgClient({ connectionString });
    this.listenClient = client;

    client.on('notification', (msg) => {
      if (msg.channel === OUTBOX_NOTIFY_CHANNEL) {
        this.wake();
      }
    });

    const handleDisconnect = (err?: Error) => {
      if (this.listenClient !== client) return;
      this.listenClient = undefined;
      if (err) {
        this.logger.warn(
          `PostgreSQL LISTEN connection error; falling back to poll and reconnecting: ${err.message}`,
        );
      }
      client.end().catch(() => undefined);
      this.scheduleListenerReconnect();
    };

    client.on('error', (err) => handleDisconnect(err));
    client.on('end', () => handleDisconnect());

    try {
      await client.connect();
      if (this.stopped || this.listenClient !== client) {
        await client.end().catch(() => undefined);
        return;
      }
      await client.query(`LISTEN ${OUTBOX_NOTIFY_CHANNEL}`);
      this.reconnectAttempt = 0;
      this.logger.log(
        `Listening on PostgreSQL channel ${OUTBOX_NOTIFY_CHANNEL}`,
      );
      // Drain anything committed while the listener was connecting/reconnecting.
      this.wake();
    } catch (error) {
      handleDisconnect(
        error instanceof Error ? error : new Error(String(error)),
      );
    }
  }

  private scheduleListenerReconnect(): void {
    if (this.stopped || process.env.NODE_ENV === 'test') return;
    clearTimeout(this.reconnectTimer);
    const delay = Math.min(
      LISTEN_RECONNECT_MAX_MS,
      LISTEN_RECONNECT_BASE_MS * 2 ** Math.min(this.reconnectAttempt, 5),
    );
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      void this.startPgListener();
    }, delay);
    this.reconnectTimer.unref();
  }

  @OnEvent(ORDER_STATUS_CHANGED)
  wake() {
    if (this.stopped || process.env.NODE_ENV === 'test') return;

    // Independent per-destination locks ensure slow or unreachable downstream
    // services (admin relay, FCM) never delay customer WebSocket updates.
    this.wakeDestination('socket');
    this.wakeDestination('admin');
    this.wakeDestination('push');
    this.maybePrune();
  }

  private wakeDestination(destination: Destination): void {
    if (this.stopped || process.env.NODE_ENV === 'test') return;

    if (destination === 'socket') {
      if (this.runningSocket) {
        this.pendingSocket = true;
        return;
      }
      this.pendingSocket = false;
      this.runningSocket = this.drain('socket')
        .catch((error: unknown) => {
          this.logger.error('Outbox socket processing failed', error);
        })
        .finally(() => {
          this.runningSocket = undefined;
          if (this.pendingSocket && !this.stopped) {
            this.pendingSocket = false;
            this.wakeDestination('socket');
          }
        });
      return;
    }

    if (destination === 'admin') {
      if (this.runningAdmin) {
        this.pendingAdmin = true;
        return;
      }
      this.pendingAdmin = false;
      this.runningAdmin = this.drain('admin')
        .catch((error: unknown) => {
          this.logger.error('Outbox admin processing failed', error);
        })
        .finally(() => {
          this.runningAdmin = undefined;
          if (this.pendingAdmin && !this.stopped) {
            this.pendingAdmin = false;
            this.wakeDestination('admin');
          }
        });
      return;
    }

    if (this.runningPush) {
      this.pendingPush = true;
      return;
    }
    this.pendingPush = false;
    this.runningPush = this.drain('push')
      .catch((error: unknown) => {
        this.logger.error('Outbox push processing failed', error);
      })
      .finally(() => {
        this.runningPush = undefined;
        if (this.pendingPush && !this.stopped) {
          this.pendingPush = false;
          this.wakeDestination('push');
        }
      });
  }

  private maybePrune() {
    const now = Date.now();
    if (!this.pruning && now - this.lastPrunedAt >= PRUNE_INTERVAL_MS) {
      this.lastPrunedAt = now;
      this.pruning = this.pruneDelivered()
        .catch((error: unknown) => {
          this.logger.warn('Outbox pruning failed', error);
        })
        .finally(() => {
          this.pruning = undefined;
        });
    }
  }

  async pruneDelivered(): Promise<void> {
    await this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`
          DELETE FROM order_outbox_events
          WHERE socket_sent_at IS NOT NULL
            AND admin_sent_at IS NOT NULL
            AND push_sent_at IS NOT NULL
            AND created_at < now() - interval '7 days'`;
      },
      { timeout: 5000 },
    );
  }

  // Separate delivery cursors: an unavailable admin server or slow FCM never blocks customer updates.
  async drain(destination: Destination) {
    if (destination === 'socket') {
      await this.drainSocket();
      return;
    }
    if (destination === 'admin') {
      await this.drainAdmin();
      return;
    }
    await this.drainPush();
  }

  private async drainSocket() {
    for (let i = 0; i < 10 && !this.stopped; i++) {
      const found = await this.prisma.$transaction(
        async (tx) => {
          const [row] = await tx.$queryRaw<OutboxRow[]>(Prisma.sql`
          SELECT e.id, e.payload, e.socket_attempts AS attempts FROM order_outbox_events e
          WHERE e.socket_next_attempt_at <= now()
            AND e.socket_sent_at IS NULL
            AND e.socket_attempts < ${MAX_OUTBOX_ATTEMPTS}
            AND NOT EXISTS (
              SELECT 1 FROM order_outbox_events earlier
              WHERE earlier.order_id = e.order_id
                AND earlier.id < e.id
                AND earlier.socket_sent_at IS NULL
                AND earlier.socket_attempts < ${MAX_OUTBOX_ATTEMPTS}
            )
          ORDER BY e.id LIMIT 1 FOR UPDATE OF e SKIP LOCKED`);
          if (!row) return false;
          let delivered = false;
          try {
            this.eventsGateway.emitOrderStatusChanged(row.payload);
            delivered = true;
          } catch (error) {
            this.logger.warn(
              'Outbox socket delivery failed; will retry',
              error,
            );
          }
          const nextAttempts = row.attempts + 1;
          if (!delivered && nextAttempts >= MAX_OUTBOX_ATTEMPTS) {
            this.logger.error(
              `Outbox socket event ${row.id.toString()} reached dead-letter limit (${MAX_OUTBOX_ATTEMPTS} attempts)`,
            );
          }
          const delay = Math.min(300, 2 ** Math.min(nextAttempts, 9));
          await tx.$executeRaw(Prisma.sql`
            UPDATE order_outbox_events
            SET socket_sent_at = CASE WHEN ${delivered} THEN now() ELSE NULL END,
                socket_attempts = socket_attempts + 1,
                socket_next_attempt_at = now() + (${delay}::int * interval '1 second')
            WHERE id = ${row.id}`);
          return true;
        },
        { timeout: 5000 },
      );
      if (!found) return;
      // If sibling destinations skipped this row via SKIP LOCKED while socket held the lock,
      // nudge them immediately now that the row lock is released.
      this.wakeDestination('admin');
      this.wakeDestination('push');
    }
  }

  private async drainAdmin() {
    for (let i = 0; i < 10 && !this.stopped; i++) {
      // Phase 1: short transaction to claim and lease one eligible row.
      const row = await this.prisma.$transaction(
        async (tx) => {
          const [claimed] = await tx.$queryRaw<OutboxRow[]>(Prisma.sql`
          SELECT e.id, e.payload, e.attempts AS attempts FROM order_outbox_events e
          WHERE e.next_attempt_at <= now()
            AND e.admin_sent_at IS NULL
            AND e.attempts < ${MAX_OUTBOX_ATTEMPTS}
            AND NOT EXISTS (
              SELECT 1 FROM order_outbox_events earlier
              WHERE earlier.order_id = e.order_id
                AND earlier.id < e.id
                AND earlier.admin_sent_at IS NULL
                AND earlier.attempts < ${MAX_OUTBOX_ATTEMPTS}
            )
          ORDER BY e.id LIMIT 1 FOR UPDATE OF e SKIP LOCKED`);
          if (!claimed) return null;
          await tx.$executeRaw(Prisma.sql`
            UPDATE order_outbox_events
            SET next_attempt_at = now() + (${ADMIN_LEASE_SECONDS}::int * interval '1 second')
            WHERE id = ${claimed.id}`);
          return claimed;
        },
        { timeout: 5000 },
      );
      if (!row) return;
      // Nudge sibling destinations immediately after Phase 1 releases the row lock so a
      // simultaneous SKIP LOCKED never defers delivery to the fallback poll.
      this.wakeDestination('socket');
      this.wakeDestination('push');

      // Phase 2: perform network I/O outside any DB transaction so pool slots
      // are never held while waiting on the admin backend.
      let delivered = false;
      try {
        await this.relay(row.payload);
        delivered = true;
      } catch (error) {
        this.logger.warn('Outbox admin delivery failed; will retry', error);
      }

      const nextAttempts = row.attempts + 1;
      if (!delivered && nextAttempts >= MAX_OUTBOX_ATTEMPTS) {
        this.logger.error(
          `Outbox admin event ${row.id.toString()} reached dead-letter limit (${MAX_OUTBOX_ATTEMPTS} attempts)`,
        );
      }
      const delay = Math.min(300, 2 ** Math.min(nextAttempts, 9));

      // Phase 3: short transaction to record delivery or schedule retry backoff.
      await this.prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw(Prisma.sql`
            UPDATE order_outbox_events
            SET admin_sent_at = CASE WHEN ${delivered} THEN now() ELSE NULL END,
                attempts = attempts + 1,
                next_attempt_at = now() + (${delay}::int * interval '1 second')
            WHERE id = ${row.id}
              AND admin_sent_at IS NULL`);
        },
        { timeout: 5000 },
      );
    }
  }

  private async drainPush() {
    for (let i = 0; i < 10 && !this.stopped; i++) {
      // Phase 1: short transaction to claim and lease one eligible row.
      const row = await this.prisma.$transaction(
        async (tx) => {
          const [claimed] = await tx.$queryRaw<OutboxRow[]>(Prisma.sql`
          SELECT e.id, e.payload, e.push_attempts AS attempts FROM order_outbox_events e
          WHERE e.push_next_attempt_at <= now()
            AND e.push_sent_at IS NULL
            AND e.push_attempts < ${MAX_OUTBOX_ATTEMPTS}
            AND NOT EXISTS (
              SELECT 1 FROM order_outbox_events earlier
              WHERE earlier.order_id = e.order_id
                AND earlier.id < e.id
                AND earlier.push_sent_at IS NULL
                AND earlier.push_attempts < ${MAX_OUTBOX_ATTEMPTS}
            )
          ORDER BY e.id LIMIT 1 FOR UPDATE OF e SKIP LOCKED`);
          if (!claimed) return null;
          await tx.$executeRaw(Prisma.sql`
            UPDATE order_outbox_events
            SET push_next_attempt_at = now() + (${PUSH_LEASE_SECONDS}::int * interval '1 second')
            WHERE id = ${claimed.id}`);
          return claimed;
        },
        { timeout: 5000 },
      );
      if (!row) return;
      // Nudge sibling destinations immediately after Phase 1 releases the row lock so a
      // simultaneous SKIP LOCKED never defers delivery to the fallback poll.
      this.wakeDestination('socket');
      this.wakeDestination('admin');

      // Phase 2: dispatch FCM push notifications outside any DB transaction so
      // pool slots are never held while waiting on Firebase.
      let delivered = false;
      try {
        await this.pushService.dispatchOrderStatus(row.payload);
        delivered = true;
      } catch (error) {
        this.logger.warn('Outbox push delivery failed; will retry', error);
      }

      const nextAttempts = row.attempts + 1;
      if (!delivered && nextAttempts >= MAX_OUTBOX_ATTEMPTS) {
        this.logger.error(
          `Outbox push event ${row.id.toString()} reached dead-letter limit (${MAX_OUTBOX_ATTEMPTS} attempts)`,
        );
      }
      const delay = Math.min(300, 2 ** Math.min(nextAttempts, 9));

      // Phase 3: short transaction to record delivery or schedule retry backoff.
      await this.prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw(Prisma.sql`
            UPDATE order_outbox_events
            SET push_sent_at = CASE WHEN ${delivered} THEN now() ELSE NULL END,
                push_attempts = push_attempts + 1,
                push_next_attempt_at = now() + (${delay}::int * interval '1 second')
            WHERE id = ${row.id}
              AND push_sent_at IS NULL`);
        },
        { timeout: 5000 },
      );
    }
  }

  private async relay(payload: OrderStatusChangedPayload) {
    const url = this.configService.get<string>('ADMIN_BACKEND_INTERNAL_URL');
    const secret = this.configService.get<string>('INTERNAL_EVENTS_SECRET');
    if (!url || !secret) throw new Error('Admin relay configuration missing');
    const response = await fetch(
      `${url}/internal/events/order-status-changed`,
      {
        method: 'POST',
        headers: {
          'x-internal-secret': secret,
          'content-type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(2000),
      },
    );
    if (!response.ok) throw new Error(`Admin relay HTTP ${response.status}`);
  }
}
