import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { UserStatus } from '@prisma/client';
import { Env } from '../../config/env.validation';
import { UsersService } from '../users/users.service';
import { buildAuthResponse } from './auth-response.util';
import { PasswordService } from './password.service';
import { SessionMeta, TokenService } from './token.service';
import {
  buildOtpAuthUrl,
  decryptSecret,
  encryptSecret,
  generateTotpSecret,
  verifyTotpCode,
} from './totp.util';

interface TwoFactorChallengePayload {
  sub: string;
  type: '2fa_challenge';
}

const CHALLENGE_TTL_SECONDS = 5 * 60;

@Injectable()
export class TwoFactorService {
  private readonly encryptionKey: string;
  private readonly jwtSecret: string;

  constructor(
    private readonly users: UsersService,
    private readonly tokens: TokenService,
    private readonly passwords: PasswordService,
    private readonly jwt: JwtService,
    config: ConfigService<Env, true>,
  ) {
    this.encryptionKey = config.get('OTP_SECRET', { infer: true });
    this.jwtSecret = config.get('JWT_ACCESS_SECRET', { infer: true });
  }

  createChallenge(userId: string): Promise<string> {
    const payload: TwoFactorChallengePayload = { sub: userId, type: '2fa_challenge' };
    return this.jwt.signAsync(payload, {
      secret: this.jwtSecret,
      expiresIn: CHALLENGE_TTL_SECONDS,
    });
  }

  async setup(userId: string) {
    const user = await this.users.findById(userId);
    if (!user || user.status !== UserStatus.ACTIVE) throw new UnauthorizedException();
    if (user.twoFactorEnabled) {
      throw new ConflictException({
        code: 'TWO_FACTOR_ALREADY_ENABLED',
        message: 'Two-factor authentication is already enabled',
      });
    }

    const secret = generateTotpSecret();
    const encrypted = encryptSecret(secret, this.encryptionKey);
    await this.users.saveTwoFactorSecret(user.id, encrypted);

    return {
      secret,
      otpauthUrl: buildOtpAuthUrl(secret, user.email),
    };
  }

  async enable(userId: string, code: string) {
    const user = await this.users.findById(userId);
    if (!user || user.status !== UserStatus.ACTIVE) throw new UnauthorizedException();
    if (user.twoFactorEnabled) {
      throw new ConflictException({
        code: 'TWO_FACTOR_ALREADY_ENABLED',
        message: 'Two-factor authentication is already enabled',
      });
    }
    if (!user.twoFactorSecret) {
      throw new BadRequestException({
        code: 'TWO_FACTOR_NOT_SETUP',
        message: 'Please run 2FA setup first',
      });
    }

    const secret = decryptSecret(user.twoFactorSecret, this.encryptionKey);
    if (!verifyTotpCode(secret, code)) {
      throw new UnauthorizedException({
        code: 'INVALID_2FA_CODE',
        message: 'Invalid verification code',
      });
    }

    await this.users.setTwoFactorEnabled(user.id, true);
    return { message: 'Two-factor authentication enabled successfully', twoFactorEnabled: true };
  }

  async verifyLogin(challengeToken: string, code: string, meta: SessionMeta) {
    let payload: TwoFactorChallengePayload;
    try {
      payload = await this.jwt.verifyAsync<TwoFactorChallengePayload>(challengeToken, {
        secret: this.jwtSecret,
        algorithms: ['HS256'],
      });
    } catch {
      throw new UnauthorizedException('Invalid or expired 2FA challenge');
    }

    if (payload.type !== '2fa_challenge' || !payload.sub) {
      throw new UnauthorizedException('Invalid or expired 2FA challenge');
    }

    const user = await this.users.findById(payload.sub);
    if (!user || user.status !== UserStatus.ACTIVE || !user.twoFactorEnabled || !user.twoFactorSecret) {
      throw new UnauthorizedException('Invalid or expired 2FA challenge');
    }

    if (user.lockedUntil && user.lockedUntil > new Date()) {
      throw new HttpException(
        'Too many failed attempts. Please try again in a few minutes.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const secret = decryptSecret(user.twoFactorSecret, this.encryptionKey);
    if (!verifyTotpCode(secret, code)) {
      await this.users.registerFailedLogin(user.id);
      throw new UnauthorizedException({
        code: 'INVALID_2FA_CODE',
        message: 'Invalid verification code',
      });
    }

    if (user.failedLoginCount > 0 || user.lockedUntil) {
      await this.users.resetLoginFailures(user.id);
    }

    const tokens = await this.tokens.issueSession(user, meta);
    return buildAuthResponse(user, tokens);
  }

  async disable(userId: string, password: string, code: string) {
    const user = await this.users.findById(userId);
    if (!user || user.status !== UserStatus.ACTIVE) throw new UnauthorizedException();
    if (!user.twoFactorEnabled || !user.twoFactorSecret) {
      throw new BadRequestException('Two-factor authentication is not enabled');
    }
    if (user.lockedUntil && user.lockedUntil > new Date()) {
      throw new HttpException(
        'Too many failed attempts. Please try again in a few minutes.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    if (!user.passwordHash || !(await this.passwords.verify(user.passwordHash, password))) {
      await this.users.registerFailedLogin(user.id);
      throw new BadRequestException({ code: 'WRONG_PASSWORD', message: 'Current password is incorrect' });
    }

    const secret = decryptSecret(user.twoFactorSecret, this.encryptionKey);
    if (!verifyTotpCode(secret, code)) {
      await this.users.registerFailedLogin(user.id);
      throw new UnauthorizedException({
        code: 'INVALID_2FA_CODE',
        message: 'Invalid verification code',
      });
    }

    await this.users.clearTwoFactor(user.id);
    if (user.failedLoginCount > 0 || user.lockedUntil) {
      await this.users.resetLoginFailures(user.id);
    }

    return { message: 'Two-factor authentication disabled', twoFactorEnabled: false };
  }
}

