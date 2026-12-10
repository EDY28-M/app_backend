import { ConfigService } from '@nestjs/config';
import {
  BadGatewayException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { decodePolyline6, GeolocationService } from './geolocation.service';

describe('Open geographic providers', () => {
  const point = { lat: -9.295, lng: -75.998 };
  const service = new GeolocationService(
    new ConfigService({
      PHOTON_URL: 'http://localhost:2322',
      VALHALLA_URL: 'http://localhost:8002',
    }),
  );
  afterEach(() => {
    service.clearCache();
    jest.restoreAllMocks();
  });

  it('normalizes Photon GeoJSON in longitude/latitude order', async () => {
    const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          features: [
            {
              geometry: { coordinates: [-75.998, -9.295] },
              properties: { name: 'Tingo María' },
            },
          ],
        }),
      ),
    );
    await expect(service.search('Tingo María')).resolves.toEqual([
      { ...point, label: 'Tingo María' },
    ]);
    // Second call with equivalent query is served from LRU cache.
    await expect(service.search('  tingo maría  ')).resolves.toEqual([
      { ...point, label: 'Tingo María' },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [[url]] = fetchMock.mock.calls;
    expect(url).toBeInstanceOf(URL);
    expect((url as URL).searchParams.get('countrycode')).toBe('PE');
  });

  it('decodes six-decimal Valhalla coordinates and caps huge polylines', () => {
    // Google polyline example has five decimals; with six, each coordinate is one tenth.
    expect(decodePolyline6('_p~iF~ps|U_ulLnnqC_mqNvxq`@')).toEqual([
      { lat: 3.85, lng: -12.02 },
      { lat: 4.07, lng: -12.095 },
      { lat: 4.3252, lng: -12.6453 },
    ]);
    expect(() => decodePolyline6('_')).toThrow(BadGatewayException);
    // '??' decodes to (0, 0) per point; 10,001 points must fail the 10,000 cap.
    expect(() => decodePolyline6('??'.repeat(10_001))).toThrow(
      BadGatewayException,
    );
  });

  it('requests actual motorcycle routes and normalizes units', async () => {
    const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          trip: {
            summary: { length: 1.25, time: 180 },
            legs: [{ shape: '????' }],
          },
        }),
      ),
    );
    await expect(
      service.route(point, { lat: -9.3, lng: -76 }),
    ).resolves.toMatchObject({
      distance_meters: 1250,
      duration_seconds: 180,
      provider: 'valhalla',
    });
    const [[, options]] = fetchMock.mock.calls;
    expect(options?.body).toContain('"costing":"motorcycle"');
  });

  it('falls back to OSRM when Valhalla fails and caches the OSRM route', async () => {
    const destination = { lat: -9.3, lng: -76.0 };
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockRejectedValueOnce(new Error('Valhalla offline'))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            code: 'Ok',
            routes: [
              {
                distance: 842.4,
                duration: 145.6,
                geometry: {
                  type: 'LineString',
                  coordinates: [
                    [-75.998, -9.295],
                    [-75.999, -9.2975],
                    [-76.0, -9.3],
                  ],
                },
              },
            ],
          }),
        ),
      );

    const first = await service.route(point, destination);
    expect(first).toEqual({
      distance_meters: 842,
      duration_seconds: 146,
      coordinates: [
        { lat: -9.295, lng: -75.998 },
        { lat: -9.2975, lng: -75.999 },
        { lat: -9.3, lng: -76.0 },
      ],
      provider: 'osrm',
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const secondUrl = fetchMock.mock.calls[1][0] as URL;
    expect(secondUrl.href).toContain(
      'https://router.project-osrm.org/route/v1/driving/-75.998,-9.295;-76,-9.3',
    );
    expect(secondUrl.searchParams.get('overview')).toBe('full');
    expect(secondUrl.searchParams.get('geometries')).toBe('geojson');

    // Second call hits the 5-min LRU cache without calling fetch again.
    const second = await service.route(point, destination);
    expect(second).toEqual(first);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('uses OSRM directly when VALHALLA_URL is not configured', async () => {
    const osrmOnlyService = new GeolocationService(
      new ConfigService({ OSRM_URL: 'https://osrm.example.test' }),
    );
    const destination = { lat: -9.301, lng: -76.002 };
    const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          code: 'Ok',
          routes: [
            {
              distance: 510,
              duration: 95,
              geometry: {
                type: 'LineString',
                coordinates: [
                  [-75.998, -9.295],
                  [-76.002, -9.301],
                ],
              },
            },
          ],
        }),
      ),
    );

    const result = await osrmOnlyService.route(point, destination);
    expect(result).toMatchObject({
      distance_meters: 510,
      duration_seconds: 95,
      provider: 'osrm',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((fetchMock.mock.calls[0][0] as URL).origin).toBe(
      'https://osrm.example.test',
    );
  });

  it('reports unavailable services rather than inventing a route', async () => {
    jest.spyOn(global, 'fetch').mockRejectedValue(new Error('ECONNREFUSED'));
    await expect(service.route(point, point)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });
});
