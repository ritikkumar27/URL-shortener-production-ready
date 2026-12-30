import {
  Injectable,
  ConflictException,
  UnauthorizedException,
  Logger,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as argon2 from 'argon2';
import { PrismaService } from '../../database/prisma.service';
import { RegisterDto, LoginDto, RefreshTokenDto } from './dto/auth.dto';
import { JwtPayload } from './strategies/jwt.strategy';

import * as crypto from 'crypto';
import { RedisService } from '../redis/redis.service';

interface RefreshTokenPayload extends JwtPayload {
  familyId: string;
  jti: string;
}



@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly redisService: RedisService,
  ) {}

  async register(dto: RegisterDto) {
    const existing = await this.prisma.user.findUnique({
      where: { email: dto.email },
    });

    if (existing) {
      throw new ConflictException('An account with this email already exists');
    }

    const passwordHash = await argon2.hash(dto.password);

    const user = await this.prisma.user.create({
      data: {
        email: dto.email,
        passwordHash,
        name: dto.name ?? null,
      },
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        createdAt: true,
      },
    });

    const tokens = await this.generateTokens({
      sub: user.id,
      email: user.email,
      role: user.role,
    });

    return { user, ...tokens };
  }

  async login(dto: LoginDto) {
    const user = await this.prisma.user.findUnique({
      where: { email: dto.email },
    });

    if (!user) {
      throw new UnauthorizedException('Invalid email or password');
    }

    const isPasswordValid = await argon2.verify(user.passwordHash, dto.password);
    if (!isPasswordValid) {
      throw new UnauthorizedException('Invalid email or password');
    }

    const tokens = await this.generateTokens({
      sub: user.id,
      email: user.email,
      role: user.role,
    });

    return {
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
      },
      ...tokens,
    };
  }

    async refreshToken(dto: RefreshTokenDto) {
    const token = dto.refreshToken;
    if (!token) {
      throw new UnauthorizedException('Refresh token is required');
    }

    let decoded: RefreshTokenPayload;
    try {
      const refreshSecret = this.getSecret('JWT_REFRESH_SECRET', 'default_refresh_secret');
      decoded = this.jwtService.verify<RefreshTokenPayload>(token, {
        secret: refreshSecret,
      });
    } catch {
      throw new UnauthorizedException('Invalid or expired refresh token');
    }

    if (!decoded.familyId || !decoded.jti) {
      throw new UnauthorizedException('Invalid refresh token format');
    }

    const storedHash = await this.redisService.getRefreshTokenHash(
      decoded.sub,
      decoded.familyId,
    );

    if (!storedHash) {
      throw new UnauthorizedException('Refresh token has been revoked');
    }

    const incomingHash = this.hashToken(token);

    if (!this.timingSafeCompare(storedHash, incomingHash)) {
      this.logger.warn(
        `Refresh token reuse detected for user ${decoded.sub} (family ${decoded.familyId}). Revoking session.`,
      );
      await this.redisService.revokeRefreshFamily(decoded.sub, decoded.familyId);
      throw new UnauthorizedException('Refresh token reuse detected. Please log in again.');
    }

    const user = await this.prisma.user.findUnique({
      where: { id: decoded.sub },
    });

    if (!user) {
      await this.redisService.revokeRefreshFamily(decoded.sub, decoded.familyId);
      throw new UnauthorizedException('User no longer exists');
    }

    return this.generateTokens(
      { sub: user.id, email: user.email, role: user.role },
      decoded.familyId,
    );
  }

  async logout(dto: RefreshTokenDto) {
    const token = dto.refreshToken;
    if (!token) {
      return { message: 'Logged out successfully' };
    }

    try {
      const refreshSecret = this.getSecret('JWT_REFRESH_SECRET', 'default_refresh_secret');
      const decoded = this.jwtService.verify<RefreshTokenPayload>(token, {
        secret: refreshSecret,
        ignoreExpiration: true,
      });

      if (decoded.sub && decoded.familyId) {
        await this.redisService.revokeRefreshFamily(decoded.sub, decoded.familyId);
      }
    } catch {
      // Ignore invalid tokens on logout so we don't leak token state
    }

    return { message: 'Logged out successfully' };
  }

  private async generateTokens(payload: JwtPayload, existingFamilyId?: string) {
    const accessSecret = this.getSecret('JWT_SECRET', 'default_secret');
    const refreshSecret = this.getSecret('JWT_REFRESH_SECRET', 'default_refresh_secret');
    const accessExpiry = this.configService.get<string>('JWT_EXPIRES_IN', '15m');
    const refreshExpiry = this.configService.get<string>('JWT_REFRESH_EXPIRES_IN', '7d');

    const familyId = existingFamilyId ?? crypto.randomUUID();
    const refreshPayload: RefreshTokenPayload = {
      ...payload,
      familyId,
      jti: crypto.randomUUID(),
    };

    const [accessToken, refreshToken] = await Promise.all([
      this.jwtService.signAsync(payload, {
        secret: accessSecret,
        expiresIn: accessExpiry as any,
      }),
      this.jwtService.signAsync(refreshPayload, {
        secret: refreshSecret,
        expiresIn: refreshExpiry as any,
      }),
    ]);

    const ttlSeconds = this.parseExpiryToSeconds(refreshExpiry);
    await this.redisService.setRefreshTokenHash(
      payload.sub,
      familyId,
      this.hashToken(refreshToken),
      ttlSeconds,
    );

    return {
      accessToken,
      refreshToken,
      expiresIn: accessExpiry,
    };
  }

  private getSecret(key: string, testFallback: string): string {
    const value = this.configService.get<string>(key, testFallback);
    const isProd = this.configService.get<string>('NODE_ENV') === 'production';
    if (isProd && (!value || value === testFallback)) {
      throw new Error(`${key} must be explicitly configured in production`);
    }
    return value;
  }

  private hashToken(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
  }

  private timingSafeCompare(a: string, b: string): boolean {
    const bufA = Buffer.from(a);
    const bufB = Buffer.from(b);
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
  }

  private parseExpiryToSeconds(expiry: string): number {
    const match = expiry.trim().match(/^(\d+)([smhd])$/);
    if (!match) return 7 * 24 * 60 * 60;
    const value = Number(match[1]);
    const unit = match[2];
    const multipliers: Record<string, number> = {
      s: 1,
      m: 60,
      h: 3600,
      d: 86400,
    };
    return value * multipliers[unit];
  }
}