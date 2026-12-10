import {
  ForbiddenException,
  Injectable,
  HttpException,
  HttpStatus,
  Logger,
  Optional,
} from '@nestjs/common';
import { EventsGateway } from '../events/events.gateway';
import { PrismaService } from '../prisma/prisma.service';
import type { DiscoveryPageDto } from '../stores/dto/discovery.dto';
import type {
  RiderLocationDto,
  RiderAvailabilityDto,
} from './operations.controller';

const EARTH_RADIUS_METERS = 6_371_000;

function haversineMeters(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_METERS * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

@Injectable()
export class OperationsService {
  private readonly logger = new Logger(OperationsService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly eventsGateway?: EventsGateway,
  ) {}

  private async activeRider(userId: string) {
    const profile = await this.prisma.rider_profiles.findFirst({
      where: {
        user_id: userId,
        status: 'active',
        users: {
          status: 'active',
          user_roles: { some: { roles: { code: 'rider' } } },
        },
      },
      select: { id: true },
    });
    if (!profile)
      throw new ForbiddenException(
        'Se requiere un perfil de repartidor activo',
      );
    return profile;
  }

  async recordLocation(userId: string, dto: RiderLocationDto) {
    const rider = await this.activeRider(userId);
    const activeOrders = await this.prisma.orders.findMany({
      where: {
        rider_user_id: userId,
        status: {
          in: ['rider_assigned', 'picked_up', 'on_the_way', 'failed_delivery'],
        },
      },
      select: { id: true, customer_user_id: true },
    });
    if (activeOrders.length === 0)
      throw new ForbiddenException(
        'No hay una entrega activa para compartir ubicación',
      );

    const nowMs = Date.now();
    const previous = await this.prisma.rider_locations.findFirst({
      where: { rider_profile_id: rider.id },
      orderBy: { recorded_at: 'desc' },
      select: {
        id: true,
        latitude: true,
        longitude: true,
        recorded_at: true,
      },
    });
    if (previous && nowMs - previous.recorded_at.getTime() < 3000) {
      throw new HttpException(
        'Espera antes de enviar otra ubicación',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    let speedKph: number | undefined;
    if (dto.speed_kph !== undefined && Number.isFinite(dto.speed_kph)) {
      speedKph = Math.round(Math.min(Math.max(dto.speed_kph, 0), 200) * 10) / 10;
    } else if (previous) {
      const deltaSeconds = (nowMs - previous.recorded_at.getTime()) / 1000;
      if (deltaSeconds >= 1 && deltaSeconds <= 120) {
        const distanceMeters = haversineMeters(
          Number(previous.latitude),
          Number(previous.longitude),
          dto.latitude,
          dto.longitude,
        );
        if (distanceMeters >= 3) {
          const computed = (distanceMeters / deltaSeconds) * 3.6;
          speedKph = Math.round(Math.min(Math.max(computed, 0), 140) * 10) / 10;
        } else {
          speedKph = 0;
        }
      }
    }

    const location = await this.prisma.rider_locations.create({
      data: {
        rider_profile_id: rider.id,
        latitude: dto.latitude,
        longitude: dto.longitude,
        heading: dto.heading,
        accuracy_meters: dto.accuracy_meters,
        speed_kph: speedKph,
      },
      select: { id: true, recorded_at: true, speed_kph: true },
    });

    if (this.eventsGateway) {
      const recordedAtIso = location.recorded_at.toISOString();
      for (const order of activeOrders) {
        if (!order.customer_user_id) continue;
        try {
          this.eventsGateway.emitRiderLocationUpdated({
            order_id: order.id,
            customer_user_id: order.customer_user_id,
            lat: dto.latitude,
            lng: dto.longitude,
            heading: dto.heading ?? null,
            speed_kph: speedKph ?? null,
            accuracy_meters: dto.accuracy_meters ?? null,
            recorded_at: recordedAtIso,
          });
        } catch (error) {
          this.logger.warn(
            `Failed to emit rider_location_updated for order ${order.id}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }

    return {
      id: location.id,
      recorded_at: location.recorded_at,
      speed_kph: speedKph ?? null,
    };
  }

  async setAvailability(userId: string, state: RiderAvailabilityDto['state']) {
    const rider = await this.activeRider(userId);
    return this.prisma.rider_profiles.update({
      where: { id: rider.id, user_id: userId, status: 'active' },
      data: {
        is_online: state !== 'offline',
        is_available: state === 'available',
        updated_at: new Date(),
      },
      select: { is_online: true, is_available: true },
    });
  }

  async riderEarnings(userId: string, page: DiscoveryPageDto) {
    const rider = await this.activeRider(userId);
    return this.prisma.rider_settlements.findMany({
      where: { rider_profile_id: rider.id },
      orderBy: [{ period_end: 'desc' }, { id: 'desc' }],
      skip: (page.page - 1) * page.limit,
      take: page.limit,
    });
  }

  async merchantSettlements(userId: string, page: DiscoveryPageDto) {
    const owner = await this.prisma.merchant_profiles.findFirst({
      where: { owner_user_id: userId, status: 'active' },
      select: { id: true },
    });
    if (!owner)
      throw new ForbiddenException('Se requiere un comercio propio activo');
    return this.prisma.merchant_settlements.findMany({
      where: { merchant_profiles: { owner_user_id: userId, status: 'active' } },
      orderBy: [{ period_end: 'desc' }, { id: 'desc' }],
      skip: (page.page - 1) * page.limit,
      take: page.limit,
    });
  }
}
