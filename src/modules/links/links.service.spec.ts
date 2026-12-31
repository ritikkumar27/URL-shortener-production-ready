import { Test, TestingModule } from '@nestjs/testing';
import { LinksService } from './links.service';
import { PrismaService } from '../../database/prisma.service';
import { RedisService } from '../redis/redis.service';
import { ConfigService } from '@nestjs/config';
import { ConflictException, ForbiddenException, GoneException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import * as argon2 from 'argon2';


// creating fake version of dependencies

const mockPrismaService = {
    link: {
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
        count: jest.fn(),
    }
}

const mockRedisService = {
    setCachedLink: jest.fn(),
    getCachedLink: jest.fn(),
    invalidateCachedLink: jest.fn().mockResolvedValue(true),
}


const mockConfigService = {
    get: jest.fn((key: string, defaultValue?: unknown) =>
        key === 'BASE_URL' ? 'http://localhost:3000' : defaultValue,
    ),
}

describe('LinksService', () => {
    let service: LinksService;
    let prisma: typeof mockPrismaService;
    let redis: typeof mockRedisService;

    beforeEach(async () => {
        //mini nest js environment specifically for this test
        
        const module: TestingModule = await Test.createTestingModule({
            providers: [
                LinksService,
                {provide: PrismaService, useValue: mockPrismaService},
                {provide: RedisService, useValue: mockRedisService},
                {provide: ConfigService, useValue: mockConfigService},
            ],
        }).compile();

        // grabbing instances
        service = module.get<LinksService>(LinksService);
        prisma = module.get(PrismaService);
        redis = module.get(RedisService);


        // clring historuy of mock fxn before every test
        jest.clearAllMocks();
        redis.invalidateCachedLink.mockResolvedValue(true);
    });

    it('should be defined', () => {
        expect(service).toBeDefined();
    });



    describe('create()', () => {
        it('should successfully create a new link with a custom code', async () => {
            const createDto = {
                originalUrl: 'https://google.com',
                customCode: 'my-custom-code',
            };
            const dbLink = {
                id: '123',
                originalUrl: 'https://google.com/', 
                shortCode: 'my-custom-code',
                isActive: true,
                passwordHash: null,
                expiresAt: null
            };
            
            const expectedLink = {
                id: '123',
                originalUrl: 'https://google.com/', 
                shortCode: 'my-custom-code',
                shortUrl: 'http://localhost:3000/my-custom-code',
                isActive: true,
                expiresAt: null
            };
            prisma.link.findUnique.mockResolvedValue(null); 
            prisma.link.create.mockResolvedValue(dbLink);
            const result = await service.create(createDto);
            expect(result).toEqual(expectedLink);
            expect(prisma.link.findUnique).toHaveBeenCalledWith({
                where: { shortCode: 'my-custom-code' }
            });
            expect(redis.setCachedLink).toHaveBeenCalledWith('my-custom-code', {
                id: '123',
                originalUrl: 'https://google.com/',
                isActive: true,
                expiresAt: null,
                isProtected: false,
            });
        });

        it('should throw ConflictException if custom code is already taken', async () => {
            const createDto = {
                originalUrl: 'https://google.com',
                customCode: 'existing-code',
            };
            
            prisma.link.findUnique.mockResolvedValue({ id: '456', shortCode: 'existing-code' });
            await expect(service.create(createDto)).rejects.toThrow(ConflictException);
            
            expect(prisma.link.create).not.toHaveBeenCalled();
            expect(redis.setCachedLink).not.toHaveBeenCalled();
        });

    });


    describe('resolveShortCode()', () => {
        it('should return from cache immediately on a Cache Hit', async () => {
            redis.getCachedLink.mockResolvedValue({
                id: '999',
                originalUrl: 'https://github.com',
                isActive: true,
                expiresAt: null,
               isProtected: false,
            });


            const result = await service.resolveShortCode('my-code');

            expect(result.originalUrl).toBe('https://github.com');


            expect(prisma.link.findUnique).not.toHaveBeenCalled();
        });


        it('should query the database on a Cache Miss, and then save to cache', async () => {

            redis.getCachedLink.mockResolvedValue(null);

            prisma.link.findUnique.mockResolvedValue({
                id: '888',
                originalUrl: 'https://nestjs.com',
                shortCode: 'nest-code',
                isActive: true,
                passwordHash: null,
                expiresAt: null,
            });

            const result = await service.resolveShortCode('nest-code');

            expect(result.originalUrl).toBe('https://nestjs.com');
            

            expect(prisma.link.findUnique).toHaveBeenCalledWith({
                where: { shortCode: 'nest-code' }
            });
            

            expect(redis.setCachedLink).toHaveBeenCalledWith('nest-code', expect.any(Object));
        });

                it('should throw UnauthorizedException if link is protected and no password provided (cache hit)', async () => {
            redis.getCachedLink.mockResolvedValue({ 
                id: '999', 
                originalUrl: 'https://test.com', 
                isActive: true, 
                expiresAt: null, 
                isProtected: true 
            });
            await expect(service.resolveShortCode('my-code')).rejects.toThrow('Password required');
        });

        it('should throw UnauthorizedException if link is protected and no password provided (cache miss)', async () => {
            redis.getCachedLink.mockResolvedValue(null);
            prisma.link.findUnique.mockResolvedValue({ 
                id: '888', 
                shortCode: 'test', 
                originalUrl: 'https://test.com', 
                isActive: true, 
                passwordHash: 'hashed-password', 
                expiresAt: null 
            });
            await expect(service.resolveShortCode('test')).rejects.toThrow('Password required');
        });

        it('should reject wrong passwords and allow correct passwords on protected links (cache hit & miss)', async () => {
            const passwordHash = await argon2.hash('secret123');

            // Cache hit path
            redis.getCachedLink.mockResolvedValue({
                id: '999',
                originalUrl: 'https://protected.com/',
                isActive: true,
                expiresAt: null,
                isProtected: true,
            });
            prisma.link.findUnique.mockResolvedValue({
                id: '999',
                shortCode: 'prot',
                originalUrl: 'https://protected.com/',
                isActive: true,
                passwordHash,
                expiresAt: null,
            });

            await expect(service.resolveShortCode('prot', 'wrong-pass')).rejects.toThrow(
                UnauthorizedException,
            );
            await expect(service.resolveShortCode('prot', 'secret123')).resolves.toEqual({
                id: '999',
                originalUrl: 'https://protected.com/',
            });

            // Cache miss path
            redis.getCachedLink.mockResolvedValue(null);
            await expect(service.resolveShortCode('prot', 'wrong-pass')).rejects.toThrow(
                UnauthorizedException,
            );
            await expect(service.resolveShortCode('prot', 'secret123')).resolves.toEqual({
                id: '999',
                originalUrl: 'https://protected.com/',
            });
        });

        it('should throw GoneException for deactivated or expired links', async () => {
            redis.getCachedLink.mockResolvedValue({
                id: 'inactive-1',
                originalUrl: 'https://example.com/',
                isActive: false,
                expiresAt: null,
                isProtected: false,
            });

            await expect(service.resolveShortCode('dead')).rejects.toThrow(GoneException);

            redis.getCachedLink.mockResolvedValue({
                id: 'expired-1',
                originalUrl: 'https://example.com/',
                isActive: true,
                expiresAt: new Date(Date.now() - 60_000).toISOString(),
                isProtected: false,
            });

            await expect(service.resolveShortCode('old')).rejects.toThrow(GoneException);
            expect(redis.invalidateCachedLink).toHaveBeenCalledWith('old');
        });

    });

    describe('update()', () => {
        it('validates and persists updated originalUrl and invalidates cache', async () => {
            prisma.link.findFirst.mockResolvedValue({
                id: 'link-u1',
                shortCode: 'upd1',
                originalUrl: 'https://old.com/',
                isActive: true,
                passwordHash: 'secret-hash',
                expiresAt: null,
            });
            prisma.link.update.mockResolvedValue({
                id: 'link-u1',
                shortCode: 'upd1',
                originalUrl: 'https://new.com/',
                isActive: true,
                passwordHash: 'secret-hash',
                expiresAt: null,
            });

            const updated = await service.update(
                'link-u1',
                { originalUrl: 'https://new.com' },
                'user-1',
            );

            expect(prisma.link.update).toHaveBeenCalledWith(
                expect.objectContaining({
                    where: { id: 'link-u1' },
                    data: expect.objectContaining({ originalUrl: 'https://new.com/' }),
                }),
            );
            expect(redis.invalidateCachedLink).toHaveBeenCalledWith('upd1');
            expect(updated).not.toHaveProperty('passwordHash');
            expect(updated.shortUrl).toBe('http://localhost:3000/upd1');
        });
    });

    describe('cache invalidation failure resilience', () => {
        it('should bypass stale Redis cache and read from DB after invalidateCachedLink fails on update()', async () => {
            prisma.link.findFirst.mockResolvedValue({
                id: 'link-1',
                shortCode: 'abc123',
                originalUrl: 'https://old-url.com/',
                isActive: true,
                passwordHash: null,
                expiresAt: null,
            });
            prisma.link.update.mockResolvedValue({
                id: 'link-1',
                shortCode: 'abc123',
                originalUrl: 'https://new-url.com/',
                isActive: true,
                passwordHash: null,
                expiresAt: null,
            });
            redis.invalidateCachedLink.mockResolvedValueOnce(false);

            await service.update('link-1', { originalUrl: 'https://new-url.com' });

            // Even if Redis still holds the old value, resolveShortCode must skip getCachedLink
            redis.getCachedLink.mockResolvedValue({
                id: 'link-1',
                originalUrl: 'https://old-url.com/',
                isActive: true,
                expiresAt: null,
                isProtected: false,
            });
            prisma.link.findUnique.mockResolvedValue({
                id: 'link-1',
                shortCode: 'abc123',
                originalUrl: 'https://new-url.com/',
                isActive: true,
                passwordHash: null,
                expiresAt: null,
            });
            redis.invalidateCachedLink.mockResolvedValueOnce(true);

            const resolved = await service.resolveShortCode('abc123');

            expect(resolved.originalUrl).toBe('https://new-url.com/');
            expect(redis.getCachedLink).not.toHaveBeenCalled();
            expect(prisma.link.findUnique).toHaveBeenCalledWith({
                where: { shortCode: 'abc123' },
            });
        });

        it('should throw NotFoundException after invalidateCachedLink fails on remove()', async () => {
            prisma.link.findFirst.mockResolvedValue({
                id: 'link-2',
                shortCode: 'del123',
                originalUrl: 'https://example.com/',
                isActive: true,
                passwordHash: null,
                expiresAt: null,
            });
            prisma.link.delete.mockResolvedValue({ id: 'link-2' });
            redis.invalidateCachedLink.mockResolvedValueOnce(false);

            await service.remove('link-2');

            prisma.link.findUnique.mockResolvedValue(null);
            redis.invalidateCachedLink.mockResolvedValueOnce(true);

            await expect(service.resolveShortCode('del123')).rejects.toThrow(NotFoundException);
            expect(redis.getCachedLink).not.toHaveBeenCalled();
        });
    });

    describe('abuse controls (anonymous expiry & user quota)', () => {
        it('assigns a default 30-day expiresAt when creating an anonymous link without expiresAt', async () => {
            const before = Date.now();
            prisma.link.findUnique.mockResolvedValue(null);
            prisma.link.create.mockImplementation(async ({ data }) => ({
                id: 'anon-1',
                ...data,
                isActive: true,
            }));

            await service.create({
                originalUrl: 'https://example.com',
                customCode: 'anon-link',
            });

            const createCall = prisma.link.create.mock.calls[0][0];
            expect(createCall.data.userId).toBeNull();
            expect(createCall.data.expiresAt).toBeInstanceOf(Date);

            const expectedMin = before + 29 * 24 * 60 * 60 * 1000;
            expect(createCall.data.expiresAt.getTime()).toBeGreaterThan(expectedMin);
        });

        it('keeps expiresAt null for authenticated users when no expiresAt is provided', async () => {
            prisma.link.count.mockResolvedValue(5);
            prisma.link.findUnique.mockResolvedValue(null);
            prisma.link.create.mockImplementation(async ({ data }) => ({
                id: 'user-link-1',
                ...data,
                isActive: true,
            }));

            await service.create(
                { originalUrl: 'https://example.com', customCode: 'auth-link' },
                'user-1',
            );

            const createCall = prisma.link.create.mock.calls[0][0];
            expect(createCall.data.userId).toBe('user-1');
            expect(createCall.data.expiresAt).toBeNull();
        });

        it('throws ForbiddenException when an authenticated user exceeds MAX_LINKS_PER_USER', async () => {
            prisma.link.count.mockResolvedValue(500);

            await expect(
                service.create({ originalUrl: 'https://example.com' }, 'user-1'),
            ).rejects.toThrow(ForbiddenException);

            expect(prisma.link.create).not.toHaveBeenCalled();
        });
    });

   
});

