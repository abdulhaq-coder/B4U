import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  BookingSource,
  BookingStatus,
  BranchStatus,
  CancelledBy,
  EarningType,
  NotificationType,
  PaymentMethod,
  PaymentStatus,
  Prisma,
  ReviewStatus,
  WorkLogStatus,
} from '@prisma/client';
import { randomBytes } from 'crypto';
import { mediaUrl } from '../../common/utils/media-url.util';
import { toE164 } from '../../common/utils/phone.util';
import {
  addDaysToDateString,
  formatMinutesToTime,
  getDayRangeUtc,
  getLocalDateString,
  getLocalPartsInTimezone,
  getPeriodRangeUtc,
  getWeekdayForDateString,
  isValidDateString,
  localDateTimeToUtc,
  parseTimeToMinutes,
} from '../../common/utils/time.util';
import { PrismaService } from '../../prisma/prisma.service';
import { computeDiscountedPrice } from '../catalog/catalog.util';
import { ClientsService } from '../clients/clients.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PromosService } from '../promos/promos.service';
import { formatBranchDisplayName } from '../staff/staff.mapper';
import { WaitlistService } from '../waitlist/waitlist.service';
import { BOOKING_DETAIL_INCLUDE, mapBooking } from './bookings.mapper';
import { CancelBookingDto } from './dto/cancel-booking.dto';
import { CompleteBookingDto } from './dto/complete-booking.dto';
import { CreateBookingReviewDto } from './dto/create-booking-review.dto';
import { CreateBookingDto } from './dto/create-booking.dto';
import { CreateWalkInBookingDto } from './dto/create-walkin-booking.dto';
import { CustomerRescheduleBookingDto } from './dto/customer-reschedule-booking.dto';
import { DashboardQueryDto } from './dto/dashboard-query.dto';
import { GetAvailabilityCalendarQueryDto } from './dto/get-availability-calendar-query.dto';
import { GetSlotsQueryDto } from './dto/get-slots-query.dto';
import { BookingStatusFilter, ListBookingsQueryDto } from './dto/list-bookings-query.dto';
import { NoShowBookingDto } from './dto/no-show-booking.dto';
import { ReassignStaffDto } from './dto/reassign-staff.dto';
import { RejectBookingDto } from './dto/reject-booking.dto';
import { RescheduleBookingDto } from './dto/reschedule-booking.dto';
import { RevenueQueryDto } from './dto/revenue-query.dto';
import { ScheduleQueryDto } from './dto/schedule-query.dto';
import { UpdateBookingPaymentDto } from './dto/update-booking-payment.dto';

const BOOKING_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

interface ResolvedBookingItem {
  serviceId: string | null;
  dealId: string | null;
  itemName: string;
  unitPrice: number;
  durationMin: number;
  sortOrder: number;
}

const STATUS_FILTER_MAP: Record<Exclude<BookingStatusFilter, 'all'>, BookingStatus> = {
  pending: BookingStatus.PENDING,
  confirmed: BookingStatus.CONFIRMED,
  completed: BookingStatus.COMPLETED,
  cancelled: BookingStatus.CANCELLED,
  no_show: BookingStatus.NO_SHOW,
};

@Injectable()
export class BookingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly clientsService: ClientsService,
    private readonly promosService: PromosService,
    private readonly waitlistService: WaitlistService,
  ) {}

  // ---------------------------------------------------------------------------
  // 1a. Month Availability Calendar (Public, Single-Pass Zero N+1)
  // ---------------------------------------------------------------------------

  async getAvailabilityCalendar(branchId: string, query: GetAvailabilityCalendarQueryDto) {
    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
      select: {
        id: true,
        brandId: true,
        status: true,
        timezone: true,
        bookingBufferMin: true,
      },
    });

    if (!branch || branch.status !== BranchStatus.APPROVED) {
      throw new NotFoundException({
        code: 'SALON_NOT_FOUND',
        message: 'Salon branch not found',
      });
    }

    const now = new Date();
    const todayInBranchTz = getLocalDateString(now, branch.timezone);
    const monthStr = query.month ?? todayInBranchTz.slice(0, 7);

    const [yearRaw, monthRaw] = monthStr.split('-');
    const year = Number(yearRaw);
    const monthNum = Number(monthRaw);
    const lastDay = new Date(Date.UTC(year, monthNum, 0)).getUTCDate();

    const firstDateStr = `${monthStr}-01`;
    const lastDateStr = `${monthStr}-${String(lastDay).padStart(2, '0')}`;
    const { startUtc: monthStartUtc } = getDayRangeUtc(firstDateStr, branch.timezone);
    const { endUtc: monthEndUtc } = getDayRangeUtc(lastDateStr, branch.timezone);

    const uniqueServiceIds = query.serviceIds ? [...new Set(query.serviceIds)] : [];
    let durationMin = 30;

    if (uniqueServiceIds.length > 0 || query.dealId) {
      const resolved = await this.resolveBookingItems({
        brandId: branch.brandId,
        branchId: branch.id,
        serviceIds: uniqueServiceIds,
        dealId: query.dealId,
        dealWindowStart: monthStartUtc,
        dealWindowEnd: monthEndUtc,
      });
      durationMin = resolved.totalDurationMin;
    }

    if (query.staffId) {
      const targetStaff = await this.prisma.staff.findFirst({
        where: {
          id: query.staffId,
          branchId: branch.id,
          deletedAt: null,
          isOnline: true,
        },
        select: { id: true },
      });

      if (!targetStaff) {
        throw new NotFoundException({
          code: 'STAFF_NOT_FOUND',
          message: 'Selected staff member is not available at this branch',
        });
      }
    }

    const [allHours, allHolidays, eligibleStaff] = await Promise.all([
      this.prisma.branchHours.findMany({
        where: { branchId: branch.id },
        select: { day: true, opensAtMin: true, closesAtMin: true },
      }),
      this.prisma.branchHoliday.findMany({
        where: {
          branchId: branch.id,
          date: { gte: firstDateStr, lte: lastDateStr },
        },
        select: {
          date: true,
          isFullDay: true,
          closedFromMinute: true,
          closedToMinute: true,
          reason: true,
        },
      }),
      this.prisma.staff.findMany({
        where: {
          branchId: branch.id,
          deletedAt: null,
          isOnline: true,
          ...(query.staffId ? { id: query.staffId } : {}),
          ...(uniqueServiceIds.length > 0
            ? {
                AND: uniqueServiceIds.map((sid) => ({
                  services: { some: { serviceId: sid } },
                })),
              }
            : {}),
        },
        orderBy: [{ id: 'asc' }],
        select: { id: true },
      }),
    ]);

    const hoursByDay = new Map(allHours.map((h) => [h.day, h]));
    const holidaysByDate = new Map<string, typeof allHolidays>();
    for (const holiday of allHolidays) {
      const list = holidaysByDate.get(holiday.date) ?? [];
      list.push(holiday);
      holidaysByDate.set(holiday.date, list);
    }

    const staffIds = eligibleStaff.map((s) => s.id);
    const busyByStaff = new Map<string, Array<{ startsAt: Date; endsAt: Date }>>();
    const bufferMs = (branch.bookingBufferMin ?? 0) * 60_000;

    if (staffIds.length > 0) {
      const [existingBookings, staffTimeOffs] = await Promise.all([
        this.prisma.booking.findMany({
          where: {
            staffId: { in: staffIds },
            status: { in: [BookingStatus.PENDING, BookingStatus.CONFIRMED] },
            startsAt: { lt: new Date(monthEndUtc.getTime() + bufferMs) },
            endsAt: { gt: new Date(monthStartUtc.getTime() - bufferMs) },
          },
          select: { staffId: true, startsAt: true, endsAt: true },
        }),
        this.prisma.staffTimeOff.findMany({
          where: {
            staffId: { in: staffIds },
            startsAt: { lt: monthEndUtc },
            endsAt: { gt: monthStartUtc },
          },
          select: { staffId: true, startsAt: true, endsAt: true },
        }),
      ]);

      for (const booking of existingBookings) {
        const list = busyByStaff.get(booking.staffId) ?? [];
        list.push({
          startsAt: bufferMs > 0 ? new Date(booking.startsAt.getTime() - bufferMs) : booking.startsAt,
          endsAt: bufferMs > 0 ? new Date(booking.endsAt.getTime() + bufferMs) : booking.endsAt,
        });
        busyByStaff.set(booking.staffId, list);
      }
      for (const timeOff of staffTimeOffs) {
        const list = busyByStaff.get(timeOff.staffId) ?? [];
        list.push({ startsAt: timeOff.startsAt, endsAt: timeOff.endsAt });
        busyByStaff.set(timeOff.staffId, list);
      }
    }

    const interval = query.slotIntervalMin;
    const days: Array<{
      date: string;
      status: 'PAST' | 'CLOSED' | 'HOLIDAY' | 'FULLY_BOOKED' | 'AVAILABLE';
      availableSlotsCount: number;
      closedReason: string | null;
    }> = [];

    for (let day = 1; day <= lastDay; day++) {
      const dateStr = `${monthStr}-${String(day).padStart(2, '0')}`;

      if (dateStr < todayInBranchTz) {
        days.push({
          date: dateStr,
          status: 'PAST',
          availableSlotsCount: 0,
          closedReason: null,
        });
        continue;
      }

      const dayHolidays = holidaysByDate.get(dateStr) ?? [];
      const fullDayHoliday = dayHolidays.find((h) => h.isFullDay);
      if (fullDayHoliday) {
        days.push({
          date: dateStr,
          status: 'HOLIDAY',
          availableSlotsCount: 0,
          closedReason: fullDayHoliday.reason || 'Branch holiday',
        });
        continue;
      }

      const weekday = getWeekdayForDateString(dateStr);
      const hours = hoursByDay.get(weekday);
      if (!hours) {
        days.push({
          date: dateStr,
          status: 'CLOSED',
          availableSlotsCount: 0,
          closedReason: null,
        });
        continue;
      }

      if (staffIds.length === 0) {
        days.push({
          date: dateStr,
          status: 'FULLY_BOOKED',
          availableSlotsCount: 0,
          closedReason: null,
        });
        continue;
      }

      const partialHolidays = dayHolidays.filter(
        (h): h is typeof h & { closedFromMinute: number; closedToMinute: number } =>
          !h.isFullDay && h.closedFromMinute !== null && h.closedToMinute !== null,
      );

      let availableSlotsCount = 0;
      for (
        let slotStartMin = hours.opensAtMin;
        slotStartMin + durationMin <= hours.closesAtMin;
        slotStartMin += interval
      ) {
        const slotEndMin = slotStartMin + durationMin;
        const blockedByPartialHoliday = partialHolidays.some(
          (h) => h.closedFromMinute < slotEndMin && h.closedToMinute > slotStartMin,
        );
        if (blockedByPartialHoliday) {
          continue;
        }

        const slotStartUtc = localDateTimeToUtc(dateStr, slotStartMin, branch.timezone);
        if (slotStartUtc <= now) {
          continue;
        }
        const slotEndUtc = new Date(slotStartUtc.getTime() + durationMin * 60_000);

        let hasFreeStaff = false;
        for (const sid of staffIds) {
          const intervals = busyByStaff.get(sid);
          const hasOverlap =
            intervals?.some((b) => b.startsAt < slotEndUtc && b.endsAt > slotStartUtc) ?? false;
          if (!hasOverlap) {
            hasFreeStaff = true;
            break;
          }
        }

        if (hasFreeStaff) {
          availableSlotsCount += 1;
        }
      }

      days.push({
        date: dateStr,
        status: availableSlotsCount > 0 ? 'AVAILABLE' : 'FULLY_BOOKED',
        availableSlotsCount,
        closedReason: null,
      });
    }

    return {
      branchId: branch.id,
      timezone: branch.timezone,
      month: monthStr,
      durationMin,
      slotIntervalMin: interval,
      days,
    };
  }

  // ---------------------------------------------------------------------------
  // 1. Real-Time Slot Availability (Public)
  // ---------------------------------------------------------------------------

  async getAvailableSlots(branchId: string, query: GetSlotsQueryDto) {
    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
      select: {
        id: true,
        brandId: true,
        status: true,
        timezone: true,
        bookingBufferMin: true,
      },
    });

    if (!branch || branch.status !== BranchStatus.APPROVED) {
      throw new NotFoundException({
        code: 'SALON_NOT_FOUND',
        message: 'Salon branch not found',
      });
    }

    if (!isValidDateString(query.date)) {
      throw new BadRequestException({
        code: 'INVALID_DATE',
        message: 'date must be a valid calendar date in YYYY-MM-DD format',
      });
    }

    const { startUtc: dayStartUtc, endUtc: dayEndUtc } = getDayRangeUtc(
      query.date,
      branch.timezone,
    );

    const uniqueServiceIds = query.serviceIds ? [...new Set(query.serviceIds)] : [];
    let totalDurationMin = 30;

    if (uniqueServiceIds.length > 0 || query.dealId) {
      const resolved = await this.resolveBookingItems({
        brandId: branch.brandId,
        branchId: branch.id,
        serviceIds: uniqueServiceIds,
        dealId: query.dealId,
        dealWindowStart: dayStartUtc,
        dealWindowEnd: dayEndUtc,
      });
      totalDurationMin = resolved.totalDurationMin;
    }

    const now = new Date();
    const todayInBranchTz = getLocalDateString(now, branch.timezone);

    if (query.date < todayInBranchTz) {
      return {
        branchId: branch.id,
        date: query.date,
        timezone: branch.timezone,
        isOpen: false,
        opensAt: null,
        closesAt: null,
        totalDurationMin,
        slots: [],
        grouped: { morning: [], afternoon: [], evening: [] },
      };
    }

    const weekday = getWeekdayForDateString(query.date);
    const [hours, holidays] = await Promise.all([
      this.prisma.branchHours.findUnique({
        where: { branchId_day: { branchId: branch.id, day: weekday } },
        select: { opensAtMin: true, closesAtMin: true },
      }),
      this.prisma.branchHoliday.findMany({
        where: { branchId: branch.id, date: query.date },
        select: {
          isFullDay: true,
          closedFromMinute: true,
          closedToMinute: true,
          reason: true,
        },
      }),
    ]);

    const fullDayHoliday = holidays.find((h) => h.isFullDay);
    if (fullDayHoliday) {
      return {
        branchId: branch.id,
        date: query.date,
        timezone: branch.timezone,
        isOpen: false,
        closedReason: fullDayHoliday.reason || 'Branch holiday',
        opensAt: null,
        closesAt: null,
        totalDurationMin,
        slots: [],
        grouped: { morning: [], afternoon: [], evening: [] },
      };
    }

    if (!hours) {
      return {
        branchId: branch.id,
        date: query.date,
        timezone: branch.timezone,
        isOpen: false,
        opensAt: null,
        closesAt: null,
        totalDurationMin,
        slots: [],
        grouped: { morning: [], afternoon: [], evening: [] },
      };
    }

    const partialHolidays = holidays.filter(
      (h): h is typeof h & { closedFromMinute: number; closedToMinute: number } =>
        !h.isFullDay && h.closedFromMinute !== null && h.closedToMinute !== null,
    );

    if (query.staffId) {
      const targetStaff = await this.prisma.staff.findFirst({
        where: {
          id: query.staffId,
          branchId: branch.id,
          deletedAt: null,
          isOnline: true,
        },
        select: { id: true },
      });

      if (!targetStaff) {
        throw new NotFoundException({
          code: 'STAFF_NOT_FOUND',
          message: 'Selected staff member is not available at this branch',
        });
      }
    }

    const eligibleStaff = await this.prisma.staff.findMany({
      where: {
        branchId: branch.id,
        deletedAt: null,
        isOnline: true,
        ...(query.staffId ? { id: query.staffId } : {}),
        ...(uniqueServiceIds.length > 0
          ? {
              AND: uniqueServiceIds.map((sid) => ({
                services: { some: { serviceId: sid } },
              })),
            }
          : {}),
      },
      orderBy: [{ id: 'asc' }],
      select: { id: true },
    });

    const opensAt = formatMinutesToTime(hours.opensAtMin);
    const closesAt = formatMinutesToTime(hours.closesAtMin);

    if (eligibleStaff.length === 0) {
      return {
        branchId: branch.id,
        date: query.date,
        timezone: branch.timezone,
        isOpen: true,
        opensAt,
        closesAt,
        totalDurationMin,
        slots: [],
        grouped: { morning: [], afternoon: [], evening: [] },
      };
    }

    const staffIds = eligibleStaff.map((s) => s.id);
    const bufferMs = (branch.bookingBufferMin ?? 0) * 60_000;
    const [existingBookings, staffTimeOffs] = await Promise.all([
      this.prisma.booking.findMany({
        where: {
          staffId: { in: staffIds },
          status: { in: [BookingStatus.PENDING, BookingStatus.CONFIRMED] },
          startsAt: { lt: new Date(dayEndUtc.getTime() + bufferMs) },
          endsAt: { gt: new Date(dayStartUtc.getTime() - bufferMs) },
        },
        select: {
          staffId: true,
          startsAt: true,
          endsAt: true,
        },
      }),
      this.prisma.staffTimeOff.findMany({
        where: {
          staffId: { in: staffIds },
          startsAt: { lt: dayEndUtc },
          endsAt: { gt: dayStartUtc },
        },
        select: {
          staffId: true,
          startsAt: true,
          endsAt: true,
        },
      }),
    ]);

    const busyByStaff = new Map<string, Array<{ startsAt: Date; endsAt: Date }>>();
    for (const booking of existingBookings) {
      const list = busyByStaff.get(booking.staffId) ?? [];
      list.push({
        startsAt: bufferMs > 0 ? new Date(booking.startsAt.getTime() - bufferMs) : booking.startsAt,
        endsAt: bufferMs > 0 ? new Date(booking.endsAt.getTime() + bufferMs) : booking.endsAt,
      });
      busyByStaff.set(booking.staffId, list);
    }
    for (const timeOff of staffTimeOffs) {
      const list = busyByStaff.get(timeOff.staffId) ?? [];
      list.push({ startsAt: timeOff.startsAt, endsAt: timeOff.endsAt });
      busyByStaff.set(timeOff.staffId, list);
    }

    type SlotItem = {
      startTime: string;
      endTime: string;
      startsAtUtc: string;
      endsAtUtc: string;
      durationMin: number;
      available: boolean;
      availableStaffCount: number;
      availableStaffIds: string[];
    };

    const slots: SlotItem[] = [];
    const grouped: { morning: SlotItem[]; afternoon: SlotItem[]; evening: SlotItem[] } = {
      morning: [],
      afternoon: [],
      evening: [],
    };
    const includeUnavailable = query.includeUnavailable === true;

    const interval = query.slotIntervalMin;
    for (
      let slotStartMin = hours.opensAtMin;
      slotStartMin + totalDurationMin <= hours.closesAtMin;
      slotStartMin += interval
    ) {
      const slotEndMin = slotStartMin + totalDurationMin;
      const blockedByPartialHoliday = partialHolidays.some(
        (h) => h.closedFromMinute < slotEndMin && h.closedToMinute > slotStartMin,
      );
      if (blockedByPartialHoliday) {
        continue;
      }

      const slotStartUtc = localDateTimeToUtc(query.date, slotStartMin, branch.timezone);
      const slotEndUtc = new Date(slotStartUtc.getTime() + totalDurationMin * 60_000);

      if (slotStartUtc <= now) {
        continue;
      }

      const availableStaffIds: string[] = [];
      for (const sid of staffIds) {
        const intervals = busyByStaff.get(sid);
        const hasOverlap =
          intervals?.some((b) => b.startsAt < slotEndUtc && b.endsAt > slotStartUtc) ?? false;
        if (!hasOverlap) {
          availableStaffIds.push(sid);
        }
      }

      const isAvailable = availableStaffIds.length > 0;
      if (isAvailable || includeUnavailable) {
        const slotItem: SlotItem = {
          startTime: formatMinutesToTime(slotStartMin),
          endTime: formatMinutesToTime(slotStartMin + totalDurationMin),
          startsAtUtc: slotStartUtc.toISOString(),
          endsAtUtc: slotEndUtc.toISOString(),
          durationMin: totalDurationMin,
          available: isAvailable,
          availableStaffCount: availableStaffIds.length,
          availableStaffIds,
        };
        slots.push(slotItem);
        if (slotStartMin < 720) {
          grouped.morning.push(slotItem);
        } else if (slotStartMin < 1020) {
          grouped.afternoon.push(slotItem);
        } else {
          grouped.evening.push(slotItem);
        }
      }
    }

    return {
      branchId: branch.id,
      date: query.date,
      timezone: branch.timezone,
      isOpen: true,
      opensAt,
      closesAt,
      totalDurationMin,
      slots,
      grouped,
    };
  }

  // ---------------------------------------------------------------------------
  // 2. Customer App Booking Creation (Row-Locked Double-Booking Prevention)
  // ---------------------------------------------------------------------------

  async createCustomerBooking(customerId: string, dto: CreateBookingDto) {
    if ((!dto.serviceIds || dto.serviceIds.length === 0) && !dto.dealId) {
      throw new BadRequestException({
        code: 'BOOKING_ITEMS_REQUIRED',
        message: 'Provide at least one serviceId or a dealId to create a booking',
      });
    }

    if (!isValidDateString(dto.date)) {
      throw new BadRequestException({
        code: 'INVALID_DATE',
        message: 'date must be a valid calendar date in YYYY-MM-DD format',
      });
    }

    const startMin = parseTimeToMinutes(dto.startTime);
    if (startMin === null) {
      throw new BadRequestException({
        code: 'INVALID_TIME',
        message: 'startTime must be a valid 24-hour HH:mm time',
      });
    }

    const [branch, customer] = await Promise.all([
      this.prisma.branch.findUnique({
        where: { id: dto.branchId },
        select: {
          id: true,
          brandId: true,
          name: true,
          status: true,
          timezone: true,
          currency: true,
          autoConfirmBookings: true,
          maxAdvanceBookingDays: true,
          bookingBufferMin: true,
          brand: { select: { id: true, name: true, ownerId: true } },
        },
      }),
      this.prisma.user.findUnique({
        where: { id: customerId },
        select: { id: true, fullName: true, phone: true, email: true },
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
        message: 'You are unable to book appointments at this salon',
      });
    }

    const startsAt = localDateTimeToUtc(dto.date, startMin, branch.timezone);
    const now = new Date();
    if (startsAt <= now) {
      throw new BadRequestException({
        code: 'PAST_TIME_SLOT',
        message: 'Selected booking time slot is in the past',
      });
    }
    if (startsAt.getTime() - now.getTime() > branch.maxAdvanceBookingDays * 86_400_000) {
      throw new BadRequestException({
        code: 'MAX_ADVANCE_BOOKING_EXCEEDED',
        message: `Bookings cannot be scheduled more than ${branch.maxAdvanceBookingDays} days in advance`,
      });
    }

    const resolved = await this.resolveBookingItems({
      brandId: branch.brandId,
      branchId: branch.id,
      serviceIds: dto.serviceIds ?? [],
      dealId: dto.dealId,
      referenceTime: startsAt,
    });

    const endMin = startMin + resolved.totalDurationMin;
    const weekday = getWeekdayForDateString(dto.date);
    const hours = await this.prisma.branchHours.findUnique({
      where: { branchId_day: { branchId: branch.id, day: weekday } },
      select: { opensAtMin: true, closesAtMin: true },
    });

    if (!hours || startMin < hours.opensAtMin || endMin > hours.closesAtMin) {
      throw new BadRequestException({
        code: 'OUTSIDE_BRANCH_HOURS',
        message: 'Selected time slot falls outside the salon branch operating hours',
      });
    }

    const endsAt = new Date(startsAt.getTime() + resolved.totalDurationMin * 60_000);

    const isAutoConfirm = branch.autoConfirmBookings === true;

    const createdBooking = await this.createBookingWithRowLock({
      brandId: branch.brandId,
      branchId: branch.id,
      timezone: branch.timezone,
      currency: branch.currency,
      bookingBufferMin: branch.bookingBufferMin,
      requestedStaffId: dto.staffId,
      requireOnlineForSpecificStaff: true,
      customerId: customer.id,
      customerName: customer.fullName,
      customerPhone: customer.phone,
      customerEmail: customer.email,
      source: BookingSource.APP,
      status: isAutoConfirm ? BookingStatus.CONFIRMED : BookingStatus.PENDING,
      startsAt,
      endsAt,
      totalDurationMin: resolved.totalDurationMin,
      totalPrice: resolved.totalPrice,
      paymentMethod: dto.paymentMethod ?? PaymentMethod.CASH,
      paymentStatus: PaymentStatus.UNPAID,
      paidAt: null,
      notes: dto.notes ?? null,
      acceptedAt: isAutoConfirm ? now : null,
      completedAt: null,
      promoCode: dto.promoCode,
      items: resolved.items,
    });

    const serviceSummary = resolved.items.map((item) => item.itemName).join(', ');
    await this.notifications.notify({
      userId: branch.brand.ownerId,
      type: NotificationType.BOOKING_REQUESTED,
      title: isAutoConfirm ? 'New Confirmed Booking' : 'New Booking Request',
      body: isAutoConfirm
        ? `${customer.fullName} booked ${serviceSummary} on ${dto.date} at ${dto.startTime} (auto-confirmed).`
        : `${customer.fullName} requested ${serviceSummary} on ${dto.date} at ${dto.startTime}.`,
      data: {
        bookingId: createdBooking.id,
        bookingCode: createdBooking.bookingCode,
        branchId: branch.id,
        staffId: createdBooking.staffId,
      },
    });

    const salonName = formatBranchDisplayName(branch.brand.name, branch.name);
    if (isAutoConfirm) {
      await this.notifications.notify({
        userId: customer.id,
        type: NotificationType.BOOKING_CONFIRMED,
        title: 'Booking Confirmed',
        body: `Your appointment at ${salonName} on ${dto.date} at ${dto.startTime} is confirmed.`,
        data: {
          bookingId: createdBooking.id,
          bookingCode: createdBooking.bookingCode,
          branchId: branch.id,
          staffId: createdBooking.staffId,
        },
      });
    } else {
      await this.notifications.notify({
        userId: customer.id,
        type: NotificationType.BOOKING_REQUESTED,
        title: 'Booking Request Sent',
        body: `Your booking request at ${salonName} for ${serviceSummary} on ${dto.date} at ${dto.startTime} has been sent. You will be notified once the salon confirms.`,
        data: {
          bookingId: createdBooking.id,
          bookingCode: createdBooking.bookingCode,
          branchId: branch.id,
          staffId: createdBooking.staffId,
        },
      });
    }

    return mapBooking(createdBooking, false);
  }

  // ---------------------------------------------------------------------------
  // 3. Owner Front-Desk Walk-In Booking
  // ---------------------------------------------------------------------------

  async createWalkInBooking(ownerId: string, dto: CreateWalkInBookingDto) {
    if ((!dto.serviceIds || dto.serviceIds.length === 0) && !dto.dealId) {
      throw new BadRequestException({
        code: 'BOOKING_ITEMS_REQUIRED',
        message: 'Provide at least one serviceId or a dealId to create a walk-in booking',
      });
    }

    const branch = await this.prisma.branch.findUnique({
      where: { id: dto.branchId },
      select: {
        id: true,
        brandId: true,
        name: true,
        status: true,
        timezone: true,
        currency: true,
        bookingBufferMin: true,
        brand: { select: { id: true, name: true, ownerId: true } },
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
    if (branch.status === BranchStatus.SUSPENDED) {
      throw new ConflictException({
        code: 'BRANCH_SUSPENDED',
        message: 'Cannot create walk-in bookings on a suspended branch',
      });
    }
    if (branch.status !== BranchStatus.APPROVED) {
      throw new ConflictException({
        code: 'BRANCH_NOT_APPROVED',
        message: 'Walk-in bookings can only be created on approved branches',
      });
    }

    const now = new Date();
    const startNow = dto.startNow === true;
    let startsAt: Date;
    let scheduledStartMin: number | null = null;
    let scheduledDate: string | null = null;

    if (startNow) {
      startsAt = now;
    } else {
      if (!dto.date || !dto.startTime) {
        throw new BadRequestException({
          code: 'DATE_AND_TIME_REQUIRED',
          message: 'date and startTime are required when startNow is false',
        });
      }
      if (!isValidDateString(dto.date)) {
        throw new BadRequestException({
          code: 'INVALID_DATE',
          message: 'date must be a valid calendar date in YYYY-MM-DD format',
        });
      }
      const parsedMin = parseTimeToMinutes(dto.startTime);
      if (parsedMin === null) {
        throw new BadRequestException({
          code: 'INVALID_TIME',
          message: 'startTime must be a valid 24-hour HH:mm time',
        });
      }
      scheduledDate = dto.date;
      scheduledStartMin = parsedMin;
      startsAt = localDateTimeToUtc(dto.date, parsedMin, branch.timezone);
    }

    const resolved = await this.resolveBookingItems({
      brandId: branch.brandId,
      branchId: branch.id,
      serviceIds: dto.serviceIds ?? [],
      dealId: dto.dealId,
      referenceTime: startsAt,
    });

    if (!startNow && scheduledDate && scheduledStartMin !== null) {
      const endMin = scheduledStartMin + resolved.totalDurationMin;
      const weekday = getWeekdayForDateString(scheduledDate);
      const hours = await this.prisma.branchHours.findUnique({
        where: { branchId_day: { branchId: branch.id, day: weekday } },
        select: { opensAtMin: true, closesAtMin: true },
      });

      if (!hours || scheduledStartMin < hours.opensAtMin || endMin > hours.closesAtMin) {
        throw new BadRequestException({
          code: 'OUTSIDE_BRANCH_HOURS',
          message: 'Selected time slot falls outside the salon branch operating hours',
        });
      }
    }

    const endsAt = new Date(startsAt.getTime() + resolved.totalDurationMin * 60_000);
    const completeImmediately = dto.completeImmediately === true;
    const normalizedPhone = dto.customerPhone
      ? this.normalizePhone(dto.customerPhone, branch.city.countryCode)
      : null;

    const createdBooking = await this.createBookingWithRowLock({
      brandId: branch.brandId,
      branchId: branch.id,
      timezone: branch.timezone,
      currency: branch.currency,
      bookingBufferMin: branch.bookingBufferMin,
      requestedStaffId: dto.staffId,
      requireOnlineForSpecificStaff: false,
      customerId: null,
      customerName: dto.customerName ?? 'Walk-In Customer',
      customerPhone: normalizedPhone,
      customerEmail: dto.customerEmail ?? null,
      source: BookingSource.WALK_IN,
      status: completeImmediately ? BookingStatus.COMPLETED : BookingStatus.CONFIRMED,
      startsAt,
      endsAt,
      totalDurationMin: resolved.totalDurationMin,
      totalPrice: resolved.totalPrice,
      paymentMethod: dto.paymentMethod ?? PaymentMethod.CASH,
      paymentStatus: completeImmediately ? PaymentStatus.PAID : PaymentStatus.UNPAID,
      paidAt: completeImmediately ? now : null,
      notes: dto.notes ?? null,
      acceptedAt: now,
      completedAt: completeImmediately ? now : null,
      promoCode: dto.promoCode,
      items: resolved.items,
    });

    return mapBooking(createdBooking, true);
  }

  // ---------------------------------------------------------------------------
  // 4. Lifecycle Transitions (Owner & Customer)
  // ---------------------------------------------------------------------------

  async acceptBooking(ownerId: string, bookingId: string) {
    const updated = await this.prisma.$transaction(async (tx) => {
      const brand = await tx.brand.findUnique({
        where: { ownerId },
        select: { id: true },
      });

      if (brand) {
        const result = await tx.booking.updateMany({
          where: {
            id: bookingId,
            brandId: brand.id,
            status: BookingStatus.PENDING,
          },
          data: {
            status: BookingStatus.CONFIRMED,
            acceptedAt: new Date(),
          },
        });

        if (result.count === 1) {
          return tx.booking.findUniqueOrThrow({
            where: { id: bookingId },
            include: BOOKING_DETAIL_INCLUDE,
          });
        }
      }

      const existing = await tx.booking.findFirst({
        where: { id: bookingId },
        select: { id: true, brandId: true, status: true },
      });

      if (!existing) {
        throw new NotFoundException({
          code: 'BOOKING_NOT_FOUND',
          message: 'Booking not found',
        });
      }
      if (!brand || existing.brandId !== brand.id) {
        throw new ForbiddenException({
          code: 'FORBIDDEN',
          message: 'You do not own this booking',
        });
      }

      throw new ConflictException({
        code: 'INVALID_BOOKING_TRANSITION',
        message: `Cannot accept a booking with status ${existing.status}`,
      });
    });

    if (updated.customerId) {
      const local = getLocalPartsInTimezone(updated.startsAt, updated.branch.timezone);
      const salonName = formatBranchDisplayName(
        updated.branch.brand.name,
        updated.branch.name,
      );
      await this.notifications.notify({
        userId: updated.customerId,
        type: NotificationType.BOOKING_CONFIRMED,
        title: 'Booking Confirmed',
        body: `Your appointment at ${salonName} on ${local.dateStr} at ${local.timeHHmm} has been confirmed.`,
        data: {
          bookingId: updated.id,
          bookingCode: updated.bookingCode,
          branchId: updated.branchId,
        },
      });
    }

    return mapBooking(updated, true);
  }

  async rejectBooking(ownerId: string, bookingId: string, dto: RejectBookingDto) {
    const updated = await this.prisma.$transaction(async (tx) => {
      const brand = await tx.brand.findUnique({
        where: { ownerId },
        select: { id: true },
      });

      if (brand) {
        const result = await tx.booking.updateMany({
          where: {
            id: bookingId,
            brandId: brand.id,
            status: BookingStatus.PENDING,
          },
          data: {
            status: BookingStatus.CANCELLED,
            cancelledBy: CancelledBy.OWNER,
            cancellationReason: dto.reason,
            cancelledAt: new Date(),
          },
        });

        if (result.count === 1) {
          return tx.booking.findUniqueOrThrow({
            where: { id: bookingId },
            include: BOOKING_DETAIL_INCLUDE,
          });
        }
      }

      const existing = await tx.booking.findFirst({
        where: { id: bookingId },
        select: { id: true, brandId: true, status: true },
      });

      if (!existing) {
        throw new NotFoundException({
          code: 'BOOKING_NOT_FOUND',
          message: 'Booking not found',
        });
      }
      if (!brand || existing.brandId !== brand.id) {
        throw new ForbiddenException({
          code: 'FORBIDDEN',
          message: 'You do not own this booking',
        });
      }

      throw new ConflictException({
        code: 'INVALID_BOOKING_TRANSITION',
        message: `Cannot reject a booking with status ${existing.status}`,
      });
    });

    const rejectedSalonName = formatBranchDisplayName(
      updated.branch.brand.name,
      updated.branch.name,
    );
    if (updated.customerId) {
      await this.notifications.notify({
        userId: updated.customerId,
        type: NotificationType.BOOKING_REJECTED,
        title: 'Booking Request Declined',
        body: `Your booking request at ${rejectedSalonName} was declined. Reason: ${dto.reason}`,
        data: {
          bookingId: updated.id,
          bookingCode: updated.bookingCode,
          branchId: updated.branchId,
          reason: dto.reason,
        },
      });
    }

    const rejectedLocal = getLocalPartsInTimezone(updated.startsAt, updated.branch.timezone);
    await this.waitlistService.notifyMatchingWaitlist({
      branchId: updated.branchId,
      branchName: rejectedSalonName,
      freedDate: rejectedLocal.dateStr,
      freedStaffId: updated.staffId,
      freedStartTime: rejectedLocal.timeHHmm,
      excludeCustomerId: updated.customerId,
    });

    return mapBooking(updated, true);
  }

  async completeBooking(ownerId: string, bookingId: string, dto: CompleteBookingDto) {
    const updated = await this.prisma.$transaction(async (tx) => {
      const brand = await tx.brand.findUnique({
        where: { ownerId },
        select: { id: true },
      });

      if (brand) {
        const now = new Date();
        const finalPaymentStatus = dto.paymentStatus ?? PaymentStatus.PAID;
        const result = await tx.booking.updateMany({
          where: {
            id: bookingId,
            brandId: brand.id,
            status: BookingStatus.CONFIRMED,
          },
          data: {
            status: BookingStatus.COMPLETED,
            completedAt: now,
            ...(dto.paymentMethod !== undefined ? { paymentMethod: dto.paymentMethod } : {}),
            paymentStatus: finalPaymentStatus,
            paidAt: finalPaymentStatus === PaymentStatus.PAID ? now : null,
            ...(dto.notes !== undefined ? { notes: dto.notes } : {}),
          },
        });

        if (result.count === 1) {
          const booking = await tx.booking.findUniqueOrThrow({
            where: { id: bookingId },
            include: BOOKING_DETAIL_INCLUDE,
          });

          if (booking.clientId) {
            await tx.salonClient.update({
              where: { id: booking.clientId },
              data: {
                totalVisits: { increment: 1 },
                lastVisitAt: now,
                ...(finalPaymentStatus === PaymentStatus.PAID
                  ? { totalSpent: { increment: booking.totalPrice } }
                  : {}),
              },
            });
          }

          return booking;
        }
      }

      const existing = await tx.booking.findFirst({
        where: { id: bookingId },
        select: { id: true, brandId: true, status: true },
      });

      if (!existing) {
        throw new NotFoundException({
          code: 'BOOKING_NOT_FOUND',
          message: 'Booking not found',
        });
      }
      if (!brand || existing.brandId !== brand.id) {
        throw new ForbiddenException({
          code: 'FORBIDDEN',
          message: 'You do not own this booking',
        });
      }

      throw new ConflictException({
        code: 'INVALID_BOOKING_TRANSITION',
        message: `Cannot complete a booking with status ${existing.status}`,
      });
    });

    if (updated.customerId) {
      const salonName = formatBranchDisplayName(
        updated.branch.brand.name,
        updated.branch.name,
      );
      await this.notifications.notify({
        userId: updated.customerId,
        type: NotificationType.BOOKING_COMPLETED,
        title: 'Appointment Completed',
        body: `Thank you for visiting ${salonName}! Share a verified review of your experience.`,
        data: {
          bookingId: updated.id,
          bookingCode: updated.bookingCode,
          branchId: updated.branchId,
        },
      });
    }

    return mapBooking(updated, true);
  }

  async ownerCancelBooking(ownerId: string, bookingId: string, dto: CancelBookingDto) {
    const updated = await this.prisma.$transaction(async (tx) => {
      const brand = await tx.brand.findUnique({
        where: { ownerId },
        select: { id: true },
      });

      if (brand) {
        const result = await tx.booking.updateMany({
          where: {
            id: bookingId,
            brandId: brand.id,
            status: BookingStatus.CONFIRMED,
          },
          data: {
            status: BookingStatus.CANCELLED,
            cancelledBy: CancelledBy.OWNER,
            cancellationReason: dto.reason ?? null,
            cancelledAt: new Date(),
          },
        });

        if (result.count === 1) {
          return tx.booking.findUniqueOrThrow({
            where: { id: bookingId },
            include: BOOKING_DETAIL_INCLUDE,
          });
        }
      }

      const existing = await tx.booking.findFirst({
        where: { id: bookingId },
        select: { id: true, brandId: true, status: true },
      });

      if (!existing) {
        throw new NotFoundException({
          code: 'BOOKING_NOT_FOUND',
          message: 'Booking not found',
        });
      }
      if (!brand || existing.brandId !== brand.id) {
        throw new ForbiddenException({
          code: 'FORBIDDEN',
          message: 'You do not own this booking',
        });
      }

      throw new ConflictException({
        code: 'INVALID_BOOKING_TRANSITION',
        message: `Cannot cancel a booking with status ${existing.status}`,
      });
    });

    const ownerCancelSalonName = formatBranchDisplayName(
      updated.branch.brand.name,
      updated.branch.name,
    );
    if (updated.customerId) {
      const reasonSuffix = dto.reason ? ` Reason: ${dto.reason}` : '';
      await this.notifications.notify({
        userId: updated.customerId,
        type: NotificationType.BOOKING_CANCELLED,
        title: 'Appointment Cancelled',
        body: `Your confirmed appointment at ${ownerCancelSalonName} was cancelled by the salon.${reasonSuffix}`,
        data: {
          bookingId: updated.id,
          bookingCode: updated.bookingCode,
          branchId: updated.branchId,
          reason: dto.reason ?? null,
        },
      });
    }

    const ownerCancelLocal = getLocalPartsInTimezone(updated.startsAt, updated.branch.timezone);
    await this.waitlistService.notifyMatchingWaitlist({
      branchId: updated.branchId,
      branchName: ownerCancelSalonName,
      freedDate: ownerCancelLocal.dateStr,
      freedStaffId: updated.staffId,
      freedStartTime: ownerCancelLocal.timeHHmm,
      excludeCustomerId: updated.customerId,
    });

    return mapBooking(updated, true);
  }

  async customerCancelBooking(customerId: string, bookingId: string, dto: CancelBookingDto) {
    const updated = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.booking.findFirst({
        where: { id: bookingId },
        select: {
          id: true,
          customerId: true,
          status: true,
          startsAt: true,
          branch: { select: { cancellationCutoffHours: true } },
        },
      });

      if (!existing) {
        throw new NotFoundException({
          code: 'BOOKING_NOT_FOUND',
          message: 'Booking not found',
        });
      }
      if (existing.customerId !== customerId) {
        throw new ForbiddenException({
          code: 'FORBIDDEN',
          message: 'You do not own this booking',
        });
      }
      if (
        existing.status !== BookingStatus.PENDING &&
        existing.status !== BookingStatus.CONFIRMED
      ) {
        throw new ConflictException({
          code: 'INVALID_BOOKING_TRANSITION',
          message: `Cannot cancel a booking with status ${existing.status}`,
        });
      }

      const now = new Date();
      const cutoffHours = existing.branch.cancellationCutoffHours ?? 0;
      if (cutoffHours > 0 && existing.startsAt.getTime() - now.getTime() < cutoffHours * 3_600_000) {
        throw new ConflictException({
          code: 'CANCELLATION_CUTOFF_PASSED',
          message: `Bookings cannot be cancelled within ${cutoffHours} hour(s) of the start time. Please contact the salon.`,
        });
      }

      const result = await tx.booking.updateMany({
        where: {
          id: bookingId,
          customerId,
          status: { in: [BookingStatus.PENDING, BookingStatus.CONFIRMED] },
        },
        data: {
          status: BookingStatus.CANCELLED,
          cancelledBy: CancelledBy.CUSTOMER,
          cancellationReason: dto.reason ?? null,
          cancelledAt: now,
        },
      });

      if (result.count !== 1) {
        throw new ConflictException({
          code: 'INVALID_BOOKING_TRANSITION',
          message: 'Booking could not be cancelled because its status changed',
        });
      }

      return tx.booking.findUniqueOrThrow({
        where: { id: bookingId },
        include: BOOKING_DETAIL_INCLUDE,
      });
    });

    const local = getLocalPartsInTimezone(updated.startsAt, updated.branch.timezone);
    const reasonSuffix = dto.reason ? ` Reason: ${dto.reason}` : '';
    await this.notifications.notify({
      userId: updated.branch.brand.ownerId,
      type: NotificationType.BOOKING_CANCELLED,
      title: 'Booking Cancelled by Customer',
      body: `${updated.customerName} cancelled booking ${updated.bookingCode} (${local.dateStr} ${local.timeHHmm}).${reasonSuffix}`,
      data: {
        bookingId: updated.id,
        bookingCode: updated.bookingCode,
        branchId: updated.branchId,
        reason: dto.reason ?? null,
      },
    });

    const salonName = formatBranchDisplayName(updated.branch.brand.name, updated.branch.name);
    await this.waitlistService.notifyMatchingWaitlist({
      branchId: updated.branchId,
      branchName: salonName,
      freedDate: local.dateStr,
      freedStaffId: updated.staffId,
      freedStartTime: local.timeHHmm,
      excludeCustomerId: customerId,
    });

    return mapBooking(updated, false);
  }

  async customerRescheduleBooking(
    customerId: string,
    bookingId: string,
    dto: CustomerRescheduleBookingDto,
  ) {
    if (!isValidDateString(dto.date)) {
      throw new BadRequestException({
        code: 'INVALID_DATE',
        message: 'date must be a valid calendar date in YYYY-MM-DD format',
      });
    }

    const startMin = parseTimeToMinutes(dto.startTime, false);
    if (startMin === null) {
      throw new BadRequestException({
        code: 'INVALID_TIME',
        message: 'startTime must be a valid 24-hour HH:mm time',
      });
    }

    const { updated, previousStartsAt, previousStaffId } = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.booking.findUnique({
        where: { id: bookingId },
        select: {
          id: true,
          brandId: true,
          branchId: true,
          staffId: true,
          customerId: true,
          status: true,
          startsAt: true,
          totalDurationMin: true,
          totalPrice: true,
          rescheduleCount: true,
          branch: {
            select: {
              timezone: true,
              rescheduleCutoffHours: true,
              maxCustomerReschedules: true,
              maxAdvanceBookingDays: true,
              bookingBufferMin: true,
            },
          },
          items: {
            select: {
              id: true,
              serviceId: true,
              unitPrice: true,
            },
          },
        },
      });

      if (!existing || existing.customerId !== customerId) {
        throw new NotFoundException({
          code: 'BOOKING_NOT_FOUND',
          message: 'Booking not found',
        });
      }

      if (
        existing.status !== BookingStatus.PENDING &&
        existing.status !== BookingStatus.CONFIRMED
      ) {
        throw new ConflictException({
          code: 'INVALID_BOOKING_TRANSITION',
          message: `Cannot reschedule a booking with status ${existing.status}`,
        });
      }

      const now = new Date();
      const rescheduleCutoffHours = existing.branch.rescheduleCutoffHours ?? 2;
      const maxCustomerReschedules = existing.branch.maxCustomerReschedules ?? 3;

      if (
        rescheduleCutoffHours > 0 &&
        existing.startsAt.getTime() - now.getTime() < rescheduleCutoffHours * 3_600_000
      ) {
        throw new ConflictException({
          code: 'RESCHEDULE_CUTOFF_PASSED',
          message: `Bookings cannot be rescheduled within ${rescheduleCutoffHours} hour(s) of the start time. Please contact the salon.`,
        });
      }

      if (existing.rescheduleCount >= maxCustomerReschedules) {
        throw new ConflictException({
          code: 'RESCHEDULE_LIMIT_REACHED',
          message: `Bookings can be self-rescheduled at most ${maxCustomerReschedules} time(s). Please contact the salon.`,
        });
      }

      const targetStaffId = dto.staffId ?? existing.staffId;
      const staffChanged = targetStaffId !== existing.staffId;

      const locked = await tx.$queryRaw<
        Array<{ id: string; branchId: string; deletedAt: Date | null; isOnline: boolean }>
      >`
        SELECT "id", "branchId", "deletedAt", "isOnline"
        FROM "staff_members"
        WHERE "id" = ${targetStaffId}
        FOR UPDATE
      `;
      const staffRow = locked[0];
      if (
        !staffRow ||
        staffRow.branchId !== existing.branchId ||
        staffRow.deletedAt !== null ||
        (staffChanged && !staffRow.isOnline)
      ) {
        throw new NotFoundException({
          code: 'STAFF_NOT_FOUND',
          message: 'Selected staff member is not available at this branch',
        });
      }

      if (staffChanged) {
        const serviceIds = [
          ...new Set(
            existing.items
              .map((item) => item.serviceId)
              .filter((sid): sid is string => sid !== null),
          ),
        ];

        if (serviceIds.length > 0) {
          const assignedCount = await tx.staffService.count({
            where: {
              staffId: targetStaffId,
              serviceId: { in: serviceIds },
            },
          });
          if (assignedCount !== serviceIds.length) {
            throw new BadRequestException({
              code: 'STAFF_NOT_ASSIGNED_TO_SERVICE',
              message: 'Selected staff member is not assigned to all services in this booking',
            });
          }
        }
      }

      const newStartsAt = localDateTimeToUtc(dto.date, startMin, existing.branch.timezone);
      if (newStartsAt <= now) {
        throw new BadRequestException({
          code: 'PAST_TIME_SLOT',
          message: 'New booking time slot must be in the future',
        });
      }
      if (
        newStartsAt.getTime() - now.getTime() >
        existing.branch.maxAdvanceBookingDays * 86_400_000
      ) {
        throw new BadRequestException({
          code: 'MAX_ADVANCE_BOOKING_EXCEEDED',
          message: `Bookings cannot be scheduled more than ${existing.branch.maxAdvanceBookingDays} days in advance`,
        });
      }

      const endMin = startMin + existing.totalDurationMin;
      const weekday = getWeekdayForDateString(dto.date);
      const [hours, holidays] = await Promise.all([
        tx.branchHours.findUnique({
          where: { branchId_day: { branchId: existing.branchId, day: weekday } },
          select: { opensAtMin: true, closesAtMin: true },
        }),
        tx.branchHoliday.findMany({
          where: { branchId: existing.branchId, date: dto.date },
          select: {
            isFullDay: true,
            closedFromMinute: true,
            closedToMinute: true,
            reason: true,
          },
        }),
      ]);

      if (!hours) {
        throw new BadRequestException({
          code: 'BRANCH_CLOSED',
          message: 'Salon branch is closed on the selected day',
        });
      }
      if (startMin < hours.opensAtMin || endMin > hours.closesAtMin) {
        throw new BadRequestException({
          code: 'OUTSIDE_OPERATING_HOURS',
          message: 'Selected time slot falls outside the salon branch operating hours',
        });
      }

      const blockingHoliday = holidays.find((h) => {
        if (h.isFullDay) return true;
        if (h.closedFromMinute === null || h.closedToMinute === null) return false;
        return h.closedFromMinute < endMin && h.closedToMinute > startMin;
      });
      if (blockingHoliday) {
        throw new ConflictException({
          code: 'BRANCH_HOLIDAY',
          message: blockingHoliday.reason || 'Branch is closed for a holiday during this time',
        });
      }

      const newEndsAt = new Date(newStartsAt.getTime() + existing.totalDurationMin * 60_000);
      const bufferMs = (existing.branch.bookingBufferMin ?? 0) * 60_000;

      const [overlappingTimeOff, overlappingBooking] = await Promise.all([
        tx.staffTimeOff.findFirst({
          where: {
            staffId: targetStaffId,
            startsAt: { lt: newEndsAt },
            endsAt: { gt: newStartsAt },
          },
          select: { id: true },
        }),
        tx.booking.findFirst({
          where: {
            id: { not: existing.id },
            staffId: targetStaffId,
            status: { in: [BookingStatus.PENDING, BookingStatus.CONFIRMED] },
            startsAt: { lt: new Date(newEndsAt.getTime() + bufferMs) },
            endsAt: { gt: new Date(newStartsAt.getTime() - bufferMs) },
          },
          select: { id: true },
        }),
      ]);

      if (overlappingTimeOff) {
        throw new ConflictException({
          code: 'STAFF_ON_TIME_OFF',
          message: 'Selected staff member is on leave or break during this time',
        });
      }
      if (overlappingBooking) {
        throw new ConflictException({
          code: 'SLOT_ALREADY_BOOKED',
          message: 'Selected time slot is already booked for this staff member',
        });
      }

      const recalculated = staffChanged
        ? await this.recalculateStaffCommission(
            tx,
            targetStaffId,
            existing.items,
            existing.totalPrice,
          )
        : null;

      const updateResult = await tx.booking.updateMany({
        where: {
          id: existing.id,
          customerId,
          status: { in: [BookingStatus.PENDING, BookingStatus.CONFIRMED] },
          rescheduleCount: { lt: maxCustomerReschedules },
        },
        data: {
          startsAt: newStartsAt,
          endsAt: newEndsAt,
          staffId: targetStaffId,
          rescheduledAt: now,
          rescheduleCount: { increment: 1 },
          reminder24hSentAt: null,
          reminder2hSentAt: null,
          ...(recalculated
            ? {
                earningTypeSnapshot: recalculated.earningTypeSnapshot,
                commissionTotal: recalculated.commissionTotal,
              }
            : {}),
        },
      });

      if (updateResult.count === 0) {
        throw new ConflictException({
          code: 'INVALID_BOOKING_TRANSITION',
          message: 'Booking could not be rescheduled because its status changed',
        });
      }

      if (recalculated) {
        for (const item of recalculated.itemUpdates) {
          await tx.bookingItem.update({
            where: { id: item.id },
            data: {
              commissionPercent: item.commissionPercent,
              commissionAmount: item.commissionAmount,
            },
          });
        }
      }

      const refreshed = await tx.booking.findUniqueOrThrow({
        where: { id: existing.id },
        include: BOOKING_DETAIL_INCLUDE,
      });
      return {
        updated: refreshed,
        previousStartsAt: existing.startsAt,
        previousStaffId: existing.staffId,
      };
    });

    const local = getLocalPartsInTimezone(updated.startsAt, updated.branch.timezone);
    const reasonSuffix = dto.reason ? ` Note: ${dto.reason}` : '';
    await this.notifications.notify({
      userId: updated.branch.brand.ownerId,
      type: NotificationType.BOOKING_RESCHEDULED,
      title: 'Booking Rescheduled by Customer',
      body: `${updated.customerName} rescheduled booking ${updated.bookingCode} to ${local.dateStr} at ${local.timeHHmm} with ${updated.staff.fullName}.${reasonSuffix}`,
      data: {
        bookingId: updated.id,
        bookingCode: updated.bookingCode,
        branchId: updated.branchId,
        staffId: updated.staffId,
        startsAt: updated.startsAt.toISOString(),
        reason: dto.reason ?? null,
      },
    });

    const freedLocal = getLocalPartsInTimezone(previousStartsAt, updated.branch.timezone);
    const salonName = formatBranchDisplayName(updated.branch.brand.name, updated.branch.name);
    await this.waitlistService.notifyMatchingWaitlist({
      branchId: updated.branchId,
      branchName: salonName,
      freedDate: freedLocal.dateStr,
      freedStaffId: previousStaffId,
      freedStartTime: freedLocal.timeHHmm,
      excludeCustomerId: customerId,
    });

    return mapBooking(updated, false);
  }

  async createBookingReview(
    customerId: string,
    bookingId: string,
    dto: CreateBookingReviewDto,
  ) {
    let result: {
      review: {
        id: string;
        bookingId: string | null;
        branchId: string;
        staffId: string | null;
        rating: number;
        comment: string;
        staffRating: number | null;
        staffComment: string | null;
        isVerifiedBooking: boolean;
        status: ReviewStatus;
        createdAt: Date;
        updatedAt: Date;
        author: { id: string; fullName: string; avatar: { key: string } | null };
        staff: { id: string; fullName: string; title: string } | null;
        service: { id: string; name: string } | null;
        deal: { id: string; name: string } | null;
      };
      bookingCode: string;
      customerName: string;
      ownerId: string;
      salonName: string;
      branchRatingAvg: number;
      branchReviewsCount: number;
      staffRatingAvg: number | null;
      staffReviewsCount: number | null;
    };

    try {
      result = await this.prisma.$transaction(async (tx) => {
        const booking = await tx.booking.findUnique({
          where: { id: bookingId },
          select: {
            id: true,
            bookingCode: true,
            customerId: true,
            customerName: true,
            branchId: true,
            staffId: true,
            status: true,
            branch: {
              select: {
                id: true,
                name: true,
                brand: { select: { name: true, ownerId: true } },
              },
            },
            staff: {
              select: {
                id: true,
                ratingAvg: true,
                reviewsCount: true,
              },
            },
            items: {
              orderBy: [{ sortOrder: 'asc' }],
              select: { serviceId: true, dealId: true },
            },
            review: { select: { id: true } },
          },
        });

        if (!booking || booking.customerId !== customerId) {
          throw new NotFoundException({
            code: 'BOOKING_NOT_FOUND',
            message: 'Booking not found',
          });
        }

        if (booking.status !== BookingStatus.COMPLETED) {
          throw new ConflictException({
            code: 'BOOKING_NOT_COMPLETED',
            message: 'Only completed bookings can be reviewed',
          });
        }

        if (booking.review) {
          throw new ConflictException({
            code: 'BOOKING_ALREADY_REVIEWED',
            message: 'You have already reviewed this booking',
          });
        }

        const firstServiceId =
          booking.items.find((item) => item.serviceId !== null)?.serviceId ?? null;
        const firstDealId =
          booking.items.find((item) => item.dealId !== null)?.dealId ?? null;

        const created = await tx.review.create({
          data: {
            bookingId: booking.id,
            branchId: booking.branchId,
            authorId: customerId,
            staffId: booking.staffId,
            serviceId: firstServiceId,
            dealId: firstDealId,
            rating: dto.rating,
            comment: dto.comment?.trim() ?? '',
            staffRating: dto.staffRating ?? null,
            staffComment: dto.staffComment?.trim() ? dto.staffComment.trim() : null,
            isVerifiedBooking: true,
          },
          include: {
            author: {
              select: {
                id: true,
                fullName: true,
                avatar: { select: { key: true } },
              },
            },
            staff: {
              select: { id: true, fullName: true, title: true },
            },
            service: {
              select: { id: true, name: true },
            },
            deal: {
              select: { id: true, name: true },
            },
          },
        });

        const branchAgg = await tx.review.aggregate({
          where: { branchId: booking.branchId, status: ReviewStatus.PUBLISHED },
          _avg: { rating: true },
          _count: { _all: true },
        });
        const branchRatingAvg = branchAgg._avg.rating
          ? Math.round(branchAgg._avg.rating * 100) / 100
          : 0;
        const branchReviewsCount = branchAgg._count._all;

        await tx.branch.update({
          where: { id: booking.branchId },
          data: { ratingAvg: branchRatingAvg, reviewsCount: branchReviewsCount },
        });

        let staffRatingAvg: number | null = booking.staff
          ? Number(booking.staff.ratingAvg)
          : null;
        let staffReviewsCount: number | null = booking.staff
          ? booking.staff.reviewsCount
          : null;

        if (booking.staffId && dto.staffRating !== undefined) {
          const staffAgg = await tx.review.aggregate({
            where: {
              staffId: booking.staffId,
              status: ReviewStatus.PUBLISHED,
              staffRating: { not: null },
            },
            _avg: { staffRating: true },
            _count: { _all: true },
          });
          staffRatingAvg = staffAgg._avg.staffRating
            ? Math.round(staffAgg._avg.staffRating * 100) / 100
            : 0;
          staffReviewsCount = staffAgg._count._all;

          await tx.staff.update({
            where: { id: booking.staffId },
            data: { ratingAvg: staffRatingAvg, reviewsCount: staffReviewsCount },
          });
        }

        return {
          review: created,
          bookingCode: booking.bookingCode,
          customerName: booking.customerName,
          ownerId: booking.branch.brand.ownerId,
          salonName: formatBranchDisplayName(booking.branch.brand.name, booking.branch.name),
          branchRatingAvg,
          branchReviewsCount,
          staffRatingAvg,
          staffReviewsCount,
        };
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ConflictException({
          code: 'BOOKING_ALREADY_REVIEWED',
          message: 'You have already reviewed this booking',
        });
      }
      throw err;
    }

    await this.notifications.notify({
      userId: result.ownerId,
      type: NotificationType.REVIEW_RECEIVED,
      title: 'New Verified Booking Review',
      body: `${result.customerName} rated ${result.salonName} ${dto.rating}/5 for booking ${result.bookingCode}.`,
      data: {
        reviewId: result.review.id,
        bookingId: result.review.bookingId,
        bookingCode: result.bookingCode,
        branchId: result.review.branchId,
        staffId: result.review.staffId,
        rating: result.review.rating,
        staffRating: result.review.staffRating,
      },
    });

    return {
      id: result.review.id,
      bookingId: result.review.bookingId,
      branchId: result.review.branchId,
      rating: result.review.rating,
      comment: result.review.comment,
      staffId: result.review.staffId,
      staffRating: result.review.staffRating,
      staffComment: result.review.staffComment,
      isVerifiedBooking: result.review.isVerifiedBooking,
      status: result.review.status,
      author: {
        id: result.review.author.id,
        fullName: result.review.author.fullName,
        avatarUrl: result.review.author.avatar
          ? mediaUrl(result.review.author.avatar.key)
          : null,
      },
      staff: result.review.staff,
      service: result.review.service,
      deal: result.review.deal,
      branchRatingAvg: result.branchRatingAvg,
      branchReviewsCount: result.branchReviewsCount,
      staffRatingAvg: result.staffRatingAvg,
      staffReviewsCount: result.staffReviewsCount,
      createdAt: result.review.createdAt,
      updatedAt: result.review.updatedAt,
    };
  }

  async rescheduleBooking(ownerId: string, bookingId: string, dto: RescheduleBookingDto) {
    if (!isValidDateString(dto.date)) {
      throw new BadRequestException({
        code: 'INVALID_DATE',
        message: 'date must be a valid calendar date in YYYY-MM-DD format',
      });
    }

    const startMin = parseTimeToMinutes(dto.startTime, false);
    if (startMin === null) {
      throw new BadRequestException({
        code: 'INVALID_TIME',
        message: 'startTime must be a valid 24-hour HH:mm time',
      });
    }

    const { updated, previousStartsAt, previousStaffId } = await this.prisma.$transaction(async (tx) => {
      const brand = await tx.brand.findUnique({
        where: { ownerId },
        select: { id: true },
      });

      const existing = await tx.booking.findUnique({
        where: { id: bookingId },
        select: {
          id: true,
          brandId: true,
          branchId: true,
          staffId: true,
          status: true,
          startsAt: true,
          totalDurationMin: true,
          totalPrice: true,
          branch: { select: { timezone: true, bookingBufferMin: true } },
          items: {
            select: {
              id: true,
              serviceId: true,
              unitPrice: true,
            },
          },
        },
      });

      if (!existing) {
        throw new NotFoundException({
          code: 'BOOKING_NOT_FOUND',
          message: 'Booking not found',
        });
      }
      if (!brand || existing.brandId !== brand.id) {
        throw new ForbiddenException({
          code: 'FORBIDDEN',
          message: 'You do not own this booking',
        });
      }
      if (
        existing.status !== BookingStatus.PENDING &&
        existing.status !== BookingStatus.CONFIRMED
      ) {
        throw new ConflictException({
          code: 'INVALID_BOOKING_TRANSITION',
          message: `Cannot reschedule a booking with status ${existing.status}`,
        });
      }

      const targetStaffId = dto.staffId ?? existing.staffId;
      const locked = await tx.$queryRaw<
        Array<{ id: string; branchId: string; deletedAt: Date | null }>
      >`
        SELECT "id", "branchId", "deletedAt"
        FROM "staff_members"
        WHERE "id" = ${targetStaffId}
        FOR UPDATE
      `;
      const staffRow = locked[0];
      if (!staffRow || staffRow.branchId !== existing.branchId || staffRow.deletedAt !== null) {
        throw new NotFoundException({
          code: 'STAFF_NOT_FOUND',
          message: 'Selected staff member is not available at this branch',
        });
      }

      const newStartsAt = localDateTimeToUtc(dto.date, startMin, existing.branch.timezone);
      const now = new Date();
      if (newStartsAt < now) {
        throw new BadRequestException({
          code: 'PAST_TIME_SLOT',
          message: 'New booking time slot must be in the future',
        });
      }

      const endMin = startMin + existing.totalDurationMin;
      const weekday = getWeekdayForDateString(dto.date);
      const [hours, holidays] = await Promise.all([
        tx.branchHours.findUnique({
          where: { branchId_day: { branchId: existing.branchId, day: weekday } },
          select: { opensAtMin: true, closesAtMin: true },
        }),
        tx.branchHoliday.findMany({
          where: { branchId: existing.branchId, date: dto.date },
          select: {
            isFullDay: true,
            closedFromMinute: true,
            closedToMinute: true,
            reason: true,
          },
        }),
      ]);

      if (!hours) {
        throw new BadRequestException({
          code: 'BRANCH_CLOSED',
          message: 'Salon branch is closed on the selected day',
        });
      }
      if (startMin < hours.opensAtMin || endMin > hours.closesAtMin) {
        throw new BadRequestException({
          code: 'OUTSIDE_OPERATING_HOURS',
          message: 'Selected time slot falls outside the salon branch operating hours',
        });
      }

      const blockingHoliday = holidays.find((h) => {
        if (h.isFullDay) return true;
        if (h.closedFromMinute === null || h.closedToMinute === null) return false;
        return h.closedFromMinute < endMin && h.closedToMinute > startMin;
      });
      if (blockingHoliday) {
        throw new ConflictException({
          code: 'BRANCH_HOLIDAY',
          message: blockingHoliday.reason || 'Branch is closed for a holiday during this time',
        });
      }

      const newEndsAt = new Date(newStartsAt.getTime() + existing.totalDurationMin * 60_000);
      const bufferMs = (existing.branch.bookingBufferMin ?? 0) * 60_000;

      const [overlappingTimeOff, overlappingBooking] = await Promise.all([
        tx.staffTimeOff.findFirst({
          where: {
            staffId: targetStaffId,
            startsAt: { lt: newEndsAt },
            endsAt: { gt: newStartsAt },
          },
          select: { id: true },
        }),
        tx.booking.findFirst({
          where: {
            id: { not: existing.id },
            staffId: targetStaffId,
            status: { in: [BookingStatus.PENDING, BookingStatus.CONFIRMED] },
            startsAt: { lt: new Date(newEndsAt.getTime() + bufferMs) },
            endsAt: { gt: new Date(newStartsAt.getTime() - bufferMs) },
          },
          select: { id: true },
        }),
      ]);

      if (overlappingTimeOff) {
        throw new ConflictException({
          code: 'STAFF_ON_TIME_OFF',
          message: 'Selected staff member is on leave or break during this time',
        });
      }
      if (overlappingBooking) {
        throw new ConflictException({
          code: 'SLOT_ALREADY_BOOKED',
          message: 'Selected time slot is already booked for this staff member',
        });
      }

      const staffChanged = targetStaffId !== existing.staffId;
      const recalculated = staffChanged
        ? await this.recalculateStaffCommission(
            tx,
            targetStaffId,
            existing.items,
            existing.totalPrice,
          )
        : null;

      const updateResult = await tx.booking.updateMany({
        where: {
          id: existing.id,
          brandId: brand.id,
          status: { in: [BookingStatus.PENDING, BookingStatus.CONFIRMED] },
        },
        data: {
          startsAt: newStartsAt,
          endsAt: newEndsAt,
          staffId: targetStaffId,
          rescheduledAt: now,
          rescheduleCount: { increment: 1 },
          reminder24hSentAt: null,
          reminder2hSentAt: null,
          ...(recalculated
            ? {
                earningTypeSnapshot: recalculated.earningTypeSnapshot,
                commissionTotal: recalculated.commissionTotal,
              }
            : {}),
        },
      });

      if (updateResult.count === 0) {
        throw new ConflictException({
          code: 'INVALID_BOOKING_TRANSITION',
          message: 'Booking could not be rescheduled because its status changed',
        });
      }

      if (recalculated) {
        for (const item of recalculated.itemUpdates) {
          await tx.bookingItem.update({
            where: { id: item.id },
            data: {
              commissionPercent: item.commissionPercent,
              commissionAmount: item.commissionAmount,
            },
          });
        }
      }

      const refreshed = await tx.booking.findUniqueOrThrow({
        where: { id: existing.id },
        include: BOOKING_DETAIL_INCLUDE,
      });
      return {
        updated: refreshed,
        previousStartsAt: existing.startsAt,
        previousStaffId: existing.staffId,
      };
    });

    const rescheduledSalonName = formatBranchDisplayName(
      updated.branch.brand.name,
      updated.branch.name,
    );
    if (updated.customerId) {
      const local = getLocalPartsInTimezone(updated.startsAt, updated.branch.timezone);
      const reasonSuffix = dto.reason ? ` Note: ${dto.reason}` : '';
      await this.notifications.notify({
        userId: updated.customerId,
        type: NotificationType.BOOKING_RESCHEDULED,
        title: 'Appointment Rescheduled',
        body: `Your appointment at ${rescheduledSalonName} has been rescheduled to ${local.dateStr} at ${local.timeHHmm} with ${updated.staff.fullName}.${reasonSuffix}`,
        data: {
          bookingId: updated.id,
          bookingCode: updated.bookingCode,
          branchId: updated.branchId,
          staffId: updated.staffId,
          startsAt: updated.startsAt.toISOString(),
          reason: dto.reason ?? null,
        },
      });
    }

    const freedLocal = getLocalPartsInTimezone(previousStartsAt, updated.branch.timezone);
    await this.waitlistService.notifyMatchingWaitlist({
      branchId: updated.branchId,
      branchName: rescheduledSalonName,
      freedDate: freedLocal.dateStr,
      freedStaffId: previousStaffId,
      freedStartTime: freedLocal.timeHHmm,
      excludeCustomerId: updated.customerId,
    });

    return mapBooking(updated, true);
  }

  async reassignBookingStaff(ownerId: string, bookingId: string, dto: ReassignStaffDto) {
    const updated = await this.prisma.$transaction(async (tx) => {
      const brand = await tx.brand.findUnique({
        where: { ownerId },
        select: { id: true },
      });

      const existing = await tx.booking.findUnique({
        where: { id: bookingId },
        select: {
          id: true,
          brandId: true,
          branchId: true,
          staffId: true,
          status: true,
          startsAt: true,
          endsAt: true,
          totalPrice: true,
          branch: { select: { bookingBufferMin: true } },
          items: {
            select: {
              id: true,
              serviceId: true,
              unitPrice: true,
            },
          },
        },
      });

      if (!existing) {
        throw new NotFoundException({
          code: 'BOOKING_NOT_FOUND',
          message: 'Booking not found',
        });
      }
      if (!brand || existing.brandId !== brand.id) {
        throw new ForbiddenException({
          code: 'FORBIDDEN',
          message: 'You do not own this booking',
        });
      }
      if (
        existing.status !== BookingStatus.PENDING &&
        existing.status !== BookingStatus.CONFIRMED
      ) {
        throw new ConflictException({
          code: 'INVALID_BOOKING_TRANSITION',
          message: `Cannot reassign staff for a booking with status ${existing.status}`,
        });
      }

      const locked = await tx.$queryRaw<
        Array<{ id: string; branchId: string; deletedAt: Date | null }>
      >`
        SELECT "id", "branchId", "deletedAt"
        FROM "staff_members"
        WHERE "id" = ${dto.staffId}
        FOR UPDATE
      `;
      const staffRow = locked[0];
      if (!staffRow || staffRow.branchId !== existing.branchId || staffRow.deletedAt !== null) {
        throw new NotFoundException({
          code: 'STAFF_NOT_FOUND',
          message: 'Selected staff member is not available at this branch',
        });
      }

      const bufferMs = (existing.branch.bookingBufferMin ?? 0) * 60_000;
      const [overlappingTimeOff, overlappingBooking] = await Promise.all([
        tx.staffTimeOff.findFirst({
          where: {
            staffId: dto.staffId,
            startsAt: { lt: existing.endsAt },
            endsAt: { gt: existing.startsAt },
          },
          select: { id: true },
        }),
        tx.booking.findFirst({
          where: {
            id: { not: existing.id },
            staffId: dto.staffId,
            status: { in: [BookingStatus.PENDING, BookingStatus.CONFIRMED] },
            startsAt: { lt: new Date(existing.endsAt.getTime() + bufferMs) },
            endsAt: { gt: new Date(existing.startsAt.getTime() - bufferMs) },
          },
          select: { id: true },
        }),
      ]);

      if (overlappingTimeOff) {
        throw new ConflictException({
          code: 'STAFF_ON_TIME_OFF',
          message: 'Selected staff member is on leave or break during this time',
        });
      }
      if (overlappingBooking) {
        throw new ConflictException({
          code: 'SLOT_ALREADY_BOOKED',
          message: 'Selected staff member already has an overlapping booking during this time',
        });
      }

      const recalculated = await this.recalculateStaffCommission(
        tx,
        dto.staffId,
        existing.items,
        existing.totalPrice,
      );

      const updateResult = await tx.booking.updateMany({
        where: {
          id: existing.id,
          brandId: brand.id,
          status: { in: [BookingStatus.PENDING, BookingStatus.CONFIRMED] },
        },
        data: {
          staffId: dto.staffId,
          earningTypeSnapshot: recalculated.earningTypeSnapshot,
          commissionTotal: recalculated.commissionTotal,
        },
      });

      if (updateResult.count === 0) {
        throw new ConflictException({
          code: 'INVALID_BOOKING_TRANSITION',
          message: 'Booking staff could not be reassigned because its status changed',
        });
      }

      for (const item of recalculated.itemUpdates) {
        await tx.bookingItem.update({
          where: { id: item.id },
          data: {
            commissionPercent: item.commissionPercent,
            commissionAmount: item.commissionAmount,
          },
        });
      }

      return tx.booking.findUniqueOrThrow({
        where: { id: existing.id },
        include: BOOKING_DETAIL_INCLUDE,
      });
    });

    if (updated.customerId) {
      const local = getLocalPartsInTimezone(updated.startsAt, updated.branch.timezone);
      const salonName = formatBranchDisplayName(
        updated.branch.brand.name,
        updated.branch.name,
      );
      const reasonSuffix = dto.reason ? ` Note: ${dto.reason}` : '';
      await this.notifications.notify({
        userId: updated.customerId,
        type: NotificationType.BOOKING_RESCHEDULED,
        title: 'Stylist Updated for Your Appointment',
        body: `Your appointment at ${salonName} on ${local.dateStr} at ${local.timeHHmm} has been assigned to ${updated.staff.fullName}.${reasonSuffix}`,
        data: {
          bookingId: updated.id,
          bookingCode: updated.bookingCode,
          branchId: updated.branchId,
          staffId: updated.staffId,
          reason: dto.reason ?? null,
        },
      });
    }

    return mapBooking(updated, true);
  }

  async markBookingNoShow(ownerId: string, bookingId: string, dto: NoShowBookingDto) {
    const updated = await this.prisma.$transaction(async (tx) => {
      const brand = await tx.brand.findUnique({
        where: { ownerId },
        select: { id: true },
      });

      if (brand) {
        const now = new Date();
        const result = await tx.booking.updateMany({
          where: {
            id: bookingId,
            brandId: brand.id,
            status: BookingStatus.CONFIRMED,
          },
          data: {
            status: BookingStatus.NO_SHOW,
            noShowAt: now,
            cancellationReason: dto.reason?.trim() || null,
          },
        });

        if (result.count === 1) {
          const booking = await tx.booking.findUniqueOrThrow({
            where: { id: bookingId },
            include: BOOKING_DETAIL_INCLUDE,
          });

          if (booking.clientId) {
            await tx.salonClient.update({
              where: { id: booking.clientId },
              data: { noShowCount: { increment: 1 } },
            });
          }

          return booking;
        }
      }

      const existing = await tx.booking.findFirst({
        where: { id: bookingId },
        select: { id: true, brandId: true, status: true },
      });

      if (!existing) {
        throw new NotFoundException({
          code: 'BOOKING_NOT_FOUND',
          message: 'Booking not found',
        });
      }
      if (!brand || existing.brandId !== brand.id) {
        throw new ForbiddenException({
          code: 'FORBIDDEN',
          message: 'You do not own this booking',
        });
      }

      throw new ConflictException({
        code: 'INVALID_BOOKING_TRANSITION',
        message: `Cannot mark a booking as no-show with status ${existing.status}`,
      });
    });

    if (updated.customerId) {
      const local = getLocalPartsInTimezone(updated.startsAt, updated.branch.timezone);
      const salonName = formatBranchDisplayName(
        updated.branch.brand.name,
        updated.branch.name,
      );
      await this.notifications.notify({
        userId: updated.customerId,
        type: NotificationType.BOOKING_NO_SHOW,
        title: 'Appointment Marked as No-Show',
        body: `Your appointment at ${salonName} on ${local.dateStr} at ${local.timeHHmm} was marked as a no-show.`,
        data: {
          bookingId: updated.id,
          bookingCode: updated.bookingCode,
          branchId: updated.branchId,
          reason: dto.reason ?? null,
        },
      });
    }

    return mapBooking(updated, true);
  }

  async updateBookingPayment(ownerId: string, bookingId: string, dto: UpdateBookingPaymentDto) {
    const updated = await this.prisma.$transaction(async (tx) => {
      const brand = await tx.brand.findUnique({
        where: { ownerId },
        select: { id: true },
      });

      const existing = await tx.booking.findUnique({
        where: { id: bookingId },
        select: {
          id: true,
          brandId: true,
          status: true,
          paymentStatus: true,
          totalPrice: true,
          clientId: true,
        },
      });

      if (!existing) {
        throw new NotFoundException({
          code: 'BOOKING_NOT_FOUND',
          message: 'Booking not found',
        });
      }
      if (!brand || existing.brandId !== brand.id) {
        throw new ForbiddenException({
          code: 'FORBIDDEN',
          message: 'You do not own this booking',
        });
      }
      if (existing.status !== BookingStatus.COMPLETED) {
        throw new ConflictException({
          code: 'INVALID_BOOKING_TRANSITION',
          message: `Cannot update payment for a booking with status ${existing.status}. Only COMPLETED bookings can have payment updated.`,
        });
      }
      if (existing.paymentStatus === dto.paymentStatus) {
        throw new ConflictException({
          code: 'INVALID_BOOKING_TRANSITION',
          message: `Booking payment status is already ${dto.paymentStatus}`,
        });
      }

      const now = new Date();
      const targetStatus =
        dto.paymentStatus === 'PAID' ? PaymentStatus.PAID : PaymentStatus.REFUNDED;

      const result = await tx.booking.updateMany({
        where: {
          id: bookingId,
          brandId: brand.id,
          status: BookingStatus.COMPLETED,
          paymentStatus: existing.paymentStatus,
        },
        data: {
          paymentStatus: targetStatus,
          ...(dto.paymentMethod !== undefined ? { paymentMethod: dto.paymentMethod } : {}),
          paidAt: targetStatus === PaymentStatus.PAID ? now : null,
        },
      });

      if (result.count === 0) {
        throw new ConflictException({
          code: 'INVALID_BOOKING_TRANSITION',
          message: 'Booking payment status could not be updated because its state changed',
        });
      }

      if (existing.clientId) {
        if (targetStatus === PaymentStatus.PAID && existing.paymentStatus !== PaymentStatus.PAID) {
          await tx.salonClient.update({
            where: { id: existing.clientId },
            data: { totalSpent: { increment: existing.totalPrice } },
          });
        } else if (
          targetStatus === PaymentStatus.REFUNDED &&
          existing.paymentStatus === PaymentStatus.PAID
        ) {
          const client = await tx.salonClient.findUnique({
            where: { id: existing.clientId },
            select: { totalSpent: true },
          });
          if (client) {
            const nextSpent = Math.max(0, Number(client.totalSpent) - existing.totalPrice);
            await tx.salonClient.update({
              where: { id: existing.clientId },
              data: { totalSpent: nextSpent },
            });
          }
        }
      }

      return tx.booking.findUniqueOrThrow({
        where: { id: bookingId },
        include: BOOKING_DETAIL_INCLUDE,
      });
    });

    if (dto.paymentStatus === PaymentStatus.PAID && updated.customerId) {
      const salonName = formatBranchDisplayName(
        updated.branch.brand.name,
        updated.branch.name,
      );
      await this.notifications.notify({
        userId: updated.customerId,
        type: NotificationType.PAYMENT_RECEIVED,
        title: 'Payment Received',
        body: `Payment of ${updated.currency} ${updated.totalPrice} for booking ${updated.bookingCode} at ${salonName} has been received.`,
        data: {
          bookingId: updated.id,
          bookingCode: updated.bookingCode,
          branchId: updated.branchId,
          amount: updated.totalPrice,
          currency: updated.currency,
          paymentMethod: updated.paymentMethod,
        },
      });
    }

    return mapBooking(updated, true);
  }

  // ---------------------------------------------------------------------------
  // 5. Booking Queries (Owner & Customer)
  // ---------------------------------------------------------------------------

  async listOwnerBookings(ownerId: string, query: ListBookingsQueryDto) {
    const brand = await this.prisma.brand.findUnique({
      where: { ownerId },
      select: {
        id: true,
        branches: {
          orderBy: [{ approvedAt: 'desc' }, { createdAt: 'asc' }],
          select: { id: true, timezone: true },
        },
      },
    });

    if (!brand) {
      return {
        statusCounts: { all: 0, pending: 0, confirmed: 0, completed: 0, cancelled: 0, noShow: 0 },
        total: 0,
        page: query.page,
        limit: query.limit,
        totalPages: 0,
        data: [],
      };
    }

    let timezone = brand.branches[0]?.timezone ?? 'Asia/Karachi';
    if (query.branchId) {
      const branch = await this.prisma.branch.findUnique({
        where: { id: query.branchId },
        select: { id: true, brandId: true, timezone: true },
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
      timezone = branch.timezone;
    }

    const baseWhere: Prisma.BookingWhereInput = {
      brandId: brand.id,
      ...(query.branchId ? { branchId: query.branchId } : {}),
      ...(query.staffId ? { staffId: query.staffId } : {}),
      ...(query.source ? { source: query.source } : {}),
      ...(query.search ? this.buildBookingSearchWhere(query.search) : {}),
    };

    const hasDateFilter = Boolean(query.date || query.from || query.to);
    const distinctTimezones = new Set(brand.branches.map((b) => b.timezone));

    let scopeWhere: Prisma.BookingWhereInput;
    if (!query.branchId && hasDateFilter && distinctTimezones.size > 1) {
      if (!query.date && query.from && query.to) {
        this.assertMaxDateRange(query.from, query.to);
      }

      const byTimezone = new Map<string, string[]>();
      for (const b of brand.branches) {
        const list = byTimezone.get(b.timezone) ?? [];
        list.push(b.id);
        byTimezone.set(b.timezone, list);
      }

      const tzClauses: Prisma.BookingWhereInput[] = [];
      for (const [tz, branchIds] of byTimezone.entries()) {
        const filter = this.buildDateRangeFilter(query.date, query.from, query.to, tz);
        tzClauses.push({
          branchId: { in: branchIds },
          ...(filter ? { startsAt: filter } : {}),
        });
      }

      scopeWhere = {
        AND: [baseWhere, { OR: tzClauses }],
      };
    } else {
      const startsAtFilter = this.buildDateRangeFilter(query.date, query.from, query.to, timezone);
      scopeWhere = {
        ...baseWhere,
        ...(startsAtFilter ? { startsAt: startsAtFilter } : {}),
      };
    }

    const where: Prisma.BookingWhereInput =
      query.status !== 'all'
        ? { AND: [scopeWhere, { status: STATUS_FILTER_MAP[query.status] }] }
        : scopeWhere;

    const [grouped, total, rows] = await Promise.all([
      this.prisma.booking.groupBy({
        by: ['status'],
        where: scopeWhere,
        _count: { _all: true },
      }),
      this.prisma.booking.count({ where }),
      this.prisma.booking.findMany({
        where,
        orderBy: [{ startsAt: 'desc' }, { createdAt: 'desc' }],
        skip: query.skip,
        take: query.limit,
        include: BOOKING_DETAIL_INCLUDE,
      }),
    ]);

    return {
      statusCounts: this.formatStatusCounts(grouped),
      total,
      page: query.page,
      limit: query.limit,
      totalPages: Math.ceil(total / query.limit),
      data: rows.map((row) => mapBooking(row, true)),
    };
  }

  async getOwnerBooking(ownerId: string, bookingId: string) {
    const booking = await this.findBookingForOwner(ownerId, bookingId);
    return mapBooking(booking, true);
  }

  async listCustomerBookings(customerId: string, query: ListBookingsQueryDto) {
    const baseWhere: Prisma.BookingWhereInput = {
      customerId,
      ...(query.branchId ? { branchId: query.branchId } : {}),
      ...(query.staffId ? { staffId: query.staffId } : {}),
      ...(query.source ? { source: query.source } : {}),
      ...(query.search ? this.buildBookingSearchWhere(query.search) : {}),
    };

    const hasDateFilter = Boolean(query.date || query.from || query.to);
    if (!query.branchId && hasDateFilter) {
      return this.listBookingsWithPerBranchDateFilter({
        baseWhere,
        query,
        includeOwnerFields: false,
      });
    }

    let timezone = 'UTC';
    if (query.branchId) {
      const branch = await this.prisma.branch.findUnique({
        where: { id: query.branchId },
        select: { timezone: true },
      });
      if (branch) timezone = branch.timezone;
    }

    const startsAtFilter = this.buildDateRangeFilter(query.date, query.from, query.to, timezone);

    const scopeWhere: Prisma.BookingWhereInput = {
      ...baseWhere,
      ...(startsAtFilter ? { startsAt: startsAtFilter } : {}),
    };

    const where: Prisma.BookingWhereInput = {
      ...scopeWhere,
      ...(query.status !== 'all' ? { status: STATUS_FILTER_MAP[query.status] } : {}),
    };

    const [grouped, total, rows] = await Promise.all([
      this.prisma.booking.groupBy({
        by: ['status'],
        where: scopeWhere,
        _count: { _all: true },
      }),
      this.prisma.booking.count({ where }),
      this.prisma.booking.findMany({
        where,
        orderBy: [{ startsAt: 'desc' }, { createdAt: 'desc' }],
        skip: query.skip,
        take: query.limit,
        include: BOOKING_DETAIL_INCLUDE,
      }),
    ]);

    return {
      statusCounts: this.formatStatusCounts(grouped),
      total,
      page: query.page,
      limit: query.limit,
      totalPages: Math.ceil(total / query.limit),
      data: rows.map((row) => mapBooking(row, false)),
    };
  }

  async getCustomerBooking(customerId: string, bookingId: string) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: BOOKING_DETAIL_INCLUDE,
    });

    if (!booking) {
      throw new NotFoundException({
        code: 'BOOKING_NOT_FOUND',
        message: 'Booking not found',
      });
    }
    if (booking.customerId !== customerId) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'You do not own this booking',
      });
    }

    return mapBooking(booking, false);
  }

  // ---------------------------------------------------------------------------
  // 6. Owner Daily Schedule (Any Date + Time-of-Day Filter)
  // ---------------------------------------------------------------------------

  async getOwnerSchedule(ownerId: string, query: ScheduleQueryDto) {
    const scope = await this.resolveOwnerBranchScope(ownerId, query.branchId);
    const now = new Date();
    const todayStr = getLocalDateString(now, scope.primaryTimezone);
    const dateStr = query.date ?? todayStr;

    if (!isValidDateString(dateStr)) {
      throw new BadRequestException({
        code: 'INVALID_DATE',
        message: 'date must be a valid calendar date in YYYY-MM-DD format',
      });
    }

    const yesterdayDate = addDaysToDateString(dateStr, -1);
    const tomorrowDate = addDaysToDateString(dateStr, 1);

    const dayWhere = this.buildScopedDateCondition(
      scope.brandId,
      scope.branches,
      (tz) => getDayRangeUtc(dateStr, tz),
      'startsAt',
    );

    const allDayBookings = await this.prisma.booking.findMany({
      where: {
        ...dayWhere,
        ...(query.staffId ? { staffId: query.staffId } : {}),
        ...(query.search ? this.buildBookingSearchWhere(query.search) : {}),
      },
      orderBy: [{ startsAt: 'asc' }, { createdAt: 'asc' }],
      include: BOOKING_DETAIL_INCLUDE,
    });

    let completed = 0;
    let upcoming = 0;
    let cancelled = 0;
    let noShow = 0;
    for (const b of allDayBookings) {
      if (b.status === BookingStatus.COMPLETED) completed += 1;
      else if (b.status === BookingStatus.CANCELLED) cancelled += 1;
      else if (b.status === BookingStatus.NO_SHOW) noShow += 1;
      else upcoming += 1;
    }

    const filteredBookings =
      query.timeOfDay === 'all'
        ? allDayBookings
        : allDayBookings.filter((b) => {
            const minutes = getLocalPartsInTimezone(
              b.startsAt,
              b.branch.timezone,
            ).minutesFromMidnight;
            if (query.timeOfDay === 'morning') return minutes < 720;
            if (query.timeOfDay === 'afternoon') return minutes >= 720 && minutes < 1020;
            return minutes >= 1020;
          });

    return {
      scope: {
        branchId: query.branchId ?? null,
        branchCount: scope.branches.length,
        allBranches: !query.branchId,
      },
      branch: scope.singleBranchPayload,
      date: dateStr,
      timezone: scope.primaryTimezone,
      isToday: dateStr === todayStr,
      yesterdayDate,
      tomorrowDate,
      summary: {
        totalAppointments: allDayBookings.length,
        completed,
        upcoming,
        cancelled,
        noShow,
      },
      timeOfDay: query.timeOfDay,
      bookings: filteredBookings.map((row) => mapBooking(row, true)),
    };
  }

  // ---------------------------------------------------------------------------
  // 7. Owner Home Dashboard & Unified Revenue
  // ---------------------------------------------------------------------------

  async getOwnerDashboard(ownerId: string, query: DashboardQueryDto) {
    const scope = await this.resolveOwnerBranchScope(ownerId, query.branchId);
    const now = new Date();
    const todayStr = getLocalDateString(now, scope.primaryTimezone);

    const bookingCompletedTodayWhere = this.buildScopedDateCondition(
      scope.brandId,
      scope.branches,
      (tz) => getDayRangeUtc(getLocalDateString(now, tz), tz),
      'completedAt',
    );
    const workLogTodayWhere = this.buildScopedDateCondition(
      scope.brandId,
      scope.branches,
      (tz) => getDayRangeUtc(getLocalDateString(now, tz), tz),
      'performedAt',
    );
    const bookingStartsTodayWhere = this.buildScopedDateCondition(
      scope.brandId,
      scope.branches,
      (tz) => getDayRangeUtc(getLocalDateString(now, tz), tz),
      'startsAt',
    );
    const pendingScopeWhere = query.branchId
      ? { branchId: query.branchId }
      : { brandId: scope.brandId };

    const todayActiveWhere: Prisma.BookingWhereInput = {
      ...bookingStartsTodayWhere,
      status: {
        in: [BookingStatus.PENDING, BookingStatus.CONFIRMED, BookingStatus.COMPLETED],
      },
    };

    const [
      completedBookingsAgg,
      completedLogsAgg,
      todayActiveSummary,
      todaySchedulePreviewRows,
      cancelledTodayCount,
      noShowTodayCount,
      pendingRequestsCount,
      unreadNotificationsCount,
      unreadChatAgg,
    ] = await Promise.all([
      this.prisma.booking.aggregate({
        where: {
          ...bookingCompletedTodayWhere,
          status: BookingStatus.COMPLETED,
          paymentStatus: PaymentStatus.PAID,
        },
        _sum: { totalPrice: true },
      }),
      this.prisma.staffWorkLog.aggregate({
        where: {
          ...workLogTodayWhere,
          status: WorkLogStatus.COMPLETED,
        },
        _sum: { amount: true },
      }),
      this.prisma.booking.findMany({
        where: todayActiveWhere,
        select: { status: true, endsAt: true },
      }),
      this.prisma.booking.findMany({
        where: todayActiveWhere,
        orderBy: [{ startsAt: 'asc' }, { createdAt: 'asc' }],
        take: 5,
        include: BOOKING_DETAIL_INCLUDE,
      }),
      this.prisma.booking.count({
        where: {
          ...bookingStartsTodayWhere,
          status: BookingStatus.CANCELLED,
        },
      }),
      this.prisma.booking.count({
        where: {
          ...bookingStartsTodayWhere,
          status: BookingStatus.NO_SHOW,
        },
      }),
      this.prisma.booking.count({
        where: {
          ...pendingScopeWhere,
          status: BookingStatus.PENDING,
        },
      }),
      this.prisma.notification.count({
        where: {
          userId: ownerId,
          readAt: null,
        },
      }),
      this.prisma.conversation.aggregate({
        where: pendingScopeWhere,
        _sum: { ownerUnreadCount: true },
      }),
    ]);

    const fromBookings = completedBookingsAgg._sum.totalPrice ?? 0;
    const fromWalkInLogs = completedLogsAgg._sum.amount ?? 0;

    let remainingToday = 0;
    let overdueToday = 0;
    let completedToday = 0;
    for (const b of todayActiveSummary) {
      if (b.status === BookingStatus.COMPLETED) {
        completedToday += 1;
      } else {
        remainingToday += 1;
        if (b.endsAt <= now) {
          overdueToday += 1;
        }
      }
    }

    return {
      scope: {
        branchId: query.branchId ?? null,
        branchCount: scope.branches.length,
        allBranches: !query.branchId,
      },
      branch: scope.singleBranchPayload,
      date: todayStr,
      timezone: scope.primaryTimezone,
      currency: scope.primaryCurrency,
      revenue: {
        todayTotal: fromBookings + fromWalkInLogs,
        fromBookings,
        fromWalkInLogs,
      },
      bookings: {
        todayTotal: todayActiveSummary.length + cancelledTodayCount + noShowTodayCount,
        remainingToday,
        overdueToday,
        completedToday,
        cancelledToday: cancelledTodayCount,
        noShowToday: noShowTodayCount,
        pendingRequestsCount,
      },
      unreadNotificationsCount,
      unreadChatCount: unreadChatAgg._sum.ownerUnreadCount ?? 0,
      todaySchedulePreview: todaySchedulePreviewRows.map((row) => mapBooking(row, true)),
    };
  }

  async getOwnerRevenue(ownerId: string, query: RevenueQueryDto) {
    const brand = await this.prisma.brand.findUnique({
      where: { ownerId },
      select: {
        id: true,
        currency: true,
        branches: {
          orderBy: [{ approvedAt: 'desc' }, { createdAt: 'asc' }],
          select: { id: true, timezone: true, currency: true },
        },
      },
    });

    if (!brand) {
      throw new NotFoundException({
        code: 'BRAND_NOT_FOUND',
        message: 'Salon brand not found',
      });
    }

    let timezone = brand.branches[0]?.timezone ?? 'Asia/Karachi';
    let currency = brand.branches[0]?.currency ?? brand.currency;

    if (query.branchId) {
      const branch = await this.prisma.branch.findUnique({
        where: { id: query.branchId },
        select: { id: true, brandId: true, timezone: true, currency: true },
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
      timezone = branch.timezone;
      currency = branch.currency;
    }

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

    const timeFilter: Prisma.DateTimeFilter | undefined =
      startUtc || endUtc
        ? {
            ...(startUtc ? { gte: startUtc } : {}),
            ...(endUtc ? { lt: endUtc } : {}),
          }
        : undefined;

    const [bookingGroups, workLogGroups] = await Promise.all([
      this.prisma.booking.groupBy({
        by: ['paymentMethod', 'currency'],
        where: {
          brandId: brand.id,
          ...(query.branchId ? { branchId: query.branchId } : {}),
          status: BookingStatus.COMPLETED,
          paymentStatus: PaymentStatus.PAID,
          ...(timeFilter ? { completedAt: timeFilter } : {}),
        },
        _sum: { totalPrice: true, commissionTotal: true },
        _count: { _all: true },
      }),
      this.prisma.staffWorkLog.groupBy({
        by: ['paymentMethod', 'branchId'],
        where: {
          brandId: brand.id,
          ...(query.branchId ? { branchId: query.branchId } : {}),
          status: WorkLogStatus.COMPLETED,
          ...(timeFilter ? { performedAt: timeFilter } : {}),
        },
        _sum: { amount: true, commissionAmount: true },
        _count: { _all: true },
      }),
    ]);

    const branchCurrencyById = new Map(brand.branches.map((b) => [b.id, b.currency]));

    let fromBookings = 0;
    let fromWalkInLogs = 0;
    let totalCommissionPayable = 0;
    let totalCompletedJobs = 0;
    const byPaymentMethod: Record<PaymentMethod, number> = {
      [PaymentMethod.CASH]: 0,
      [PaymentMethod.CARD]: 0,
      [PaymentMethod.ONLINE]: 0,
      [PaymentMethod.BANK_TRANSFER]: 0,
    };

    const currencyBuckets = new Map<
      string,
      {
        currency: string;
        totalRevenue: number;
        fromBookings: number;
        fromWalkInLogs: number;
        commissionPayable: number;
        netOwnerRevenue: number;
      }
    >();

    const getCurrencyBucket = (rawCode: string) => {
      const code = rawCode.trim().toUpperCase();
      let bucket = currencyBuckets.get(code);
      if (!bucket) {
        bucket = {
          currency: code,
          totalRevenue: 0,
          fromBookings: 0,
          fromWalkInLogs: 0,
          commissionPayable: 0,
          netOwnerRevenue: 0,
        };
        currencyBuckets.set(code, bucket);
      }
      return bucket;
    };

    for (const grp of bookingGroups) {
      const revenue = grp._sum.totalPrice ?? 0;
      const commission = grp._sum.commissionTotal ?? 0;
      totalCompletedJobs += grp._count._all;
      fromBookings += revenue;
      totalCommissionPayable += commission;
      byPaymentMethod[grp.paymentMethod] += revenue;

      const bucket = getCurrencyBucket(grp.currency);
      bucket.fromBookings += revenue;
      bucket.totalRevenue += revenue;
      bucket.commissionPayable += commission;
    }

    for (const grp of workLogGroups) {
      const revenue = grp._sum.amount ?? 0;
      const commission = grp._sum.commissionAmount ?? 0;
      const branchCurrency = branchCurrencyById.get(grp.branchId) ?? brand.currency;
      totalCompletedJobs += grp._count._all;
      fromWalkInLogs += revenue;
      totalCommissionPayable += commission;
      byPaymentMethod[grp.paymentMethod] += revenue;

      const bucket = getCurrencyBucket(branchCurrency);
      bucket.fromWalkInLogs += revenue;
      bucket.totalRevenue += revenue;
      bucket.commissionPayable += commission;
    }

    const byCurrency = [...currencyBuckets.values()]
      .map((bucket) => ({
        ...bucket,
        netOwnerRevenue: bucket.totalRevenue - bucket.commissionPayable,
      }))
      .sort((a, b) => b.totalRevenue - a.totalRevenue || a.currency.localeCompare(b.currency));

    const isMultiCurrency = byCurrency.length > 1;
    const totalRevenue = fromBookings + fromWalkInLogs;

    return {
      period: effectivePeriod,
      range: {
        startUtc: startUtc ? startUtc.toISOString() : null,
        endUtc: endUtc ? endUtc.toISOString() : null,
        timezone,
      },
      currency: currency.trim(),
      isMultiCurrency,
      byCurrency,
      totalRevenue,
      fromBookings,
      fromWalkInLogs,
      totalCompletedJobs,
      totalCommissionPayable,
      netOwnerRevenue: totalRevenue - totalCommissionPayable,
      byPaymentMethod,
    };
  }

  // ---------------------------------------------------------------------------
  // Private Helpers
  // ---------------------------------------------------------------------------

  private async createBookingWithRowLock(input: {
    brandId: string;
    branchId: string;
    timezone: string;
    currency: string;
    bookingBufferMin?: number;
    requestedStaffId?: string;
    requireOnlineForSpecificStaff: boolean;
    customerId: string | null;
    customerName: string;
    customerPhone: string | null;
    customerEmail: string | null;
    source: BookingSource;
    status: BookingStatus;
    startsAt: Date;
    endsAt: Date;
    totalDurationMin: number;
    totalPrice: number;
    paymentMethod: PaymentMethod;
    paymentStatus: PaymentStatus;
    paidAt: Date | null;
    notes: string | null;
    acceptedAt: Date | null;
    completedAt: Date | null;
    promoCode?: string;
    items: ResolvedBookingItem[];
  }) {
    const serviceIds = [
      ...new Set(
        input.items
          .map((item) => item.serviceId)
          .filter((id): id is string => id !== null),
      ),
    ];

    const startLocal = getLocalPartsInTimezone(input.startsAt, input.timezone);
    const endLocal = getLocalPartsInTimezone(input.endsAt, input.timezone);
    const bookingStartMin = startLocal.minutesFromMidnight;
    const bookingEndMin =
      endLocal.dateStr !== startLocal.dateStr ? 1440 : endLocal.minutesFromMidnight;

    return this.prisma.$transaction(async (tx) => {
      if (input.source === BookingSource.APP) {
        const isBlocked = await this.clientsService.isCustomerBlockedAtBrand(tx, {
          brandId: input.brandId,
          customerId: input.customerId,
          phone: input.customerPhone,
        });
        if (isBlocked) {
          throw new ForbiddenException({
            code: 'CLIENT_BLOCKED_BY_SALON',
            message: 'You are unable to book appointments at this salon',
          });
        }
      }

      const holidays = await tx.branchHoliday.findMany({
        where: { branchId: input.branchId, date: startLocal.dateStr },
        select: {
          isFullDay: true,
          closedFromMinute: true,
          closedToMinute: true,
          reason: true,
        },
      });

      const blockingHoliday = holidays.find((h) => {
        if (h.isFullDay) return true;
        if (h.closedFromMinute === null || h.closedToMinute === null) return false;
        return h.closedFromMinute < bookingEndMin && h.closedToMinute > bookingStartMin;
      });
      if (blockingHoliday) {
        throw new ConflictException({
          code: 'BRANCH_HOLIDAY',
          message: blockingHoliday.reason || 'Branch is closed for a holiday during this time',
        });
      }

      let candidateStaffIds: string[];

      if (input.requestedStaffId) {
        const locked = await tx.$queryRaw<
          Array<{ id: string; branchId: string; isOnline: boolean; deletedAt: Date | null }>
        >`
          SELECT "id", "branchId", "isOnline", "deletedAt"
          FROM "staff_members"
          WHERE "id" = ${input.requestedStaffId}
          FOR UPDATE
        `;

        const staffRow = locked[0];
        if (
          !staffRow ||
          staffRow.branchId !== input.branchId ||
          staffRow.deletedAt !== null ||
          (input.requireOnlineForSpecificStaff && !staffRow.isOnline)
        ) {
          throw new NotFoundException({
            code: 'STAFF_NOT_FOUND',
            message: 'Selected staff member is not available at this branch',
          });
        }

        if (input.source === BookingSource.APP && serviceIds.length > 0) {
          const assignedCount = await tx.staffService.count({
            where: {
              staffId: staffRow.id,
              serviceId: { in: serviceIds },
            },
          });

          if (assignedCount < serviceIds.length) {
            throw new BadRequestException({
              code: 'STAFF_NOT_ASSIGNED_TO_SERVICE',
              message:
                'Selected staff member does not provide one or more requested services',
            });
          }
        }

        candidateStaffIds = [staffRow.id];
      } else if (serviceIds.length > 0) {
        const qualified = await tx.$queryRaw<Array<{ id: string }>>(
          Prisma.sql`
            SELECT sm."id"
            FROM "staff_members" sm
            WHERE sm."branchId" = ${input.branchId}
              AND sm."deletedAt" IS NULL
              AND sm."isOnline" = true
              AND (
                SELECT COUNT(*)
                FROM "staff_services" ss
                WHERE ss."staffId" = sm."id"
                  AND ss."serviceId" IN (${Prisma.join(serviceIds)})
              ) = ${serviceIds.length}
            ORDER BY sm."id" ASC
            FOR UPDATE
          `,
        );

        if (qualified.length > 0) {
          candidateStaffIds = qualified.map((row) => row.id);
        } else if (input.source === BookingSource.WALK_IN) {
          const fallback = await tx.$queryRaw<Array<{ id: string }>>`
            SELECT "id"
            FROM "staff_members"
            WHERE "branchId" = ${input.branchId}
              AND "deletedAt" IS NULL
            ORDER BY "isOnline" DESC, "id" ASC
            FOR UPDATE
          `;
          candidateStaffIds = fallback.map((row) => row.id);
          if (candidateStaffIds.length === 0) {
            throw new ConflictException({
              code: 'NO_STAFF_AVAILABLE',
              message: 'No active staff member is available at this branch',
            });
          }
        } else {
          throw new ConflictException({
            code: 'NO_STAFF_AVAILABLE',
            message:
              'No staff member at this branch is currently available to provide all requested services',
          });
        }
      } else {
        const locked = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT "id"
          FROM "staff_members"
          WHERE "branchId" = ${input.branchId}
            AND "deletedAt" IS NULL
            AND "isOnline" = true
          ORDER BY "id" ASC
          FOR UPDATE
        `;
        candidateStaffIds = locked.map((row) => row.id);

        if (candidateStaffIds.length === 0 && input.source === BookingSource.WALK_IN) {
          const fallback = await tx.$queryRaw<Array<{ id: string }>>`
            SELECT "id"
            FROM "staff_members"
            WHERE "branchId" = ${input.branchId}
              AND "deletedAt" IS NULL
            ORDER BY "id" ASC
            FOR UPDATE
          `;
          candidateStaffIds = fallback.map((row) => row.id);
        }
      }

      if (candidateStaffIds.length === 0) {
        throw new ConflictException({
          code: 'NO_STAFF_AVAILABLE',
          message: 'No staff member is currently available at this branch',
        });
      }

      const bufferMs = (input.bookingBufferMin ?? 0) * 60_000;
      const [overlapping, overlappingTimeOffs] = await Promise.all([
        tx.booking.findMany({
          where: {
            staffId: { in: candidateStaffIds },
            status: { in: [BookingStatus.PENDING, BookingStatus.CONFIRMED] },
            startsAt: { lt: new Date(input.endsAt.getTime() + bufferMs) },
            endsAt: { gt: new Date(input.startsAt.getTime() - bufferMs) },
          },
          select: { staffId: true },
        }),
        tx.staffTimeOff.findMany({
          where: {
            staffId: { in: candidateStaffIds },
            startsAt: { lt: input.endsAt },
            endsAt: { gt: input.startsAt },
          },
          select: { staffId: true },
        }),
      ]);

      const busyStaffIds = new Set(overlapping.map((b) => b.staffId));
      const timeOffStaffIds = new Set(overlappingTimeOffs.map((t) => t.staffId));

      if (input.requestedStaffId) {
        if (timeOffStaffIds.has(input.requestedStaffId)) {
          throw new ConflictException({
            code: 'STAFF_ON_TIME_OFF',
            message: 'Selected staff member is on leave or break during this time',
          });
        }
        if (busyStaffIds.has(input.requestedStaffId)) {
          throw new ConflictException({
            code: 'SLOT_ALREADY_BOOKED',
            message: 'Selected time slot is no longer available',
          });
        }
      }

      const freeCandidateStaffIds = candidateStaffIds.filter(
        (sid) => !busyStaffIds.has(sid) && !timeOffStaffIds.has(sid),
      );

      if (freeCandidateStaffIds.length === 0) {
        if (candidateStaffIds.every((sid) => timeOffStaffIds.has(sid))) {
          throw new ConflictException({
            code: 'STAFF_ON_TIME_OFF',
            message: 'All eligible staff members are on leave or break during this time',
          });
        }
        throw new ConflictException({
          code: 'SLOT_ALREADY_BOOKED',
          message: 'Selected time slot is no longer available',
        });
      }

      let chosenStaffId = freeCandidateStaffIds[0];

      if (!input.requestedStaffId && freeCandidateStaffIds.length > 1) {
        const localDateStr = getLocalDateString(input.startsAt, input.timezone);
        const { startUtc: dayStartUtc, endUtc: dayEndUtc } = getDayRangeUtc(
          localDateStr,
          input.timezone,
        );
        const dailyLoadRows = await tx.booking.groupBy({
          by: ['staffId'],
          where: {
            staffId: { in: freeCandidateStaffIds },
            status: {
              in: [BookingStatus.PENDING, BookingStatus.CONFIRMED, BookingStatus.COMPLETED],
            },
            startsAt: { gte: dayStartUtc, lt: dayEndUtc },
          },
          _count: { _all: true },
        });

        const loadByStaff = new Map<string, number>();
        for (const row of dailyLoadRows) {
          loadByStaff.set(row.staffId, row._count._all);
        }

        const sortedFree = [...freeCandidateStaffIds].sort((a, b) => {
          const loadDiff = (loadByStaff.get(a) ?? 0) - (loadByStaff.get(b) ?? 0);
          if (loadDiff !== 0) return loadDiff;
          return a.localeCompare(b);
        });
        chosenStaffId = sortedFree[0];
      }

      const chosenStaff = await tx.staff.findUniqueOrThrow({
        where: { id: chosenStaffId },
        select: {
          id: true,
          earningType: true,
          defaultCommissionPercent: true,
          services: {
            where: serviceIds.length ? { serviceId: { in: serviceIds } } : undefined,
            select: { serviceId: true, commissionPercent: true },
          },
        },
      });

      const subtotal = input.totalPrice;
      let promoCodeId: string | null = null;
      let discountAmount = 0;
      let finalTotalPrice = subtotal;

      if (input.promoCode) {
        const redeemed = await this.promosService.redeemPromoInTx(tx, {
          brandId: input.brandId,
          branchId: input.branchId,
          code: input.promoCode,
          orderAmount: subtotal,
          customerId: input.source === BookingSource.APP ? input.customerId : null,
        });
        promoCodeId = redeemed.promoId;
        discountAmount = redeemed.discountAmount;
        finalTotalPrice = Math.max(0, Math.round(redeemed.finalAmount));
      }

      const client = await this.clientsService.upsertClientInTx(tx, {
        brandId: input.brandId,
        customerId: input.customerId,
        fullName: input.customerName,
        phone: input.customerPhone,
        email: input.customerEmail,
      });

      if (input.source === BookingSource.APP && client?.isBlocked) {
        throw new ForbiddenException({
          code: 'CLIENT_BLOCKED_BY_SALON',
          message: 'You are unable to book appointments at this salon',
        });
      }

      const serviceCommissionMap = new Map<string, number>();
      for (const assignment of chosenStaff.services) {
        serviceCommissionMap.set(assignment.serviceId, assignment.commissionPercent);
      }

      const discountScale =
        discountAmount > 0 && subtotal > 0 ? Math.max(0, finalTotalPrice / subtotal) : 1;

      let commissionTotal = 0;
      const itemsWithCommission = input.items.map((item) => {
        let commissionPercent = 0;
        let commissionAmount = 0;

        if (chosenStaff.earningType !== EarningType.SALARY) {
          commissionPercent = item.serviceId
            ? (serviceCommissionMap.get(item.serviceId) ?? chosenStaff.defaultCommissionPercent)
            : chosenStaff.defaultCommissionPercent;
          commissionAmount = Math.round(
            ((item.unitPrice * commissionPercent) / 100) * discountScale,
          );
        }

        commissionTotal += commissionAmount;
        return {
          ...item,
          commissionPercent,
          commissionAmount,
        };
      });

      if (commissionTotal > finalTotalPrice) {
        commissionTotal = finalTotalPrice;
      }

      let bookingCode = this.generateBookingCode();
      for (let attempt = 0; attempt < 5; attempt++) {
        const exists = await tx.booking.findUnique({
          where: { bookingCode },
          select: { id: true },
        });
        if (!exists) break;
        bookingCode = this.generateBookingCode();
      }

      const created = await tx.booking.create({
        data: {
          bookingCode,
          brandId: input.brandId,
          branchId: input.branchId,
          staffId: chosenStaff.id,
          customerId: input.customerId,
          clientId: client?.id ?? null,
          promoCodeId,
          discountAmount,
          customerName: input.customerName,
          customerPhone: input.customerPhone,
          customerEmail: input.customerEmail,
          source: input.source,
          status: input.status,
          startsAt: input.startsAt,
          endsAt: input.endsAt,
          totalDurationMin: input.totalDurationMin,
          totalPrice: finalTotalPrice,
          currency: input.currency,
          earningTypeSnapshot: chosenStaff.earningType,
          commissionTotal,
          paymentMethod: input.paymentMethod,
          paymentStatus: input.paymentStatus,
          paidAt: input.paidAt,
          notes: input.notes,
          acceptedAt: input.acceptedAt,
          completedAt: input.completedAt,
          items: {
            create: itemsWithCommission.map((item) => ({
              serviceId: item.serviceId,
              dealId: item.dealId,
              itemName: item.itemName,
              unitPrice: item.unitPrice,
              durationMin: item.durationMin,
              commissionPercent: item.commissionPercent,
              commissionAmount: item.commissionAmount,
              sortOrder: item.sortOrder,
            })),
          },
        },
        include: BOOKING_DETAIL_INCLUDE,
      });

      if (client && input.status === BookingStatus.COMPLETED) {
        await tx.salonClient.update({
          where: { id: client.id },
          data: {
            totalVisits: { increment: 1 },
            lastVisitAt: input.completedAt ?? new Date(),
            ...(input.paymentStatus === PaymentStatus.PAID
              ? { totalSpent: { increment: finalTotalPrice } }
              : {}),
          },
        });
      }

      return created;
    });
  }

  private async resolveBookingItems(input: {
    brandId: string;
    branchId: string;
    serviceIds: string[];
    dealId?: string;
    referenceTime?: Date;
    dealWindowStart?: Date;
    dealWindowEnd?: Date;
  }): Promise<{
    items: ResolvedBookingItem[];
    totalDurationMin: number;
    totalPrice: number;
  }> {
    const items: ResolvedBookingItem[] = [];
    let sortOrder = 0;

    if (input.serviceIds.length > 0) {
      const services = await this.prisma.service.findMany({
        where: {
          id: { in: input.serviceIds },
          brandId: input.brandId,
        },
        select: {
          id: true,
          name: true,
          price: true,
          discountPercent: true,
          durationMin: true,
          isActive: true,
          branchOverrides: {
            where: { branchId: input.branchId },
            take: 1,
            select: {
              isAvailable: true,
              priceOverride: true,
              discountPercentOverride: true,
              durationMinOverride: true,
            },
          },
        },
      });

      const byId = new Map(services.map((s) => [s.id, s]));
      for (const serviceId of input.serviceIds) {
        const service = byId.get(serviceId);
        const override = service?.branchOverrides[0];
        if (!service || !service.isActive || override?.isAvailable === false) {
          throw new BadRequestException({
            code: 'INVALID_SERVICE',
            message: 'One or more selected services are invalid, inactive, or unavailable at this branch',
          });
        }

        const basePrice = override?.priceOverride ?? service.price;
        const discountPercent = override?.discountPercentOverride ?? service.discountPercent;
        const unitPrice = computeDiscountedPrice(basePrice, discountPercent);
        const durationMin = override?.durationMinOverride ?? service.durationMin;

        items.push({
          serviceId: service.id,
          dealId: null,
          itemName: service.name,
          unitPrice,
          durationMin,
          sortOrder: sortOrder++,
        });
      }
    }

    if (input.dealId) {
      const deal = await this.prisma.deal.findUnique({
        where: { id: input.dealId },
        select: {
          id: true,
          brandId: true,
          name: true,
          discountedPrice: true,
          isActive: true,
          startsAt: true,
          endsAt: true,
          branches: { select: { branchId: true } },
          items: {
            select: {
              service: {
                select: {
                  durationMin: true,
                  branchOverrides: {
                    where: { branchId: input.branchId },
                    take: 1,
                    select: { durationMinOverride: true },
                  },
                },
              },
            },
          },
        },
      });

      if (!deal || deal.brandId !== input.brandId || !deal.isActive) {
        throw new BadRequestException({
          code: 'INVALID_DEAL',
          message: 'Selected deal is invalid or inactive',
        });
      }

      const isBranchAllowed =
        deal.branches.length === 0 || deal.branches.some((b) => b.branchId === input.branchId);
      if (!isBranchAllowed) {
        throw new BadRequestException({
          code: 'INVALID_DEAL',
          message: 'Selected deal is not valid for this branch',
        });
      }

      if (input.referenceTime) {
        const isOutsideWindow =
          (deal.startsAt && deal.startsAt > input.referenceTime) ||
          (deal.endsAt && deal.endsAt < input.referenceTime);
        if (isOutsideWindow) {
          throw new BadRequestException({
            code: 'INVALID_DEAL',
            message: 'Selected deal is expired or not active for the requested date/time',
          });
        }
      } else if (input.dealWindowStart && input.dealWindowEnd) {
        const isOutsideDay =
          (deal.startsAt && deal.startsAt >= input.dealWindowEnd) ||
          (deal.endsAt && deal.endsAt <= input.dealWindowStart);
        if (isOutsideDay) {
          throw new BadRequestException({
            code: 'INVALID_DEAL',
            message: 'Selected deal is expired or not active for the requested date',
          });
        }
      }

      const dealDuration = deal.items.reduce((sum, entry) => {
        const override = entry.service.branchOverrides[0];
        return sum + (override?.durationMinOverride ?? entry.service.durationMin);
      }, 0);

      items.push({
        serviceId: null,
        dealId: deal.id,
        itemName: deal.name,
        unitPrice: deal.discountedPrice,
        durationMin: dealDuration > 0 ? dealDuration : 30,
        sortOrder: sortOrder++,
      });
    }

    const totalDurationMin = items.reduce((sum, item) => sum + item.durationMin, 0);
    const totalPrice = items.reduce((sum, item) => sum + item.unitPrice, 0);

    return { items, totalDurationMin, totalPrice };
  }

  private async findBookingForOwner(ownerId: string, bookingId: string) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: BOOKING_DETAIL_INCLUDE,
    });

    if (!booking) {
      throw new NotFoundException({
        code: 'BOOKING_NOT_FOUND',
        message: 'Booking not found',
      });
    }
    if (booking.branch.brand.ownerId !== ownerId) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'You do not own this booking',
      });
    }

    return booking;
  }

  private async resolveOwnerBranchScope(ownerId: string, branchId?: string) {
    if (branchId) {
      const branch = await this.prisma.branch.findUnique({
        where: { id: branchId },
        select: {
          id: true,
          name: true,
          timezone: true,
          currency: true,
          brand: { select: { id: true, name: true, ownerId: true, currency: true } },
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
      return {
        brandId: branch.brand.id,
        branches: [branch],
        primaryTimezone: branch.timezone,
        primaryCurrency: branch.currency,
        singleBranchPayload: {
          id: branch.id,
          name: branch.name,
          displayName: formatBranchDisplayName(branch.brand.name, branch.name),
          timezone: branch.timezone,
          currency: branch.currency,
        },
      };
    }

    const brand = await this.prisma.brand.findUnique({
      where: { ownerId },
      select: {
        id: true,
        name: true,
        currency: true,
        branches: {
          orderBy: [{ approvedAt: 'desc' }, { createdAt: 'asc' }],
          select: {
            id: true,
            name: true,
            timezone: true,
            currency: true,
          },
        },
      },
    });

    if (!brand || brand.branches.length === 0) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'No salon branch found for this owner',
      });
    }

    const first = brand.branches[0];
    return {
      brandId: brand.id,
      branches: brand.branches,
      primaryTimezone: first.timezone,
      primaryCurrency: first.currency ?? brand.currency,
      singleBranchPayload:
        brand.branches.length === 1
          ? {
              id: first.id,
              name: first.name,
              displayName: formatBranchDisplayName(brand.name, first.name),
              timezone: first.timezone,
              currency: first.currency,
            }
          : null,
    };
  }

  private buildScopedDateCondition<TField extends 'startsAt' | 'completedAt' | 'performedAt'>(
    brandId: string,
    branches: Array<{ id: string; timezone: string }>,
    rangeForTz: (timezone: string) => { startUtc: Date; endUtc: Date },
    field: TField,
  ): Record<string, unknown> {
    if (branches.length === 1) {
      const { startUtc, endUtc } = rangeForTz(branches[0].timezone);
      return {
        branchId: branches[0].id,
        [field]: { gte: startUtc, lt: endUtc },
      };
    }

    const byTimezone = new Map<string, string[]>();
    for (const b of branches) {
      const list = byTimezone.get(b.timezone) ?? [];
      list.push(b.id);
      byTimezone.set(b.timezone, list);
    }

    if (byTimezone.size === 1) {
      const [tz] = byTimezone.keys();
      const { startUtc, endUtc } = rangeForTz(tz);
      return {
        brandId,
        [field]: { gte: startUtc, lt: endUtc },
      };
    }

    return {
      brandId,
      OR: [...byTimezone.entries()].map(([tz, branchIds]) => {
        const { startUtc, endUtc } = rangeForTz(tz);
        return {
          branchId: { in: branchIds },
          [field]: { gte: startUtc, lt: endUtc },
        };
      }),
    };
  }

  private async listBookingsWithPerBranchDateFilter(input: {
    baseWhere: Prisma.BookingWhereInput;
    query: ListBookingsQueryDto;
    includeOwnerFields: boolean;
  }) {
    const { query } = input;
    const WIDEN_MS = 14 * 60 * 60 * 1000;
    let widenedFilter: Prisma.DateTimeFilter;

    if (query.date) {
      if (!isValidDateString(query.date)) {
        throw new BadRequestException({
          code: 'INVALID_DATE',
          message: 'date must be a valid calendar date in YYYY-MM-DD format',
        });
      }
      const { startUtc, endUtc } = getDayRangeUtc(query.date, 'UTC');
      widenedFilter = {
        gte: new Date(startUtc.getTime() - WIDEN_MS),
        lt: new Date(endUtc.getTime() + WIDEN_MS),
      };
    } else {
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
      if (query.from && query.to) {
        if (query.from > query.to) {
          throw new BadRequestException({
            code: 'INVALID_DATE_RANGE',
            message: 'from date must be less than or equal to to date',
          });
        }
        this.assertMaxDateRange(query.from, query.to);
      }
      const startUtc = query.from
        ? new Date(getDayRangeUtc(query.from, 'UTC').startUtc.getTime() - WIDEN_MS)
        : undefined;
      const endUtc = query.to
        ? new Date(getDayRangeUtc(query.to, 'UTC').endUtc.getTime() + WIDEN_MS)
        : undefined;
      widenedFilter = {
        ...(startUtc ? { gte: startUtc } : {}),
        ...(endUtc ? { lt: endUtc } : {}),
      };
    }

    const candidates = await this.prisma.booking.findMany({
      where: {
        ...input.baseWhere,
        startsAt: widenedFilter,
      },
      orderBy: [{ startsAt: 'desc' }, { createdAt: 'desc' }],
      take: 2000,
      select: {
        id: true,
        status: true,
        startsAt: true,
        branch: { select: { timezone: true } },
      },
    });

    const matched = candidates.filter((row) => {
      const localDate = getLocalPartsInTimezone(row.startsAt, row.branch.timezone).dateStr;
      if (query.date) {
        return localDate === query.date;
      }
      if (query.from && localDate < query.from) return false;
      if (query.to && localDate > query.to) return false;
      return true;
    });

    const statusCounts = {
      all: 0,
      pending: 0,
      confirmed: 0,
      completed: 0,
      cancelled: 0,
      noShow: 0,
    };

    for (const row of matched) {
      statusCounts.all += 1;
      switch (row.status) {
        case BookingStatus.PENDING:
          statusCounts.pending += 1;
          break;
        case BookingStatus.CONFIRMED:
          statusCounts.confirmed += 1;
          break;
        case BookingStatus.COMPLETED:
          statusCounts.completed += 1;
          break;
        case BookingStatus.CANCELLED:
          statusCounts.cancelled += 1;
          break;
        case BookingStatus.NO_SHOW:
          statusCounts.noShow += 1;
          break;
      }
    }

    const targetStatus = query.status !== 'all' ? STATUS_FILTER_MAP[query.status] : null;
    const filtered = targetStatus ? matched.filter((row) => row.status === targetStatus) : matched;
    const total = filtered.length;
    const pageIds = filtered.slice(query.skip, query.skip + query.limit).map((row) => row.id);

    const rows = pageIds.length
      ? await this.prisma.booking.findMany({
          where: { id: { in: pageIds } },
          include: BOOKING_DETAIL_INCLUDE,
        })
      : [];

    const rowById = new Map(rows.map((row) => [row.id, row]));
    const orderedRows = pageIds
      .map((id) => rowById.get(id))
      .filter((row): row is NonNullable<typeof row> => row !== undefined);

    return {
      statusCounts,
      total,
      page: query.page,
      limit: query.limit,
      totalPages: Math.ceil(total / query.limit),
      data: orderedRows.map((row) => mapBooking(row, input.includeOwnerFields)),
    };
  }

  private assertMaxDateRange(fromStr: string, toStr: string) {
    if (!isValidDateString(fromStr) || !isValidDateString(toStr) || fromStr > toStr) {
      return;
    }
    const startMs = new Date(`${fromStr}T00:00:00.000Z`).getTime();
    const endMs = new Date(`${toStr}T00:00:00.000Z`).getTime();
    const inclusiveDays = Math.round((endMs - startMs) / 86_400_000) + 1;
    if (inclusiveDays > 366) {
      throw new BadRequestException({
        code: 'DATE_RANGE_TOO_LARGE',
        message: 'Date range cannot exceed 366 days',
      });
    }
  }

  private buildDateRangeFilter(
    date: string | undefined,
    from: string | undefined,
    to: string | undefined,
    timezone: string,
  ): Prisma.DateTimeFilter | undefined {
    if (date) {
      if (!isValidDateString(date)) {
        throw new BadRequestException({
          code: 'INVALID_DATE',
          message: 'date must be a valid calendar date in YYYY-MM-DD format',
        });
      }
      const { startUtc, endUtc } = getDayRangeUtc(date, timezone);
      return { gte: startUtc, lt: endUtc };
    }

    if (from || to) {
      if (from && !isValidDateString(from)) {
        throw new BadRequestException({
          code: 'INVALID_DATE',
          message: 'from must be a valid calendar date in YYYY-MM-DD format',
        });
      }
      if (to && !isValidDateString(to)) {
        throw new BadRequestException({
          code: 'INVALID_DATE',
          message: 'to must be a valid calendar date in YYYY-MM-DD format',
        });
      }
      if (from && to && from > to) {
        throw new BadRequestException({
          code: 'INVALID_DATE_RANGE',
          message: 'from date must be less than or equal to to date',
        });
      }
      const startUtc = from ? getDayRangeUtc(from, timezone).startUtc : undefined;
      const endUtc = to ? getDayRangeUtc(to, timezone).endUtc : undefined;
      return {
        ...(startUtc ? { gte: startUtc } : {}),
        ...(endUtc ? { lt: endUtc } : {}),
      };
    }

    return undefined;
  }

  private buildBookingSearchWhere(search: string): Prisma.BookingWhereInput {
    return {
      OR: [
        { customerName: { contains: search, mode: 'insensitive' } },
        { customerPhone: { contains: search, mode: 'insensitive' } },
        { bookingCode: { contains: search, mode: 'insensitive' } },
        { staff: { fullName: { contains: search, mode: 'insensitive' } } },
        { items: { some: { itemName: { contains: search, mode: 'insensitive' } } } },
      ],
    };
  }

  private formatStatusCounts(
    grouped: Array<{ status: BookingStatus; _count: { _all: number } }>,
  ) {
    const counts = {
      all: 0,
      pending: 0,
      confirmed: 0,
      completed: 0,
      cancelled: 0,
      noShow: 0,
    };
    for (const row of grouped) {
      const n = row._count._all;
      counts.all += n;
      switch (row.status) {
        case BookingStatus.PENDING:
          counts.pending = n;
          break;
        case BookingStatus.CONFIRMED:
          counts.confirmed = n;
          break;
        case BookingStatus.COMPLETED:
          counts.completed = n;
          break;
        case BookingStatus.CANCELLED:
          counts.cancelled = n;
          break;
        case BookingStatus.NO_SHOW:
          counts.noShow = n;
          break;
      }
    }
    return counts;
  }

  private async recalculateStaffCommission(
    tx: Prisma.TransactionClient,
    staffId: string,
    items: Array<{ id: string; serviceId: string | null; unitPrice: number }>,
    bookingTotalPrice?: number,
  ) {
    const serviceIds = [
      ...new Set(
        items.map((item) => item.serviceId).filter((id): id is string => id !== null),
      ),
    ];

    const staff = await tx.staff.findUniqueOrThrow({
      where: { id: staffId },
      select: {
        earningType: true,
        defaultCommissionPercent: true,
        services: {
          where: serviceIds.length ? { serviceId: { in: serviceIds } } : undefined,
          select: { serviceId: true, commissionPercent: true },
        },
      },
    });

    const serviceCommissionMap = new Map<string, number>();
    for (const assignment of staff.services) {
      serviceCommissionMap.set(assignment.serviceId, assignment.commissionPercent);
    }

    const subtotal = items.reduce((sum, item) => sum + item.unitPrice, 0);
    const discountScale =
      bookingTotalPrice !== undefined && subtotal > 0 && bookingTotalPrice < subtotal
        ? Math.max(0, bookingTotalPrice / subtotal)
        : 1;

    let commissionTotal = 0;
    const itemUpdates = items.map((item) => {
      let commissionPercent = 0;
      let commissionAmount = 0;

      if (staff.earningType !== EarningType.SALARY) {
        commissionPercent = item.serviceId
          ? (serviceCommissionMap.get(item.serviceId) ?? staff.defaultCommissionPercent)
          : staff.defaultCommissionPercent;
        commissionAmount = Math.round(((item.unitPrice * commissionPercent) / 100) * discountScale);
      }

      commissionTotal += commissionAmount;
      return {
        id: item.id,
        commissionPercent,
        commissionAmount,
      };
    });

    if (bookingTotalPrice !== undefined && commissionTotal > bookingTotalPrice) {
      commissionTotal = bookingTotalPrice;
    }

    return {
      earningTypeSnapshot: staff.earningType,
      commissionTotal,
      itemUpdates,
    };
  }

  private generateBookingCode(): string {
    const bytes = randomBytes(6);
    let suffix = '';
    for (let i = 0; i < 6; i++) {
      suffix += BOOKING_CODE_ALPHABET[bytes[i] % BOOKING_CODE_ALPHABET.length];
    }
    return `B4U-${suffix}`;
  }

  private normalizePhone(rawPhone: string, countryCode?: string): string {
    const trimmed = rawPhone.trim();
    const country = (countryCode ?? 'PK').trim().toUpperCase();
    const e164 = toE164(trimmed, country);
    return e164 ?? trimmed;
  }
}
