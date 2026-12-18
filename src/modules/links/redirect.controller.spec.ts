import { HttpStatus, Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import type { Request, Response } from 'express';
import { RedirectController } from './redirect.controller';
import { LinksService } from './links.service';
import { AnalyticsService } from '../analytics/analytics.service';

const mockLinksService = {
  resolveShortCode: jest.fn(),
};

const mockAnalyticsService = {
  trackClick: jest.fn(),
};

describe('RedirectController', () => {
  let controller: RedirectController;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [RedirectController],
      providers: [
        { provide: LinksService, useValue: mockLinksService },
        { provide: AnalyticsService, useValue: mockAnalyticsService },
      ],
    }).compile();

    controller = module.get<RedirectController>(RedirectController);
    jest.clearAllMocks();
  });

  it('should still send a 302 redirect and log a warning when analytics enqueue rejects', async () => {
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation();

    mockLinksService.resolveShortCode.mockResolvedValue({
      id: 'link-123',
      originalUrl: 'https://nestjs.com/',
    });
    mockAnalyticsService.trackClick.mockRejectedValue(
      new Error('Analytics queue enqueue timed out'),
    );

    const req = {
      headers: { 'user-agent': 'jest-test' },
      ip: '127.0.0.1',
      socket: { remoteAddress: '127.0.0.1' },
    } as unknown as Request;

    const res = {
      redirect: jest.fn().mockReturnThis(),
      status: jest.fn().mockReturnThis(),
      send: jest.fn().mockReturnThis(),
    } as unknown as Response;

    await controller.redirect('nest', res, req);
    await new Promise((resolve) => setImmediate(resolve));

    expect(res.redirect).toHaveBeenCalledWith(HttpStatus.FOUND, 'https://nestjs.com/');
    expect(mockAnalyticsService.trackClick).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('Click analytics dropped for link link-123'),
    );

    warnSpy.mockRestore();
  });

  it('uses req.ip and ignores spoofable x-forwarded-for / cf-connecting-ip headers', async () => {
    mockLinksService.resolveShortCode.mockResolvedValue({
      id: 'link-456',
      originalUrl: 'https://example.com/',
    });
    mockAnalyticsService.trackClick.mockResolvedValue(undefined);

    const req = {
      headers: {
        'user-agent': 'jest-test',
        'x-forwarded-for': '1.2.3.4',
        'cf-connecting-ip': '5.6.7.8',
      },
      ip: '198.51.100.10',
      socket: { remoteAddress: '127.0.0.1' },
    } as unknown as Request;

    const res = {
      redirect: jest.fn().mockReturnThis(),
      status: jest.fn().mockReturnThis(),
      send: jest.fn().mockReturnThis(),
    } as unknown as Response;

    await controller.redirect('ex', res, req);

    expect(mockAnalyticsService.trackClick).toHaveBeenCalledWith(
      expect.objectContaining({
        linkId: 'link-456',
        ip: '198.51.100.10',
      }),
    );
  });
});
