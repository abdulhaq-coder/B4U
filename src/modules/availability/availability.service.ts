import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { BookingStatus, BranchHoliday, StaffTimeOff, TimeOffType } from '@prisma/client';
import {
  formatMinutesToTime,
  getDayRangeUtc,
  getLocalPartsInTimezone,
  isValidDateString,
  localDateTimeToUtc,
  parseTimeToMinutes,
} from '../../common/utils/time.util';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateBranchHolidayDto } from './dto/create-branch-holiday.dto';
import { CreateStaffTimeOffDto } from './dto/create-staff-time-off.dto';
import { ListHolidaysQueryDto } from './dto/list-holidays-query.dto';
import { ListTimeOffQueryDto } from './dto/list-time-off-query.dto';

const YMD_REGEX = /^\d{4}-\d{2}-\d{2}$/;

@Injectable()
export class AvailabilityService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------------------------------------------------------------------------
  // Branch Holidays
  // ---------------------------------------------------------------------------

  async createBranchHoliday(ownerId: string, branchId: string, dto: CreateBranchHolidayDto) {
    const branch = await this.assertOwnedBranch(ownerId, branchId);

    if (!isValidDateString(dto.date)) {
      throw new BadRequestException({
        code: 'INVALID_DATE',
        message: 'date must be a valid calendar date in YYYY-MM-DD format',
      });
    }

    const isFullDay = dto.isFullDay ?? true;
    let closedFromMinute: number | null = null;
    let closedToMinute: number | null = null;

    if (!isFullDay) {
      if (!dto.closedFrom || !dto.closedTo) {
        throw new BadRequestException({
          code: 'INVALID_TIME_RANGE',
          message: 'closedFrom and closedTo are required when isFullDay is false',
        });
      }
      const fromMin = parseTimeToMinutes(dto.closedFrom, false);
      const toMin = parseTimeToMinutes(dto.closedTo, true);
      if (fromMin === null || toMin === null || fromMin >= toMin) {
        throw new BadRequestException({
          code: 'INVALID_TIME_RANGE',
          message: 'closedFrom and closedTo must be valid HH:mm times with closedFrom < closedTo',
        });
      }
      closedFromMinute = fromMin;
      closedToMinute = toMin;
    }

    const created = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "branches" WHERE "id" = ${branch.id} FOR UPDATE`;

      const existing = await tx.branchHoliday.findMany({
        where: {
          branchId: branch.id,
          date: dto.date,
        },
        select: {
          id: true,
          isFullDay: true,
          closedFromMinute: true,
          closedToMinute: true,
        },
      });

      const hasOverlap = existing.some((row) => {
        if (isFullDay || row.isFullDay) return true;
        const existFrom = row.closedFromMinute ?? 0;
        const existTo = row.closedToMinute ?? 1440;
        return existFrom < closedToMinute! && existTo > closedFromMinute!;
      });

      if (hasOverlap) {
        throw new ConflictException({
          code: 'HOLIDAY_OVERLAP',
          message: 'An overlapping holiday or closure already exists for this branch on this date',
        });
      }

      return tx.branchHoliday.create({
        data: {
          branchId: branch.id,
          brandId: branch.brandId,
          date: dto.date,
          isFullDay,
          closedFromMinute,
          closedToMinute,
          reason: dto.reason ?? null,
        },
      });
    });

    return this.mapHoliday(created);
  }

  async listBranchHolidays(ownerId: string, branchId: string, query: ListHolidaysQueryDto) {
    const branch = await this.assertOwnedBranch(ownerId, branchId);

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

    const rows = await this.prisma.branchHoliday.findMany({
      where: {
        branchId: branch.id,
        ...(query.from || query.to
          ? {
              date: {
                ...(query.from ? { gte: query.from } : {}),
                ...(query.to ? { lte: query.to } : {}),
              },
            }
          : {}),
      },
      orderBy: [{ date: 'asc' }, { closedFromMinute: 'asc' }],
      take: 500,
    });

    return {
      branchId: branch.id,
      timezone: branch.timezone,
      total: rows.length,
      data: rows.map((row) => this.mapHoliday(row)),
    };
  }

  async deleteBranchHoliday(ownerId: string, branchId: string, holidayId: string) {
    const branch = await this.assertOwnedBranch(ownerId, branchId);

    const existing = await this.prisma.branchHoliday.findFirst({
      where: { id: holidayId, branchId: branch.id },
      select: { id: true },
    });

    if (!existing) {
      throw new NotFoundException({
        code: 'HOLIDAY_NOT_FOUND',
        message: 'Branch holiday not found',
      });
    }

    await this.prisma.branchHoliday.delete({ where: { id: holidayId } });

    return { deleted: true, id: holidayId };
  }

  // ---------------------------------------------------------------------------
  // Staff Time-Off
  // ---------------------------------------------------------------------------

  async createStaffTimeOff(ownerId: string, staffId: string, dto: CreateStaffTimeOffDto) {
    const staff = await this.assertOwnedStaff(ownerId, staffId, true);

    let startsAt: Date;
    let endsAt: Date;

    if (dto.startsAt !== undefined || dto.endsAt !== undefined) {
      if (!dto.startsAt || !dto.endsAt) {
        throw new BadRequestException({
          code: 'INVALID_TIME_RANGE',
          message: 'Both startsAt and endsAt are required when specifying ISO timestamps',
        });
      }
      startsAt = new Date(dto.startsAt);
      endsAt = new Date(dto.endsAt);
      if (Number.isNaN(startsAt.getTime()) || Number.isNaN(endsAt.getTime()) || startsAt >= endsAt) {
        throw new BadRequestException({
          code: 'INVALID_TIME_RANGE',
          message: 'startsAt must be strictly earlier than endsAt',
        });
      }
    } else if (dto.date !== undefined || dto.startTime !== undefined || dto.endTime !== undefined) {
      if (!dto.date || !dto.startTime || !dto.endTime) {
        throw new BadRequestException({
          code: 'INVALID_TIME_RANGE',
          message: 'date, startTime, and endTime are all required when specifying local times',
        });
      }
      if (!isValidDateString(dto.date)) {
        throw new BadRequestException({
          code: 'INVALID_DATE',
          message: 'date must be a valid calendar date in YYYY-MM-DD format',
        });
      }
      const startMin = parseTimeToMinutes(dto.startTime, false);
      const endMin = parseTimeToMinutes(dto.endTime, true);
      if (startMin === null || endMin === null || startMin >= endMin) {
        throw new BadRequestException({
          code: 'INVALID_TIME_RANGE',
          message: 'startTime and endTime must be valid HH:mm times with startTime < endTime',
        });
      }
      startsAt = localDateTimeToUtc(dto.date, startMin, staff.branch.timezone);
      endsAt = localDateTimeToUtc(dto.date, endMin, staff.branch.timezone);
    } else {
      throw new BadRequestException({
        code: 'TIME_RANGE_REQUIRED',
        message: 'Provide either startsAt & endsAt, or date, startTime & endTime',
      });
    }

    const created = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "staff_members" WHERE "id" = ${staff.id} FOR UPDATE`;

      const conflictingBookings = await tx.booking.count({
        where: {
          staffId: staff.id,
          status: { in: [BookingStatus.PENDING, BookingStatus.CONFIRMED] },
          startsAt: { lt: endsAt },
          endsAt: { gt: startsAt },
        },
      });

      if (conflictingBookings > 0) {
        throw new ConflictException({
          code: 'STAFF_HAS_CONFLICTING_BOOKINGS',
          message:
            'Staff member has active bookings during this time range. Please reschedule or reassign them first.',
        });
      }

      const overlappingTimeOff = await tx.staffTimeOff.findFirst({
        where: {
          staffId: staff.id,
          startsAt: { lt: endsAt },
          endsAt: { gt: startsAt },
        },
        select: { id: true },
      });

      if (overlappingTimeOff) {
        throw new ConflictException({
          code: 'TIME_OFF_OVERLAP',
          message: 'Staff member already has overlapping time off scheduled during this time range',
        });
      }

      return tx.staffTimeOff.create({
        data: {
          staffId: staff.id,
          branchId: staff.branchId,
          brandId: staff.brandId,
          type: dto.type ?? TimeOffType.LEAVE,
          startsAt,
          endsAt,
          reason: dto.reason ?? null,
        },
      });
    });

    return this.mapTimeOff(created, staff.branch.timezone);
  }

  async listStaffTimeOff(ownerId: string, staffId: string, query: ListTimeOffQueryDto) {
    const staff = await this.assertOwnedStaff(ownerId, staffId, false);
    const timezone = staff.branch.timezone;

    const fromUtc = query.from ? this.parseQueryBoundary(query.from, 'from', timezone) : null;
    const toUtc = query.to ? this.parseQueryBoundary(query.to, 'to', timezone) : null;

    if (fromUtc && toUtc && fromUtc > toUtc) {
      throw new BadRequestException({
        code: 'INVALID_DATE_RANGE',
        message: 'from must be less than or equal to to',
      });
    }

    const rows = await this.prisma.staffTimeOff.findMany({
      where: {
        staffId: staff.id,
        ...(fromUtc ? { endsAt: { gt: fromUtc } } : {}),
        ...(toUtc ? { startsAt: { lt: toUtc } } : {}),
      },
      orderBy: [{ startsAt: 'asc' }],
      take: 500,
    });

    return {
      staffId: staff.id,
      branchId: staff.branchId,
      timezone,
      total: rows.length,
      data: rows.map((row) => this.mapTimeOff(row, timezone)),
    };
  }

  async deleteStaffTimeOff(ownerId: string, staffId: string, timeOffId: string) {
    const staff = await this.assertOwnedStaff(ownerId, staffId, false);

    const existing = await this.prisma.staffTimeOff.findFirst({
      where: { id: timeOffId, staffId: staff.id },
      select: { id: true },
    });

    if (!existing) {
      throw new NotFoundException({
        code: 'TIME_OFF_NOT_FOUND',
        message: 'Staff time-off entry not found',
      });
    }

    await this.prisma.staffTimeOff.delete({ where: { id: timeOffId } });

    return { deleted: true, id: timeOffId };
  }

  // ---------------------------------------------------------------------------
  // Private Helpers
  // ---------------------------------------------------------------------------

  private async assertOwnedBranch(ownerId: string, branchId: string) {
    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
      select: {
        id: true,
        brandId: true,
        timezone: true,
        brand: { select: { ownerId: true } },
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

    return branch;
  }

  private async assertOwnedStaff(ownerId: string, staffId: string, requireActive: boolean) {
    const staff = await this.prisma.staff.findUnique({
      where: { id: staffId },
      select: {
        id: true,
        brandId: true,
        branchId: true,
        deletedAt: true,
        brand: { select: { ownerId: true } },
        branch: { select: { timezone: true } },
      },
    });

    if (!staff || (requireActive && staff.deletedAt !== null)) {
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

    return staff;
  }

  private parseQueryBoundary(raw: string, field: 'from' | 'to', timezone: string): Date {
    const trimmed = raw.trim();
    if (YMD_REGEX.test(trimmed)) {
      if (!isValidDateString(trimmed)) {
        throw new BadRequestException({
          code: 'INVALID_DATE',
          message: `${field} must be a valid calendar date in YYYY-MM-DD format`,
        });
      }
      const range = getDayRangeUtc(trimmed, timezone);
      return field === 'from' ? range.startUtc : range.endUtc;
    }

    const parsed = new Date(trimmed);
    if (Number.isNaN(parsed.getTime())) {
      throw new BadRequestException({
        code: 'INVALID_DATE',
        message: `${field} must be a valid YYYY-MM-DD date or ISO-8601 timestamp`,
      });
    }
    return parsed;
  }

  private mapHoliday(row: BranchHoliday) {
    return {
      id: row.id,
      branchId: row.branchId,
      brandId: row.brandId,
      date: row.date,
      isFullDay: row.isFullDay,
      closedFrom:
        row.closedFromMinute !== null ? formatMinutesToTime(row.closedFromMinute) : null,
      closedTo: row.closedToMinute !== null ? formatMinutesToTime(row.closedToMinute) : null,
      closedFromMinute: row.closedFromMinute,
      closedToMinute: row.closedToMinute,
      reason: row.reason,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  private mapTimeOff(row: StaffTimeOff, timezone: string) {
    const startLocal = getLocalPartsInTimezone(row.startsAt, timezone);
    const endLocal = getLocalPartsInTimezone(row.endsAt, timezone);
    const endTime =
      endLocal.minutesFromMidnight === 0 && endLocal.dateStr !== startLocal.dateStr
        ? '24:00'
        : endLocal.timeHHmm;

    return {
      id: row.id,
      staffId: row.staffId,
      branchId: row.branchId,
      brandId: row.brandId,
      type: row.type,
      startsAt: row.startsAt,
      endsAt: row.endsAt,
      date: startLocal.dateStr,
      startTime: startLocal.timeHHmm,
      endDate: endLocal.dateStr,
      endTime,
      timezone,
      reason: row.reason,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }
}
