import type { Request } from 'express';

export function parseCookieHeader(header?: string): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!header) return cookies;

  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;

    const key = part.slice(0, idx).trim();
    const rawValue = part.slice(idx + 1).trim();
    if (!key) continue;

    try {
      cookies[key] = decodeURIComponent(rawValue);
    } catch {
      cookies[key] = rawValue;
    }
  }

  return cookies;
}

export function getRequestCookie(req: Request | undefined, name: string): string | null {
  if (!req) return null;

  const parsedCookies = (req as Request & { cookies?: Record<string, string> }).cookies;
  if (parsedCookies && typeof parsedCookies[name] === 'string') {
    return parsedCookies[name];
  }

  const fromHeader = parseCookieHeader(req.headers?.cookie)[name];
  return fromHeader ?? null;
}

export function parseDurationToMs(duration: string, fallbackMs: number): number {
  const match = duration.trim().match(/^(\d+)([smhd])$/);
  if (!match) return fallbackMs;

  const value = Number(match[1]);
  const unit = match[2];
  const multipliers: Record<string, number> = {
    s: 1000,
    m: 60 * 1000,
    h: 60 * 60 * 1000,
    d: 24 * 60 * 60 * 1000,
  };

  return value * multipliers[unit];
}
