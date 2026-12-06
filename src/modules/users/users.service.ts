import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import {
  BookingStatus,
  Gender,
  ReviewStatus,
  Role,
  SocialProvider,
  User,
  UserStatus,
} from '@prisma/client';
import { CURRENT_TERMS_VERSION } from '../../common/constants/legal';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';

export const MAX_FAILED_LOGINS = 5;
export const LOCK_DURATION_MS = 15 * 60 * 1000;

export type UserWithAvatar = User & { avatar: { key: string } | null };
const WITH_AVATAR = { avatar: { select: { key: true } } } as const;

interface PendingData {
  fullName: string;
  passwordHash: string;
  role: Role;
}

interface ProfileData {
  dateOfBirth: Date;
  phone: string;
  gender: Gender;
  countryCode: string;
  cityId: string;
}

@Injectable()
export class UsersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  findByEmail(email: string): Promise<UserWithAvatar | null> {
    return this.prisma.user.findUnique({ where: { email }, include: WITH_AVATAR });
  }

  findById(id: string): Promise<UserWithAvatar | null> {
    return this.prisma.user.findUnique({ where: { id }, include: WITH_AVATAR });
  }

  createPending(data: PendingData & { email: string }): Promise<User> {
    return this.prisma.user.create({
      data: { ...data, termsAcceptedAt: new Date(), termsVersion: CURRENT_TERMS_VERSION },
    });
  }

  updatePending(id: string, data: PendingData): Promise<User> {
    return this.prisma.user.update({
      where: { id },
      data: { ...data, termsAcceptedAt: new Date(), termsVersion: CURRENT_TERMS_VERSION },
    });
  }

  markVerified(id: string): Promise<User> {
    return this.prisma.user.update({
      where: { id },
      data: { status: UserStatus.ACTIVE, emailVerifiedAt: new Date() },
    });
  }

  completeProfile(id: string, data: ProfileData): Promise<UserWithAvatar> {
    return this.prisma.user.update({
      where: { id },
      data: { ...data, profileCompletedAt: new Date() },
      include: WITH_AVATAR,
    });
  }

  updateProfile(
    id: string,
    data: Partial<{
      fullName: string;
      phone: string;
      dateOfBirth: Date;
      gender: Gender;
      countryCode: string;
      cityId: string;
      avatarId: string | null;
    }>,
  ): Promise<UserWithAvatar> {
    return this.prisma.user.update({
      where: { id },
      data,
      include: WITH_AVATAR,
    });
  }

  async getSettings(id: string) {
    const user = await this.prisma.user.findUnique({
      where: { id },
      select: {
        pushNotificationsEnabled: true,
        promotionalEmailsEnabled: true,
        passwordHash: true,
        email: true,
        role: true,
      },
    });

    if (!user) {
      throw new NotFoundException({
        code: 'USER_NOT_FOUND',
        message: 'User not found',
      });
    }

    return {
      pushNotificationsEnabled: user.pushNotificationsEnabled,
      promotionalEmailsEnabled: user.promotionalEmailsEnabled,
      hasPassword: Boolean(user.passwordHash),
      email: user.email,
      role: user.role,
    };
  }

  async updateSettings(
    id: string,
    data: {
      pushNotificationsEnabled?: boolean;
      promotionalEmailsEnabled?: boolean;
    },
  ) {
    const existing = await this.prisma.user.findUnique({
      where: { id },
      select: {
        pushNotificationsEnabled: true,
        promotionalEmailsEnabled: true,
        passwordHash: true,
        email: true,
        role: true,
      },
    });

    if (!existing) {
      throw new NotFoundException({
        code: 'USER_NOT_FOUND',
        message: 'User not found',
      });
    }

    const updateData: {
      pushNotificationsEnabled?: boolean;
      promotionalEmailsEnabled?: boolean;
    } = {};

    if (data.pushNotificationsEnabled !== undefined) {
      updateData.pushNotificationsEnabled = data.pushNotificationsEnabled;
    }
    if (data.promotionalEmailsEnabled !== undefined) {
      updateData.promotionalEmailsEnabled = data.promotionalEmailsEnabled;
    }

    if (Object.keys(updateData).length === 0) {
      return {
        pushNotificationsEnabled: existing.pushNotificationsEnabled,
        promotionalEmailsEnabled: existing.promotionalEmailsEnabled,
        hasPassword: Boolean(existing.passwordHash),
        email: existing.email,
        role: existing.role,
      };
    }

    const updated = await this.prisma.user.update({
      where: { id },
      data: updateData,
      select: {
        pushNotificationsEnabled: true,
        promotionalEmailsEnabled: true,
        passwordHash: true,
        email: true,
        role: true,
      },
    });

    return {
      pushNotificationsEnabled: updated.pushNotificationsEnabled,
      promotionalEmailsEnabled: updated.promotionalEmailsEnabled,
      hasPassword: Boolean(updated.passwordHash),
      email: updated.email,
      role: updated.role,
    };
  }

  async deleteAccount(id: string): Promise<{ mediaKeys: string[] }> {
    const result = await this.prisma.$transaction(async (tx) => {
      const ownedBrand = await tx.brand.findUnique({
        where: { ownerId: id },
        select: { id: true },
      });

      if (ownedBrand) {
        const upcomingBookingsCount = await tx.booking.count({
          where: {
            brandId: ownedBrand.id,
            status: { in: [BookingStatus.PENDING, BookingStatus.CONFIRMED] },
            endsAt: { gt: new Date() },
          },
        });

        if (upcomingBookingsCount > 0) {
          throw new ConflictException({
            code: 'OWNER_HAS_UPCOMING_BOOKINGS',
            message: 'Please complete or cancel all upcoming bookings before deleting your account',
          });
        }
      }

      const [assets, sessions, likedPosts, savedPosts, reportedPosts, authoredReviews] =
        await Promise.all([
          tx.mediaAsset.findMany({
            where: { ownerId: id },
            select: { key: true },
          }),
          tx.session.findMany({
            where: { userId: id },
            select: { id: true },
          }),
          tx.postLike.findMany({
            where: { userId: id },
            select: { postId: true },
          }),
          tx.postSave.findMany({
            where: { userId: id },
            select: { postId: true },
          }),
          tx.postReport.findMany({
            where: { reporterId: id },
            select: { postId: true },
          }),
          tx.review.findMany({
            where: { authorId: id },
            select: { branchId: true, staffId: true },
          }),
        ]);

      // Decrement denormalized post engagement counters before cascading user deletion
      const POST_UPDATE_BATCH_SIZE = 1000;

      const likedPostIds = likedPosts.map((row) => row.postId);
      for (let i = 0; i < likedPostIds.length; i += POST_UPDATE_BATCH_SIZE) {
        await tx.post.updateMany({
          where: { id: { in: likedPostIds.slice(i, i + POST_UPDATE_BATCH_SIZE) }, likesCount: { gt: 0 } },
          data: { likesCount: { decrement: 1 } },
        });
      }

      const savedPostIds = savedPosts.map((row) => row.postId);
      for (let i = 0; i < savedPostIds.length; i += POST_UPDATE_BATCH_SIZE) {
        await tx.post.updateMany({
          where: { id: { in: savedPostIds.slice(i, i + POST_UPDATE_BATCH_SIZE) }, savesCount: { gt: 0 } },
          data: { savesCount: { decrement: 1 } },
        });
      }

      const reportedPostIds = reportedPosts.map((row) => row.postId);
      for (let i = 0; i < reportedPostIds.length; i += POST_UPDATE_BATCH_SIZE) {
        await tx.post.updateMany({
          where: { id: { in: reportedPostIds.slice(i, i + POST_UPDATE_BATCH_SIZE) }, reportsCount: { gt: 0 } },
          data: { reportsCount: { decrement: 1 } },
        });
      }

      // Delete authored reviews and recompute ratingAvg / reviewsCount on affected branches and staff
      const reviewedBranchIds = [...new Set(authoredReviews.map((row) => row.branchId))];
      const reviewedStaffIds = [
        ...new Set(
          authoredReviews
            .map((row) => row.staffId)
            .filter((staffId): staffId is string => staffId !== null),
        ),
      ];
      if (reviewedBranchIds.length) {
        await tx.review.deleteMany({ where: { authorId: id } });
        for (const branchId of reviewedBranchIds) {
          const agg = await tx.review.aggregate({
            where: { branchId, status: ReviewStatus.PUBLISHED },
            _avg: { rating: true },
            _count: { _all: true },
          });
          await tx.branch.update({
            where: { id: branchId },
            data: {
              reviewsCount: agg._count._all,
              ratingAvg: agg._avg.rating ? Math.round(agg._avg.rating * 100) / 100 : 0,
            },
          });
        }
        for (const staffId of reviewedStaffIds) {
          const agg = await tx.review.aggregate({
            where: {
              staffId,
              status: ReviewStatus.PUBLISHED,
              staffRating: { not: null },
            },
            _avg: { staffRating: true },
            _count: { _all: true },
          });
          await tx.staff.update({
            where: { id: staffId },
            data: {
              reviewsCount: agg._count._all,
              ratingAvg: agg._avg.staffRating
                ? Math.round(agg._avg.staffRating * 100) / 100
                : 0,
            },
          });
        }
      }

      // Detach user avatar first so MediaAsset deletion has no pointer
      await tx.user.update({ where: { id }, data: { avatarId: null } });

      // Delete authored posts first so PostMedia rows do not block MediaAsset deletion
      await tx.post.deleteMany({ where: { authorId: id } });

      // Delete Brand (if owner) cleanly so bookings, branch posts, branch images, and related records do not block MediaAsset deletion
      if (ownedBrand) {
        await tx.post.deleteMany({ where: { branch: { brandId: ownedBrand.id } } });
        await tx.branchImage.deleteMany({ where: { branch: { brandId: ownedBrand.id } } });
        await tx.booking.deleteMany({ where: { brandId: ownedBrand.id } });
        await tx.brand.delete({ where: { id: ownedBrand.id } });
      }

      // Delete remaining media assets, sessions, social links, and user
      await tx.mediaAsset.deleteMany({ where: { ownerId: id } });
      await tx.session.deleteMany({ where: { userId: id } });
      await tx.socialAccount.deleteMany({ where: { userId: id } });
      await tx.user.delete({ where: { id } });

      return {
        mediaKeys: assets.map((a) => a.key),
        sessionIds: sessions.map((s) => s.id),
      };
    });

    if (result.sessionIds.length && this.redis.isReady()) {
      try {
        await this.redis.getClient().del(...result.sessionIds.map((sid) => `sess:${sid}`));
      } catch {
        // Best-effort cache eviction
      }
    }

    return { mediaKeys: result.mediaKeys };
  }

  async findBySocial(provider: SocialProvider, providerUserId: string): Promise<UserWithAvatar | null> {
    const link = await this.prisma.socialAccount.findUnique({
      where: { provider_providerUserId: { provider, providerUserId } },
      include: { user: { include: WITH_AVATAR } },
    });
    return link?.user ?? null;
  }

  createFromSocial(input: {
    email: string;
    fullName: string;
    role: Role;
    provider: SocialProvider;
    providerUserId: string;
  }): Promise<UserWithAvatar> {
    return this.prisma.user.create({
      data: {
        email: input.email,
        fullName: input.fullName,
        role: input.role,
        status: UserStatus.ACTIVE,
        emailVerifiedAt: new Date(),
        termsAcceptedAt: new Date(),
        termsVersion: CURRENT_TERMS_VERSION,
        socialAccounts: {
          create: { provider: input.provider, providerUserId: input.providerUserId, email: input.email },
        },
      },
      include: WITH_AVATAR,
    });
  }

  /**
   * Maujooda email ke account se social login jodta hai.
   * Pending (unverified) account ho to provider ne email verify ki hai, isliye activate kar dete hain
   * aur pending signup wala password hata dete hain (kisi ne pehle se us email se signup kiya ho to uska password nahi chalega).
   */
  linkSocial(
    user: UserWithAvatar,
    input: { provider: SocialProvider; providerUserId: string; email: string; fullName: string; role: Role },
  ): Promise<UserWithAvatar> {
    return this.prisma.$transaction(async (tx) => {
      await tx.socialAccount.create({
        data: { userId: user.id, provider: input.provider, providerUserId: input.providerUserId, email: input.email },
      });
      if (user.status !== UserStatus.PENDING_VERIFICATION) return user;

      return tx.user.update({
        where: { id: user.id },
        data: {
          status: UserStatus.ACTIVE,
          emailVerifiedAt: new Date(),
          passwordHash: null,
          fullName: input.fullName,
          role: input.role,
          termsAcceptedAt: new Date(),
          termsVersion: CURRENT_TERMS_VERSION,
          failedLoginCount: 0,
          lockedUntil: null,
        },
        include: WITH_AVATAR,
      });
    });
  }

  saveTwoFactorSecret(id: string, encryptedSecret: string): Promise<User> {
    return this.prisma.user.update({
      where: { id },
      data: { twoFactorSecret: encryptedSecret, twoFactorEnabled: false },
    });
  }

  setTwoFactorEnabled(id: string, enabled: boolean): Promise<User> {
    return this.prisma.user.update({
      where: { id },
      data: { twoFactorEnabled: enabled },
    });
  }

  clearTwoFactor(id: string): Promise<User> {
    return this.prisma.user.update({
      where: { id },
      data: { twoFactorEnabled: false, twoFactorSecret: null },
    });
  }

  updatePassword(id: string, passwordHash: string): Promise<User> {
    return this.prisma.user.update({
      where: { id },
      data: { passwordHash, failedLoginCount: 0, lockedUntil: null },
    });
  }

  /** Sirf tab set hota hai jab abhi tak password na ho (race-safe). */
  async setInitialPassword(id: string, passwordHash: string): Promise<User | null> {
    const res = await this.prisma.user.updateMany({
      where: { id, passwordHash: null },
      data: { passwordHash },
    });
    return res.count === 0 ? null : this.findById(id);
  }

  async registerFailedLogin(id: string): Promise<void> {
    const user = await this.prisma.user.update({
      where: { id },
      data: { failedLoginCount: { increment: 1 } },
      select: { failedLoginCount: true },
    });
    if (user.failedLoginCount >= MAX_FAILED_LOGINS) {
      await this.prisma.user.update({
        where: { id },
        data: { failedLoginCount: 0, lockedUntil: new Date(Date.now() + LOCK_DURATION_MS) },
      });
    }
  }

  async resetLoginFailures(id: string): Promise<void> {
    await this.prisma.user.update({
      where: { id },
      data: { failedLoginCount: 0, lockedUntil: null },
    });
  }
}
