import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { Role, UserStatus } from '@prisma/client';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { Env } from '../../../config/env.validation';
import { PrismaService } from '../../../prisma/prisma.service';
import { RedisService } from '../../../redis/redis.service';
import { isOnboarded } from '../../users/user.mapper';
import { AuthUser, JwtPayload } from '../interfaces/jwt-payload.interface';

interface CachedSession {
  userId: string;
  role: Role;
  status: UserStatus;
  expiresAt: string;
  onboarded: boolean;
}

const SESSION_CACHE_TTL_SECONDS = 30;

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy, 'jwt') {
  constructor(
    config: ConfigService<Env, true>,
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: config.get('JWT_ACCESS_SECRET', { infer: true }),
      algorithms: ['HS256'],
    });
  }

  async validate(payload: JwtPayload): Promise<AuthUser> {
    if (!payload.sub || !payload.sid) {
      throw new UnauthorizedException('Invalid access token');
    }

    // Always bypass Redis cache for ADMIN accounts
    let cached: CachedSession | null = null;
    if (payload.role !== Role.ADMIN && this.redis.isReady()) {
      try {
        const raw = await this.redis.getClient().get(`sess:${payload.sid}`);
        if (raw) cached = JSON.parse(raw) as CachedSession;
      } catch {
        cached = null;
      }
    }

    if (cached) {
      if (
        cached.userId !== payload.sub ||
        cached.status !== UserStatus.ACTIVE ||
        cached.role !== payload.role ||
        new Date(cached.expiresAt) < new Date()
      ) {
        throw new UnauthorizedException('Session expired or revoked');
      }

      return {
        id: payload.sub,
        role: payload.role,
        sessionId: payload.sid,
        onboarded: payload.pc === true || cached.onboarded === true,
      };
    }

    const session = await this.prisma.session.findUnique({
      where: { id: payload.sid },
      select: {
        userId: true,
        revokedAt: true,
        expiresAt: true,
        user: { select: { status: true, role: true, profileCompletedAt: true, passwordHash: true } },
      },
    });

    if (
      !session ||
      session.userId !== payload.sub ||
      session.revokedAt !== null ||
      session.expiresAt < new Date() ||
      session.user.status !== UserStatus.ACTIVE ||
      session.user.role !== payload.role
    ) {
      throw new UnauthorizedException('Session expired or revoked');
    }

    const dbOnboarded = isOnboarded(session.user);

    if (session.user.role !== Role.ADMIN && this.redis.isReady()) {
      const remainingSeconds = Math.floor((session.expiresAt.getTime() - Date.now()) / 1000);
      const ttl = Math.min(SESSION_CACHE_TTL_SECONDS, Math.max(1, remainingSeconds));
      const cacheValue: CachedSession = {
        userId: session.userId,
        role: session.user.role,
        status: session.user.status,
        expiresAt: session.expiresAt.toISOString(),
        onboarded: dbOnboarded,
      };
      try {
        await this.redis.getClient().set(`sess:${payload.sid}`, JSON.stringify(cacheValue), 'EX', ttl);
      } catch {
        // Best-effort cache write
      }
    }

    return {
      id: payload.sub,
      role: payload.role,
      sessionId: payload.sid,
      onboarded: payload.pc === true || dbOnboarded,
    };
  }
}
