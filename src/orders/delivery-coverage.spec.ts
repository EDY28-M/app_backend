import { Prisma } from '@prisma/client';
import { containsZone } from './delivery-coverage';

describe('Delivery coverage', () => {
  const radius = {
    zone_type: 'radius' as const,
    center_lat: new Prisma.Decimal(-9),
    center_lng: new Prisma.Decimal(-76),
    radius_meters: 1000,
    polygon_geojson: null,
  };
  it('includes a coordinate within the configured radius only', () => {
    expect(containsZone(radius, -9.001, -76)).toBe(true);
    expect(containsZone(radius, -9.1, -76)).toBe(false);
  });
  it('excludes holes in polygon coverage', () => {
    const polygon = {
      ...radius,
      zone_type: 'polygon' as const,
      polygon_geojson: {
        type: 'Polygon',
        coordinates: [
          [
            [0, 0],
            [4, 0],
            [4, 4],
            [0, 4],
            [0, 0],
          ],
          [
            [1, 1],
            [3, 1],
            [3, 3],
            [1, 3],
            [1, 1],
          ],
        ],
      },
    };
    expect(containsZone(polygon, 0.5, 0.5)).toBe(true);
    expect(containsZone(polygon, 2, 2)).toBe(false);
    expect(containsZone(polygon, 5, 5)).toBe(false);
  });
});
