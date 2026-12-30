import {
    Injectable,
    NotFoundException,
    ConflictException,
    Logger,
    InternalServerErrorException,
    GoneException,
    UnauthorizedException,
    BadRequestException,
    ForbiddenException,
} from '@nestjs/common';

import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { CreateLinkDto } from './dto/links.dto';
import { UpdateLinkDto } from './dto/links.dto';
import { generateShortCode, isReservedSlug } from '../../utils/base62.util';
import { validateTargetUrl } from '../../utils/url-validator';
import * as crypto from 'crypto';
import * as argon2 from 'argon2';
import { RedisService } from '../redis/redis.service';
import { ConfigService } from '@nestjs/config';

@Injectable()
export class LinksService {
  private readonly logger = new Logger(LinksService.name);
  private readonly baseUrl: string;
  private readonly anonymousLinkTtlDays: number;
  private readonly maxLinksPerUser: number;
  private readonly staleCacheCodes = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly redisService: RedisService,
    private readonly configService: ConfigService
  ) {
    this.baseUrl = this.configService.get<string>('BASE_URL', 'http://localhost:3000');
    const ttlDays = Number(this.configService.get('ANONYMOUS_LINK_TTL_DAYS', 30));
    this.anonymousLinkTtlDays = Number.isFinite(ttlDays) && ttlDays > 0 ? ttlDays : 30;
    const maxLinks = Number(this.configService.get('MAX_LINKS_PER_USER', 500));
    this.maxLinksPerUser = Number.isFinite(maxLinks) && maxLinks > 0 ? maxLinks : 500;
  }

  // functuin i will use to create new entry in database and warm my cache with newly created DB entry
  async create(dto: CreateLinkDto, userId?: string) {
    const validatedUrl = validateTargetUrl(dto.originalUrl);

    if (userId) {
      const userLinkCount = await this.prisma.link.count({
        where: { userId },
      });
      if (userLinkCount >= this.maxLinksPerUser) {
        throw new ForbiddenException(
          `Link quota exceeded (maximum ${this.maxLinksPerUser} links per account)`,
        );
      }
    }

    const defaultAnonymousExpiry = new Date(
      Date.now() + this.anonymousLinkTtlDays * 24 * 60 * 60 * 1000,
    );
    const resolvedExpiresAt = dto.expiresAt
      ? new Date(dto.expiresAt)
      : userId
        ? null
        : defaultAnonymousExpiry;

    let passwordHash: string | null = null;
    if (dto.password) {
      passwordHash = await argon2.hash(dto.password);
    }

    const maxRetries = dto.customCode ? 1 : 5;

    for (let attempt = 0; attempt < maxRetries; attempt++) {
      let shortCode: string;

      if (dto.customCode) {
        if (isReservedSlug(dto.customCode)) {
          throw new BadRequestException(
            `Custom alias '${dto.customCode}' is a reserved system keyword`,
          );
        }

        const existing = await this.prisma.link.findUnique({
          where: { shortCode: dto.customCode },
        });

        if (existing) {
          throw new ConflictException(
            `Custom alias '${dto.customCode}' is already taken`,
          );
        }

        shortCode = dto.customCode;
      } else {
        shortCode = await this.generateUniqueShortCode();
      }

      try {
        const link = await this.prisma.link.create({
          data: {
            userId: userId ?? null,
            shortCode,
            originalUrl: validatedUrl,
            title: dto.title ?? null,
            description: dto.description ?? null,
            expiresAt: resolvedExpiresAt,
            passwordHash: passwordHash,
          },
        });

        await this.redisService.setCachedLink(link.shortCode, {
          id: link.id,
          originalUrl: link.originalUrl,
          isActive: link.isActive,
          expiresAt: link.expiresAt ? link.expiresAt.toISOString() : null,
          isProtected: !!link.passwordHash,
        });

        this.staleCacheCodes.delete(link.shortCode);

        const { passwordHash: _, ...safeLink } = link;
        return safeLink;
      } catch (error) {
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2002'
        ) {
          if (dto.customCode) {
            throw new ConflictException(
              `Custom alias '${dto.customCode}' is already taken`,
            );
          }
          this.logger.warn(
            `Database collision on code '${shortCode}', retrying (attempt ${attempt + 1}/${maxRetries})...`,
          );
          continue;
        }
        throw error;
      }
    }

    throw new InternalServerErrorException(
      'Failed to generate a unique short code. Please retry.',
    );
  }

  // function i will use for getting the original url from shortcode
  async resolveShortCode(shortCode: string, password?: string): Promise<{originalUrl: string, id: string}> {
    const isMarkedStale = this.staleCacheCodes.has(shortCode);
    const cached = isMarkedStale
      ? null
      : await this.redisService.getCachedLink(shortCode);

    //cache hit
    if (cached) {
      this.logger.debug(`Cache hit for '${shortCode}'`);

      if (!cached.isActive) {
        throw new GoneException('This short URL has been deactivated');
      }

      if (cached.expiresAt && new Date(cached.expiresAt) < new Date()) {
        await this.invalidateCacheOrMarkStale(shortCode);
        throw new GoneException('This short URL has expired');
      }

      if(cached.isProtected) {
        if(!password){
          throw new UnauthorizedException('Password required');
        }

        const link = await this.prisma.link.findUnique({where: {shortCode}}  );
        if(!link || !link.passwordHash) {
          throw new InternalServerErrorException('Protected link missing password hash');
        }

        const isValid = await argon2.verify(link.passwordHash, password);
        if(!isValid){
          throw new UnauthorizedException('Invalid Password');
        }
      }

      this.logger.debug(`Cache HIT success for '${shortCode}'`);
      return { originalUrl: cached.originalUrl, id: cached.id };
    }

    //cache miss
    this.logger.debug(`Cache miss for '${shortCode}'`);
    this.logger.debug(`Querying Database for shortCode`);

    const link = await this.prisma.link.findUnique({
      where: { shortCode: shortCode },
    });

    if (!link) {
      if (isMarkedStale) {
        await this.invalidateCacheOrMarkStale(shortCode);
      }
      throw new NotFoundException(`Short Link '${shortCode}' not found`);
    }

    if (!link.isActive) {
      if (isMarkedStale) {
        await this.invalidateCacheOrMarkStale(shortCode);
      }
      throw new GoneException('This short URL has been deactivated');
    }

    if (link.expiresAt && link.expiresAt < new Date()) {
      if (isMarkedStale) {
        await this.invalidateCacheOrMarkStale(shortCode);
      }
      throw new GoneException('This short URL has expired');
    }

    if (link.passwordHash) {
       if (!password) {
         throw new UnauthorizedException('Password required');
       }
       const isValid = await argon2.verify(link.passwordHash, password);
       if (!isValid) {
         throw new UnauthorizedException('Invalid password');
       }
     }

    let canClearStale = true;
    if (isMarkedStale) {
      canClearStale = await this.redisService.invalidateCachedLink(link.shortCode);
    }

    await this.redisService.setCachedLink(link.shortCode, {
      id: link.id,
      originalUrl: link.originalUrl,
      isActive: link.isActive,
      expiresAt: link.expiresAt ? link.expiresAt.toISOString() : null,
      isProtected: !!link.passwordHash,
    });

    if (isMarkedStale && canClearStale) {
      this.staleCacheCodes.delete(link.shortCode);
    }

    return { originalUrl: link.originalUrl, id: link.id };
  }


  //function to use when updating entry details, after updating always it invalidates the cached data of older link
  async update(id: string, dto: UpdateLinkDto, userId?: string) {
    const link = await this.prisma.link.findFirst({
        where: {
            id,
            ...(userId ? {userId} : {}),
        },
    });

    if(!link){
        throw new NotFoundException('Link not found');
    }

    let validatedUrl: string | undefined;
    if (dto.originalUrl) {
      validatedUrl = validateTargetUrl(dto.originalUrl);
    }

    const updated = await this.prisma.link.update({
        where: {id},
        data: {
            ...(validatedUrl !== undefined && {originalUrl: validatedUrl}),
            ...(dto.title !== undefined && {title: dto.title}),
            ...(dto.description !== undefined && {description: dto.description}),
            ...(dto.isActive !== undefined && {isActive: dto.isActive}),
            ...(dto.expiresAt !== undefined && {
                expiresAt: dto.expiresAt ? new Date(dto.expiresAt) : null,
            }),
        },
    });

    await this.invalidateCacheOrMarkStale(link.shortCode);
    const { passwordHash: _, ...safeLink } = updated;
    return safeLink;
  }

  async findOne(id: string, userId?: string){
    const link = await this.prisma.link.findFirst({
        where: {
            id,
            ...(userId ? {userId} : {}),
        },
    });

    if(!link){
        throw new NotFoundException('Link not found');
    }

    const { passwordHash: _, ...safeLink } = link;
    return {
      ...safeLink,
      shortUrl: `${this.baseUrl}/${link.shortCode}`,
    };
  }

  async findAll(userId?: string, page = 1, limit = 10){
    const skip = (page - 1) * limit;

    const [links, total] = await Promise.all([
      this.prisma.link.findMany({
        where: userId ? {userId} : {},
        orderBy: {createdAt: 'desc'},
        skip,
        take: limit,
      }),
      this.prisma.link.count({
        where: userId ? {userId} : {},
      }),
    ]);

    const totalPages = Math.ceil(total/limit);

    return {
      data: links.map((link) => {
        const {passwordHash: _, ...safeLink} = link;
        return {
          ...safeLink,
          shortUrl: `${this.baseUrl}/${link.shortCode}`,
        };
      }),
      meta: {
        total,
        page,
        limit,
        totalPages,
        hasNextPage: page < totalPages,
        hasPrevPage: page > 1,
      },
    };
  }

  async remove(id: string, userId?: string) {
    const link = await this.prisma.link.findFirst({
        where: {
            id,
            ...(userId ? {userId} : {}),
        },
    });

    if(!link){
        throw new NotFoundException('Link not found');
    }

    await this.prisma.link.delete({where: {id}});

    await this.invalidateCacheOrMarkStale(link.shortCode);

    return {message: 'Link successfully deleted'};
    
  }

  private async invalidateCacheOrMarkStale(shortCode: string): Promise<void> {
    const invalidated = await this.redisService.invalidateCachedLink(shortCode);
    if (!invalidated) {
      this.staleCacheCodes.add(shortCode);
      this.logger.error(
        `Cache invalidation failed for '${shortCode}'. Marked for DB read-through.`,
      );
    } else {
      this.staleCacheCodes.delete(shortCode);
    }
  }


  private async generateUniqueShortCode(maxRetries = 5): Promise<string> {
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      const code = generateShortCode(6);

      if(isReservedSlug(code)){
        continue;
      }
      
      const existing = await this.prisma.link.findUnique({
        where: { shortCode: code },
        select: { id: true },
      });

      if (!existing) {
        return code;
      }
      this.logger.warn(
        `Collison detected for code '${code}', retrying (attempt ${attempt + 1}/${maxRetries})`,
      );
    }
    throw new InternalServerErrorException(
      'Failed to generate a unique short code. Please retry.',
    );
  }
}