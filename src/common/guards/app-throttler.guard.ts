import { Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';

/**
 * Tracks rate-limit quotas by authenticated user ID when available,
 * falling back to the Express-resolved client IP for anonymous traffic.
 */
@Injectable()
export class AppThrottlerGuard extends ThrottlerGuard {
  protected async getTracker(req: Record<string, any>): Promise<string> {
    if (req.user?.id) {
      return `user:${req.user.id}`;
    }

    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    return `ip:${ip}`;
  }
}
