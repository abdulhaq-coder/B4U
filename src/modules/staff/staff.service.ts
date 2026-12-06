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
  EarningType,
  MediaPurpose,
  PaymentMethod,
  PaymentStatus,
  Prisma,
  WorkLogStatus,
} from '@prisma/client';
import { mediaUrl } from '../../common/utils/media-url.util';
import { toE164 } from '../../common/utils/phone.util';
import {
  getDayRangeUtc,
  getLocalDateString,
  getPeriodRangeUtc,
  isValidDateString,
} from '../../common/utils/time.util';
import { PrismaService } from '../../prisma/prisma.service';
import { computeDiscountedPrice } from '../catalog/catalog.util';
import { MediaService } from '../media/media.service';
import { CreateStaffDto, StaffServiceInputDto } from './dto/create-staff.dto';
import { CreateWorkLogDto } from './dto/create-work-log.dto';
import { DailySummaryQueryDto } from './dto/daily-summary-query.dto';
import { ListStaffQueryDto } from './dto/list-staff-query.dto';
import { PublicBranchStaffQueryDto } from './dto/public-branch-staff-query.dto';
import { StaffEarningsQueryDto } from './dto/staff-earnings-query.dto';
import { UpdateStaffStatusDto } from './dto/update-staff-status.dto';
import { UpdateStaffDto } from './dto/update-staff.dto';
import { VoidWorkLogDto } from './dto/void-work-log.dto';
import {
  buildPublicStaffSelect,
  formatBranchDisplayName,
  mapBookingToEarningsRecord,
  mapOwnerStaff,
  mapPublicStaff,
  mapWorkLogRecord,
  STAFF_DETAIL_INCLUDE,
} from './staff.mapper';

interface NormalizedServiceAssignment {
  serviceId: string;
  commissionPercent: number;
  isSpecialty: boolean;
}

export interface StaffBreakdownRow {
  staffId: string;
  fullName: string;
  title: string;
  avatarUrl: string | null;
  earningType: EarningType;
  isOnline: boolean;
  jobsCount: number;
  revenueGenerated: number;
  commissionEarned: number;
  cashCollected: number;
  cardCollected: number;
  onlineCollected: number;
  bankTransferCollected: number;
}

@Injectable()
export class StaffService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly media: MediaService,
  ) {}

  async createStaff(ownerId: string, dto: CreateStaffDto) {
    const branch = await this.prisma.branch.findUnique({
      where: { id: dto.branchId },
      select: {
        id: true,
        brandId: true,
        brand: { select: { ownerId: true } },
        city: { select: { countryCode: true } },
      },
    });

    if (!branch) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch not found',
      });
    }
    if (branch.brand.ownerId !== ownerId) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'You do not own this branch',
      });
    }

    const earningConfig = this.resolveEarningConfig({
      earningType: dto.earningType,
      baseSalary: dto.baseSalary ?? 0,
      defaultCommissionPercent: dto.defaultCommissionPercent ?? 0,
    });

    const normalizedServices = await this.validateAndNormalizeServices(
      branch.brandId,
      dto.services ?? [],
      earningConfig.earningType,
      earningConfig.defaultCommissionPercent,
    );

    const normalizedPhone = this.normalizePhone(dto.phone, branch.city.countryCode);

    const createdId = await this.prisma.$transaction(async (tx) => {
      const created = await tx.staff.create({
        data: {
          brandId: branch.brandId,
          branchId: branch.id,
          fullName: dto.fullName,
          title: dto.title,
          phone: normalizedPhone,
          earningType: earningConfig.earningType,
          baseSalary: earningConfig.baseSalary,
          defaultCommissionPercent: earningConfig.defaultCommissionPercent,
          isOnline: dto.isOnline ?? true,
        },
        select: { id: true },
      });

      if (dto.avatarId) {
        await this.media.claim(tx, {
          ids: [dto.avatarId],
          ownerId,
          purpose: MediaPurpose.STAFF_AVATAR,
          usedBy: `STAFF:${created.id}`,
        });
        await tx.staff.update({
          where: { id: created.id },
          data: { avatarId: dto.avatarId },
        });
      }

      if (normalizedServices.length) {
        await tx.staffService.createMany({
          data: normalizedServices.map((item) => ({
            staffId: created.id,
            serviceId: item.serviceId,
            commissionPercent: item.commissionPercent,
            isSpecialty: item.isSpecialty,
          })),
        });
      }

      return created.id;
    });

    const fullStaff = await this.prisma.staff.findUniqueOrThrow({
      where: { id: createdId },
      include: STAFF_DETAIL_INCLUDE,
    });

    return mapOwnerStaff(fullStaff);
  }

  async listStaff(ownerId: string, query: ListStaffQueryDto) {
    const brand = await this.prisma.brand.findUnique({
      where: { ownerId },
      select: { id: true },
    });

    if (!brand) {
      return {
        summary: { totalStaff: 0, onlineStaff: 0, offlineStaff: 0 },
        total: 0,
        page: query.page,
        limit: query.limit,
        totalPages: 0,
        data: [],
      };
    }

    if (query.branchId) {
      const branch = await this.prisma.branch.findUnique({
        where: { id: query.branchId },
        select: { id: true, brandId: true },
      });
      if (!branch) {
        throw new NotFoundException({
          code: 'BRANCH_NOT_FOUND',
          message: 'Branch not found',
        });
      }
      if (branch.brandId !== brand.id) {
        throw new ForbiddenException({
          code: 'FORBIDDEN',
          message: 'You do not own this branch',
        });
      }
    }

    const scopeWhere: Prisma.StaffWhereInput = {
      brandId: brand.id,
      deletedAt: null,
      ...(query.branchId ? { branchId: query.branchId } : {}),
    };

    const where: Prisma.StaffWhereInput = {
      ...scopeWhere,
      ...(query.status === 'online' ? { isOnline: true } : {}),
      ...(query.status === 'offline' ? { isOnline: false } : {}),
      ...(query.earningType ? { earningType: query.earningType } : {}),
      ...(query.search
        ? {
            OR: [
              { fullName: { contains: query.search, mode: 'insensitive' } },
              { title: { contains: query.search, mode: 'insensitive' } },
              { phone: { contains: query.search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    const [totalStaff, onlineStaff, total, rows] = await this.prisma.$transaction([
      this.prisma.staff.count({ where: scopeWhere }),
      this.prisma.staff.count({ where: { ...scopeWhere, isOnline: true } }),
      this.prisma.staff.count({ where }),
      this.prisma.staff.findMany({
        where,
        orderBy: [{ isOnline: 'desc' }, { createdAt: 'desc' }],
        skip: query.skip,
        take: query.limit,
        include: STAFF_DETAIL_INCLUDE,
      }),
    ]);

    return {
      summary: {
        totalStaff,
        onlineStaff,
        offlineStaff: Math.max(0, totalStaff - onlineStaff),
      },
      total,
      page: query.page,
      limit: query.limit,
      totalPages: Math.ceil(total / query.limit),
      data: rows.map(mapOwnerStaff),
    };
  }

  async getStaff(ownerId: string, staffId: string) {
    const staff = await this.prisma.staff.findUnique({
      where: { id: staffId },
      include: STAFF_DETAIL_INCLUDE,
    });

    if (!staff || staff.deletedAt !== null) {
      throw new NotFoundException({
        code: 'STAFF_NOT_FOUND',
        message: 'Staff member not found',
      });
    }
    if (staff.branch.brand.ownerId !== ownerId) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'You do not own this staff member',
      });
    }

    return mapOwnerStaff(staff);
  }

  async updateStaff(ownerId: string, staffId: string, dto: UpdateStaffDto) {
    const existing = await this.prisma.staff.findUnique({
      where: { id: staffId },
      select: {
        id: true,
        brandId: true,
        branchId: true,
        avatarId: true,
        earningType: true,
        baseSalary: true,
        defaultCommissionPercent: true,
        deletedAt: true,
        branch: {
          select: {
            brand: { select: { ownerId: true } },
            city: { select: { countryCode: true } },
          },
        },
      },
    });

    if (!existing || existing.deletedAt !== null) {
      throw new NotFoundException({
        code: 'STAFF_NOT_FOUND',
        message: 'Staff member not found',
      });
    }
    if (existing.branch.brand.ownerId !== ownerId) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'You do not own this staff member',
      });
    }

    let countryCode = existing.branch.city.countryCode;
    if (dto.branchId !== undefined && dto.branchId !== existing.branchId) {
      const targetBranch = await this.prisma.branch.findUnique({
        where: { id: dto.branchId },
        select: {
          id: true,
          brandId: true,
          city: { select: { countryCode: true } },
        },
      });
      if (!targetBranch) {
        throw new NotFoundException({
          code: 'BRANCH_NOT_FOUND',
          message: 'Target branch not found',
        });
      }
      if (targetBranch.brandId !== existing.brandId) {
        throw new ForbiddenException({
          code: 'FORBIDDEN',
          message: 'Target branch does not belong to your brand',
        });
      }
      countryCode = targetBranch.city.countryCode;
    }

    const nextEarningType = dto.earningType ?? existing.earningType;
    const candidateBaseSalary =
      dto.baseSalary !== undefined ? dto.baseSalary : existing.baseSalary;
    const candidateDefaultCommission =
      dto.defaultCommissionPercent !== undefined
        ? dto.defaultCommissionPercent
        : existing.defaultCommissionPercent;

    const earningConfig = this.resolveEarningConfig({
      earningType: nextEarningType,
      baseSalary: candidateBaseSalary,
      defaultCommissionPercent: candidateDefaultCommission,
      applyCommissionToAll: dto.applyCommissionToAll,
    });

    const normalizedServices =
      dto.services !== undefined
        ? await this.validateAndNormalizeServices(
            existing.brandId,
            dto.services,
            earningConfig.earningType,
            earningConfig.defaultCommissionPercent,
            dto.applyCommissionToAll,
          )
        : null;

    const normalizedPhone =
      dto.phone !== undefined ? this.normalizePhone(dto.phone, countryCode) : undefined;

    await this.prisma.$transaction(async (tx) => {
      let nextAvatarId: string | null | undefined;
      let avatarToRelease: string | null = null;

      if (dto.avatarId !== undefined) {
        if (dto.avatarId === null) {
          nextAvatarId = null;
          if (existing.avatarId) {
            avatarToRelease = existing.avatarId;
          }
        } else if (dto.avatarId !== existing.avatarId) {
          await this.media.claim(tx, {
            ids: [dto.avatarId],
            ownerId,
            purpose: MediaPurpose.STAFF_AVATAR,
            usedBy: `STAFF:${existing.id}`,
          });
          nextAvatarId = dto.avatarId;
          if (existing.avatarId) {
            avatarToRelease = existing.avatarId;
          }
        }
      }

      await tx.staff.update({
        where: { id: existing.id },
        data: {
          ...(dto.branchId !== undefined ? { branchId: dto.branchId } : {}),
          ...(dto.fullName !== undefined ? { fullName: dto.fullName } : {}),
          ...(dto.title !== undefined ? { title: dto.title } : {}),
          ...(normalizedPhone !== undefined ? { phone: normalizedPhone } : {}),
          ...(nextAvatarId !== undefined ? { avatarId: nextAvatarId } : {}),
          ...(dto.isOnline !== undefined ? { isOnline: dto.isOnline } : {}),
          earningType: earningConfig.earningType,
          baseSalary: earningConfig.baseSalary,
          defaultCommissionPercent: earningConfig.defaultCommissionPercent,
        },
      });

      if (avatarToRelease) {
        await this.media.release(tx, [avatarToRelease]);
      }

      if (normalizedServices !== null) {
        await tx.staffService.deleteMany({ where: { staffId: existing.id } });
        if (normalizedServices.length) {
          await tx.staffService.createMany({
            data: normalizedServices.map((item) => ({
              staffId: existing.id,
              serviceId: item.serviceId,
              commissionPercent: item.commissionPercent,
              isSpecialty: item.isSpecialty,
            })),
          });
        }
      } else if (earningConfig.earningType === EarningType.SALARY) {
        await tx.staffService.updateMany({
          where: { staffId: existing.id },
          data: { commissionPercent: 0 },
        });
      } else if (dto.applyCommissionToAll !== undefined) {
        await tx.staffService.updateMany({
          where: { staffId: existing.id },
          data: { commissionPercent: dto.applyCommissionToAll },
        });
      } else if (
        existing.earningType === EarningType.SALARY &&
        earningConfig.defaultCommissionPercent > 0
      ) {
        await tx.staffService.updateMany({
          where: { staffId: existing.id, commissionPercent: 0 },
          data: { commissionPercent: earningConfig.defaultCommissionPercent },
        });
      }
    });

    const updated = await this.prisma.staff.findUniqueOrThrow({
      where: { id: existing.id },
      include: STAFF_DETAIL_INCLUDE,
    });

    return mapOwnerStaff(updated);
  }

  async updateStatus(ownerId: string, staffId: string, dto: UpdateStaffStatusDto) {
    const existing = await this.prisma.staff.findUnique({
      where: { id: staffId },
      select: {
        id: true,
        deletedAt: true,
        brand: { select: { ownerId: true } },
      },
    });

    if (!existing || existing.deletedAt !== null) {
      throw new NotFoundException({
        code: 'STAFF_NOT_FOUND',
        message: 'Staff member not found',
      });
    }
    if (existing.brand.ownerId !== ownerId) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'You do not own this staff member',
      });
    }

    const updated = await this.prisma.staff.update({
      where: { id: staffId },
      data: { isOnline: dto.isOnline },
      select: { id: true, isOnline: true, updatedAt: true },
    });

    return updated;
  }

  async deleteStaff(ownerId: string, staffId: string) {
    const existing = await this.prisma.staff.findUnique({
      where: { id: staffId },
      select: {
        id: true,
        avatarId: true,
        deletedAt: true,
        brand: { select: { ownerId: true } },
      },
    });

    if (!existing || existing.deletedAt !== null) {
      throw new NotFoundException({
        code: 'STAFF_NOT_FOUND',
        message: 'Staff member not found',
      });
    }
    if (existing.brand.ownerId !== ownerId) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'You do not own this staff member',
      });
    }

    const upcomingBookingsCount = await this.prisma.booking.count({
      where: {
        staffId: existing.id,
        status: { in: [BookingStatus.PENDING, BookingStatus.CONFIRMED] },
        endsAt: { gt: new Date() },
      },
    });

    if (upcomingBookingsCount > 0) {
      throw new ConflictException({
        code: 'STAFF_HAS_UPCOMING_BOOKINGS',
        message:
          'Cannot delete staff member with upcoming pending or confirmed bookings. Please complete, cancel, or reassign them first.',
      });
    }

    const [workLogCount, bookingCount] = await Promise.all([
      this.prisma.staffWorkLog.count({ where: { staffId } }),
      this.prisma.booking.count({ where: { staffId } }),
    ]);

    if (workLogCount > 0 || bookingCount > 0) {
      await this.prisma.staff.update({
        where: { id: staffId },
        data: { deletedAt: new Date(), isOnline: false },
      });

      return {
        id: staffId,
        deleted: true,
        softDeleted: true,
        message: 'Staff member archived to preserve financial work log and booking history',
      };
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.staff.delete({ where: { id: staffId } });
      if (existing.avatarId) {
        await this.media.release(tx, [existing.avatarId]);
      }
    });

    return {
      id: staffId,
      deleted: true,
      softDeleted: false,
      message: 'Staff member deleted permanently',
    };
  }

  async createWorkLog(ownerId: string, staffId: string, dto: CreateWorkLogDto) {
    const staff = await this.prisma.staff.findUnique({
      where: { id: staffId },
      select: {
        id: true,
        brandId: true,
        branchId: true,
        earningType: true,
        defaultCommissionPercent: true,
        deletedAt: true,
        brand: { select: { ownerId: true } },
        branch: {
          select: {
            currency: true,
            city: { select: { countryCode: true } },
          },
        },
      },
    });

    if (!staff || staff.deletedAt !== null) {
      throw new NotFoundException({
        code: 'STAFF_NOT_FOUND',
        message: 'Staff member not found',
      });
    }
    if (staff.brand.ownerId !== ownerId) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'You do not own this staff member',
      });
    }

    if (dto.serviceId && dto.dealId) {
      throw new BadRequestException({
        code: 'CONFLICTING_WORK_ITEM',
        message: 'Provide either serviceId or dealId, not both',
      });
    }
    if (!dto.serviceId && !dto.dealId && !dto.customServiceName) {
      throw new BadRequestException({
        code: 'WORK_ITEM_REQUIRED',
        message: 'Provide at least one of serviceId, dealId, or customServiceName',
      });
    }

    const performedAt = dto.performedAt ? new Date(dto.performedAt) : new Date();

    let resolvedServiceName: string;
    let finalAmount: number;
    let resolvedPercent: number;

    if (dto.serviceId) {
      const service = await this.prisma.service.findUnique({
        where: { id: dto.serviceId },
        select: {
          id: true,
          brandId: true,
          name: true,
          price: true,
          discountPercent: true,
          isActive: true,
          branchOverrides: {
            where: { branchId: staff.branchId },
            take: 1,
            select: {
              isAvailable: true,
              priceOverride: true,
              discountPercentOverride: true,
            },
          },
          staffAssignments: {
            where: { staffId: staff.id },
            take: 1,
            select: { commissionPercent: true },
          },
        },
      });

      if (!service || service.brandId !== staff.brandId) {
        throw new BadRequestException({
          code: 'INVALID_SERVICE',
          message: 'Selected service does not belong to this salon brand',
        });
      }

      const override = service.branchOverrides[0];
      if (!service.isActive || override?.isAvailable === false) {
        throw new BadRequestException({
          code: 'INVALID_SERVICE',
          message: 'Selected service is inactive or unavailable at this branch',
        });
      }

      const basePrice = override?.priceOverride ?? service.price;
      const discountPercent = override?.discountPercentOverride ?? service.discountPercent;
      const effectivePrice = computeDiscountedPrice(basePrice, discountPercent);

      resolvedServiceName = dto.customServiceName ?? service.name;
      finalAmount = dto.amount ?? effectivePrice;
      resolvedPercent =
        service.staffAssignments[0]?.commissionPercent ?? staff.defaultCommissionPercent;
    } else if (dto.dealId) {
      const deal = await this.prisma.deal.findUnique({
        where: { id: dto.dealId },
        select: {
          id: true,
          brandId: true,
          name: true,
          discountedPrice: true,
          isActive: true,
          startsAt: true,
          endsAt: true,
          branches: { select: { branchId: true } },
        },
      });

      if (!deal || deal.brandId !== staff.brandId) {
        throw new BadRequestException({
          code: 'INVALID_DEAL',
          message: 'Selected deal does not belong to this salon brand',
        });
      }

      const isOutsideWindow =
        (deal.startsAt && deal.startsAt > performedAt) ||
        (deal.endsAt && deal.endsAt < performedAt);
      const isBranchAllowed =
        deal.branches.length === 0 || deal.branches.some((b) => b.branchId === staff.branchId);

      if (!deal.isActive || isOutsideWindow || !isBranchAllowed) {
        throw new BadRequestException({
          code: 'INVALID_DEAL',
          message: 'Selected deal is inactive, expired, or not valid for this branch',
        });
      }

      resolvedServiceName = dto.customServiceName ?? deal.name;
      finalAmount = dto.amount ?? deal.discountedPrice;
      resolvedPercent = staff.defaultCommissionPercent;
    } else {
      if (dto.amount === undefined) {
        throw new BadRequestException({
          code: 'AMOUNT_REQUIRED',
          message: 'amount is required when logging a custom service',
        });
      }
      resolvedServiceName = dto.customServiceName!;
      finalAmount = dto.amount;
      resolvedPercent = staff.defaultCommissionPercent;
    }

    if (finalAmount < 1) {
      throw new BadRequestException({
        code: 'AMOUNT_REQUIRED',
        message: 'Work log amount must be at least 1',
      });
    }

    let snapshotPercent = 0;
    let commissionAmount = 0;

    if (staff.earningType === EarningType.SALARY) {
      if (dto.commissionPercentOverride !== undefined && dto.commissionPercentOverride > 0) {
        throw new BadRequestException({
          code: 'INVALID_COMMISSION_OVERRIDE',
          message: 'Commission override cannot be greater than 0 for SALARY staff',
        });
      }
      snapshotPercent = 0;
      commissionAmount = 0;
    } else {
      snapshotPercent = dto.commissionPercentOverride ?? resolvedPercent;
      commissionAmount = Math.round((finalAmount * snapshotPercent) / 100);
    }

    const normalizedCustomerPhone = dto.customerPhone
      ? this.normalizePhone(dto.customerPhone, staff.branch.city.countryCode)
      : null;

    const log = await this.prisma.staffWorkLog.create({
      data: {
        brandId: staff.brandId,
        branchId: staff.branchId,
        staffId: staff.id,
        serviceId: dto.serviceId ?? null,
        dealId: dto.dealId ?? null,
        serviceName: resolvedServiceName,
        amount: finalAmount,
        earningTypeSnapshot: staff.earningType,
        commissionPercent: snapshotPercent,
        commissionAmount,
        paymentMethod: dto.paymentMethod ?? PaymentMethod.CASH,
        customerName: dto.customerName ?? null,
        customerPhone: normalizedCustomerPhone,
        notes: dto.notes ?? null,
        performedAt,
      },
    });

    return mapWorkLogRecord(log, staff.branch.currency);
  }

  async voidWorkLog(ownerId: string, logId: string, dto: VoidWorkLogDto) {
    const existing = await this.prisma.staffWorkLog.findUnique({
      where: { id: logId },
      include: {
        brand: { select: { ownerId: true } },
        branch: { select: { currency: true } },
      },
    });

    if (!existing) {
      throw new NotFoundException({
        code: 'WORK_LOG_NOT_FOUND',
        message: 'Work log not found',
      });
    }
    if (existing.brand.ownerId !== ownerId) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'You do not own this work log',
      });
    }
    if (existing.status === WorkLogStatus.VOIDED) {
      throw new BadRequestException({
        code: 'WORK_LOG_ALREADY_VOIDED',
        message: 'This work log has already been voided',
      });
    }

    const updated = await this.prisma.staffWorkLog.update({
      where: { id: logId },
      data: {
        status: WorkLogStatus.VOIDED,
        voidReason: dto.reason,
        voidedAt: new Date(),
      },
    });

    return mapWorkLogRecord(updated, existing.branch.currency);
  }

  async getStaffEarnings(ownerId: string, staffId: string, query: StaffEarningsQueryDto) {
    const staff = await this.prisma.staff.findUnique({
      where: { id: staffId },
      include: STAFF_DETAIL_INCLUDE,
    });

    if (!staff) {
      throw new NotFoundException({
        code: 'STAFF_NOT_FOUND',
        message: 'Staff member not found',
      });
    }
    if (staff.branch.brand.ownerId !== ownerId) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'You do not own this staff member',
      });
    }

    const timezone = staff.branch.timezone;
    let startUtc: Date | null = null;
    let endUtc: Date | null = null;
    let effectivePeriod: string = query.period;

    if (query.from || query.to) {
      if (query.from && !isValidDateString(query.from)) {
        throw new BadRequestException({
          code: 'INVALID_DATE',
          message: 'from must be a valid calendar date in YYYY-MM-DD format',
        });
      }
      if (query.to && !isValidDateString(query.to)) {
        throw new BadRequestException({
          code: 'INVALID_DATE',
          message: 'to must be a valid calendar date in YYYY-MM-DD format',
        });
      }
      if (query.from && query.to && query.from > query.to) {
        throw new BadRequestException({
          code: 'INVALID_DATE_RANGE',
          message: 'from date must be less than or equal to to date',
        });
      }

      startUtc = query.from ? getDayRangeUtc(query.from, timezone).startUtc : null;
      endUtc = query.to ? getDayRangeUtc(query.to, timezone).endUtc : null;
      effectivePeriod = 'custom';
    } else {
      const range = getPeriodRangeUtc(query.period, timezone);
      startUtc = range.startUtc;
      endUtc = range.endUtc;
    }

    const performedAtFilter: Prisma.DateTimeFilter = {
      ...(startUtc ? { gte: startUtc } : {}),
      ...(endUtc ? { lt: endUtc } : {}),
    };

    const hasDateWindow = Boolean(startUtc || endUtc);

    const logBaseWhere: Prisma.StaffWorkLogWhereInput = {
      staffId: staff.id,
      ...(hasDateWindow ? { performedAt: performedAtFilter } : {}),
    };

    const logCompletedWhere: Prisma.StaffWorkLogWhereInput = {
      ...logBaseWhere,
      status: WorkLogStatus.COMPLETED,
    };

    const logVoidedWhere: Prisma.StaffWorkLogWhereInput = {
      ...logBaseWhere,
      status: WorkLogStatus.VOIDED,
    };

    const bookingBaseWhere: Prisma.BookingWhereInput = {
      staffId: staff.id,
      ...(hasDateWindow
        ? {
            OR: [
              {
                status: BookingStatus.COMPLETED,
                paymentStatus: PaymentStatus.PAID,
                completedAt: performedAtFilter,
              },
              { status: { not: BookingStatus.COMPLETED }, startsAt: performedAtFilter },
            ],
          }
        : {
            OR: [
              { status: BookingStatus.COMPLETED, paymentStatus: PaymentStatus.PAID },
              { status: { not: BookingStatus.COMPLETED } },
            ],
          }),
    };

    const bookingCompletedWhere: Prisma.BookingWhereInput = {
      staffId: staff.id,
      status: BookingStatus.COMPLETED,
      paymentStatus: PaymentStatus.PAID,
      ...(hasDateWindow ? { completedAt: performedAtFilter } : {}),
    };

    const shouldFetchLogs =
      query.recordStatus === 'all' ||
      query.recordStatus === 'completed' ||
      query.recordStatus === 'voided';

    const logRecordsWhere: Prisma.StaffWorkLogWhereInput =
      query.recordStatus === 'completed'
        ? logCompletedWhere
        : query.recordStatus === 'voided'
          ? logVoidedWhere
          : logBaseWhere;

    const shouldFetchBookings = query.recordStatus !== 'voided';
    const bookingRecordsWhere: Prisma.BookingWhereInput =
      query.recordStatus === 'completed'
        ? bookingCompletedWhere
        : query.recordStatus === 'confirmed'
          ? { ...bookingBaseWhere, status: BookingStatus.CONFIRMED }
          : query.recordStatus === 'pending'
            ? { ...bookingBaseWhere, status: BookingStatus.PENDING }
            : query.recordStatus === 'cancelled'
              ? { ...bookingBaseWhere, status: BookingStatus.CANCELLED }
              : bookingBaseWhere;

    const fetchLimit = query.skip + query.limit;

    const [
      completedLogAgg,
      voidedLogCount,
      completedBookingAgg,
      bookingStatusGroups,
      matchingLogs,
      matchingBookings,
    ] = await Promise.all([
      this.prisma.staffWorkLog.aggregate({
        where: logCompletedWhere,
        _count: { _all: true },
        _sum: { amount: true, commissionAmount: true },
      }),
      this.prisma.staffWorkLog.count({ where: logVoidedWhere }),
      this.prisma.booking.aggregate({
        where: bookingCompletedWhere,
        _count: { _all: true },
        _sum: { totalPrice: true, commissionTotal: true },
      }),
      this.prisma.booking.groupBy({
        by: ['status'],
        where: bookingBaseWhere,
        _count: { _all: true },
      }),
      shouldFetchLogs
        ? this.prisma.staffWorkLog.findMany({
            where: logRecordsWhere,
            orderBy: [{ performedAt: 'desc' }, { createdAt: 'desc' }],
            take: fetchLimit,
          })
        : Promise.resolve([]),
      shouldFetchBookings
        ? this.prisma.booking.findMany({
            where: bookingRecordsWhere,
            orderBy: [{ startsAt: 'desc' }, { createdAt: 'desc' }],
            take: fetchLimit,
            select: {
              id: true,
              bookingCode: true,
              source: true,
              staffId: true,
              branchId: true,
              totalPrice: true,
              currency: true,
              earningTypeSnapshot: true,
              commissionTotal: true,
              paymentMethod: true,
              customerName: true,
              customerPhone: true,
              notes: true,
              status: true,
              cancellationReason: true,
              cancelledAt: true,
              startsAt: true,
              completedAt: true,
              createdAt: true,
              items: {
                orderBy: [{ sortOrder: 'asc' }],
                select: {
                  serviceId: true,
                  dealId: true,
                  itemName: true,
                  commissionPercent: true,
                },
              },
            },
          })
        : Promise.resolve([]),
    ]);

    let confirmedCount = 0;
    let pendingCount = 0;
    let cancelledCount = 0;
    let totalMatchingBookingsInBase = 0;
    for (const grp of bookingStatusGroups) {
      totalMatchingBookingsInBase += grp._count._all;
      if (grp.status === BookingStatus.CONFIRMED) confirmedCount = grp._count._all;
      else if (grp.status === BookingStatus.PENDING) pendingCount = grp._count._all;
      else if (grp.status === BookingStatus.CANCELLED) cancelledCount = grp._count._all;
    }

    const completedCount = completedLogAgg._count._all + completedBookingAgg._count._all;
    const grossRevenue =
      (completedLogAgg._sum.amount ?? 0) + (completedBookingAgg._sum.totalPrice ?? 0);
    const commissionEarned =
      (completedLogAgg._sum.commissionAmount ?? 0) +
      (completedBookingAgg._sum.commissionTotal ?? 0);
    const avgPerJob = completedCount > 0 ? Math.round(grossRevenue / completedCount) : 0;

    let totalEarnings: number;
    let baseSalary = 0;

    if (staff.earningType === EarningType.SALARY) {
      baseSalary = staff.baseSalary;
      totalEarnings = staff.baseSalary + commissionEarned;
    } else if (staff.earningType === EarningType.COMMISSION) {
      baseSalary = 0;
      totalEarnings = commissionEarned;
    } else {
      baseSalary = staff.baseSalary;
      totalEarnings = staff.baseSalary + commissionEarned;
    }

    const currency = staff.branch.currency;

    const unifiedRecords = [
      ...matchingLogs.map((record) => mapWorkLogRecord(record, currency, 'MANUAL_WORK_LOG')),
      ...matchingBookings.map((booking) => mapBookingToEarningsRecord(booking)),
    ].sort((a, b) => {
      const perfDiff = b.performedAt.getTime() - a.performedAt.getTime();
      if (perfDiff !== 0) return perfDiff;
      return b.createdAt.getTime() - a.createdAt.getTime();
    });

    const recordsTotal =
      query.recordStatus === 'completed'
        ? completedCount
        : query.recordStatus === 'voided'
          ? voidedLogCount
          : query.recordStatus === 'confirmed'
            ? confirmedCount
            : query.recordStatus === 'pending'
              ? pendingCount
              : query.recordStatus === 'cancelled'
                ? cancelledCount
                : completedLogAgg._count._all + voidedLogCount + totalMatchingBookingsInBase;
    const paginatedRecords = unifiedRecords.slice(query.skip, query.skip + query.limit);

    return {
      staff: mapOwnerStaff(staff),
      period: effectivePeriod,
      range: {
        startUtc: startUtc ? startUtc.toISOString() : null,
        endUtc: endUtc ? endUtc.toISOString() : null,
        timezone,
      },
      currency,
      earnings: {
        totalEarnings,
        baseSalary,
        commissionEarned,
        grossRevenue,
        completedCount,
        avgPerJob,
      },
      statusCounts: {
        all: completedCount + confirmedCount + pendingCount + cancelledCount + voidedLogCount,
        completed: completedCount,
        confirmed: confirmedCount,
        pending: pendingCount,
        cancelled: cancelledCount,
        voided: voidedLogCount,
      },
      total: recordsTotal,
      page: query.page,
      limit: query.limit,
      totalPages: Math.ceil(recordsTotal / query.limit),
      records: paginatedRecords,
    };
  }

  async getBranchDailySummary(ownerId: string, branchId: string, query: DailySummaryQueryDto) {
    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
      select: {
        id: true,
        name: true,
        timezone: true,
        currency: true,
        brand: { select: { id: true, name: true, ownerId: true } },
      },
    });

    if (!branch) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch not found',
      });
    }
    if (branch.brand.ownerId !== ownerId) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'You do not own this branch',
      });
    }

    const dateStr = query.date ?? getLocalDateString(new Date(), branch.timezone);
    if (!isValidDateString(dateStr)) {
      throw new BadRequestException({
        code: 'INVALID_DATE',
        message: 'date must be a valid calendar date in YYYY-MM-DD format',
      });
    }

    const { startUtc, endUtc } = getDayRangeUtc(dateStr, branch.timezone);

    const logWhere: Prisma.StaffWorkLogWhereInput = {
      branchId: branch.id,
      status: WorkLogStatus.COMPLETED,
      performedAt: { gte: startUtc, lt: endUtc },
    };

    const bookingWhere: Prisma.BookingWhereInput = {
      branchId: branch.id,
      status: BookingStatus.COMPLETED,
      paymentStatus: PaymentStatus.PAID,
      completedAt: { gte: startUtc, lt: endUtc },
    };

    const [logs, completedBookings, staffList, activeExpenses] = await Promise.all([
      this.prisma.staffWorkLog.findMany({
        where: logWhere,
        select: {
          staffId: true,
          amount: true,
          commissionAmount: true,
          paymentMethod: true,
        },
      }),
      this.prisma.booking.findMany({
        where: bookingWhere,
        select: {
          staffId: true,
          totalPrice: true,
          commissionTotal: true,
          paymentMethod: true,
        },
      }),
      this.prisma.staff.findMany({
        where: {
          OR: [
            { branchId: branch.id, deletedAt: null },
            { workLogs: { some: logWhere } },
            { bookings: { some: bookingWhere } },
          ],
        },
        select: {
          id: true,
          fullName: true,
          title: true,
          earningType: true,
          isOnline: true,
          avatar: { select: { key: true } },
        },
      }),
      this.prisma.branchExpense.findMany({
        where: {
          branchId: branch.id,
          voidedAt: null,
          incurredAt: { gte: startUtc, lt: endUtc },
        },
        select: {
          amount: true,
          paymentMethod: true,
        },
      }),
    ]);

    const breakdownMap = new Map<string, StaffBreakdownRow>();
    for (const member of staffList) {
      breakdownMap.set(member.id, {
        staffId: member.id,
        fullName: member.fullName,
        title: member.title,
        avatarUrl: member.avatar ? mediaUrl(member.avatar.key) : null,
        earningType: member.earningType,
        isOnline: member.isOnline,
        jobsCount: 0,
        revenueGenerated: 0,
        commissionEarned: 0,
        cashCollected: 0,
        cardCollected: 0,
        onlineCollected: 0,
        bankTransferCollected: 0,
      });
    }

    let totalJobs = 0;
    let totalRevenue = 0;
    let cashTotal = 0;
    let cardTotal = 0;
    let onlineTotal = 0;
    let bankTransferTotal = 0;
    let totalStaffCommissionPayable = 0;

    const accumulateEntry = (entry: {
      staffId: string;
      amount: number;
      commissionAmount: number;
      paymentMethod: PaymentMethod;
    }) => {
      totalJobs += 1;
      totalRevenue += entry.amount;
      totalStaffCommissionPayable += entry.commissionAmount;

      const row = breakdownMap.get(entry.staffId);
      if (row) {
        row.jobsCount += 1;
        row.revenueGenerated += entry.amount;
        row.commissionEarned += entry.commissionAmount;
      }

      switch (entry.paymentMethod) {
        case PaymentMethod.CASH:
          cashTotal += entry.amount;
          if (row) row.cashCollected += entry.amount;
          break;
        case PaymentMethod.CARD:
          cardTotal += entry.amount;
          if (row) row.cardCollected += entry.amount;
          break;
        case PaymentMethod.ONLINE:
          onlineTotal += entry.amount;
          if (row) row.onlineCollected += entry.amount;
          break;
        case PaymentMethod.BANK_TRANSFER:
          bankTransferTotal += entry.amount;
          if (row) row.bankTransferCollected += entry.amount;
          break;
      }
    };

    for (const log of logs) {
      accumulateEntry(log);
    }

    for (const booking of completedBookings) {
      accumulateEntry({
        staffId: booking.staffId,
        amount: booking.totalPrice,
        commissionAmount: booking.commissionTotal,
        paymentMethod: booking.paymentMethod,
      });
    }

    const staffBreakdown = [...breakdownMap.values()].sort((a, b) => {
      if (b.revenueGenerated !== a.revenueGenerated) {
        return b.revenueGenerated - a.revenueGenerated;
      }
      if (b.jobsCount !== a.jobsCount) {
        return b.jobsCount - a.jobsCount;
      }
      return a.fullName.localeCompare(b.fullName);
    });

    let rawTotalExpenses = 0;
    let rawCashExpenses = 0;
    for (const exp of activeExpenses) {
      const amt = Number(exp.amount);
      rawTotalExpenses += amt;
      if (exp.paymentMethod === PaymentMethod.CASH) {
        rawCashExpenses += amt;
      }
    }

    const round2 = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;
    const netOwnerRevenue = totalRevenue - totalStaffCommissionPayable;
    const totalExpenses = round2(rawTotalExpenses);
    const cashExpenses = round2(rawCashExpenses);
    const expensesCount = activeExpenses.length;
    const netCashInDrawer = round2(cashTotal - cashExpenses);
    const netProfitAfterExpenses = round2(netOwnerRevenue - totalExpenses);

    const totals = {
      totalJobs,
      totalRevenue,
      cashTotal,
      cardTotal,
      onlineTotal,
      bankTransferTotal,
      totalStaffCommissionPayable,
      netOwnerRevenue,
      totalExpenses,
      cashExpenses,
      expensesCount,
      netCashInDrawer,
      netProfitAfterExpenses,
    };

    return {
      branch: {
        id: branch.id,
        name: branch.name,
        displayName: formatBranchDisplayName(branch.brand.name, branch.name),
        timezone: branch.timezone,
        currency: branch.currency,
      },
      date: dateStr,
      range: {
        startUtc: startUtc.toISOString(),
        endUtc: endUtc.toISOString(),
      },
      totals,
      summary: totals,
      staffBreakdown,
    };
  }

  async listPublicBranchStaff(branchId: string, query: PublicBranchStaffQueryDto) {
    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
      select: { id: true, brandId: true, status: true, ratingAvg: true },
    });

    if (!branch || branch.status !== BranchStatus.APPROVED) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Salon branch not found',
      });
    }

    if (query.dealId) {
      const now = new Date();
      const deal = await this.prisma.deal.findUnique({
        where: { id: query.dealId },
        select: {
          id: true,
          brandId: true,
          isActive: true,
          startsAt: true,
          endsAt: true,
          branches: { select: { branchId: true } },
        },
      });

      const isBranchAllowed =
        deal !== null &&
        (deal.branches.length === 0 || deal.branches.some((b) => b.branchId === branch.id));
      const isWithinWindow =
        deal !== null &&
        (!deal.startsAt || deal.startsAt <= now) &&
        (!deal.endsAt || deal.endsAt >= now);

      if (!deal || deal.brandId !== branch.brandId || !deal.isActive || !isBranchAllowed || !isWithinWindow) {
        throw new BadRequestException({
          code: 'INVALID_DEAL',
          message: 'Selected deal is invalid, inactive, or not available at this branch',
        });
      }
    }

    const requiredServiceIds = [
      ...new Set([
        ...(query.serviceId ? [query.serviceId] : []),
        ...(query.serviceIds ?? []),
      ]),
    ];

    const [allOnlineRoles, staffMembers] = await Promise.all([
      this.prisma.staff.findMany({
        where: {
          branchId: branch.id,
          deletedAt: null,
          isOnline: true,
        },
        select: { title: true },
      }),
      this.prisma.staff.findMany({
        where: {
          branchId: branch.id,
          deletedAt: null,
          isOnline: true,
          ...(query.roleTitle
            ? { title: { equals: query.roleTitle, mode: 'insensitive' } }
            : {}),
          ...(requiredServiceIds.length > 0
            ? {
                AND: requiredServiceIds.map((sid) => ({
                  services: {
                    some: {
                      serviceId: sid,
                      service: {
                        isActive: true,
                        branchOverrides: { none: { branchId: branch.id, isAvailable: false } },
                      },
                    },
                  },
                })),
              }
            : {}),
        },
        orderBy: [{ fullName: 'asc' }],
        select: buildPublicStaffSelect(branch.id),
      }),
    ]);

    const availableRoles = [
      ...new Set(
        allOnlineRoles
          .map((row) => row.title.trim())
          .filter((title) => title.length > 0),
      ),
    ].sort((a, b) => a.localeCompare(b));

    const staffIds = staffMembers.map((s) => s.id);
    const completedCounts =
      staffIds.length > 0
        ? await this.prisma.booking.groupBy({
            by: ['staffId'],
            where: {
              staffId: { in: staffIds },
              status: BookingStatus.COMPLETED,
            },
            _count: { _all: true },
          })
        : [];

    const completedByStaff = new Map<string, number>();
    for (const row of completedCounts) {
      completedByStaff.set(row.staffId, row._count._all);
    }

    return {
      branchId: branch.id,
      total: staffMembers.length,
      availableRoles,
      data: staffMembers.map((staff) =>
        mapPublicStaff(staff, {
          completedBookingsCount: completedByStaff.get(staff.id) ?? 0,
          ratingAvg: staff.reviewsCount > 0 ? Number(staff.ratingAvg) : branch.ratingAvg,
        }),
      ),
    };
  }

  private resolveEarningConfig(input: {
    earningType: EarningType;
    baseSalary: number;
    defaultCommissionPercent: number;
    applyCommissionToAll?: number;
  }): {
    earningType: EarningType;
    baseSalary: number;
    defaultCommissionPercent: number;
  } {
    if (input.earningType === EarningType.SALARY) {
      if (input.baseSalary <= 0) {
        throw new BadRequestException({
          code: 'INVALID_EARNING_CONFIG',
          message: 'baseSalary must be greater than 0 when earningType is SALARY',
        });
      }
      if (input.applyCommissionToAll !== undefined) {
        throw new BadRequestException({
          code: 'INVALID_EARNING_CONFIG',
          message: 'applyCommissionToAll cannot be applied when earningType is SALARY',
        });
      }
      return {
        earningType: EarningType.SALARY,
        baseSalary: input.baseSalary,
        defaultCommissionPercent: 0,
      };
    }

    if (input.earningType === EarningType.COMMISSION) {
      return {
        earningType: EarningType.COMMISSION,
        baseSalary: 0,
        defaultCommissionPercent: input.defaultCommissionPercent,
      };
    }

    // HYBRID
    if (input.baseSalary <= 0) {
      throw new BadRequestException({
        code: 'INVALID_EARNING_CONFIG',
        message: 'baseSalary must be greater than 0 when earningType is HYBRID',
      });
    }
    return {
      earningType: EarningType.HYBRID,
      baseSalary: input.baseSalary,
      defaultCommissionPercent: input.defaultCommissionPercent,
    };
  }

  private async validateAndNormalizeServices(
    brandId: string,
    items: StaffServiceInputDto[],
    earningType: EarningType,
    defaultCommissionPercent: number,
    applyCommissionToAll?: number,
  ): Promise<NormalizedServiceAssignment[]> {
    if (!items.length) return [];

    const seen = new Set<string>();
    for (const item of items) {
      if (seen.has(item.serviceId)) {
        throw new BadRequestException({
          code: 'DUPLICATE_SERVICE_ID',
          message: 'Duplicate serviceId entries are not allowed',
        });
      }
      seen.add(item.serviceId);
    }

    const serviceIds = [...seen];
    const validServices = await this.prisma.service.findMany({
      where: {
        id: { in: serviceIds },
        brandId,
        isActive: true,
      },
      select: { id: true },
    });

    if (validServices.length !== serviceIds.length) {
      throw new BadRequestException({
        code: 'INVALID_SERVICE',
        message: 'One or more assigned services are invalid, inactive, or belong to another brand',
      });
    }

    return items.map((item) => {
      let commissionPercent = 0;
      if (earningType !== EarningType.SALARY) {
        commissionPercent =
          applyCommissionToAll !== undefined
            ? applyCommissionToAll
            : (item.commissionPercent ?? defaultCommissionPercent);
      }

      return {
        serviceId: item.serviceId,
        commissionPercent,
        isSpecialty: item.isSpecialty ?? false,
      };
    });
  }

  private normalizePhone(rawPhone: string, countryCode?: string): string {
    const trimmed = rawPhone.trim();
    const country = (countryCode ?? 'PK').trim().toUpperCase();
    const e164 = toE164(trimmed, country);
    return e164 ?? trimmed;
  }
}
