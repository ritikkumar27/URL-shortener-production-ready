import { Logger, NotFoundException } from '@nestjs/common';
import { getQueueToken } from '@nestjs/bullmq';
import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '../../database/prisma.service';
import { ANALYTICS_QUEUE, RECORD_CLICK_JOB } from './analytics.constants';
import { AnalyticsService } from './analytics.service';

const mockQueue = {
  add: jest.fn(),
  getJobCounts: jest.fn(),
};

const mockPrismaService = {
  link: {
    findFirst: jest.fn(),
  },
  click: {
    groupBy: jest.fn(),
    findMany: jest.fn(),
  },
  $queryRaw: jest.fn(),
};

describe('AnalyticsService', () => {
  let service: AnalyticsService;

  const samplePayload = {
    linkId: 'link-1',
    ip: '127.0.0.1',
    userAgent: 'Mozilla/5.0',
    referrer: 'https://google.com',
    timestamp: '2026-12-17T12:00:00.000Z',
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AnalyticsService,
        { provide: getQueueToken(ANALYTICS_QUEUE), useValue: mockQueue },
        { provide: PrismaService, useValue: mockPrismaService },
      ],
    }).compile();

    service = module.get<AnalyticsService>(AnalyticsService);
    jest.clearAllMocks();
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe('trackClick()', () => {
    it('should enqueue the click job with retry configuration', async () => {
      mockQueue.add.mockResolvedValue({ id: 'job-1' });

      await service.trackClick(samplePayload);

      expect(mockQueue.add).toHaveBeenCalledWith(
        RECORD_CLICK_JOB,
        samplePayload,
        expect.objectContaining({
          attempts: 3,
          removeOnComplete: 1000,
          removeOnFail: 5000,
        }),
      );
    });

    it('should increment enqueueFailureCount and log an error when queue.add rejects', async () => {
      const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation();
      mockQueue.add.mockRejectedValue(new Error('Redis connection refused'));
      mockQueue.getJobCounts.mockResolvedValue({ waiting: 0, active: 0, failed: 0 });

      await expect(service.trackClick(samplePayload)).rejects.toThrow(
        'Redis connection refused',
      );

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          'Failed to enqueue click for link link-1 (total enqueue failures: 1)',
        ),
        expect.any(String),
      );

      const health = await service.getQueueHealth();
      expect(health.enqueueFailures).toBe(1);
    });

    it('should reject and count failure if queue.add hangs past the 1000ms timeout', async () => {
      jest.useFakeTimers();
      const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation();

      // Never-resolving promise simulates a stalled Redis/BullMQ connection
      mockQueue.add.mockImplementation(() => new Promise(() => {}));
      mockQueue.getJobCounts.mockResolvedValue({ waiting: 0, active: 0, failed: 0 });

      const expectation = expect(service.trackClick(samplePayload)).rejects.toThrow(
        'Analytics queue enqueue timed out',
      );

      await jest.advanceTimersByTimeAsync(1000);
      await expectation;

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('total enqueue failures: 1'),
        expect.any(String),
      );

      const health = await service.getQueueHealth();
      expect(health.enqueueFailures).toBe(1);
    });
  });

  describe('getQueueHealth()', () => {
    it('should return queue counts when BullMQ is reachable', async () => {
      mockQueue.getJobCounts.mockResolvedValue({
        waiting: 4,
        active: 2,
        failed: 1,
      });

      const health = await service.getQueueHealth();

      expect(health).toEqual({
        status: 'up',
        waiting: 4,
        active: 2,
        failed: 1,
        enqueueFailures: 0,
      });
    });

    it('should return status down when BullMQ throws', async () => {
      mockQueue.getJobCounts.mockRejectedValue(new Error('Queue timeout'));

      const health = await service.getQueueHealth();

      expect(health).toEqual({
        status: 'down',
        error: 'Queue timeout',
        enqueueFailures: 0,
      });
    });
  });

  describe('getLinkAnalytics() ownership & aggregation', () => {
    it('throws NotFoundException when link is missing or owned by another user', async () => {
      mockPrismaService.link.findFirst.mockResolvedValue(null);

      await expect(service.getLinkAnalytics('link-1', 'attacker-id')).rejects.toThrow(
        NotFoundException,
      );

      expect(mockPrismaService.link.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'link-1', userId: 'attacker-id' },
        }),
      );
      expect(mockPrismaService.click.groupBy).not.toHaveBeenCalled();
    });

    it('returns summary and uniqueVisitors from SQL COUNT(DISTINCT) for link owner', async () => {
      mockPrismaService.link.findFirst.mockResolvedValue({
        id: 'link-1',
        shortCode: 'abc',
        originalUrl: 'https://example.com',
        title: 'Example',
        clicksCount: 12,
        createdAt: new Date(),
      });
      mockPrismaService.click.groupBy.mockResolvedValue([]);
      mockPrismaService.$queryRaw.mockResolvedValue([{ count: 5 }]);

      const result = await service.getLinkAnalytics('link-1', 'owner-id');

      expect(result.summary).toEqual({ totalClicks: 12, uniqueVisitors: 5 });
    });
  });

  describe('getTimeSeriesAnalytics() ownership & bounds', () => {
    it('throws NotFoundException for non-owner', async () => {
      mockPrismaService.link.findFirst.mockResolvedValue(null);

      await expect(
        service.getTimeSeriesAnalytics('link-1', 'attacker-id', 7),
      ).rejects.toThrow(NotFoundException);
    });

    it('clamps days between 1 and 90', async () => {
      mockPrismaService.link.findFirst.mockResolvedValue({ id: 'link-1' });
      mockPrismaService.click.findMany.mockResolvedValue([]);

      const series = await service.getTimeSeriesAnalytics('link-1', 'owner-id', 999);
      expect(series).toHaveLength(90);
    });
  });
});
