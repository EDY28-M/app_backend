import {
  BadRequestException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { Prisma, delivery_zones } from '@prisma/client';

function distanceMeters(
  lat: number,
  lng: number,
  centerLat: number,
  centerLng: number,
) {
  const rad = Math.PI / 180;
  const a =
    Math.sin(((lat - centerLat) * rad) / 2) ** 2 +
    Math.cos(lat * rad) *
      Math.cos(centerLat * rad) *
      Math.sin(((lng - centerLng) * rad) / 2) ** 2;
  return 6371000 * 2 * Math.asin(Math.sqrt(Math.min(1, Math.max(0, a))));
}

function inRing(ring: unknown, lat: number, lng: number): boolean {
  if (!Array.isArray(ring) || ring.length < 4) return false;
  const points = ring.filter(
    (p): p is [number, number] =>
      Array.isArray(p) &&
      p.length >= 2 &&
      typeof p[0] === 'number' &&
      typeof p[1] === 'number' &&
      Number.isFinite(p[0]) &&
      Number.isFinite(p[1]),
  );
  if (points.length !== ring.length) return false;
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const [x, y] = points[i];
    const [previousX, previousY] = points[j];
    if (
      y > lat !== previousY > lat &&
      lng < ((previousX - x) * (lat - y)) / (previousY - y) + x
    )
      inside = !inside;
  }
  return inside;
}

export function containsZone(
  zone: Pick<
    delivery_zones,
    | 'zone_type'
    | 'center_lat'
    | 'center_lng'
    | 'radius_meters'
    | 'polygon_geojson'
  >,
  lat: number,
  lng: number,
): boolean {
  if (zone.zone_type === 'radius') {
    return (
      zone.center_lat !== null &&
      zone.center_lng !== null &&
      zone.radius_meters !== null &&
      zone.radius_meters > 0 &&
      distanceMeters(
        lat,
        lng,
        Number(zone.center_lat),
        Number(zone.center_lng),
      ) <= zone.radius_meters
    );
  }
  const polygon = zone.polygon_geojson;
  if (!polygon || typeof polygon !== 'object' || Array.isArray(polygon))
    return false;
  if (polygon.type !== 'Polygon' || !Array.isArray(polygon.coordinates))
    return false;
  const [outer, ...holes] = polygon.coordinates;
  return (
    inRing(outer, lat, lng) && !holes.some((hole) => inRing(hole, lat, lng))
  );
}

export async function verifyDeliveryCoverage(
  db: Pick<Prisma.TransactionClient, 'delivery_zones'>,
  branchId: string,
  address: { latitude: unknown; longitude: unknown },
) {
  const zones = await db.delivery_zones.findMany({
    where: { branch_id: branchId, is_active: true },
    orderBy: [{ priority: 'asc' }, { id: 'asc' }],
  });
  if (!zones.length) {
    if (process.env.NODE_ENV === 'production')
      throw new ServiceUnavailableException(
        'La sucursal no tiene cobertura de reparto configurada',
      );
    return { coverage_verified: false, delivery_zone_id: null };
  }
  const zone = zones.find((z) =>
    containsZone(z, Number(address.latitude), Number(address.longitude)),
  );
  if (!zone)
    throw new BadRequestException(
      'La dirección está fuera de la cobertura de reparto',
    );
  return { coverage_verified: true, delivery_zone_id: zone.id };
}
