import {
  WebSocketGateway,
  WebSocketServer,
  OnGatewayConnection,
  OnGatewayDisconnect,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { OrderStatusChangedPayload } from './order-status-changed.payload';
import { PrismaService } from '../prisma/prisma.service';

interface JwtHandshakePayload {
  sub: string;
  email?: string;
  phone?: string;
  roles?: string[];
}

export interface RiderLocationUpdatedPayload {
  order_id: string;
  customer_user_id: string;
  lat: number;
  lng: number;
  heading: number | null;
  speed_kph: number | null;
  accuracy_meters: number | null;
  recorded_at: string;
}

// shortcut: add @socket.io/redis-adapter before running multiple backend replicas
// so room emissions fan out across instances.
@WebSocketGateway({
  cors: {
    origin:
      process.env.NODE_ENV === 'production'
        ? (process.env.CORS_ORIGINS ?? '')
            .split(',')
            .map((value) => value.trim())
            .filter(Boolean)
        : '*',
  },
})
export class EventsGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server: Server;

  private readonly logger = new Logger(EventsGateway.name);

  constructor(
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly prisma: PrismaService,
  ) {}

  async handleConnection(client: Socket) {
    const token = client.handshake.auth?.token as string | undefined;

    if (!token) {
      this.logger.warn(`Cliente ${client.id} rechazado: sin token`);
      client.disconnect(true);
      return;
    }

    let payload: JwtHandshakePayload;
    try {
      payload = await this.jwtService.verifyAsync<JwtHandshakePayload>(token, {
        secret: this.configService.getOrThrow<string>('JWT_SECRET'),
      });
    } catch {
      this.logger.warn(`Cliente ${client.id} rechazado: token inválido`);
      client.disconnect(true);
      return;
    }

    const userId = payload.sub;
    if (!userId) {
      this.logger.warn(`Cliente ${client.id} rechazado: token sin sub`);
      client.disconnect(true);
      return;
    }

    // Same rule as JwtStrategy.validate(): a still-valid token for a deleted or
    // deactivated account must not keep a live connection.
    try {
      const user = await this.prisma.users.findUnique({
        where: { id: userId },
        select: { status: true },
      });
      if (!user || user.status !== 'active') {
        this.logger.warn(`Cliente ${client.id} rechazado: usuario inactivo`);
        client.disconnect(true);
        return;
      }

      await client.join(`user_${userId}`);
      this.logger.log(
        `Cliente ${client.id} autenticado y unido a user_${userId}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to initialize WebSocket connection for client ${client.id}`,
        error instanceof Error ? error.stack : String(error),
      );
      client.disconnect(true);
    }
  }

  handleDisconnect(client: Socket) {
    this.logger.log(`Cliente desconectado: ${client.id}`);
  }

  // Emite el cambio de estado de un pedido al cliente dueño del pedido
  emitOrderStatusChanged(payload: OrderStatusChangedPayload) {
    this.server
      .to(`user_${payload.customer_user_id}`)
      .emit('order_status_changed', payload);
  }

  emitRiderLocationUpdated(payload: RiderLocationUpdatedPayload) {
    const { customer_user_id, ...eventPayload } = payload;
    this.server
      ?.to(`user_${customer_user_id}`)
      .emit('rider_location_updated', eventPayload);
  }
}
