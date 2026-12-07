import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  BookingStatus,
  BranchStatus,
  NotificationType,
  PaymentStatus,
  PostReportStatus,
  Prisma,
  Role,
  SupportTicketStatus,
  UserStatus,
} from '@prisma/client';
import { mediaUrl } from '../../common/utils/media-url.util';
import { formatSalonAudience } from '../../common/utils/salon-audience.util';
import { formatMinutesToTime } from '../../common/utils/time.util';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { NotificationsService } from '../notifications/notifications.service';
import { AdminAuditService } from './admin-audit.service';
import { CreateCityDto } from './dto/create-city.dto';
import { ListAdminBranchesQueryDto } from './dto/list-admin-branches-query.dto';
import { ListAdminUsersQueryDto } from './dto/list-admin-users-query.dto';
import { ListAuditLogsQueryDto } from './dto/list-audit-logs-query.dto';
import { UpdateCityDto } from './dto/update-city.dto';

@Injectable()
export class AdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly notifications: NotificationsService,
    private readonly adminAudit: AdminAuditService,
  ) {}

  /** Platform-wide overview KPIs for Admin Dashboard (OOM-safe parallel aggregates) */
  async getDashboard() {
    const now = new Date();
    const startOfToday = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
    );
    const startOfMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));

    const [
      usersByRole,
      usersByStatus,
      totalBrands,
      branchesByStatus,
      featuredBranches,
      bookingsByStatus,
      bookingsToday,
      bookingsThisMonth,
      paidGmvAgg,
      openPostReports,
      openSupportTickets,
      topCityGroups,
    ] = await Promise.all([
      this.prisma.user.groupBy({ by: ['role'], _count: { _all: true } }),
      this.prisma.user.groupBy({ by: ['status'], _count: { _all: true } }),
      this.prisma.brand.count(),
      this.prisma.branch.groupBy({ by: ['status'], _count: { _all: true } }),
      this.prisma.branch.count({ where: { isFeatured: true } }),
      this.prisma.booking.groupBy({ by: ['status'], _count: { _all: true } }),
      this.prisma.booking.count({ where: { createdAt: { gte: startOfToday } } }),
      this.prisma.booking.count({ where: { createdAt: { gte: startOfMonth } } }),
      this.prisma.booking.aggregate({
        where: { paymentStatus: PaymentStatus.PAID },
        _sum: { totalPrice: true },
      }),
      this.prisma.postReport.count({ where: { status: PostReportStatus.OPEN } }),
      this.prisma.supportTicket.count({ where: { status: SupportTicketStatus.OPEN } }),
      this.prisma.branch.groupBy({
        by: ['cityId'],
        where: { status: BranchStatus.APPROVED },
        _count: { _all: true },
        orderBy: { _count: { id: 'desc' } },
        take: 5,
      }),
    ]);

    const roleCount = new Map(usersByRole.map((r) => [r.role, r._count._all]));
    const userStatusCount = new Map(usersByStatus.map((s) => [s.status, s._count._all]));
    const branchStatusCount = new Map(branchesByStatus.map((s) => [s.status, s._count._all]));
    const bookingStatusCount = new Map(bookingsByStatus.map((s) => [s.status, s._count._all]));

    const totalUsers = usersByRole.reduce((acc, r) => acc + r._count._all, 0);
    const totalBranches = branchesByStatus.reduce((acc, s) => acc + s._count._all, 0);
    const totalBookings = bookingsByStatus.reduce((acc, s) => acc + s._count._all, 0);

    const cityIds = topCityGroups.map((g) => g.cityId);
    const cities = cityIds.length
      ? await this.prisma.city.findMany({
          where: { id: { in: cityIds } },
          select: { id: true, name: true },
        })
      : [];
    const cityNameById = new Map(cities.map((c) => [c.id, c.name]));

    return {
      users: {
        total: totalUsers,
        customers: roleCount.get(Role.CUSTOMER) ?? 0,
        owners: roleCount.get(Role.OWNER) ?? 0,
        admins: roleCount.get(Role.ADMIN) ?? 0,
        active: userStatusCount.get(UserStatus.ACTIVE) ?? 0,
        suspended: userStatusCount.get(UserStatus.SUSPENDED) ?? 0,
      },
      salons: {
        totalBrands,
        totalBranches,
        approved: branchStatusCount.get(BranchStatus.APPROVED) ?? 0,
        pending: branchStatusCount.get(BranchStatus.PENDING_APPROVAL) ?? 0,
        suspended: branchStatusCount.get(BranchStatus.SUSPENDED) ?? 0,
        rejected: branchStatusCount.get(BranchStatus.REJECTED) ?? 0,
        draft: branchStatusCount.get(BranchStatus.DRAFT) ?? 0,
        featured: featuredBranches,
      },
      bookings: {
        total: totalBookings,
        today: bookingsToday,
        thisMonth: bookingsThisMonth,
        completed: bookingStatusCount.get(BookingStatus.COMPLETED) ?? 0,
        cancelled: bookingStatusCount.get(BookingStatus.CANCELLED) ?? 0,
        noShow: bookingStatusCount.get(BookingStatus.NO_SHOW) ?? 0,
        platformGmvPaid: Number(paidGmvAgg._sum.totalPrice ?? 0),
      },
      moderation: {
        openPostReports,
        openSupportTickets,
      },
      topCities: topCityGroups.map((g) => ({
        cityId: g.cityId,
        name: cityNameById.get(g.cityId) ?? 'Unknown',
        approvedBranchesCount: g._count._all,
      })),
    };
  }

  /** List all branches with rich admin filtering & pagination */
  async listBranches(query: ListAdminBranchesQueryDto) {
    const salonType = query.type ?? query.gender;

    const where: Prisma.BranchWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.cityId ? { cityId: query.cityId } : {}),
      ...(salonType ? { type: salonType } : {}),
      ...(query.isFeatured !== undefined ? { isFeatured: query.isFeatured } : {}),
      ...(query.search
        ? {
            OR: [
              { name: { contains: query.search, mode: 'insensitive' } },
              { addressLine: { contains: query.search, mode: 'insensitive' } },
              { phone: { contains: query.search, mode: 'insensitive' } },
              { city: { name: { contains: query.search, mode: 'insensitive' } } },
              { brand: { name: { contains: query.search, mode: 'insensitive' } } },
              { brand: { owner: { fullName: { contains: query.search, mode: 'insensitive' } } } },
              { brand: { owner: { email: { contains: query.search, mode: 'insensitive' } } } },
            ],
          }
        : {}),
    };

    const [total, branches] = await this.prisma.$transaction([
      this.prisma.branch.count({ where }),
      this.prisma.branch.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }],
        skip: query.skip,
        take: query.limit,
        include: {
          brand: {
            select: {
              id: true,
              name: true,
              isTrusted: true,
              verifiedAt: true,
              logo: { select: { key: true } },
              owner: {
                select: {
                  id: true,
                  fullName: true,
                  email: true,
                  phone: true,
                  status: true,
                },
              },
            },
          },
          city: { select: { id: true, name: true, province: true } },
          images: {
            orderBy: { sortOrder: 'asc' },
            take: 1,
            include: { media: { select: { key: true } } },
          },
        },
      }),
    ]);

    return {
      total,
      page: query.page,
      limit: query.limit,
      totalPages: Math.ceil(total / query.limit),
      data: branches.map((b) => ({
        id: b.id,
        brandId: b.brandId,
        brandName: b.brand.name,
        brandLogoUrl: b.brand.logo ? mediaUrl(b.brand.logo.key) : null,
        brandIsTrusted: b.brand.isTrusted,
        brandVerifiedAt: b.brand.verifiedAt,
        owner: b.brand.owner,
        branchName: b.name,
        displayName: b.name ? `${b.brand.name} – ${b.name}` : b.brand.name,
        phone: b.phone,
        addressLine: b.addressLine,
        city: b.city,
        ...formatSalonAudience(b.type),
        status: b.status,
        isFeatured: b.isFeatured,
        autoConfirmBookings: b.autoConfirmBookings,
        ratingAvg: b.ratingAvg,
        reviewsCount: b.reviewsCount,
        rejectionReason: b.rejectionReason,
        coverImageUrl: b.images[0] ? mediaUrl(b.images[0].media.key) : null,
        submittedAt: b.submittedAt,
        approvedAt: b.approvedAt,
        createdAt: b.createdAt,
      })),
    };
  }

  /** List all branches pending admin review */
  async listPendingBranches(page = 1, limit = 20) {
    const skip = (page - 1) * limit;

    const [total, branches] = await this.prisma.$transaction([
      this.prisma.branch.count({ where: { status: BranchStatus.PENDING_APPROVAL } }),
      this.prisma.branch.findMany({
        where: { status: BranchStatus.PENDING_APPROVAL },
        orderBy: { submittedAt: 'asc' },
        skip,
        take: limit,
        include: {
          brand: {
            include: {
              owner: { select: { id: true, email: true, fullName: true, phone: true } },
              logo: { select: { key: true } },
            },
          },
          city: true,
          images: {
            orderBy: { sortOrder: 'asc' },
            include: { media: { select: { id: true, key: true } } },
          },
          hours: { orderBy: { day: 'asc' } },
        },
      }),
    ]);

    return {
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
      data: branches.map((b) => ({
        id: b.id,
        brandId: b.brandId,
        brandName: b.brand.name,
        brandBio: b.brand.bio,
        brandLogoUrl: b.brand.logo ? mediaUrl(b.brand.logo.key) : null,
        owner: b.brand.owner,
        branchName: b.name,
        displayName: b.name ? `${b.brand.name} – ${b.name}` : b.brand.name,
        phone: b.phone,
        addressLine: b.addressLine,
        city: b.city.name,
        province: b.city.province,
        ...formatSalonAudience(b.type),
        timezone: b.timezone,
        submittedAt: b.submittedAt,
        images: b.images.map((img) => ({
          id: img.media.id,
          url: mediaUrl(img.media.key),
          sortOrder: img.sortOrder,
        })),
        hours: b.hours.map((h) => ({
          day: h.day,
          opensAt: formatMinutesToTime(h.opensAtMin),
          closesAt: formatMinutesToTime(h.closesAtMin),
        })),
      })),
    };
  }

  /** Approve a branch and verify brand if not already verified */
  async approveBranch(branchId: string, adminId: string) {
    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
      include: { brand: true },
    });

    if (!branch) throw new NotFoundException('Branch not found');
    if (branch.status === BranchStatus.APPROVED) {
      throw new BadRequestException('Branch is already approved');
    }
    if (branch.status !== BranchStatus.PENDING_APPROVAL) {
      throw new BadRequestException(
        `Only branches pending approval can be approved (current status: ${branch.status})`,
      );
    }

    const now = new Date();

    await this.prisma.$transaction(async (tx) => {
      await tx.branch.update({
        where: { id: branch.id },
        data: {
          status: BranchStatus.APPROVED,
          reviewedAt: now,
          reviewedById: adminId,
          approvedAt: now,
          rejectionReason: null,
        },
      });

      // Verify Brand upon first approved branch
      if (!branch.brand.verifiedAt) {
        await tx.brand.update({
          where: { id: branch.brand.id },
          data: { verifiedAt: now },
        });
      }

      await tx.branchStatusHistory.create({
        data: {
          branchId: branch.id,
          fromStatus: branch.status,
          toStatus: BranchStatus.APPROVED,
          byUserId: adminId,
          reason: 'Approved by Platform Admin',
        },
      });

      await this.adminAudit.log(
        {
          actorId: adminId,
          action: 'BRANCH_APPROVED',
          targetType: 'BRANCH',
          targetId: branch.id,
          reason: 'Approved by Platform Admin',
          metadata: { brandId: branch.brandId },
        },
        tx,
      );
    });

    return { message: 'Branch approved successfully', branchId: branch.id };
  }

  /** Reject a branch with reason */
  async rejectBranch(branchId: string, adminId: string, reason: string) {
    const branch = await this.prisma.branch.findUnique({ where: { id: branchId } });

    if (!branch) throw new NotFoundException('Branch not found');
    if (branch.status !== BranchStatus.PENDING_APPROVAL) {
      throw new BadRequestException(
        `Only branches pending approval can be rejected (current status: ${branch.status})`,
      );
    }

    const now = new Date();

    await this.prisma.$transaction(async (tx) => {
      await tx.branch.update({
        where: { id: branch.id },
        data: {
          status: BranchStatus.REJECTED,
          reviewedAt: now,
          reviewedById: adminId,
          approvedAt: null,
          rejectionReason: reason,
        },
      });

      await tx.branchStatusHistory.create({
        data: {
          branchId: branch.id,
          fromStatus: branch.status,
          toStatus: BranchStatus.REJECTED,
          byUserId: adminId,
          reason,
        },
      });

      await this.adminAudit.log(
        {
          actorId: adminId,
          action: 'BRANCH_REJECTED',
          targetType: 'BRANCH',
          targetId: branch.id,
          reason,
          metadata: { brandId: branch.brandId },
        },
        tx,
      );
    });

    return { message: 'Branch rejected with feedback sent to salon owner', branchId: branch.id };
  }

  /** Suspend an approved salon branch */
  async suspendBranch(branchId: string, adminId: string, reason: string) {
    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
      include: { brand: { select: { id: true, name: true, ownerId: true } } },
    });

    if (!branch) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch not found',
      });
    }
    if (branch.status === BranchStatus.SUSPENDED) {
      throw new ConflictException({
        code: 'BRANCH_ALREADY_SUSPENDED',
        message: 'Branch is already suspended',
      });
    }
    if (branch.status !== BranchStatus.APPROVED) {
      throw new ConflictException({
        code: 'INVALID_BRANCH_STATUS',
        message: `Only approved branches can be suspended (current status: ${branch.status})`,
      });
    }

    const now = new Date();

    await this.prisma.$transaction(async (tx) => {
      await tx.branch.update({
        where: { id: branch.id },
        data: {
          status: BranchStatus.SUSPENDED,
          reviewedAt: now,
          reviewedById: adminId,
        },
      });

      await tx.branchStatusHistory.create({
        data: {
          branchId: branch.id,
          fromStatus: branch.status,
          toStatus: BranchStatus.SUSPENDED,
          byUserId: adminId,
          reason,
        },
      });

      await this.adminAudit.log(
        {
          actorId: adminId,
          action: 'BRANCH_SUSPENDED',
          targetType: 'BRANCH',
          targetId: branch.id,
          reason,
          metadata: { brandId: branch.brandId, previousStatus: branch.status },
        },
        tx,
      );
    });

    const displayName = branch.name ? `${branch.brand.name} – ${branch.name}` : branch.brand.name;
    await this.notifications.notify({
      userId: branch.brand.ownerId,
      type: NotificationType.BRANCH_SUSPENDED,
      title: 'Salon branch suspended',
      body: `${displayName} has been suspended by platform moderation. Reason: ${reason}`,
      data: { branchId: branch.id, brandId: branch.brandId, reason },
    });

    return {
      message: 'Branch suspended successfully',
      branchId: branch.id,
      status: BranchStatus.SUSPENDED,
      reason,
    };
  }

  /** Reactivate a suspended salon branch */
  async reactivateBranch(branchId: string, adminId: string, reason?: string) {
    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
      include: { brand: { select: { id: true, name: true, ownerId: true } } },
    });

    if (!branch) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch not found',
      });
    }
    if (branch.status !== BranchStatus.SUSPENDED) {
      throw new ConflictException({
        code: 'INVALID_BRANCH_STATUS',
        message: `Only suspended branches can be reactivated (current status: ${branch.status})`,
      });
    }

    const now = new Date();
    const historyReason = reason ?? 'Reactivated by Platform Admin';

    await this.prisma.$transaction(async (tx) => {
      await tx.branch.update({
        where: { id: branch.id },
        data: {
          status: BranchStatus.APPROVED,
          reviewedAt: now,
          reviewedById: adminId,
        },
      });

      await tx.branchStatusHistory.create({
        data: {
          branchId: branch.id,
          fromStatus: BranchStatus.SUSPENDED,
          toStatus: BranchStatus.APPROVED,
          byUserId: adminId,
          reason: historyReason,
        },
      });

      await this.adminAudit.log(
        {
          actorId: adminId,
          action: 'BRANCH_REACTIVATED',
          targetType: 'BRANCH',
          targetId: branch.id,
          reason: reason ?? null,
          metadata: { brandId: branch.brandId },
        },
        tx,
      );
    });

    const displayName = branch.name ? `${branch.brand.name} – ${branch.name}` : branch.brand.name;
    await this.notifications.notify({
      userId: branch.brand.ownerId,
      type: NotificationType.BRANCH_REACTIVATED,
      title: 'Salon branch reactivated',
      body: `${displayName} has been reactivated and is live again.`,
      data: { branchId: branch.id, brandId: branch.brandId },
    });

    return {
      message: 'Branch reactivated successfully',
      branchId: branch.id,
      status: BranchStatus.APPROVED,
    };
  }

  /** Mark brand as trusted and adjust branch limits */
  async setBrandTrust(
    brandId: string,
    isTrusted: boolean,
    branchLimit?: number,
    adminId?: string,
  ) {
    const brand = await this.prisma.brand.findUnique({ where: { id: brandId } });
    if (!brand) throw new NotFoundException('Brand not found');

    const updated = await this.prisma.$transaction(async (tx) => {
      const next = await tx.brand.update({
        where: { id: brandId },
        data: {
          isTrusted,
          ...(branchLimit ? { branchLimit } : {}),
        },
      });

      if (adminId) {
        await this.adminAudit.log(
          {
            actorId: adminId,
            action: 'BRAND_TRUST_UPDATED',
            targetType: 'BRAND',
            targetId: brandId,
            metadata: {
              isTrusted: next.isTrusted,
              branchLimit: next.branchLimit,
            },
          },
          tx,
        );
      }

      return next;
    });

    return {
      message: `Brand ${isTrusted ? 'marked as Trusted' : 'removed from Trusted'} successfully`,
      brandId: updated.id,
      isTrusted: updated.isTrusted,
      branchLimit: updated.branchLimit,
    };
  }

  /** Mark or unmark a branch as Featured for discovery feeds */
  async setBranchFeatured(branchId: string, isFeatured: boolean, adminId?: string) {
    const branch = await this.prisma.branch.findUnique({ where: { id: branchId } });
    if (!branch) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch not found',
      });
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const next = await tx.branch.update({
        where: { id: branchId },
        data: { isFeatured },
        select: { id: true, isFeatured: true },
      });

      if (adminId) {
        await this.adminAudit.log(
          {
            actorId: adminId,
            action: 'BRANCH_FEATURED_UPDATED',
            targetType: 'BRANCH',
            targetId: branchId,
            metadata: { isFeatured: next.isFeatured },
          },
          tx,
        );
      }

      return next;
    });

    return {
      message: `Branch ${isFeatured ? 'marked as Featured' : 'removed from Featured'} successfully`,
      branchId: updated.id,
      isFeatured: updated.isFeatured,
    };
  }

  /** List platform users with safe field projection (never exposes passwordHash or twoFactorSecret) */
  async listUsers(query: ListAdminUsersQueryDto) {
    const where: Prisma.UserWhereInput = {
      ...(query.role ? { role: query.role } : {}),
      ...(query.status ? { status: query.status } : {}),
      ...(query.search
        ? {
            OR: [
              { fullName: { contains: query.search, mode: 'insensitive' } },
              { email: { contains: query.search, mode: 'insensitive' } },
              { phone: { contains: query.search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    const [total, users] = await this.prisma.$transaction([
      this.prisma.user.count({ where }),
      this.prisma.user.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }],
        skip: query.skip,
        take: query.limit,
        select: {
          id: true,
          email: true,
          fullName: true,
          role: true,
          status: true,
          phone: true,
          gender: true,
          countryCode: true,
          emailVerifiedAt: true,
          profileCompletedAt: true,
          twoFactorEnabled: true,
          createdAt: true,
          updatedAt: true,
          city: { select: { id: true, name: true, province: true } },
          avatar: { select: { key: true } },
          brand: { select: { id: true, name: true, verifiedAt: true } },
        },
      }),
    ]);

    return {
      total,
      page: query.page,
      limit: query.limit,
      totalPages: Math.ceil(total / query.limit),
      data: users.map((u) => ({
        id: u.id,
        email: u.email,
        fullName: u.fullName,
        role: u.role,
        status: u.status,
        phone: u.phone,
        gender: u.gender,
        countryCode: u.countryCode ? u.countryCode.trim() : null,
        emailVerifiedAt: u.emailVerifiedAt,
        profileCompletedAt: u.profileCompletedAt,
        twoFactorEnabled: u.twoFactorEnabled,
        avatarUrl: u.avatar ? mediaUrl(u.avatar.key) : null,
        city: u.city,
        brand: u.brand,
        createdAt: u.createdAt,
        updatedAt: u.updatedAt,
      })),
    };
  }

  /** Suspend a user, revoke all active sessions, and evict Redis session caches immediately */
  async suspendUser(userId: string, adminId: string, reason: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, email: true, role: true, status: true },
    });

    if (!user) {
      throw new NotFoundException({
        code: 'USER_NOT_FOUND',
        message: 'User not found',
      });
    }
    if (user.id === adminId || user.role === Role.ADMIN) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'Cannot suspend your own account or another administrator',
      });
    }
    if (user.status === UserStatus.SUSPENDED) {
      throw new ConflictException({
        code: 'USER_ALREADY_SUSPENDED',
        message: 'User account is already suspended',
      });
    }

    const now = new Date();

    const activeSessionIds = await this.prisma.$transaction(async (tx) => {
      const sessions = await tx.session.findMany({
        where: { userId: user.id, revokedAt: null },
        select: { id: true },
      });

      await tx.user.update({
        where: { id: user.id },
        data: { status: UserStatus.SUSPENDED },
      });

      await tx.session.updateMany({
        where: { userId: user.id, revokedAt: null },
        data: { revokedAt: now },
      });

      await this.adminAudit.log(
        {
          actorId: adminId,
          action: 'USER_SUSPENDED',
          targetType: 'USER',
          targetId: user.id,
          reason,
          metadata: {
            email: user.email,
            role: user.role,
            revokedSessionsCount: sessions.length,
          },
        },
        tx,
      );

      return sessions.map((s) => s.id);
    });

    // Evict Redis session caches immediately so active JWTs are rejected on the next request
    if (activeSessionIds.length > 0 && this.redis.isReady()) {
      try {
        await this.redis.getClient().del(...activeSessionIds.map((sid) => `sess:${sid}`));
      } catch {
        // Best-effort cache eviction; DB status & revokedAt already reject uncached checks
      }
    }

    return {
      message: 'User suspended successfully',
      userId: user.id,
      status: UserStatus.SUSPENDED,
      revokedSessionsCount: activeSessionIds.length,
    };
  }

  /** Reactivate a suspended user account */
  async reactivateUser(userId: string, adminId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, email: true, role: true, status: true },
    });

    if (!user) {
      throw new NotFoundException({
        code: 'USER_NOT_FOUND',
        message: 'User not found',
      });
    }
    if (user.status !== UserStatus.SUSPENDED) {
      throw new ConflictException({
        code: 'INVALID_USER_STATUS',
        message: `Only suspended users can be reactivated (current status: ${user.status})`,
      });
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: user.id },
        data: {
          status: UserStatus.ACTIVE,
          failedLoginCount: 0,
          lockedUntil: null,
        },
      });

      await this.adminAudit.log(
        {
          actorId: adminId,
          action: 'USER_REACTIVATED',
          targetType: 'USER',
          targetId: user.id,
          metadata: { email: user.email, role: user.role },
        },
        tx,
      );
    });

    return {
      message: 'User reactivated successfully',
      userId: user.id,
      status: UserStatus.ACTIVE,
    };
  }

  /** Create a new platform city */
  async createCity(adminId: string, dto: CreateCityDto) {
    try {
      const city = await this.prisma.$transaction(async (tx) => {
        const created = await tx.city.create({
          data: {
            name: dto.name,
            province: dto.province,
            countryCode: dto.countryCode,
            isActive: dto.isActive ?? true,
          },
        });

        await this.adminAudit.log(
          {
            actorId: adminId,
            action: 'CITY_CREATED',
            targetType: 'CITY',
            targetId: created.id,
            metadata: {
              name: created.name,
              province: created.province,
              countryCode: created.countryCode.trim(),
              isActive: created.isActive,
            },
          },
          tx,
        );

        return created;
      });

      return {
        id: city.id,
        name: city.name,
        province: city.province,
        countryCode: city.countryCode.trim(),
        isActive: city.isActive,
      };
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ConflictException({
          code: 'CITY_ALREADY_EXISTS',
          message: `City "${dto.name}" already exists in country "${dto.countryCode}"`,
        });
      }
      throw err;
    }
  }

  /** Update an existing platform city */
  async updateCity(cityId: string, adminId: string, dto: UpdateCityDto) {
    const existing = await this.prisma.city.findUnique({ where: { id: cityId } });
    if (!existing) {
      throw new NotFoundException({
        code: 'CITY_NOT_FOUND',
        message: 'City not found',
      });
    }

    try {
      const updated = await this.prisma.$transaction(async (tx) => {
        const next = await tx.city.update({
          where: { id: cityId },
          data: {
            ...(dto.name !== undefined ? { name: dto.name } : {}),
            ...(dto.province !== undefined ? { province: dto.province } : {}),
            ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
          },
        });

        await this.adminAudit.log(
          {
            actorId: adminId,
            action: 'CITY_UPDATED',
            targetType: 'CITY',
            targetId: next.id,
            metadata: {
              name: next.name,
              province: next.province,
              countryCode: next.countryCode.trim(),
              isActive: next.isActive,
            },
          },
          tx,
        );

        return next;
      });

      return {
        id: updated.id,
        name: updated.name,
        province: updated.province,
        countryCode: updated.countryCode.trim(),
        isActive: updated.isActive,
      };
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ConflictException({
          code: 'CITY_ALREADY_EXISTS',
          message: `City "${dto.name}" already exists in country "${existing.countryCode.trim()}"`,
        });
      }
      throw err;
    }
  }

  /** List immutable admin audit log entries */
  async listAuditLogs(query: ListAuditLogsQueryDto) {
    const where: Prisma.AdminAuditLogWhereInput = {
      ...(query.actorId ? { actorId: query.actorId } : {}),
      ...(query.action ? { action: query.action } : {}),
      ...(query.targetType ? { targetType: query.targetType } : {}),
    };

    const [total, rows] = await this.prisma.$transaction([
      this.prisma.adminAuditLog.count({ where }),
      this.prisma.adminAuditLog.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }],
        skip: query.skip,
        take: query.limit,
        include: {
          actor: { select: { id: true, fullName: true, email: true } },
        },
      }),
    ]);

    return {
      total,
      page: query.page,
      limit: query.limit,
      totalPages: Math.ceil(total / query.limit),
      data: rows.map((row) => ({
        id: row.id,
        action: row.action,
        targetType: row.targetType,
        targetId: row.targetId,
        reason: row.reason,
        metadata: row.metadata ?? null,
        actor: row.actor,
        createdAt: row.createdAt,
      })),
    };
  }
}
