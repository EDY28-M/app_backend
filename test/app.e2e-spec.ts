import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from './../src/app.module';
import { configureApp } from '../src/configure-app';

describe('Marketplace API (e2e)', () => {
  let app: INestApplication<App>;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    configureApp(app);
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });

  it('returns the public categories using the API response envelope', async () => {
    const response = await request(app.getHttpServer())
      .get('/api/stores/categories')
      .expect(200);
    const body = response.body as { success: boolean; data: unknown };
    expect(body.success).toBe(true);
    expect(Array.isArray(body.data)).toBe(true);
  });

  it('rejects protected routes without a token', async () => {
    const response = await request(app.getHttpServer())
      .get('/api/users/me')
      .expect(401);
    expect(response.body).toMatchObject({ success: false, statusCode: 401 });
  });

  it('exposes mapped local stores only as directory entries in development', async () => {
    const originalEnv = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = 'development';
      const response = await request(app.getHttpServer())
        .get('/api/stores/popular')
        .query({ category: 'FARMACIA' })
        .expect(200);
      const body = response.body as {
        data: Array<{
          directory_only: boolean;
          latitude: number;
          longitude: number;
          category: { code: string };
        }>;
      };
      expect(Array.isArray(body.data)).toBe(true);
      for (const store of body.data) {
        expect(store.directory_only).toBe(true);
        expect(store.category.code).toBe('FARMACIA');
        expect(Number.isFinite(store.latitude)).toBe(true);
        expect(Number.isFinite(store.longitude)).toBe(true);
      }
    } finally {
      if (originalEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = originalEnv;
    }
  });

  it('protects geographic queries and internal rider writes', async () => {
    await request(app.getHttpServer())
      .get('/api/geo/autocomplete?q=peru')
      .expect(401);
    await request(app.getHttpServer())
      .post('/api/geo/routes')
      .send({})
      .expect(401);
    await request(app.getHttpServer())
      .patch('/api/internal/riders/location')
      .send({})
      .expect(401);
    await request(app.getHttpServer())
      .patch('/api/internal/riders/availability')
      .send({})
      .expect(401);
  });

  it.each(['1.5', 'abc', '-1'])('rejects invalid limit %s', async (limit) => {
    await request(app.getHttpServer())
      .get('/api/stores/offers')
      .query({ limit })
      .expect(400);
  });

  it('rejects a catalog request without a branch and store', async () => {
    await request(app.getHttpServer()).get('/api/stores/catalog').expect(400);
  });

  it('rejects invalid registration fields before accessing the database', async () => {
    await request(app.getHttpServer())
      .post('/api/auth/register')
      .send({ unexpected: true })
      .expect(400);
  });

  it('rejects internal events without the shared secret', async () => {
    await request(app.getHttpServer())
      .post('/api/internal/events/order-status-changed')
      .send({})
      .expect(401);
  });

  it('protects internal cash confirmation and customer reviews', async () => {
    const id = '00000000-0000-4000-8000-000000000001';
    await request(app.getHttpServer())
      .post(`/api/internal/payments/${id}/${id}/confirm-cash`)
      .send({})
      .expect(401);
    await request(app.getHttpServer())
      .post(`/api/orders/${id}/review`)
      .send({ rating: 5 })
      .expect(401);
  });

  it('sets security response headers', async () => {
    await request(app.getHttpServer())
      .get('/api/stores/categories')
      .expect('X-Content-Type-Options', 'nosniff')
      .expect(200);
  });

  it('searches the actual catalog with a bounded page', async () => {
    const response = await request(app.getHttpServer())
      .get('/api/products/search')
      .query({ q: 'a', limit: 2, page: 1 })
      .expect(200);
    const body = response.body as { data: unknown[] };
    expect(Array.isArray(body.data)).toBe(true);
    expect(body.data.length).toBeLessThanOrEqual(2);
  });

  it.each([{ q: '   ' }, { q: 'pizza', limit: 101 }, { q: 'pizza', page: 0 }])(
    'rejects invalid discovery queries %j',
    async (query) => {
      await request(app.getHttpServer())
        .get('/api/products/search')
        .query(query)
        .expect(400);
    },
  );

  it('finds nearby branches with real SQL and bounded pagination', async () => {
    const response = await request(app.getHttpServer())
      .get('/api/stores/nearby')
      .query({ lat: -9.29, lng: -76, radius_km: 10, limit: 2 })
      .expect(200);
    const body = response.body as { data: unknown[] };
    expect(Array.isArray(body.data)).toBe(true);
    expect(body.data.length).toBeLessThanOrEqual(2);
  });

  it('rejects invalid coordinates and product IDs', async () => {
    await request(app.getHttpServer())
      .get('/api/stores/nearby')
      .query({ lat: 91, lng: 0 })
      .expect(400);
    await request(app.getHttpServer())
      .get('/api/products/not-a-uuid')
      .expect(400);
  });

  it('only advertises implemented cash payment', async () => {
    const response = await request(app.getHttpServer())
      .get('/api/payment-methods')
      .expect(200);
    const body = response.body as { data: { code: string }[] };
    expect(Array.isArray(body.data)).toBe(true);
    expect(body.data.every((method) => method.code === 'cash')).toBe(true);
  });

  it('protects new customer and operations routes', async () => {
    const id = '00000000-0000-4000-8000-000000000001';
    await request(app.getHttpServer())
      .post('/api/checkout/quote')
      .send({})
      .expect(401);
    await request(app.getHttpServer())
      .get(`/api/orders/${id}/history`)
      .expect(401);
    await request(app.getHttpServer())
      .post(`/api/orders/${id}/payments`)
      .send({})
      .expect(401);
    await request(app.getHttpServer())
      .patch('/api/riders/me/location')
      .send({})
      .expect(401);
    await request(app.getHttpServer())
      .patch('/api/riders/me/availability')
      .send({})
      .expect(401);
    await request(app.getHttpServer())
      .get('/api/riders/me/earnings')
      .expect(401);
    await request(app.getHttpServer())
      .get('/api/merchants/me/settlements')
      .expect(401);
  });

  it('limits repeated OTP send requests before invoking the provider', async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      await request(app.getHttpServer())
        .post('/api/auth/otp/send')
        .send({})
        .expect(400);
    }
    await request(app.getHttpServer())
      .post('/api/auth/otp/send')
      .send({})
      .expect(429);
  });
});
