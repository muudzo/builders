import { Body, Controller, Get, Post, Req, Res } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';

/** Tight rate limit on credential endpoints to blunt brute-force / credential-stuffing. */
const AUTH_THROTTLE = { default: { limit: 8, ttl: 60_000 } };
import { AuthService } from './auth.service';
import { LoginDto } from './dto/login.dto';
import { RegisterDto } from './dto/register.dto';
import { Public } from '../common/security/public.decorator';
import {
  CurrentUser,
  type AuthUser,
} from '../common/security/current-user.decorator';

const REFRESH_COOKIE = 'vaka_refresh';

@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly config: ConfigService,
  ) {}

  @Public()
  @Throttle(AUTH_THROTTLE)
  @Post('register')
  async register(
    @Body() dto: RegisterDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ accessToken: string; user: AuthUser }> {
    const { accessToken, refreshToken, user } = await this.auth.register(dto);
    this.setRefreshCookie(res, refreshToken);
    return { accessToken, user };
  }

  @Public()
  @Throttle(AUTH_THROTTLE)
  @Post('login')
  async login(
    @Body() dto: LoginDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ accessToken: string; user: AuthUser }> {
    const { accessToken, refreshToken, user } = await this.auth.login(
      dto.email,
      dto.password,
    );
    this.setRefreshCookie(res, refreshToken);
    return { accessToken, user };
  }

  @Public()
  @Post('refresh')
  async refresh(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ accessToken: string; user: AuthUser }> {
    const cookies = req.cookies as Record<string, string> | undefined;
    const token = cookies?.[REFRESH_COOKIE];
    const { accessToken, refreshToken, user } = await this.auth.refresh(token);
    this.setRefreshCookie(res, refreshToken);
    return { accessToken, user };
  }

  @Public()
  @Post('logout')
  async logout(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ ok: true }> {
    const cookies = req.cookies as Record<string, string> | undefined;
    await this.auth.logout(cookies?.[REFRESH_COOKIE]);
    res.clearCookie(REFRESH_COOKIE, { path: '/api/auth' });
    return { ok: true };
  }

  @Get('me')
  me(@CurrentUser() user: AuthUser): Promise<AuthUser> {
    return this.auth.me(user.sub);
  }

  private setRefreshCookie(res: Response, token: string): void {
    const ttl = Number(this.config.get('JWT_REFRESH_TTL') ?? 604800);
    // Fail closed: the Secure flag is set unless this is an explicit local dev/test run, so a
    // deployment with NODE_ENV unset never ships the refresh cookie over plaintext HTTP.
    const nodeEnv = this.config.get<string>('NODE_ENV');
    const isDevLike = nodeEnv === 'development' || nodeEnv === 'test';
    res.cookie(REFRESH_COOKIE, token, {
      httpOnly: true,
      secure: !isDevLike,
      sameSite: 'lax',
      path: '/api/auth',
      maxAge: ttl * 1000,
    });
  }
}
