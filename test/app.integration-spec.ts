import { execFileSync } from 'node:child_process';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PostgreSqlContainer, StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { RedisContainer, StartedRedisContainer } from '@testcontainers/redis';
import { ZodValidationPipe } from 'nestjs-zod';
import request from 'supertest';
import { App } from 'supertest/types';

jest.setTimeout(120_000);

describe('URL Shortener Real-DB Integration (Postgres + Redis + Prisma Migrate)', () => {
  let pgContainer: StartedPostgreSqlContainer;
  let redisContainer: StartedRedisContainer;
  let app: INestApplication<App>;

  beforeAll(async () => {
    const dbPassword = 'integration_db_password_123';
    const redisPassword = 'integration_redis_password_123';

    [pgContainer, redisContainer] = await Promise.all([
      new PostgreSqlContainer('postgres:16-alpine')
        .withDatabase('urlshortener')
        .withUsername('urlshortener')
        .withPassword(dbPassword)
        .start(),
      new RedisContainer('redis:7-alpine')
        .withPassword(redisPassword)
        .start(),
    ]);

    const databaseUrl = pgContainer.getConnectionUri();
    const redisHost = redisContainer.getHost();
    const redisPort = redisContainer.getPort();

    process.env.NODE_ENV = 'test';
    process.env.DATABASE_URL = databaseUrl;
    process.env.DB_HOST = pgContainer.getHost();
    process.env.DB_PORT = String(pgContainer.getPort());
    process.env.DB_USER = pgContainer.getUsername();
    process.env.DB_PASSWORD = dbPassword;
    process.env.DB_NAME = pgContainer.getDatabase();

    process.env.REDIS_HOST = redisHost;
    process.env.REDIS_PORT = String(redisPort);
    process.env.REDIS_PASSWORD = redisPassword;
    process.env.REDIS_URL = `redis://:${redisPassword}@${redisHost}:${redisPort}`;

    process.env.JWT_SECRET = 'integration_test_jwt_secret_key_at_least_32_chars';
    process.env.JWT_REFRESH_SECRET = 'integration_test_jwt_refresh_secret_key_32_chars';
    process.env.IP_HASH_SALT = 'integration_test_ip_salt_16';
    process.env.BASE_URL = 'http://localhost:3000';
    process.env.CORS_ORIGIN = 'http://localhost:4321';

    // Run real Prisma migrations against the fresh empty PostgreSQL container
    execFileSync('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], {
      env: process.env,
      stdio: 'inherit',
    });

    // Defer requiring AppModule until Testcontainers env vars are set so ConfigModule.forRoot reads them
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { AppModule } = require('./../src/app.module') as typeof import('./../src/app.module');
    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(new ZodValidationPipe());
    await app.init();

    // Give async Redis client connect in OnModuleInit a moment to complete handshake
    for (let i = 0; i < 20; i++) {
      const res = await request(app.getHttpServer()).get('/api/v1/health');
      if (res.status === 200 && res.body?.status === 'ok') break;
      await new Promise((r) => setTimeout(r, 100));
    }
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
    await Promise.all([
      pgContainer?.stop(),
      redisContainer?.stop(),
    ]);
  });

  it('boots cleanly, applies migrations, registers/logs in, shortens, redirects, caches in Redis, and records BullMQ analytics', async () => {
    const server = app.getHttpServer();
    const agent = request.agent(server);

    // 1. Real health check against Postgres + Redis + BullMQ
    const healthRes = await request(server).get('/api/v1/health');
    if (healthRes.status !== 200) {
      throw new Error(`Health check failed (${healthRes.status}): ${JSON.stringify(healthRes.body)}`);
    }
    expect(healthRes.body.status).toBe('ok');
    expect(healthRes.body.dependencies.postgres).toBe('up');
    expect(healthRes.body.dependencies.redis).toBe('up');
    expect(healthRes.body.dependencies.analyticsQueue.status).toBe('up');

    // 2. Register real user in PostgreSQL (verifies public.users table exists!)
    const email = 'integration@example.com';
    const password = 'StrongPassword123!';
    const regRes = await agent
      .post('/api/v1/auth/register')
      .send({ email, password, name: 'Integration Tester' })
      .expect(201);

    expect(regRes.body.user.email).toBe(email);
    const regCookies = regRes.headers['set-cookie'] as unknown as string[];
    expect(regCookies.some((c) => c.startsWith('accessToken=') && c.includes('HttpOnly'))).toBe(true);

    // 3. Login verifies real Argon2 hash in PostgreSQL and starts a fresh refresh family
    const loginRes = await agent
      .post('/api/v1/auth/login')
      .send({ email, password })
      .expect(200);
    const loginCookies = loginRes.headers['set-cookie'] as unknown as string[];
    const initialRefreshCookie = loginCookies
      .find((c) => c.startsWith('refreshToken=') && c.includes('HttpOnly'))!
      .split(';')[0];

    // 4. Create short link in PostgreSQL
    const createRes = await agent
      .post('/api/v1/links')
      .send({
        originalUrl: 'https://example.org/docs',
        customCode: 'int-test-1',
      })
      .expect(201);

    const linkId = createRes.body.id as string;
    expect(createRes.body.shortCode).toBe('int-test-1');
    expect(createRes.body.shortUrl).toBe('http://localhost:3000/int-test-1');

    // 5. Follow redirect (caches in Redis + enqueues BullMQ analytics job)
    const redirectRes = await request(server)
      .get('/int-test-1')
      .set('User-Agent', 'Mozilla/5.0 (X11; Linux x86_64)')
      .expect(302);
    expect(redirectRes.headers.location).toBe('https://example.org/docs');

    // 6. Wait for BullMQ AnalyticsProcessor to persist Click + increment clicksCount in Postgres
    let totalClicks = 0;
    let uniqueVisitors = 0;
    for (let attempt = 0; attempt < 25; attempt++) {
      const analyticsRes = await agent.get(`/api/v1/analytics/${linkId}`).expect(200);
      totalClicks = analyticsRes.body.summary?.totalClicks ?? 0;
      uniqueVisitors = analyticsRes.body.summary?.uniqueVisitors ?? 0;
      if (totalClicks >= 1) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    expect(totalClicks).toBe(1);
    expect(uniqueVisitors).toBe(1);

    // 7. Refresh rotation & reuse revocation in real Redis
    await agent.post('/api/v1/auth/refresh').send({}).expect(200);
    await request(server)
      .post('/api/v1/auth/refresh')
      .set('Cookie', initialRefreshCookie)
      .send({})
      .expect(401);
  });
});
