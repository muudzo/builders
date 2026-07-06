import {
  ConflictException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { createHash, randomUUID } from 'node:crypto';
import * as argon2 from 'argon2';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../common/audit/audit.service';
import type { AuthUser } from '../common/security/current-user.decorator';
import type { Role } from '../common/domain';

export interface IssuedTokens {
  accessToken: string;
  refreshToken: string;
  user: AuthUser;
}

/** Lock an account after this many consecutive failed logins. */
const MAX_FAILED_LOGINS = 5;
/** How long an account stays locked once the threshold is hit. */
const LOCK_DURATION_MS = 15 * 60 * 1000;
const DEFAULT_ACCESS_TTL = 900;
const DEFAULT_REFRESH_TTL = 604800;

/** SHA-256 hex — we persist only the hash of a refresh token, never the token itself. */
function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    private readonly audit: AuditService,
  ) {}

  /** Hash a plaintext password with argon2id (used by the seed and any registration flow). */
  static hash(password: string): Promise<string> {
    return argon2.hash(password, { type: argon2.argon2id });
  }

  /** Public self-registration. Creates an APPLICANT and logs them straight in. */
  async register(input: {
    name: string;
    email: string;
    password: string;
    phone?: string;
  }): Promise<IssuedTokens> {
    const email = input.email.toLowerCase().trim();
    const existing = await this.prisma.user.findUnique({ where: { email } });
    if (existing) {
      throw new ConflictException('An account with this email already exists');
    }

    const passwordHash = await AuthService.hash(input.password);
    const user = await this.prisma.user.create({
      data: {
        name: input.name.trim(),
        email,
        passwordHash,
        phone: input.phone?.trim() || null,
        role: 'APPLICANT',
      },
    });

    await this.audit.record({
      actorId: user.id,
      actorRole: 'APPLICANT',
      action: 'AUTH_REGISTER',
      entity: 'User',
      entityId: user.id,
    });

    return this.issueTokens(user.id);
  }

  async login(email: string, password: string): Promise<IssuedTokens> {
    const user = await this.prisma.user.findUnique({
      where: { email: email.toLowerCase().trim() },
    });
    if (!user) throw new UnauthorizedException('Invalid credentials');

    if (user.lockedUntil && user.lockedUntil.getTime() > Date.now()) {
      throw new UnauthorizedException(
        'Account temporarily locked after repeated failed logins. Try again later.',
      );
    }

    const ok = await argon2.verify(user.passwordHash, password);
    if (!ok) {
      await this.registerFailedLogin(user.id, user.failedLoginAttempts);
      throw new UnauthorizedException('Invalid credentials');
    }

    // Successful login clears any accumulated failure state.
    if (user.failedLoginAttempts !== 0 || user.lockedUntil) {
      await this.prisma.user.update({
        where: { id: user.id },
        data: { failedLoginAttempts: 0, lockedUntil: null },
      });
    }

    await this.audit.record({
      actorId: user.id,
      actorRole: user.role as Role,
      action: 'AUTH_LOGIN',
      entity: 'User',
      entityId: user.id,
    });

    return this.issueTokens(user.id);
  }

  async refresh(refreshToken: string | undefined): Promise<IssuedTokens> {
    if (!refreshToken) throw new UnauthorizedException('Missing refresh token');

    let payload: { sub: string; jti: string };
    try {
      payload = await this.jwt.verifyAsync<{ sub: string; jti: string }>(
        refreshToken,
        { secret: this.config.get<string>('JWT_REFRESH_SECRET') },
      );
    } catch {
      throw new UnauthorizedException('Invalid refresh token');
    }

    const stored = await this.prisma.refreshToken.findUnique({
      where: { jti: payload.jti },
    });
    if (!stored || stored.userId !== payload.sub) {
      throw new UnauthorizedException('Invalid refresh token');
    }

    // Reuse of an already-rotated token means the token was captured and replayed. Revoke the
    // whole family so neither the attacker's nor the victim's stolen token works any longer.
    if (stored.revokedAt) {
      await this.prisma.refreshToken.updateMany({
        where: { userId: stored.userId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      await this.audit.record({
        actorId: stored.userId,
        actorRole: 'SYSTEM',
        action: 'AUTH_REFRESH_REUSE',
        entity: 'User',
        entityId: stored.userId,
      });
      throw new UnauthorizedException('Refresh token reuse detected');
    }

    if (stored.expiresAt.getTime() < Date.now()) {
      throw new UnauthorizedException('Expired refresh token');
    }
    if (stored.tokenHash !== sha256(refreshToken)) {
      throw new UnauthorizedException('Invalid refresh token');
    }

    // Rotate: mint a fresh token, then revoke the presented one and link them.
    const user = await this.prisma.user.findUnique({
      where: { id: stored.userId },
    });
    if (!user) throw new UnauthorizedException();
    const authUser = this.toAuthUser(user);
    const accessToken = await this.signAccessToken(authUser);
    const minted = await this.mintRefreshToken(stored.userId);
    await this.prisma.refreshToken.update({
      where: { id: stored.id },
      data: { revokedAt: new Date(), replacedById: minted.id },
    });

    return { accessToken, refreshToken: minted.token, user: authUser };
  }

  /** Revoke the presented refresh token on logout (best-effort; invalid tokens are ignored). */
  async logout(refreshToken: string | undefined): Promise<void> {
    if (!refreshToken) return;
    try {
      const payload = await this.jwt.verifyAsync<{ jti: string }>(
        refreshToken,
        { secret: this.config.get<string>('JWT_REFRESH_SECRET') },
      );
      await this.prisma.refreshToken.updateMany({
        where: { jti: payload.jti, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    } catch {
      // Invalid/expired token — nothing to revoke.
    }
  }

  async me(userId: string): Promise<AuthUser> {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new UnauthorizedException();
    return this.toAuthUser(user);
  }

  private async registerFailedLogin(
    userId: string,
    currentAttempts: number,
  ): Promise<void> {
    const attempts = currentAttempts + 1;
    const shouldLock = attempts >= MAX_FAILED_LOGINS;
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        failedLoginAttempts: shouldLock ? 0 : attempts,
        ...(shouldLock
          ? { lockedUntil: new Date(Date.now() + LOCK_DURATION_MS) }
          : {}),
      },
    });
  }

  private async issueTokens(userId: string): Promise<IssuedTokens> {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new UnauthorizedException();
    const authUser = this.toAuthUser(user);
    const accessToken = await this.signAccessToken(authUser);
    const { token: refreshToken } = await this.mintRefreshToken(userId);
    return { accessToken, refreshToken, user: authUser };
  }

  private signAccessToken(authUser: AuthUser): Promise<string> {
    return this.jwt.signAsync(authUser, {
      secret: this.config.get<string>('JWT_ACCESS_SECRET'),
      expiresIn: Number(
        this.config.get('JWT_ACCESS_TTL') ?? DEFAULT_ACCESS_TTL,
      ),
    });
  }

  /** Sign a refresh JWT carrying a unique jti and persist its hash for rotation/revocation. */
  private async mintRefreshToken(
    userId: string,
  ): Promise<{ token: string; id: string }> {
    const jti = randomUUID();
    const ttl = Number(
      this.config.get('JWT_REFRESH_TTL') ?? DEFAULT_REFRESH_TTL,
    );
    const token = await this.jwt.signAsync(
      { sub: userId, jti },
      {
        secret: this.config.get<string>('JWT_REFRESH_SECRET'),
        expiresIn: ttl,
      },
    );
    const row = await this.prisma.refreshToken.create({
      data: {
        jti,
        userId,
        tokenHash: sha256(token),
        expiresAt: new Date(Date.now() + ttl * 1000),
      },
    });
    return { token, id: row.id };
  }

  private toAuthUser(user: {
    id: string;
    email: string;
    name: string;
    role: string;
    councilId: string | null;
    inspectorId: string | null;
  }): AuthUser {
    return {
      sub: user.id,
      email: user.email,
      name: user.name,
      role: user.role as Role,
      councilId: user.councilId,
      inspectorId: user.inspectorId,
    };
  }
}
