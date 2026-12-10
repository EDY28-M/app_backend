import {
  BadGatewayException,
  BadRequestException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CoordinatesDto } from './geolocation.dto';

type PhotonResponse = {
  features?: Array<{
    geometry?: { coordinates?: number[] };
    properties?: Record<string, unknown>;
  }>;
};
type ValhallaResponse = {
  trip?: {
    status?: number;
    summary?: { length?: number; time?: number };
    legs?: Array<{ shape?: string }>;
  };
};
type OsrmResponse = {
  code?: string;
  routes?: Array<{
    distance?: number;
    duration?: number;
    geometry?: {
      type?: string;
      coordinates?: unknown[];
    };
  }>;
};

export interface RouteResult {
  distance_meters: number;
  duration_seconds: number;
  coordinates: CoordinatesDto[];
  provider: string;
}

interface GeoCacheEntry {
  value: unknown;
  expiresAt: number;
}

const MAX_POLYLINE_POINTS = 10_000;
const GEO_CACHE_MAX_ENTRIES = 500;
const GEO_CACHE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_OSRM_URL = 'https://router.project-osrm.org';
const OSRM_TIMEOUT_MS = 6000;

export function decodePolyline6(shape: string): CoordinatesDto[] {
  const points: CoordinatesDto[] = [];
  let i = 0,
    lat = 0,
    lng = 0;
  const read = () => {
    let result = 0,
      shift = 0;
    while (i < shape.length && shift <= 30) {
      const byte = shape.charCodeAt(i++) - 63;
      if (byte < 0 || byte > 63) break;
      result |= (byte & 31) << shift;
      if (byte < 32) return result & 1 ? ~(result >> 1) : result >> 1;
      shift += 5;
    }
    throw new BadGatewayException('Geometría de ruta inválida');
  };
  while (i < shape.length) {
    if (points.length >= MAX_POLYLINE_POINTS) {
      throw new BadGatewayException('Geometría de ruta demasiado extensa');
    }
    lat += read();
    lng += read();
    if (Math.abs(lat) > 90e6 || Math.abs(lng) > 180e6)
      throw new BadGatewayException('Coordenadas de ruta inválidas');
    points.push({ lat: lat / 1e6, lng: lng / 1e6 });
  }
  return points;
}

@Injectable()
export class GeolocationService {
  private readonly logger = new Logger(GeolocationService.name);
  private readonly cache = new Map<string, GeoCacheEntry>();

  constructor(private readonly config: ConfigService) {}

  clearCache(): void {
    this.cache.clear();
  }

  private getCached<T>(key: string): T | undefined {
    const entry = this.cache.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.cache.delete(key);
      return undefined;
    }
    // Refresh LRU recency on cache hit.
    this.cache.delete(key);
    this.cache.set(key, entry);
    return entry.value as T;
  }

  private setCached(key: string, value: unknown): void {
    if (this.cache.has(key)) {
      this.cache.delete(key);
    } else if (this.cache.size >= GEO_CACHE_MAX_ENTRIES) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) {
        this.cache.delete(oldestKey);
      }
    }
    this.cache.set(key, {
      value,
      expiresAt: Date.now() + GEO_CACHE_TTL_MS,
    });
  }

  private endpoint(key: string, path: string): URL {
    const base = this.config.get<string>(key);
    if (!base)
      throw new ServiceUnavailableException(
        'Proveedor geográfico no configurado',
      );
    try {
      const url = new URL(path, base);
      if (!['http:', 'https:'].includes(url.protocol))
        throw new Error('Invalid protocol');
      return url;
    } catch {
      throw new ServiceUnavailableException(
        'Configuración geográfica inválida',
      );
    }
  }

  private async request<T>(url: URL, init?: RequestInit): Promise<T> {
    try {
      const response = await fetch(url, {
        ...init,
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) {
        this.logger.warn(
          `Geographic provider returned HTTP ${response.status} for ${url.origin}${url.pathname}`,
        );
        throw new BadGatewayException(
          'Proveedor geográfico no pudo resolver la solicitud',
        );
      }
      return (await response.json()) as T;
    } catch (error) {
      if (error instanceof BadGatewayException) throw error;
      this.logger.error(
        `Geographic provider request failed for ${url.origin}${url.pathname}: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw new ServiceUnavailableException(
        'Proveedor geográfico no disponible',
      );
    }
  }

  async search(query: string) {
    const q = query.trim();
    if (q.length < 3)
      throw new BadRequestException('Escribe al menos tres caracteres');
    const cacheKey = `search:${q.toLowerCase()}`;
    const cached =
      this.getCached<Array<{ lat: number; lng: number; label: string }>>(
        cacheKey,
      );
    if (cached) return cached;

    const url = this.endpoint('PHOTON_URL', '/api');
    url.search = new URLSearchParams({
      q,
      countrycode: 'PE',
      limit: '5',
    }).toString();
    const result = this.places(await this.request<PhotonResponse>(url));
    this.setCached(cacheKey, result);
    return result;
  }

  async reverse(point: CoordinatesDto) {
    const cacheKey = `reverse:${point.lat.toFixed(5)},${point.lng.toFixed(5)}`;
    const cached =
      this.getCached<Array<{ lat: number; lng: number; label: string }>>(
        cacheKey,
      );
    if (cached) return cached;

    const url = this.endpoint('PHOTON_URL', '/reverse');
    url.search = new URLSearchParams({
      lat: String(point.lat),
      lon: String(point.lng),
      limit: '1',
    }).toString();
    const result = this.places(await this.request<PhotonResponse>(url));
    this.setCached(cacheKey, result);
    return result;
  }

  private places(response: PhotonResponse) {
    return (response.features ?? []).slice(0, 5).flatMap((feature) => {
      const [lng, lat] = feature.geometry?.coordinates ?? [];
      if (
        !Number.isFinite(lat) ||
        !Number.isFinite(lng) ||
        Math.abs(lat) > 90 ||
        Math.abs(lng) > 180
      )
        return [];
      const p = feature.properties ?? {};
      const label = [
        ...new Set(
          [p.name, p.street, p.housenumber, p.city, p.state].filter(
            (v): v is string => typeof v === 'string' && !!v,
          ),
        ),
      ].join(', ');
      return [{ lat, lng, label }];
    });
  }

  async route(
    origin: CoordinatesDto,
    destination: CoordinatesDto,
  ): Promise<RouteResult> {
    if (!origin || !destination)
      throw new BadRequestException('Origen y destino requeridos');
    const cacheKey = `route:${origin.lat.toFixed(5)},${origin.lng.toFixed(5)}:${destination.lat.toFixed(5)},${destination.lng.toFixed(5)}`;
    const cached = this.getCached<RouteResult>(cacheKey);
    if (cached) return cached;

    const valhallaBase = this.config.get<string>('VALHALLA_URL')?.trim();
    if (valhallaBase) {
      try {
        const result = await this.routeWithValhalla(origin, destination);
        this.setCached(cacheKey, result);
        return result;
      } catch (error) {
        this.logger.warn(
          `Valhalla routing failed, falling back to OSRM: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    try {
      const result = await this.routeWithOsrm(origin, destination);
      this.setCached(cacheKey, result);
      return result;
    } catch (error) {
      this.logger.warn(
        `OSRM routing failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw new ServiceUnavailableException(
        'Proveedor geográfico no disponible',
      );
    }
  }

  private async routeWithValhalla(
    origin: CoordinatesDto,
    destination: CoordinatesDto,
  ): Promise<RouteResult> {
    const url = this.endpoint('VALHALLA_URL', '/route');
    const trip = (
      await this.request<ValhallaResponse>(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          locations: [origin, destination].map((p) => ({
            lat: p.lat,
            lon: p.lng,
          })),
          costing: 'motorcycle',
          units: 'kilometers',
          shape_format: 'polyline6',
        }),
      })
    ).trip;
    const length = trip?.summary?.length;
    const time = trip?.summary?.time;
    if (
      typeof length !== 'number' ||
      typeof time !== 'number' ||
      !Number.isFinite(length) ||
      !Number.isFinite(time) ||
      length < 0 ||
      time < 0 ||
      !trip?.legs?.length ||
      trip.legs.some((leg) => !leg.shape)
    )
      throw new BadGatewayException('Ruta no disponible');
    const coordinates = trip.legs.flatMap((leg) => decodePolyline6(leg.shape!));
    if (coordinates.length < 2)
      throw new BadGatewayException('Ruta no disponible');
    return {
      distance_meters: Math.round(length * 1000),
      duration_seconds: Math.round(time),
      coordinates,
      provider: 'valhalla',
    };
  }

  private async routeWithOsrm(
    origin: CoordinatesDto,
    destination: CoordinatesDto,
  ): Promise<RouteResult> {
    const osrmBase =
      this.config.get<string>('OSRM_URL')?.trim() || DEFAULT_OSRM_URL;
    let url: URL;
    try {
      const normalizedBase = osrmBase.endsWith('/') ? osrmBase : `${osrmBase}/`;
      url = new URL(
        `route/v1/driving/${origin.lng},${origin.lat};${destination.lng},${destination.lat}?overview=full&geometries=geojson`,
        normalizedBase,
      );
      if (!['http:', 'https:'].includes(url.protocol)) {
        throw new Error('Invalid protocol');
      }
    } catch {
      throw new ServiceUnavailableException(
        'Configuración geográfica inválida',
      );
    }

    const response = await fetch(url, {
      method: 'GET',
      headers: {
        'user-agent': 'FastGo-Backend/1.0',
        accept: 'application/json',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(OSRM_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new BadGatewayException(`OSRM returned HTTP ${response.status}`);
    }

    const data = (await response.json()) as OsrmResponse;
    const primaryRoute = data.routes?.[0];
    const distance = primaryRoute?.distance;
    const duration = primaryRoute?.duration;
    const rawCoordinates = primaryRoute?.geometry?.coordinates;

    if (
      typeof distance !== 'number' ||
      typeof duration !== 'number' ||
      !Number.isFinite(distance) ||
      !Number.isFinite(duration) ||
      distance < 0 ||
      duration < 0 ||
      !Array.isArray(rawCoordinates) ||
      rawCoordinates.length < 2
    ) {
      throw new BadGatewayException('Ruta no disponible');
    }

    if (rawCoordinates.length > MAX_POLYLINE_POINTS) {
      throw new BadGatewayException('Geometría de ruta demasiado extensa');
    }

    const coordinates: CoordinatesDto[] = [];
    for (const pair of rawCoordinates) {
      if (!Array.isArray(pair) || pair.length < 2) continue;
      const lng = Number(pair[0]);
      const lat = Number(pair[1]);
      if (
        !Number.isFinite(lat) ||
        !Number.isFinite(lng) ||
        Math.abs(lat) > 90 ||
        Math.abs(lng) > 180
      ) {
        continue;
      }
      coordinates.push({ lat, lng });
    }

    if (coordinates.length < 2) {
      throw new BadGatewayException('Ruta no disponible');
    }

    return {
      distance_meters: Math.round(distance),
      duration_seconds: Math.round(duration),
      coordinates,
      provider: 'osrm',
    };
  }
}
