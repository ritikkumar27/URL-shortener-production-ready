import { HttpStatus } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import type { Response } from 'express';
import { PrismaService } from '../../database/prisma.service';
import { AnalyticsService } from '../analytics/analytics.service';
import { RedisService } from '../redis/redis.service';
import { HealthController } from './health.controller';

const mockPrismaService = {
  $queryRaw: jest.fn(),
};

const mockRedisService = {
  isHealthy: jest.fn(),
};

const mockAnalyticsService = {
  getQueueHealth: jest.fn(),
};

describe('HealthController', () => {
  let controller: HealthController;

  const createMockResponse = () =>
    ({
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    }) as unknown as Response;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [HealthController],
      providers: [
        { provide: PrismaService, useValue: mockPrismaService },
        { provide: RedisService, useValue: mockRedisService },
        { provide: AnalyticsService, useValue: mockAnalyticsService },
      ],
    }).compile();

    controller = module.get<HealthController>(HealthController);
    jest.clearAllMocks();
  });

  it('should return 200 ok when Postgres, Redis, and Queue are healthy', async () => {
    mockPrismaService.$queryRaw.mockResolvedValue([{ '?column?': 1 }]);
    mockRedisService.isHealthy.mockResolvedValue(true);
    mockAnalyticsService.getQueueHealth.mockResolvedValue({
      status: 'up',
      waiting: 0,
      active: 0,
      failed: 0,
      enqueueFailures: 0,
    });

    const res = createMockResponse();
    await controller.check(res);

    expect(res.status).toHaveBeenCalledWith(HttpStatus.OK);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'ok',
        dependencies: expect.objectContaining({
          postgres: 'up',
          redis: 'up',
        }),
      }),
    );
  });

  it('should return 200 degraded when Postgres is up but Redis is down', async () => {
    mockPrismaService.$queryRaw.mockResolvedValue([{ '?column?': 1 }]);
    mockRedisService.isHealthy.mockResolvedValue(false);

    const res = createMockResponse();
    await controller.check(res);

    expect(res.status).toHaveBeenCalledWith(HttpStatus.OK);
    expect(mockAnalyticsService.getQueueHealth).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'degraded',
        dependencies: {
          postgres: 'up',
          redis: 'down',
          analyticsQueue: {
            status: 'down',
            error: 'Redis is unavailable',
          },
        },
      }),
    );
  });

  it('should return 503 error when Postgres is down', async () => {
    mockPrismaService.$queryRaw.mockRejectedValue(new Error('DB connection lost'));
    mockRedisService.isHealthy.mockResolvedValue(true);
    mockAnalyticsService.getQueueHealth.mockResolvedValue({
      status: 'up',
      waiting: 0,
      active: 0,
      failed: 0,
      enqueueFailures: 0,
    });

    const res = createMockResponse();
    await controller.check(res);

    expect(res.status).toHaveBeenCalledWith(HttpStatus.SERVICE_UNAVAILABLE);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'error',
        dependencies: expect.objectContaining({
          postgres: 'down',
          redis: 'up',
        }),
      }),
    );
  });
});
