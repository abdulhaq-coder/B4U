import { HttpException, HttpStatus, Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OtpPurpose } from '@prisma/client';
import { createHmac, randomInt, timingSafeEqual } from 'crypto';
import { Env } from '../../config/env.validation';
import { PrismaService } from '../../prisma/prisma.service';

const OTP_TTL_MS = 5 * 60 * 1000;
const RESEND_COOLDOWN_MS = 60 * 1000;
const MAX_ATTEMPTS = 5;

@Injectable()
export class OtpService {
  private readonly secret: string;
  private readonly nodeEnv: Env['NODE_ENV'];
  private readonly fixedOtp: string | undefined;

  constructor(
    private readonly prisma: PrismaService,
    config: ConfigService<Env, true>,
  ) {
    this.secret = config.get('OTP_SECRET', { infer: true });
    this.nodeEnv = config.get('NODE_ENV', { infer: true });
    this.fixedOtp = config.get('DEV_FIXED_OTP', { infer: true });
  }

  async hasActive(email: string, purpose: OtpPurpose): Promise<boolean> {
    const count = await this.prisma.otpCode.count({
      where: { email, purpose, consumedAt: null, expiresAt: { gt: new Date() } },
    });
    return count > 0;
  }

  async issue(email: string, purpose: OtpPurpose): Promise<string> {
    const last = await this.prisma.otpCode.findFirst({
      where: { email, purpose },
      orderBy: { createdAt: 'desc' },
    });
    if (last && Date.now() - last.createdAt.getTime() < RESEND_COOLDOWN_MS) {
      throw new HttpException('Please wait before requesting another code', HttpStatus.TOO_MANY_REQUESTS);
    }

    const code =
      this.nodeEnv === 'development' && this.fixedOtp
        ? this.fixedOtp
        : randomInt(0, 1_000_000).toString().padStart(6, '0');

    await this.prisma.$transaction([
      this.prisma.otpCode.updateMany({
        where: { email, purpose, consumedAt: null },
        data: { consumedAt: new Date() },
      }),
      this.prisma.otpCode.create({
        data: {
          email,
          purpose,
          codeHash: this.hash(email, purpose, code),
          expiresAt: new Date(Date.now() + OTP_TTL_MS),
        },
      }),
    ]);

    return code;
  }

  async verify(email: string, purpose: OtpPurpose, code: string): Promise<void> {
    const record = await this.prisma.otpCode.findFirst({
      where: { email, purpose, consumedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: 'desc' },
    });

    if (!record || record.attempts >= MAX_ATTEMPTS) {
      throw new UnauthorizedException('Invalid or expired code');
    }

    const expected = Buffer.from(record.codeHash);
    const actual = Buffer.from(this.hash(email, purpose, code));
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
      await this.prisma.otpCode.update({
        where: { id: record.id },
        data: { attempts: { increment: 1 } },
      });
      throw new UnauthorizedException('Invalid or expired code');
    }

    const res = await this.prisma.otpCode.updateMany({
      where: { id: record.id, consumedAt: null },
      data: { consumedAt: new Date() },
    });
    if (res.count === 0) throw new UnauthorizedException('Invalid or expired code');
  }

  private hash(email: string, purpose: OtpPurpose, code: string): string {
    return createHmac('sha256', this.secret).update(`${purpose}:${email}:${code}`).digest('hex');
  }
}
