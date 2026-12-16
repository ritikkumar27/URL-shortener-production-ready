import { Controller, Get, HttpStatus, Res } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import type { Response } from 'express';
import { Public } from '../../common/decorators/public.decorator';
import { PrismaService } from '../../database/prisma.service';
import { RedisService } from '../redis/redis.service';
import { AnalyticsService } from '../analytics/analytics.service';

@ApiTags('Health')
@Public()
@SkipThrottle()
@Controller('api/v1/health')
export class HealthController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redisService: RedisService,
    private readonly analyticsService: AnalyticsService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Check PostgreSQL, Redis, and Analytics Queue readiness' })
  async check(@Res() res: Response) {
    const [postgresUp, redisUp] = await Promise.all([
      this.checkPostgres(),
      this.redisService.isHealthy(),
    ]);

    const queue = redisUp
      ? await this.analyticsService.getQueueHealth()
      : { status: 'down', error: 'Redis is unavailable' };

    const status = !postgresUp ? 'error' : !redisUp ? 'degraded' : 'ok';
    const httpStatus = postgresUp ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE;

    return res.status(httpStatus).json({
      status,
      timestamp: new Date().toISOString(),
      dependencies: {
        postgres: postgresUp ? 'up' : 'down',
        redis: redisUp ? 'up' : 'down',
        analyticsQueue: queue,
      },
    });
  }

  private async checkPostgres(): Promise<boolean> {
    try {
      await this.prisma.$queryRaw`SELECT 1`;
      return true;
    } catch {
      return false;
    }
  }
}
