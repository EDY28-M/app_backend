import { ForbiddenException, HttpException } from '@nestjs/common';
import { EventsGateway } from '../events/events.gateway';
import { PrismaService } from '../prisma/prisma.service';
import { OperationsService } from './operations.service';

describe('Operations permissions', () => {
  const prisma = {
    rider_profiles: { findFirst: jest.fn(), update: jest.fn() },
    rider_locations: { create: jest.fn(), findFirst: jest.fn() },
    orders: { findMany: jest.fn() },
    merchant_profiles: { findFirst: jest.fn() },
    merchant_settlements: { findMany: jest.fn() },
  };
  const eventsGateway = {
    emitRiderLocationUpdated: jest.fn(),
  };
  const service = new OperationsService(
    prisma as unknown as PrismaService,
    eventsGateway as unknown as EventsGateway,
  );
  beforeEach(() => jest.resetAllMocks());

  it('rejects location writes without an active rider profile', async () => {
    prisma.rider_profiles.findFirst.mockResolvedValue(null);
    await expect(
      service.recordLocation('customer', { latitude: 1, longitude: 2 }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.rider_locations.create).not.toHaveBeenCalled();
  });

  it('uses the authenticated rider profile and emits rider_location_updated', async () => {
    const recordedAt = new Date();
    prisma.rider_profiles.findFirst.mockResolvedValue({ id: 'own-rider' });
    prisma.orders.findMany.mockResolvedValue([
      { id: 'active-order', customer_user_id: 'cust-1' },
    ]);
    prisma.rider_locations.findFirst.mockResolvedValue(null);
    prisma.rider_locations.create.mockResolvedValue({
      id: 'loc-1',
      recorded_at: recordedAt,
      speed_kph: 24.5,
    });

    await service.recordLocation('rider-user', {
      latitude: -12.0464,
      longitude: -77.0428,
      heading: 180,
      speed_kph: 24.5,
    });

    const [[call]] = prisma.rider_locations.create.mock.calls as Array<
      [{ data: { rider_profile_id: string; speed_kph?: number } }]
    >;
    expect(call.data.rider_profile_id).toBe('own-rider');
    expect(call.data.speed_kph).toBe(24.5);
    expect(eventsGateway.emitRiderLocationUpdated).toHaveBeenCalledWith({
      order_id: 'active-order',
      customer_user_id: 'cust-1',
      lat: -12.0464,
      lng: -77.0428,
      heading: 180,
      speed_kph: 24.5,
      accuracy_meters: null,
      recorded_at: recordedAt.toISOString(),
    });
  });

  it('computes fallback speed_kph from previous sample when omitted', async () => {
    const tenSecondsAgo = new Date(Date.now() - 10_000);
    const now = new Date();
    prisma.rider_profiles.findFirst.mockResolvedValue({ id: 'own-rider' });
    prisma.orders.findMany.mockResolvedValue([
      { id: 'active-order', customer_user_id: 'cust-1' },
    ]);
    // ~111m north in 10 seconds -> ~40 km/h
    prisma.rider_locations.findFirst.mockResolvedValue({
      id: 'prev-loc',
      latitude: -12.0474,
      longitude: -77.0428,
      recorded_at: tenSecondsAgo,
    });
    prisma.rider_locations.create.mockResolvedValue({
      id: 'loc-2',
      recorded_at: now,
      speed_kph: 40,
    });

    const result = await service.recordLocation('rider-user', {
      latitude: -12.0464,
      longitude: -77.0428,
    });

    expect(result.speed_kph).toBeGreaterThan(35);
    expect(result.speed_kph).toBeLessThan(45);
  });

  it('rate-limits GPS writes within 1.5 seconds', async () => {
    prisma.rider_profiles.findFirst.mockResolvedValue({ id: 'own-rider' });
    prisma.orders.findMany.mockResolvedValue([
      { id: 'active-order', customer_user_id: 'cust-1' },
    ]);
    prisma.rider_locations.findFirst.mockResolvedValue({
      id: 'recent-loc',
      latitude: -12.0464,
      longitude: -77.0428,
      recorded_at: new Date(Date.now() - 1000),
    });

    await expect(
      service.recordLocation('rider-user', {
        latitude: -12.0464,
        longitude: -77.0428,
      }),
    ).rejects.toBeInstanceOf(HttpException);
    expect(prisma.rider_locations.create).not.toHaveBeenCalled();
  });

  it('does not fail HTTP response when WebSocket emission throws', async () => {
    const recordedAt = new Date();
    prisma.rider_profiles.findFirst.mockResolvedValue({ id: 'own-rider' });
    prisma.orders.findMany.mockResolvedValue([
      { id: 'active-order', customer_user_id: 'cust-1' },
    ]);
    prisma.rider_locations.findFirst.mockResolvedValue(null);
    prisma.rider_locations.create.mockResolvedValue({
      id: 'loc-3',
      recorded_at: recordedAt,
      speed_kph: null,
    });
    eventsGateway.emitRiderLocationUpdated.mockImplementation(() => {
      throw new Error('socket down');
    });

    await expect(
      service.recordLocation('rider-user', { latitude: 1, longitude: 2 }),
    ).resolves.toMatchObject({ id: 'loc-3' });
  });

  it('rejects GPS writes without an active delivery', async () => {
    prisma.rider_profiles.findFirst.mockResolvedValue({ id: 'own-rider' });
    prisma.orders.findMany.mockResolvedValue([]);
    await expect(
      service.recordLocation('rider-user', { latitude: 1, longitude: 2 }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.rider_locations.create).not.toHaveBeenCalled();
  });

  it('rejects settlements for users without an active merchant', async () => {
    prisma.merchant_profiles.findFirst.mockResolvedValue(null);
    await expect(
      service.merchantSettlements('customer', { page: 1, limit: 20 }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.merchant_settlements.findMany).not.toHaveBeenCalled();
  });
});
