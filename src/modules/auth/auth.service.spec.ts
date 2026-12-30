import { ConflictException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test, TestingModule } from '@nestjs/testing';
import * as argon2 from 'argon2';
import * as crypto from 'crypto';
import { PrismaService } from '../../database/prisma.service';
import { RedisService } from '../redis/redis.service';
import { AuthService } from './auth.service';

const mockPrismaService = {
  user: {
    findUnique: jest.fn(),
    create: jest.fn(),
  },
};

const mockJwtService = {
  signAsync: jest.fn(),
  verify: jest.fn(),
};

const mockConfigService = {
  get: jest.fn((_key: string, defaultValue?: unknown) => defaultValue),
};

const mockRedisService = {
  setRefreshTokenHash: jest.fn(),
  getRefreshTokenHash: jest.fn(),
  revokeRefreshFamily: jest.fn(),
};

const sha256 = (value: string) =>
  crypto.createHash('sha256').update(value).digest('hex');

describe('AuthService', () => {
  let service: AuthService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: PrismaService, useValue: mockPrismaService },
        { provide: JwtService, useValue: mockJwtService },
        { provide: ConfigService, useValue: mockConfigService },
        { provide: RedisService, useValue: mockRedisService },
      ],
    }).compile();

    service = module.get<AuthService>(AuthService);
    jest.clearAllMocks();
  });

  describe('register()', () => {
    it('hashes password with Argon2, creates user, and stores refresh token family in Redis', async () => {
      mockPrismaService.user.findUnique.mockResolvedValue(null);
      mockPrismaService.user.create.mockResolvedValue({
        id: 'user-1',
        email: 'ritik@example.com',
        name: 'Ritik',
        role: 'USER',
        createdAt: new Date(),
      });
      mockJwtService.signAsync
        .mockResolvedValueOnce('access-tok')
        .mockResolvedValueOnce('refresh-tok');

      const result = await service.register({
        email: 'ritik@example.com',
        password: 'StrongPassword123!',
        name: 'Ritik',
      });

      const createArg = mockPrismaService.user.create.mock.calls[0][0];
      expect(createArg.data.passwordHash).toMatch(/^\$argon2/);
      expect(mockRedisService.setRefreshTokenHash).toHaveBeenCalledWith(
        'user-1',
        expect.any(String),
        sha256('refresh-tok'),
        7 * 24 * 60 * 60,
      );
      expect(result.accessToken).toBe('access-tok');
      expect(result.refreshToken).toBe('refresh-tok');
    });

    it('throws ConflictException if email already exists', async () => {
      mockPrismaService.user.findUnique.mockResolvedValue({ id: 'user-1' });

      await expect(
        service.register({ email: 'ritik@example.com', password: 'Password123!' }),
      ).rejects.toThrow(ConflictException);
    });
  });

  describe('login()', () => {
    it('issues access & refresh tokens when password matches', async () => {
      const hash = await argon2.hash('CorrectPassword123!');
      mockPrismaService.user.findUnique.mockResolvedValue({
        id: 'user-1',
        email: 'ritik@example.com',
        name: 'Ritik',
        passwordHash: hash,
        role: 'USER',
      });
      mockJwtService.signAsync
        .mockResolvedValueOnce('access-login')
        .mockResolvedValueOnce('refresh-login');

      const result = await service.login({
        email: 'ritik@example.com',
        password: 'CorrectPassword123!',
      });

      expect(result.user.email).toBe('ritik@example.com');
      expect(result.accessToken).toBe('access-login');
      expect(mockRedisService.setRefreshTokenHash).toHaveBeenCalledTimes(1);
    });

    it('rejects invalid passwords', async () => {
      const hash = await argon2.hash('CorrectPassword123!');
      mockPrismaService.user.findUnique.mockResolvedValue({
        id: 'user-1',
        email: 'ritik@example.com',
        passwordHash: hash,
        role: 'USER',
      });

      await expect(
        service.login({ email: 'ritik@example.com', password: 'WrongPassword!' }),
      ).rejects.toThrow(UnauthorizedException);
    });
  });

  describe('refreshToken()', () => {
    it('rotates tokens within the same family when incoming token hash matches Redis', async () => {
      mockJwtService.verify.mockReturnValue({
        sub: 'user-1',
        email: 'ritik@example.com',
        role: 'USER',
        familyId: 'fam-1',
        jti: 'jti-1',
      });
      mockRedisService.getRefreshTokenHash.mockResolvedValue(sha256('old-refresh'));
      mockPrismaService.user.findUnique.mockResolvedValue({
        id: 'user-1',
        email: 'ritik@example.com',
        role: 'USER',
      });
      mockJwtService.signAsync
        .mockResolvedValueOnce('new-access')
        .mockResolvedValueOnce('new-refresh');

      const result = await service.refreshToken({ refreshToken: 'old-refresh' });

      expect(result.accessToken).toBe('new-access');
      expect(result.refreshToken).toBe('new-refresh');
      expect(mockRedisService.setRefreshTokenHash).toHaveBeenCalledWith(
        'user-1',
        'fam-1',
        sha256('new-refresh'),
        7 * 24 * 60 * 60,
      );
    });

    it('detects refresh token reuse, revokes the entire family, and throws UnauthorizedException', async () => {
      mockJwtService.verify.mockReturnValue({
        sub: 'user-1',
        email: 'ritik@example.com',
        role: 'USER',
        familyId: 'fam-1',
        jti: 'jti-stale',
      });
      mockRedisService.getRefreshTokenHash.mockResolvedValue(sha256('newer-rotated-token'));

      await expect(
        service.refreshToken({ refreshToken: 'replayed-old-token' }),
      ).rejects.toThrow('Refresh token reuse detected');

      expect(mockRedisService.revokeRefreshFamily).toHaveBeenCalledWith('user-1', 'fam-1');
      expect(mockJwtService.signAsync).not.toHaveBeenCalled();
    });

    it('rejects already-revoked refresh token families', async () => {
      mockJwtService.verify.mockReturnValue({
        sub: 'user-1',
        familyId: 'fam-revoked',
        jti: 'jti-1',
      });
      mockRedisService.getRefreshTokenHash.mockResolvedValue(null);

      await expect(
        service.refreshToken({ refreshToken: 'revoked-token' }),
      ).rejects.toThrow('Refresh token has been revoked');
    });
  });

  describe('logout()', () => {
    it('revokes the token family even if the refresh token is expired', async () => {
      mockJwtService.verify.mockReturnValue({
        sub: 'user-1',
        familyId: 'fam-1',
        jti: 'jti-1',
      });

      const res = await service.logout({ refreshToken: 'expired-refresh-token' });

      expect(mockJwtService.verify).toHaveBeenCalledWith(
        'expired-refresh-token',
        expect.objectContaining({ ignoreExpiration: true }),
      );
      expect(mockRedisService.revokeRefreshFamily).toHaveBeenCalledWith('user-1', 'fam-1');
      expect(res).toEqual({ message: 'Logged out successfully' });
    });
  });
});
