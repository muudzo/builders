import { ConflictException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { AuditService } from '../common/audit/audit.service';
import { PrismaService } from '../prisma/prisma.service';
import { AuthService } from './auth.service';

interface FakeUser {
  id: string;
  email: string;
  name: string;
  role: string;
  passwordHash: string;
  phone: string | null;
  councilId: string | null;
  inspectorId: string | null;
  failedLoginAttempts?: number;
  lockedUntil?: Date | null;
}

interface FakeRefreshToken {
  id: string;
  jti: string;
  userId: string;
  tokenHash: string;
  expiresAt: Date;
  revokedAt: Date | null;
  replacedById: string | null;
}

function build(seed: FakeUser[] = []) {
  const store = seed.map((u) => ({
    failedLoginAttempts: 0,
    lockedUntil: null as Date | null,
    ...u,
  }));
  const tokens: FakeRefreshToken[] = [];

  const prisma = {
    user: {
      findUnique: jest.fn(
        async ({ where }: { where: { email?: string; id?: string } }) =>
          store.find((u) =>
            where.email ? u.email === where.email : u.id === where.id,
          ) ?? null,
      ),
      create: jest.fn(async ({ data }: { data: Omit<FakeUser, 'id'> }) => {
        const user = {
          id: `u_${store.length + 1}`,
          failedLoginAttempts: 0,
          lockedUntil: null,
          ...data,
        };
        store.push(user);
        return user;
      }),
      update: jest.fn(
        async ({
          where,
          data,
        }: {
          where: { id: string };
          data: Partial<FakeUser>;
        }) => {
          const user = store.find((u) => u.id === where.id);
          if (user) Object.assign(user, data);
          return user;
        },
      ),
    },
    refreshToken: {
      create: jest.fn(
        async ({ data }: { data: Omit<FakeRefreshToken, 'id'> }) => {
          const row = {
            id: `rt_${tokens.length + 1}`,
            revokedAt: null,
            replacedById: null,
            ...data,
          };
          tokens.push(row);
          return row;
        },
      ),
      findUnique: jest.fn(
        async ({ where }: { where: { jti: string } }) =>
          tokens.find((t) => t.jti === where.jti) ?? null,
      ),
      update: jest.fn(
        async ({
          where,
          data,
        }: {
          where: { id: string };
          data: Partial<FakeRefreshToken>;
        }) => {
          const row = tokens.find((t) => t.id === where.id);
          if (row) Object.assign(row, data);
          return row;
        },
      ),
      updateMany: jest.fn(
        async ({
          where,
          data,
        }: {
          where: { userId?: string; jti?: string; revokedAt?: null };
          data: Partial<FakeRefreshToken>;
        }) => {
          let count = 0;
          for (const t of tokens) {
            if (where.userId && t.userId !== where.userId) continue;
            if (where.jti && t.jti !== where.jti) continue;
            if (where.revokedAt === null && t.revokedAt !== null) continue;
            Object.assign(t, data);
            count += 1;
          }
          return { count };
        },
      ),
    },
  };

  // Encode jti+sub into the token string so the fake verifyAsync can decode them.
  const jwt = {
    signAsync: jest.fn(
      async (payload: { sub?: string; jti?: string }) =>
        `tok.${payload.jti ?? 'access'}.${payload.sub ?? ''}`,
    ),
    verifyAsync: jest.fn(async (token: string) => {
      const [, jti, sub] = token.split('.');
      return { jti, sub };
    }),
  };
  const cfg: Record<string, string> = {
    JWT_ACCESS_SECRET: 'access',
    JWT_REFRESH_SECRET: 'refresh',
    JWT_ACCESS_TTL: '900',
    JWT_REFRESH_TTL: '604800',
  };
  const config = { get: jest.fn((key: string) => cfg[key]) };
  const audit = { record: jest.fn().mockResolvedValue(undefined) };

  const service = new AuthService(
    prisma as unknown as PrismaService,
    jwt as unknown as JwtService,
    config as unknown as ConfigService,
    audit as unknown as AuditService,
  );
  return { service, store, tokens, audit };
}

function seededUser(hash: string, over: Partial<FakeUser> = {}): FakeUser {
  return {
    id: 'u1',
    email: 'a@x.com',
    name: 'A',
    role: 'APPLICANT',
    passwordHash: hash,
    phone: null,
    councilId: null,
    inspectorId: null,
    ...over,
  };
}

describe('AuthService.register', () => {
  it('creates an APPLICANT (normalized email) and returns tokens', async () => {
    const { service, store } = build();
    const out = await service.register({
      name: '  Tariro  ',
      email: 'Tariro@Example.com',
      password: 'supersecret8',
    });
    expect(out.user.role).toBe('APPLICANT');
    expect(out.accessToken).toBeDefined();
    expect(out.refreshToken).toBeDefined();
    expect(store[0].email).toBe('tariro@example.com');
    expect(store[0].name).toBe('Tariro');
  });

  it('rejects a duplicate email with 409 Conflict', async () => {
    const { service } = build([seededUser('h', { email: 'dup@x.com' })]);
    await expect(
      service.register({
        name: 'Y',
        email: 'DUP@x.com',
        password: 'supersecret8',
      }),
    ).rejects.toThrow(ConflictException);
  });
});

describe('AuthService.login', () => {
  it('rejects an unknown email', async () => {
    const { service } = build();
    await expect(service.login('nobody@x.com', 'whatever')).rejects.toThrow(
      UnauthorizedException,
    );
  });

  it('accepts correct credentials (case-insensitive email)', async () => {
    const hash = await AuthService.hash('password123');
    const { service } = build([seededUser(hash)]);
    const out = await service.login('A@X.com', 'password123');
    expect(out.user.email).toBe('a@x.com');
    expect(out.accessToken).toBeDefined();
  });

  it('rejects a wrong password', async () => {
    const hash = await AuthService.hash('password123');
    const { service } = build([seededUser(hash)]);
    await expect(service.login('a@x.com', 'wrong-password')).rejects.toThrow(
      UnauthorizedException,
    );
  });

  it('locks the account after 5 failed logins, then rejects even the correct password', async () => {
    const hash = await AuthService.hash('password123');
    const { service, store } = build([seededUser(hash)]);
    for (let i = 0; i < 5; i += 1) {
      await expect(service.login('a@x.com', 'nope')).rejects.toThrow(
        UnauthorizedException,
      );
    }
    expect(store[0].lockedUntil).toBeTruthy();
    await expect(service.login('a@x.com', 'password123')).rejects.toThrow(
      /locked/i,
    );
  });
});

describe('AuthService.refresh (rotation + reuse detection)', () => {
  it('rotates the refresh token, revoking the presented one', async () => {
    const hash = await AuthService.hash('password123');
    const { service, tokens } = build([seededUser(hash)]);
    const first = await service.login('a@x.com', 'password123');

    const rotated = await service.refresh(first.refreshToken);
    expect(rotated.refreshToken).not.toBe(first.refreshToken);
    // The originally-issued token is now revoked; a fresh one exists.
    expect(tokens.filter((t) => t.revokedAt === null)).toHaveLength(1);
    expect(tokens.filter((t) => t.revokedAt !== null)).toHaveLength(1);
  });

  it('detects reuse of a rotated token and revokes the whole family', async () => {
    const hash = await AuthService.hash('password123');
    const { service, tokens, audit } = build([seededUser(hash)]);
    const first = await service.login('a@x.com', 'password123');
    await service.refresh(first.refreshToken); // rotate once

    // Replaying the now-revoked original must fail AND revoke every live token.
    await expect(service.refresh(first.refreshToken)).rejects.toThrow(/reuse/i);
    expect(tokens.every((t) => t.revokedAt !== null)).toBe(true);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'AUTH_REFRESH_REUSE' }),
    );
  });

  it('rejects a missing refresh token', async () => {
    const { service } = build();
    await expect(service.refresh(undefined)).rejects.toThrow(
      UnauthorizedException,
    );
  });
});
