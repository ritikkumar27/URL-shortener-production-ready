import { Reflector } from '@nestjs/core';
import { AppThrottlerGuard } from './app-throttler.guard';

describe('AppThrottlerGuard', () => {
  let guard: AppThrottlerGuard;

  beforeEach(() => {
    guard = new AppThrottlerGuard([] as any, {} as any, new Reflector());
  });

  it('tracks authenticated requests by user ID rather than IP', async () => {
    const tracker = await (guard as any).getTracker({
      user: { id: 'user-42' },
      ip: '203.0.113.5',
      headers: { 'x-forwarded-for': '1.2.3.4' },
    });

    expect(tracker).toBe('user:user-42');
  });

  it('tracks anonymous requests by req.ip and ignores spoofable forwarding headers', async () => {
    const tracker = await (guard as any).getTracker({
      ip: '198.51.100.10',
      headers: {
        'x-forwarded-for': '1.2.3.4',
        'cf-connecting-ip': '5.6.7.8',
      },
    });

    expect(tracker).toBe('ip:198.51.100.10');
  });

  it('falls back to socket.remoteAddress if req.ip is absent', async () => {
    const tracker = await (guard as any).getTracker({
      socket: { remoteAddress: '127.0.0.1' },
      headers: {},
    });

    expect(tracker).toBe('ip:127.0.0.1');
  });
});
