import {
  Controller,
  Post,
  Get,
  Body,
  HttpCode,
  HttpStatus,
  Req,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { CookieOptions, Request, Response } from 'express';
import { AuthService } from './auth.service';
import { RegisterDto, LoginDto, RefreshTokenDto } from './dto/auth.dto';
import { Public } from '../../common/decorators/public.decorator';
import { CurrentUser, type UserPayLoad } from '../../common/decorators/current-user.decorator';
import { getRequestCookie, parseDurationToMs } from '../../utils/cookie.util';

@ApiTags('Authentication')
@Controller('api/v1/auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly configService: ConfigService,
  ) {}

  @Public()
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @Post('register')
  @ApiOperation({ summary: 'Register a new user account' })
  async register(
    @Body() dto: RegisterDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.authService.register(dto);
    this.setAuthCookies(res, result.accessToken, result.refreshToken);
    return { user: result.user, expiresIn: result.expiresIn };
  }

  @Public()
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @Post('login')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Log in with email and password' })
  async login(
    @Body() dto: LoginDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.authService.login(dto);
    this.setAuthCookies(res, result.accessToken, result.refreshToken);
    return { user: result.user, expiresIn: result.expiresIn };
  }

  @Public()
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Refresh an expired access token' })
  async refresh(
    @Body() dto: RefreshTokenDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const refreshToken = dto?.refreshToken ?? getRequestCookie(req, 'refreshToken');
    if (!refreshToken) {
      throw new UnauthorizedException('Refresh token is required');
    }

    const result = await this.authService.refreshToken({ refreshToken });
    this.setAuthCookies(res, result.accessToken, result.refreshToken);
    return { expiresIn: result.expiresIn };
  }

  @Public()
  @Post('logout')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Logout and revoke the current refresh token family' })
  async logout(
    @Body() dto: RefreshTokenDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const refreshToken = dto?.refreshToken ?? getRequestCookie(req, 'refreshToken');
    const result = refreshToken
      ? await this.authService.logout({ refreshToken })
      : { message: 'Logged out successfully' };

    this.clearAuthCookies(res);
    return result;
  }

  @Get('me')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get current logged-in user profile' })
  getProfile(@CurrentUser() user: UserPayLoad) {
    return user;
  }

  private getBaseCookieOptions(): CookieOptions {
    const isProd = this.configService.get<string>('NODE_ENV') === 'production';
    const domain = this.configService.get<string>('COOKIE_DOMAIN')?.trim() || undefined;

    return {
      httpOnly: true,
      sameSite: 'lax',
      secure: isProd,
      ...(domain ? { domain } : {}),
    };
  }

  private setAuthCookies(res: Response, accessToken: string, refreshToken: string): void {
    const base = this.getBaseCookieOptions();
    const accessExpiry = this.configService.get<string>('JWT_EXPIRES_IN', '15m');
    const refreshExpiry = this.configService.get<string>('JWT_REFRESH_EXPIRES_IN', '7d');

    res.cookie('accessToken', accessToken, {
      ...base,
      path: '/',
      maxAge: parseDurationToMs(accessExpiry, 15 * 60 * 1000),
    });

    res.cookie('refreshToken', refreshToken, {
      ...base,
      path: '/api/v1/auth',
      maxAge: parseDurationToMs(refreshExpiry, 7 * 24 * 60 * 60 * 1000),
    });
  }

  private clearAuthCookies(res: Response): void {
    const base = this.getBaseCookieOptions();
    res.clearCookie('accessToken', { ...base, path: '/' });
    res.clearCookie('refreshToken', { ...base, path: '/api/v1/auth' });
  }
}