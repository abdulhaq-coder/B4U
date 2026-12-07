import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { BranchStatus, NotificationType, Prisma, WaitlistStatus } from '@prisma/client';
import { mediaUrl } from '../../common/utils/media-url.util';
import { formatSalonAudience } from '../../common/utils/salon-audience.util';
import {
  formatMinutesToTime,
  getLocalDateString,
  isValidDateString,
  parseTimeToMinutes,
} from '../../common/utils/time.util';
import { PrismaService } from '../../prisma/prisma.service';
import { ClientsService } from '../clients/clients.service';
import { NotificationsService } from '../notifications/notifications.service';
import { formatBranchDisplayName } from '../staff/staff.mapper';
import { JoinWaitlistDto } from './dto/join-waitlist.dto';
import { ListMyWaitlistQueryDto } from './dto/list-my-waitlist-query.dto';
import { ListOwnerWaitlistQueryDto } from './dto/list-owner-waitlist-query.dto';

const MAX_ACTIVE_WAITLIST_PER_CUSTOMER = 5;
const MAX_WAITLIST_NOTIFY_BATCH = 5;

const WAITLIST_INCLUDE = {
  branch: {
    select: {
      id: true,
      name: true,
      type: true,
      addressLine: true,
      timezone: true,
      brand: {
        select: {
          id: true,
          name: true,
          logo: { select: { key: true } },
        },
      },
      images: {
        orderBy: { sortOrder: 'asc' as const },
        take: 1,
        include: { media: { select: { key: true } } },
      },
    },
  },
  staff: {
    select: {
      id: true,
      fullName: true,
      title: true,
      avatar: { select: { key: true } },
    },
  },
  customer: {
    select: {
      id: true,
      fullName: true,
      phone: true,
      avatar: { select: { key: true } },
    },
  },
} as const satisfies Prisma.WaitlistEntryInclude;

type WaitlistEntryRow = Prisma.WaitlistEntryGetPayload<{ include: typeof WAITLIST_INCLUDE }>;

@Injectable()
export class WaitlistService {
  private readonly logger = new Logger(WaitlistService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly clientsService: ClientsService,
    private readonly notifications: NotificationsService,
  ) {}

  async joinWaitlist(customerId: string, branchId: string, dto: JoinWaitlistDto) {
    if (!isValidDateString(dto.date)) {
      throw new BadRequestException({
        code: 'INVALID_DATE',
        message: 'date must be a valid calendar date in YYYY-MM-DD format',
      });
    }

    const preferredStartMinute =
      dto.preferredStartTime !== undefined ? parseTimeToMinutes(dto.preferredStartTime, false) : null;
    if (dto.preferredStartTime !== undefined && preferredStartMinute === null) {
      throw new BadRequestException({
        code: 'INVALID_TIME',
        message: 'preferredStartTime must be a valid 24-hour HH:mm time',
      });
    }

    const preferredEndMinute =
      dto.preferredEndTime !== undefined ? parseTimeToMinutes(dto.preferredEndTime, true) : null;
    if (dto.preferredEndTime !== undefined && preferredEndMinute === null) {
      throw new BadRequestException({
        code: 'INVALID_TIME',
        message: 'preferredEndTime must be a valid 24-hour HH:mm time',
      });
    }

    if (
      preferredStartMinute !== null &&
      preferredEndMinute !== null &&
      preferredStartMinute >= preferredEndMinute
    ) {
      throw new BadRequestException({
        code: 'INVALID_TIME_RANGE',
        message: 'preferredStartTime must be earlier than preferredEndTime',
      });
    }

    const [branch, customer] = await Promise.all([
      this.prisma.branch.findUnique({
        where: { id: branchId },
        select: {
          id: true,
          brandId: true,
          status: true,
          timezone: true,
        },
      }),
      this.prisma.user.findUnique({
        where: { id: customerId },
        select: { id: true, phone: true },
      }),
    ]);

    if (!branch || branch.status !== BranchStatus.APPROVED) {
      throw new NotFoundException({
        code: 'SALON_NOT_FOUND',
        message: 'Salon branch not found',
      });
    }

    if (!customer) {
      throw new NotFoundException({
        code: 'USER_NOT_FOUND',
        message: 'Customer account not found',
      });
    }

    const isBlocked = await this.clientsService.isCustomerBlockedAtBrand(this.prisma, {
      brandId: branch.brandId,
      customerId: customer.id,
      phone: customer.phone,
    });
    if (isBlocked) {
      throw new ForbiddenException({
        code: 'CLIENT_BLOCKED_BY_SALON',
        message: 'You are unable to join the waitlist at this salon',
      });
    }

    const todayInBranchTz = getLocalDateString(new Date(), branch.timezone);
    if (dto.date < todayInBranchTz) {
      throw new BadRequestException({
        code: 'PAST_DATE',
        message: 'Waitlist date cannot be in the past',
      });
    }

    if (dto.staffId) {
      const staff = await this.prisma.staff.findFirst({
        where: {
          id: dto.staffId,
          branchId: branch.id,
          deletedAt: null,
          isOnline: true,
        },
        select: { id: true },
      });
      if (!staff) {
        throw new NotFoundException({
          code: 'STAFF_NOT_FOUND',
          message: 'Selected staff member is not available at this branch',
        });
      }
    }

    const uniqueServiceIds = dto.serviceIds ? [...new Set(dto.serviceIds)] : [];
    if (uniqueServiceIds.length > 0) {
      const servicesCount = await this.prisma.service.count({
        where: {
          id: { in: uniqueServiceIds },
          brandId: branch.brandId,
          isActive: true,
        },
      });
      if (servicesCount !== uniqueServiceIds.length) {
        throw new BadRequestException({
          code: 'INVALID_SERVICE',
          message: 'One or more selected services are invalid or inactive',
        });
      }
    }

    if (dto.dealId) {
      const deal = await this.prisma.deal.findFirst({
        where: {
          id: dto.dealId,
          brandId: branch.brandId,
          isActive: true,
        },
        select: { id: true },
      });
      if (!deal) {
        throw new BadRequestException({
          code: 'INVALID_DEAL',
          message: 'Selected deal is invalid or inactive',
        });
      }
    }

    const created = await this.prisma.$transaction(async (tx) => {
      const [duplicate, activeCount] = await Promise.all([
        tx.waitlistEntry.findFirst({
          where: {
            customerId,
            branchId: branch.id,
            date: dto.date,
            status: WaitlistStatus.WAITING,
          },
          select: { id: true },
        }),
        tx.waitlistEntry.count({
          where: {
            customerId,
            status: WaitlistStatus.WAITING,
          },
        }),
      ]);

      if (duplicate) {
        throw new ConflictException({
          code: 'WAITLIST_ALREADY_JOINED',
          message: 'You are already on the waitlist for this salon on the selected date',
        });
      }

      if (activeCount >= MAX_ACTIVE_WAITLIST_PER_CUSTOMER) {
        throw new ConflictException({
          code: 'WAITLIST_LIMIT_REACHED',
          message: `You can have at most ${MAX_ACTIVE_WAITLIST_PER_CUSTOMER} active waitlist entries at a time`,
        });
      }

      return tx.waitlistEntry.create({
        data: {
          brandId: branch.brandId,
          branchId: branch.id,
          customerId,
          staffId: dto.staffId ?? null,
          date: dto.date,
          preferredStartMinute,
          preferredEndMinute,
          serviceIds: uniqueServiceIds,
          dealId: dto.dealId ?? null,
          note: dto.note ?? null,
          status: WaitlistStatus.WAITING,
        },
        include: WAITLIST_INCLUDE,
      });
    });

    return this.mapEntry(created, false);
  }

  async listMyWaitlist(customerId: string, query: ListMyWaitlistQueryDto) {
    const where: Prisma.WaitlistEntryWhereInput = {
      customerId,
      ...(query.status ? { status: query.status } : {}),
    };

    const [total, rows] = await this.prisma.$transaction([
      this.prisma.waitlistEntry.count({ where }),
      this.prisma.waitlistEntry.findMany({
        where,
        orderBy: [{ date: 'asc' }, { createdAt: 'desc' }],
        skip: query.skip,
        take: query.limit,
        include: WAITLIST_INCLUDE,
      }),
    ]);

    return {
      total,
      page: query.page,
      limit: query.limit,
      totalPages: Math.ceil(total / query.limit),
      data: rows.map((row) => this.mapEntry(row, false)),
    };
  }

  async cancelMyWaitlist(customerId: string, id: string) {
    const existing = await this.prisma.waitlistEntry.findUnique({
      where: { id },
      select: { id: true, customerId: true, status: true },
    });

    if (!existing || existing.customerId !== customerId) {
      throw new NotFoundException({
        code: 'WAITLIST_ENTRY_NOT_FOUND',
        message: 'Waitlist entry not found',
      });
    }

    if (existing.status !== WaitlistStatus.CANCELLED) {
      await this.prisma.waitlistEntry.update({
        where: { id: existing.id },
        data: { status: WaitlistStatus.CANCELLED },
      });
    }

    return { cancelled: true, id: existing.id };
  }

  async listOwnerWaitlist(ownerId: string, query: ListOwnerWaitlistQueryDto) {
    if (query.date && !isValidDateString(query.date)) {
      throw new BadRequestException({
        code: 'INVALID_DATE',
        message: 'date must be a valid calendar date in YYYY-MM-DD format',
      });
    }

    const brand = await this.prisma.brand.findUnique({
      where: { ownerId },
      select: { id: true },
    });

    if (!brand) {
      return {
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

    const where: Prisma.WaitlistEntryWhereInput = {
      brandId: brand.id,
      ...(query.branchId ? { branchId: query.branchId } : {}),
      ...(query.date ? { date: query.date } : {}),
      ...(query.status ? { status: query.status } : {}),
    };

    const [total, rows] = await this.prisma.$transaction([
      this.prisma.waitlistEntry.count({ where }),
      this.prisma.waitlistEntry.findMany({
        where,
        orderBy: [{ date: 'asc' }, { createdAt: 'asc' }],
        skip: query.skip,
        take: query.limit,
        include: WAITLIST_INCLUDE,
      }),
    ]);

    return {
      total,
      page: query.page,
      limit: query.limit,
      totalPages: Math.ceil(total / query.limit),
      data: rows.map((row) => this.mapEntry(row, true)),
    };
  }

  async notifyMatchingWaitlist(input: {
    branchId: string;
    branchName: string;
    freedDate: string;
    freedStaffId?: string | null;
    freedStartTime?: string | null;
    excludeCustomerId?: string | null;
  }): Promise<{ notifiedCount: number }> {
    try {
      const candidates = await this.prisma.waitlistEntry.findMany({
        where: {
          branchId: input.branchId,
          date: input.freedDate,
          status: WaitlistStatus.WAITING,
          ...(input.excludeCustomerId ? { customerId: { not: input.excludeCustomerId } } : {}),
          ...(input.freedStaffId
            ? {
                OR: [{ staffId: null }, { staffId: input.freedStaffId }],
              }
            : {}),
        },
        orderBy: [{ createdAt: 'asc' }],
        take: MAX_WAITLIST_NOTIFY_BATCH,
        select: {
          id: true,
          customerId: true,
          branchId: true,
          staffId: true,
          date: true,
        },
      });

      if (candidates.length === 0) {
        return { notifiedCount: 0 };
      }

      const now = new Date();
      let notifiedCount = 0;

      for (const entry of candidates) {
        const claimed = await this.prisma.waitlistEntry.updateMany({
          where: {
            id: entry.id,
            status: WaitlistStatus.WAITING,
          },
          data: {
            status: WaitlistStatus.NOTIFIED,
            notifiedAt: now,
          },
        });

        if (claimed.count !== 1) {
          continue;
        }

        const timeHint = input.freedStartTime ? ` at ${input.freedStartTime}` : '';
        await this.notifications.notify({
          userId: entry.customerId,
          type: NotificationType.WAITLIST_SLOT_OPENED,
          title: 'Waitlist Slot Opened!',
          body: `A slot just opened up at ${input.branchName} on ${input.freedDate}${timeHint}. Book now before it fills!`,
          data: {
            waitlistEntryId: entry.id,
            branchId: input.branchId,
            date: input.freedDate,
            startTime: input.freedStartTime ?? null,
            staffId: input.freedStaffId ?? null,
          },
        });
        notifiedCount += 1;
      }

      return { notifiedCount };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(
        `Failed to notify matching waitlist for branch=${input.branchId} date=${input.freedDate}: ${msg}`,
      );
      return { notifiedCount: 0 };
    }
  }

  private mapEntry(row: WaitlistEntryRow, includeCustomer: boolean) {
    return {
      id: row.id,
      branchId: row.branchId,
      brandId: row.brandId,
      date: row.date,
      preferredStartTime:
        row.preferredStartMinute !== null ? formatMinutesToTime(row.preferredStartMinute) : null,
      preferredEndTime:
        row.preferredEndMinute !== null ? formatMinutesToTime(row.preferredEndMinute) : null,
      serviceIds: row.serviceIds,
      dealId: row.dealId,
      note: row.note,
      status: row.status,
      notifiedAt: row.notifiedAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      branch: {
        id: row.branch.id,
        brandName: row.branch.brand.name,
        branchName: row.branch.name,
        displayName: formatBranchDisplayName(row.branch.brand.name, row.branch.name),
        ...formatSalonAudience(row.branch.type),
        address: row.branch.addressLine,
        logoUrl: row.branch.brand.logo ? mediaUrl(row.branch.brand.logo.key) : null,
        coverUrl: row.branch.images[0] ? mediaUrl(row.branch.images[0].media.key) : null,
      },
      staff: row.staff
        ? {
            id: row.staff.id,
            fullName: row.staff.fullName,
            title: row.staff.title,
            avatarUrl: row.staff.avatar ? mediaUrl(row.staff.avatar.key) : null,
          }
        : null,
      ...(includeCustomer
        ? {
            customer: {
              id: row.customer.id,
              fullName: row.customer.fullName,
              phone: row.customer.phone,
              avatarUrl: row.customer.avatar ? mediaUrl(row.customer.avatar.key) : null,
            },
          }
        : {}),
    };
  }
}
