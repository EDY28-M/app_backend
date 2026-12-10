import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  cert,
  getApps,
  initializeApp,
  type ServiceAccount,
} from 'firebase-admin/app';
import { getMessaging, type MulticastMessage } from 'firebase-admin/messaging';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { OrderStatusChangedPayload } from '../events/order-status-changed.payload';
import { PrismaService } from '../prisma/prisma.service';
import type { RegisterDeviceTokenDto } from './dto/device-token.dto';

export interface NotificationCopy {
  title: string;
  body: string;
}

type ServiceAccountFile = ServiceAccount & {
  project_id?: string;
};

type DeviceTokenRow = {
  token: string;
};

const FCM_MULTICAST_CHUNK_SIZE = 500;
const ANDROID_ORDER_CHANNEL_ID = 'fastgo_orders';
const FALLBACK_FIREBASE_KEY_FILENAME =
  '../fastgo-f6f1a-firebase-adminsdk-fbsvc-c0b43fac1e.json';

const PERMANENT_TOKEN_ERROR_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
  'messaging/mismatched-credential',
]);

const RETRYABLE_ERROR_CODES = new Set([
  'messaging/internal-error',
  'messaging/server-unavailable',
  'messaging/quota-exceeded',
  'messaging/message-rate-exceeded',
  'messaging/device-message-rate-exceeded',
  'messaging/topics-message-rate-exceeded',
  'app/network-error',
  'app/network-timeout',
]);

@Injectable()
export class PushService {
  private readonly logger = new Logger(PushService.name);
  private isInitialized = false;

  constructor(private readonly prisma: PrismaService) {
    this.initializeFirebase();
  }

  private resolveCredentialPath(): string | null {
    const candidates = [
      process.env.FIREBASE_SERVICE_ACCOUNT_PATH,
      process.env.GOOGLE_APPLICATION_CREDENTIALS,
      resolve(process.cwd(), 'serviceAccountKey.json'),
      resolve(process.cwd(), FALLBACK_FIREBASE_KEY_FILENAME),
    ];

    for (const candidate of candidates) {
      const trimmed = candidate?.trim();
      if (trimmed && existsSync(trimmed)) {
        return trimmed;
      }
    }

    return null;
  }

  private initializeFirebase(): void {
    if (process.env.NODE_ENV === 'test') {
      return;
    }

    try {
      if (getApps().length > 0) {
        this.isInitialized = true;
        return;
      }

      const credentialPath = this.resolveCredentialPath();
      if (!credentialPath) {
        this.logger.warn(
          'Firebase service account credentials not found; push notifications disabled.',
        );
        return;
      }

      const raw = readFileSync(credentialPath, 'utf8');
      const serviceAccount = JSON.parse(raw) as ServiceAccountFile;
      initializeApp({
        credential: cert(serviceAccount),
      });
      this.isInitialized = true;

      const projectId =
        serviceAccount.project_id ?? serviceAccount.projectId ?? 'unknown';
      this.logger.log(`Firebase Admin initialized for project ${projectId}`);
    } catch (error: unknown) {
      this.isInitialized = false;
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `Failed to initialize Firebase Admin SDK; push notifications disabled: ${message}`,
      );
    }
  }

  async registerToken(
    userId: string,
    dto: RegisterDeviceTokenDto,
  ): Promise<{ registered: true }> {
    await this.prisma.$executeRaw(Prisma.sql`
      INSERT INTO user_device_tokens (
        user_id,
        token,
        platform,
        device_name,
        app_version,
        is_active,
        last_seen_at,
        updated_at
      )
      VALUES (
        ${userId}::uuid,
        ${dto.token},
        ${dto.platform},
        ${dto.device_name ?? null},
        ${dto.app_version ?? null},
        true,
        now(),
        now()
      )
      ON CONFLICT (token) DO UPDATE SET
        user_id = EXCLUDED.user_id,
        platform = EXCLUDED.platform,
        device_name = EXCLUDED.device_name,
        app_version = EXCLUDED.app_version,
        is_active = true,
        last_seen_at = now(),
        updated_at = now()
    `);

    return { registered: true };
  }

  async unregisterToken(
    userId: string,
    token: string,
  ): Promise<{ unregistered: true }> {
    await this.prisma.$executeRaw(Prisma.sql`
      UPDATE user_device_tokens
      SET is_active = false,
          updated_at = now()
      WHERE user_id = ${userId}::uuid
        AND token = ${token}
    `);

    return { unregistered: true };
  }

  buildCustomerOrderNotification(
    payload: OrderStatusChangedPayload,
  ): NotificationCopy | null {
    const code = payload.order_code;

    switch (payload.status) {
      case 'accepted_by_store':
        return {
          title: 'Pedido aceptado',
          body: `Tu pedido ${code} fue aceptado por la tienda.`,
        };
      case 'preparing':
        return {
          title: 'Preparando tu pedido',
          body: `Tu pedido ${code} ya se está preparando.`,
        };
      case 'ready_for_pickup':
        return {
          title: 'Pedido listo para recoger',
          body: `Tu pedido ${code} está listo y espera al repartidor.`,
        };
      case 'rider_assigned':
        return {
          title: 'Repartidor asignado',
          body: `Un repartidor fue asignado a tu pedido ${code}.`,
        };
      case 'picked_up':
        return {
          title: 'Pedido recogido',
          body: `El repartidor ya recogió tu pedido ${code}.`,
        };
      case 'on_the_way':
        return {
          title: 'Tu pedido está en camino',
          body: `Tu pedido ${code} va en camino a tu dirección.`,
        };
      case 'delivered':
        return {
          title: 'Pedido entregado',
          body: `Tu pedido ${code} fue entregado. ¡Buen provecho!`,
        };
      case 'cancelled':
        return {
          title: 'Pedido cancelado',
          body: `Tu pedido ${code} fue cancelado.`,
        };
      case 'rejected_by_store':
        return {
          title: 'Pedido rechazado',
          body: `La tienda no pudo aceptar tu pedido ${code}.`,
        };
      case 'failed_delivery':
        return {
          title: 'No se pudo entregar tu pedido',
          body: `Hubo un problema al entregar tu pedido ${code}.`,
        };
      default:
        return null;
    }
  }

  async dispatchOrderStatus(payload: OrderStatusChangedPayload): Promise<void> {
    if (!this.isInitialized) {
      return;
    }

    const customerNotification = this.buildCustomerOrderNotification(payload);
    if (customerNotification && payload.customer_user_id) {
      const customerTokens = await this.findActiveTokensForUser(
        payload.customer_user_id,
      );
      if (customerTokens.length > 0) {
        await this.sendMulticast(customerTokens, customerNotification, {
          type: 'order_status_changed',
          order_id: payload.order_id,
          order_code: payload.order_code,
          status: payload.status,
        });
      }
    }

    if (payload.status === 'ready_for_pickup' && !payload.rider_user_id) {
      const riderTokens = await this.findActiveTokensForAvailableRiders();
      if (riderTokens.length > 0) {
        await this.sendMulticast(
          riderTokens,
          {
            title: 'Nuevo pedido listo para recoger',
            body: `Pedido ${payload.order_code} disponible para aceptar`,
          },
          {
            type: 'order_status_changed',
            order_id: payload.order_id,
            order_code: payload.order_code,
            status: payload.status,
          },
        );
      }
    }
  }

  private async findActiveTokensForUser(userId: string): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<DeviceTokenRow[]>(Prisma.sql`
      SELECT token
      FROM user_device_tokens
      WHERE user_id = ${userId}::uuid
        AND is_active = true
    `);
    return rows.map((row) => row.token);
  }

  private async findActiveTokensForAvailableRiders(): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<DeviceTokenRow[]>(Prisma.sql`
      SELECT DISTINCT t.token
      FROM user_device_tokens t
      INNER JOIN rider_profiles r ON r.user_id = t.user_id
      WHERE r.status = 'active'
        AND r.is_available = true
        AND t.is_active = true
    `);
    return rows.map((row) => row.token);
  }

  private async sendMulticast(
    tokens: string[],
    notification: NotificationCopy,
    data: Record<string, string>,
  ): Promise<void> {
    if (tokens.length === 0) {
      return;
    }

    const messaging = getMessaging();
    const invalidTokens: string[] = [];
    let transientError: Error | null = null;

    try {
      for (let i = 0; i < tokens.length; i += FCM_MULTICAST_CHUNK_SIZE) {
        const chunk = tokens.slice(i, i + FCM_MULTICAST_CHUNK_SIZE);
        const message: MulticastMessage = {
          tokens: chunk,
          notification: {
            title: notification.title,
            body: notification.body,
          },
          data,
          android: {
            priority: 'high',
            notification: {
              channelId: ANDROID_ORDER_CHANNEL_ID,
              sound: 'default',
            },
          },
          apns: {
            headers: {
              'apns-priority': '10',
            },
            payload: {
              aps: {
                sound: 'default',
                badge: 1,
                'content-available': 1,
              },
            },
          },
        };

        const batch = await messaging.sendEachForMulticast(message);
        for (let index = 0; index < batch.responses.length; index++) {
          const response = batch.responses[index];
          if (response.success) {
            continue;
          }

          const code = response.error?.code;
          if (code && PERMANENT_TOKEN_ERROR_CODES.has(code)) {
            invalidTokens.push(chunk[index]);
            continue;
          }

          if (code && RETRYABLE_ERROR_CODES.has(code)) {
            transientError =
              transientError ??
              new Error(
                `Transient FCM error (${code}): ${response.error?.message ?? 'unknown'}`,
              );
            continue;
          }

          this.logger.warn(
            `Non-retryable FCM send failure (${code ?? 'unknown'}): ${response.error?.message ?? 'unknown error'}`,
          );
        }
      }
    } finally {
      if (invalidTokens.length > 0) {
        await this.deactivateTokens(invalidTokens);
      }
    }

    if (transientError) {
      throw transientError;
    }
  }

  private async deactivateTokens(tokens: string[]): Promise<void> {
    await this.prisma.$executeRaw(Prisma.sql`
      UPDATE user_device_tokens
      SET is_active = false,
          updated_at = now()
      WHERE token = ANY(${tokens}::varchar[])
    `);
  }
}
