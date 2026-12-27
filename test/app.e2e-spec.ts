// Ensure required env vars exist before AppModule/ConfigModule validates them
process.env.DATABASE_URL ??= 'postgresql://postgres:postgres@localhost:5432/urlshortener';
process.env.JWT_SECRET ??= 'e2e_test_jwt_secret_key_min_16_chars';
process.env.JWT_REFRESH_SECRET ??= 'e2e_test_jwt_refresh_secret_key_16';
process.env.IP_HASH_SALT ??= 'e2e_test_ip_salt';

// Mock BullMQ Queue/Worker so E2E tests exercise the full NestJS HTTP pipeline without requiring live Redis
jest.mock('bullmq', () => ({
  FlowProducer: jest.fn().mockImplementation(() => ({
    close: jest.fn().mockResolvedValue(undefined),
    on: jest.fn(),
  })),
  Queue: jest.fn().mockImplementation(() => ({
    opts: {},
    add: jest.fn().mockResolvedValue({ id: 'e2e-job-1' }),
    getJobCounts: jest.fn().mockResolvedValue({ waiting: 0, active: 0, failed: 0 }),
    close: jest.fn().mockResolvedValue(undefined),
    disconnect: jest.fn().mockResolvedValue(undefined),
    on: jest.fn(),
    waitUntilReady: jest.fn().mockResolvedValue(undefined),
  })),
  Worker: jest.fn().mockImplementation(() => ({
    on: jest.fn(),
    close: jest.fn().mockResolvedValue(undefined),
    disconnect: jest.fn().mockResolvedValue(undefined),
    waitUntilReady: jest.fn().mockResolvedValue(undefined),
  })),
  QueueEvents: jest.fn().mockImplementation(() => ({
    on: jest.fn(),
    close: jest.fn().mockResolvedValue(undefined),
  })),
}));

import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { ZodValidationPipe } from 'nestjs-zod';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from './../src/app.module';
import { PrismaService } from './../src/database/prisma.service';
import { RedisService } from './../src/modules/redis/redis.service';

describe('URL Shortener HTTP Pipeline (e2e)', () => {
  let app: INestApplication<App>;

  const users: Array<{
    id: string;
    email: string;
    passwordHash: string;
    name: string | null;
    role: 'USER' | 'ADMIN';
    createdAt: Date;
  }> = [];

  const links: Array<{
    id: string;
    userId: string | null;
    shortCode: string;
    originalUrl: string;
    title: string | null;
    description: string | null;
    passwordHash: string | null;
    expiresAt: Date | null;
    isActive: boolean;
    clicksCount: number;
    createdAt: Date;
    updatedAt: Date;
  }> = [];

  const refreshStore = new Map<string, string>();
  const linkCache = new Map<string, any>();

  const mockPrismaService = {
    onModuleInit: jest.fn(),
    onModuleDestroy: jest.fn(),
    $queryRaw: jest.fn().mockResolvedValue([{ '?column?': 1 }]),
    user: {
      findUnique: jest.fn(async ({ where }: any) => {
        if (where.email) return users.find((u) => u.email === where.email) ?? null;
        if (where.id) return users.find((u) => u.id === where.id) ?? null;
        return null;
      }),
      create: jest.fn(async ({ data }: any) => {
        const user = {
          id: `user-${users.length + 1}`,
          email: data.email,
          passwordHash: data.passwordHash,
          name: data.name ?? null,
          role: 'USER' as const,
          createdAt: new Date(),
        };
        users.push(user);
        return user;
      }),
    },
    link: {
      count: jest.fn(async ({ where }: any) =>
        links.filter((l) => (!where?.userId ? true : l.userId === where.userId)).length,
      ),
      findUnique: jest.fn(async ({ where }: any) => {
        if (where.shortCode) {
          return links.find((l) => l.shortCode === where.shortCode) ?? null;
        }
        if (where.id) {
          return links.find((l) => l.id === where.id) ?? null;
        }
        return null;
      }),
      findFirst: jest.fn(async ({ where }: any) => {
        return (
          links.find(
            (l) =>
              l.id === where.id &&
              (where.userId === undefined || l.userId === where.userId),
          ) ?? null
        );
      }),
      findMany: jest.fn(async ({ where }: any) =>
        links.filter((l) => (!where?.userId ? true : l.userId === where.userId)),
      ),
      create: jest.fn(async ({ data }: any) => {
        const link = {
          id: `link-${links.length + 1}`,
          userId: data.userId ?? null,
          shortCode: data.shortCode,
          originalUrl: data.originalUrl,
          title: data.title ?? null,
          description: data.description ?? null,
          passwordHash: data.passwordHash ?? null,
          expiresAt: data.expiresAt ?? null,
          isActive: true,
          clicksCount: 0,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        links.push(link);
        return link;
      }),
    },
    click: {
      groupBy: jest.fn().mockResolvedValue([]),
      findMany: jest.fn().mockResolvedValue([]),
    },
  };

  const mockRedisService = {
    onModuleInit: jest.fn(),
    onModuleDestroy: jest.fn(),
    isHealthy: jest.fn().mockResolvedValue(true),
    getCachedLink: jest.fn(async (code: string) => linkCache.get(code) ?? null),
    setCachedLink: jest.fn(async (code: string, data: any) => {
      linkCache.set(code, data);
    }),
    invalidateCachedLink: jest.fn(async (code: string) => {
      linkCache.delete(code);
      return true;
    }),
    setRefreshTokenHash: jest.fn(
      async (userId: string, familyId: string, hash: string) => {
        refreshStore.set(`${userId}:${familyId}`, hash);
      },
    ),
    getRefreshTokenHash: jest.fn(
      async (userId: string, familyId: string) =>
        refreshStore.get(`${userId}:${familyId}`) ?? null,
    ),
    revokeRefreshFamily: jest.fn(async (userId: string, familyId: string) => {
      refreshStore.delete(`${userId}:${familyId}`);
    }),
  };

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(PrismaService)
      .useValue(mockPrismaService)
      .overrideProvider(RedisService)
      .useValue(mockRedisService)
      .compile();

    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(new ZodValidationPipe());
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('GET /api/v1/health returns 200 ok', async () => {
    const res = await request(app.getHttpServer()).get('/api/v1/health').expect(200);
    expect(res.body.status).toBe('ok');
  });

  it('rejects unauthenticated access to protected routes (401)', async () => {
    await request(app.getHttpServer()).get('/api/v1/links').expect(401);
  });

  it('enforces HttpOnly cookies, SSRF protection, password-protected redirects, refresh rotation/reuse, and analytics ownership', async () => {
    const agentA = request.agent(app.getHttpServer());
    const agentB = request.agent(app.getHttpServer());

    // 1. Register user A and user B; verify tokens are in HttpOnly cookies, not JSON body
    const regA = await agentA
      .post('/api/v1/auth/register')
      .send({ email: 'usera@example.com', password: 'Password123!' })
      .expect(201);

    expect(regA.body).not.toHaveProperty('accessToken');
    expect(regA.body).not.toHaveProperty('refreshToken');
    const cookiesA = regA.headers['set-cookie'] as unknown as string[];
    expect(cookiesA.some((c) => c.startsWith('accessToken=') && c.includes('HttpOnly'))).toBe(true);
    const initialRefreshCookieA = cookiesA
      .find((c) => c.startsWith('refreshToken=') && c.includes('HttpOnly'))!
      .split(';')[0];

    await agentB
      .post('/api/v1/auth/register')
      .send({ email: 'userb@example.com', password: 'Password123!' })
      .expect(201);

    // 2. SSRF rejection
    await agentA
      .post('/api/v1/links')
      .send({ originalUrl: 'http://localhost:3000/admin' })
      .expect(400);

    // 3. Create password-protected link as User A (verify passwordHash is never leaked)
    const created = await agentA
      .post('/api/v1/links')
      .send({
        originalUrl: 'https://nestjs.com',
        customCode: 'e2e-prot',
        password: 'link-secret',
      })
      .expect(201);

    expect(created.body).not.toHaveProperty('passwordHash');
    const linkId = created.body.id as string;

    // 4. Protected redirect challenge & password unlock
    await request(app.getHttpServer()).get('/e2e-prot').expect(401);
    await request(app.getHttpServer())
      .post('/e2e-prot')
      .send({ password: 'wrong' })
      .expect(401);
    const unlocked = await request(app.getHttpServer())
      .post('/e2e-prot')
      .send({ password: 'link-secret' })
      .expect(302);
    expect(unlocked.headers.location).toBe('https://nestjs.com/');

    // 5. Analytics IDOR protection: User B cannot read User A's analytics; User A can
    await agentB.get(`/api/v1/analytics/${linkId}`).expect(404);
    await agentA.get(`/api/v1/analytics/${linkId}`).expect(200);

    // 6. Refresh token rotation & reuse detection via HttpOnly cookies
    const rotated = await agentA.post('/api/v1/auth/refresh').send({}).expect(200);
    expect(rotated.body).not.toHaveProperty('accessToken');
    expect(rotated.body).not.toHaveProperty('refreshToken');

    // Replaying initialRefreshCookieA must fail and revoke the family (invalidating rotated cookie too)
    await request(app.getHttpServer())
      .post('/api/v1/auth/refresh')
      .set('Cookie', initialRefreshCookieA)
      .send({})
      .expect(401);

    await agentA.post('/api/v1/auth/refresh').send({}).expect(401);

    // 7. Logout clears cookies
    const loggedOut = await agentB.post('/api/v1/auth/logout').send({}).expect(200);
    const clearedCookies = loggedOut.headers['set-cookie'] as unknown as string[];
    expect(clearedCookies.some((c) => c.startsWith('accessToken=;'))).toBe(true);
    expect(clearedCookies.some((c) => c.startsWith('refreshToken=;'))).toBe(true);
  });
});
