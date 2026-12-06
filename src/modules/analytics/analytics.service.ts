import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  BookingStatus,
  EarningType,
  PaymentStatus,
  Prisma,
  WorkLogStatus,
} from '@prisma/client';
import {
  addDaysToDateString,
  getDayRangeUtc,
  getLocalDateString,
  isValidDateString,
} from '../../common/utils/time.util';
import { PrismaService } from '../../prisma/prisma.service';
import { formatBranchDisplayName } from '../staff/staff.mapper';
import { AnalyticsPeriod, AnalyticsQueryDto } from './dto/analytics-query.dto';
import { PayrollQueryDto } from './dto/payroll-query.dto';

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

const MAX_CUSTOM_RANGE_DAYS = 366;

const WEEKDAY_LABELS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const;

function sanitizeCsvCell(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) return '';
  let str = String(value);
  if (/^[\s]*[=+\-@]|^[\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function getDaysInCalendarMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function countInclusiveDays(fromStr: string, toStr: string): number {
  const start = new Date(`${fromStr}T00:00:00.000Z`).getTime();
  const end = new Date(`${toStr}T00:00:00.000Z`).getTime();
  return Math.max(1, Math.round((end - start) / 86_400_000) + 1);
}

@Injectable()
export class AnalyticsService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------------------------------------------------------------------------
  // 1. Business Analytics
  // ---------------------------------------------------------------------------

  async getOwnerAnalytics(ownerId: string, query: AnalyticsQueryDto) {
    const scope = await this.resolveOwnerScope(ownerId, query.branchId);
    const range = this.resolveAnalyticsRange(query, scope.primaryTimezone);

    const timeFilter: Prisma.DateTimeFilter = {
      gte: range.startUtc,
      lt: range.endUtc,
    };
    const branchFilter = query.branchId ? { branchId: query.branchId } : {};

    const bBranchSql = query.branchId
      ? Prisma.sql`AND b."branchId" = ${query.branchId}`
      : Prisma.empty;
    const prevBranchSql = query.branchId
      ? Prisma.sql`AND prev."branchId" = ${query.branchId}`
      : Prisma.empty;
    const wlBranchSql = query.branchId
      ? Prisma.sql`AND wl."branchId" = ${query.branchId}`
      : Prisma.empty;

    const [
      scheduledDistRows,
      paidBookingStaffGroups,
      paidBookingWeekdayRows,
      bookingTopServiceRows,
      workLogStaffGroups,
      workLogWeekdayRows,
      workLogTopServiceRows,
      expenseAgg,
      activeStaff,
      retentionRows,
    ] = await Promise.all([
      this.prisma.$queryRaw<
        Array<{ status: string; hour: number; weekday: number; cnt: number }>
      >(Prisma.sql`
        SELECT
          b."status"::text AS status,
          EXTRACT(HOUR FROM ((b."startsAt" AT TIME ZONE 'UTC') AT TIME ZONE br."timezone"))::int AS hour,
          (EXTRACT(ISODOW FROM ((b."startsAt" AT TIME ZONE 'UTC') AT TIME ZONE br."timezone"))::int - 1) AS weekday,
          COUNT(*)::int AS cnt
        FROM "bookings" b
        INNER JOIN "branches" br ON br."id" = b."branchId"
        WHERE b."brandId" = ${scope.brandId}
          ${bBranchSql}
          AND b."startsAt" >= (${range.startUtc}::timestamptz AT TIME ZONE 'UTC')
          AND b."startsAt" < (${range.endUtc}::timestamptz AT TIME ZONE 'UTC')
        GROUP BY 1, 2, 3
      `),
      this.prisma.booking.groupBy({
        by: ['staffId'],
        where: {
          brandId: scope.brandId,
          ...branchFilter,
          status: BookingStatus.COMPLETED,
          paymentStatus: PaymentStatus.PAID,
          completedAt: timeFilter,
        },
        _count: { _all: true },
        _sum: {
          totalPrice: true,
          discountAmount: true,
          commissionTotal: true,
        },
      }),
      this.prisma.$queryRaw<Array<{ weekday: number; revenue: number }>>(Prisma.sql`
        SELECT
          (EXTRACT(ISODOW FROM ((b."completedAt" AT TIME ZONE 'UTC') AT TIME ZONE br."timezone"))::int - 1) AS weekday,
          COALESCE(SUM(b."totalPrice"), 0)::float8 AS revenue
        FROM "bookings" b
        INNER JOIN "branches" br ON br."id" = b."branchId"
        WHERE b."brandId" = ${scope.brandId}
          ${bBranchSql}
          AND b."status" = 'COMPLETED'
          AND b."paymentStatus" = 'PAID'
          AND b."completedAt" >= (${range.startUtc}::timestamptz AT TIME ZONE 'UTC')
          AND b."completedAt" < (${range.endUtc}::timestamptz AT TIME ZONE 'UTC')
        GROUP BY 1
      `),
      this.prisma.$queryRaw<
        Array<{
          serviceId: string | null;
          dealId: string | null;
          groupKey: string;
          name: string;
          cnt: number;
          revenue: number;
        }>
      >(Prisma.sql`
        WITH booking_subtotals AS (
          SELECT
            b."id",
            b."totalPrice",
            COALESCE(SUM(bi."unitPrice"), 0)::float8 AS items_subtotal
          FROM "bookings" b
          INNER JOIN "booking_items" bi ON bi."bookingId" = b."id"
          WHERE b."brandId" = ${scope.brandId}
            ${bBranchSql}
            AND b."status" = 'COMPLETED'
            AND b."paymentStatus" = 'PAID'
            AND b."completedAt" >= (${range.startUtc}::timestamptz AT TIME ZONE 'UTC')
            AND b."completedAt" < (${range.endUtc}::timestamptz AT TIME ZONE 'UTC')
          GROUP BY b."id", b."totalPrice"
        )
        SELECT
          bi."serviceId" AS "serviceId",
          bi."dealId" AS "dealId",
          CASE
            WHEN bi."serviceId" IS NOT NULL THEN 'service:' || bi."serviceId"
            WHEN bi."dealId" IS NOT NULL THEN 'deal:' || bi."dealId"
            ELSE 'name:' || LOWER(TRIM(bi."itemName"))
          END AS "groupKey",
          MIN(bi."itemName") AS name,
          COUNT(*)::int AS cnt,
          COALESCE(SUM(
            CASE
              WHEN bs.items_subtotal > 0 THEN (bi."unitPrice"::float8 * bs."totalPrice"::float8) / bs.items_subtotal
              ELSE bi."unitPrice"::float8
            END
          ), 0)::float8 AS revenue
        FROM booking_subtotals bs
        INNER JOIN "booking_items" bi ON bi."bookingId" = bs."id"
        GROUP BY 1, 2, 3
      `),
      this.prisma.staffWorkLog.groupBy({
        by: ['staffId'],
        where: {
          brandId: scope.brandId,
          ...branchFilter,
          status: WorkLogStatus.COMPLETED,
          voidedAt: null,
          performedAt: timeFilter,
        },
        _count: { _all: true },
        _sum: {
          amount: true,
          commissionAmount: true,
        },
      }),
      this.prisma.$queryRaw<Array<{ weekday: number; revenue: number }>>(Prisma.sql`
        SELECT
          (EXTRACT(ISODOW FROM ((wl."performedAt" AT TIME ZONE 'UTC') AT TIME ZONE br."timezone"))::int - 1) AS weekday,
          COALESCE(SUM(wl."amount"), 0)::float8 AS revenue
        FROM "staff_work_logs" wl
        INNER JOIN "branches" br ON br."id" = wl."branchId"
        WHERE wl."brandId" = ${scope.brandId}
          ${wlBranchSql}
          AND wl."status" = 'COMPLETED'
          AND wl."voidedAt" IS NULL
          AND wl."performedAt" >= (${range.startUtc}::timestamptz AT TIME ZONE 'UTC')
          AND wl."performedAt" < (${range.endUtc}::timestamptz AT TIME ZONE 'UTC')
        GROUP BY 1
      `),
      this.prisma.$queryRaw<
        Array<{
          serviceId: string | null;
          dealId: string | null;
          groupKey: string;
          name: string;
          cnt: number;
          revenue: number;
        }>
      >(Prisma.sql`
        SELECT
          wl."serviceId" AS "serviceId",
          wl."dealId" AS "dealId",
          CASE
            WHEN wl."serviceId" IS NOT NULL THEN 'service:' || wl."serviceId"
            WHEN wl."dealId" IS NOT NULL THEN 'deal:' || wl."dealId"
            ELSE 'name:' || LOWER(TRIM(wl."serviceName"))
          END AS "groupKey",
          MIN(wl."serviceName") AS name,
          COUNT(*)::int AS cnt,
          COALESCE(SUM(wl."amount"), 0)::float8 AS revenue
        FROM "staff_work_logs" wl
        WHERE wl."brandId" = ${scope.brandId}
          ${wlBranchSql}
          AND wl."status" = 'COMPLETED'
          AND wl."voidedAt" IS NULL
          AND wl."performedAt" >= (${range.startUtc}::timestamptz AT TIME ZONE 'UTC')
          AND wl."performedAt" < (${range.endUtc}::timestamptz AT TIME ZONE 'UTC')
        GROUP BY 1, 2, 3
      `),
      this.prisma.branchExpense.aggregate({
        where: {
          brandId: scope.brandId,
          ...branchFilter,
          voidedAt: null,
          incurredAt: timeFilter,
        },
        _sum: {
          amount: true,
        },
      }),
      this.prisma.staff.findMany({
        where: {
          brandId: scope.brandId,
          ...branchFilter,
          deletedAt: null,
        },
        select: {
          id: true,
          fullName: true,
          title: true,
          earningType: true,
        },
      }),
      this.prisma.$queryRaw<
        Array<{ uniqueClients: number; returningClients: number }>
      >(Prisma.sql`
        WITH period_clients AS (
          SELECT
            CASE
              WHEN b."clientId" IS NOT NULL THEN 'client:' || b."clientId"
              WHEN b."customerId" IS NOT NULL THEN 'customer:' || b."customerId"
              ELSE 'phone:' || b."customerPhone"
            END AS client_key,
            MAX(b."clientId") AS client_id,
            MAX(CASE WHEN b."clientId" IS NULL THEN b."customerId" ELSE NULL END) AS customer_id,
            COUNT(*)::int AS period_visits,
            BOOL_OR(COALESCE(sc."totalVisits", 0) > 1) AS has_multiple_total_visits
          FROM "bookings" b
          LEFT JOIN "salon_clients" sc ON sc."id" = b."clientId"
          WHERE b."brandId" = ${scope.brandId}
            ${bBranchSql}
            AND b."status" = 'COMPLETED'
            AND b."paymentStatus" = 'PAID'
            AND b."completedAt" >= (${range.startUtc}::timestamptz AT TIME ZONE 'UTC')
            AND b."completedAt" < (${range.endUtc}::timestamptz AT TIME ZONE 'UTC')
            AND (b."clientId" IS NOT NULL OR b."customerId" IS NOT NULL OR b."customerPhone" IS NOT NULL)
          GROUP BY 1
        )
        SELECT
          COUNT(*)::int AS "uniqueClients",
          COUNT(*) FILTER (
            WHERE pc.period_visits > 1
              OR pc.has_multiple_total_visits
              OR (
                pc.client_id IS NOT NULL
                AND EXISTS (
                  SELECT 1 FROM "bookings" prev
                  WHERE prev."brandId" = ${scope.brandId}
                    ${prevBranchSql}
                    AND prev."status" = 'COMPLETED'
                    AND prev."completedAt" < (${range.startUtc}::timestamptz AT TIME ZONE 'UTC')
                    AND prev."clientId" = pc.client_id
                )
              )
              OR (
                pc.client_id IS NULL
                AND pc.customer_id IS NOT NULL
                AND EXISTS (
                  SELECT 1 FROM "bookings" prev
                  WHERE prev."brandId" = ${scope.brandId}
                    ${prevBranchSql}
                    AND prev."status" = 'COMPLETED'
                    AND prev."completedAt" < (${range.startUtc}::timestamptz AT TIME ZONE 'UTC')
                    AND prev."customerId" = pc.customer_id
                )
              )
          )::int AS "returningClients"
        FROM period_clients pc
      `),
    ]);

    // 1. Overview & Peak Hours / Weekday Distribution
    let totalBookings = 0;
    let completedBookings = 0;
    let cancelledBookings = 0;
    let noShowBookings = 0;

    const peakHours = Array.from({ length: 24 }, (_, hour) => ({
      hour,
      label: `${hour.toString().padStart(2, '0')}:00`,
      bookingsCount: 0,
    }));

    const byWeekday = WEEKDAY_LABELS.map((label, day) => ({
      day,
      label,
      bookingsCount: 0,
      revenue: 0,
    }));

    for (const row of scheduledDistRows) {
      const cnt = Number(row.cnt);
      totalBookings += cnt;
      if (row.status === BookingStatus.COMPLETED) completedBookings += cnt;
      else if (row.status === BookingStatus.CANCELLED) cancelledBookings += cnt;
      else if (row.status === BookingStatus.NO_SHOW) noShowBookings += cnt;

      const hour = Number(row.hour);
      if (hour >= 0 && hour < 24) {
        peakHours[hour].bookingsCount += cnt;
      }
      const weekday = Number(row.weekday);
      if (weekday >= 0 && weekday < 7) {
        byWeekday[weekday].bookingsCount += cnt;
      }
    }

    for (const row of paidBookingWeekdayRows) {
      const weekday = Number(row.weekday);
      if (weekday >= 0 && weekday < 7) {
        byWeekday[weekday].revenue += Number(row.revenue);
      }
    }
    for (const row of workLogWeekdayRows) {
      const weekday = Number(row.weekday);
      if (weekday >= 0 && weekday < 7) {
        byWeekday[weekday].revenue += Number(row.revenue);
      }
    }

    const completionRatePct =
      totalBookings > 0 ? round2((completedBookings / totalBookings) * 100) : 0;
    const noShowRatePct = totalBookings > 0 ? round2((noShowBookings / totalBookings) * 100) : 0;

    // 2. Revenue, Discounts, Commissions, Top Services, Staff Leaderboard
    let fromBookings = 0;
    let fromWalkInLogs = 0;
    let totalDiscounts = 0;
    let commissionPayable = 0;
    let paidBookingsCount = 0;
    let manualWorkLogsCount = 0;

    const staffStats = new Map<
      string,
      {
        staffId: string;
        fullName: string;
        roleTitle: string;
        earningType: EarningType;
        completedJobs: number;
        revenueGenerated: number;
        commissionEarned: number;
      }
    >();

    for (const member of activeStaff) {
      staffStats.set(member.id, {
        staffId: member.id,
        fullName: member.fullName,
        roleTitle: member.title,
        earningType: member.earningType,
        completedJobs: 0,
        revenueGenerated: 0,
        commissionEarned: 0,
      });
    }

    // Fetch archived staff metadata if any archived staff had completed work in this period
    const missingStaffIds = new Set<string>();
    for (const grp of paidBookingStaffGroups) {
      if (!staffStats.has(grp.staffId)) missingStaffIds.add(grp.staffId);
    }
    for (const grp of workLogStaffGroups) {
      if (!staffStats.has(grp.staffId)) missingStaffIds.add(grp.staffId);
    }

    if (missingStaffIds.size > 0) {
      const archivedStaff = await this.prisma.staff.findMany({
        where: { id: { in: [...missingStaffIds] } },
        select: {
          id: true,
          fullName: true,
          title: true,
          earningType: true,
        },
      });
      for (const member of archivedStaff) {
        staffStats.set(member.id, {
          staffId: member.id,
          fullName: member.fullName,
          roleTitle: member.title,
          earningType: member.earningType,
          completedJobs: 0,
          revenueGenerated: 0,
          commissionEarned: 0,
        });
      }
    }

    for (const grp of paidBookingStaffGroups) {
      const count = grp._count._all;
      const rev = grp._sum.totalPrice ?? 0;
      const disc = Number(grp._sum.discountAmount ?? 0);
      const comm = grp._sum.commissionTotal ?? 0;

      paidBookingsCount += count;
      fromBookings += rev;
      totalDiscounts += disc;
      commissionPayable += comm;

      const staffRow = staffStats.get(grp.staffId);
      if (staffRow) {
        staffRow.completedJobs += count;
        staffRow.revenueGenerated += rev;
        staffRow.commissionEarned += comm;
      }
    }

    for (const grp of workLogStaffGroups) {
      const count = grp._count._all;
      const rev = grp._sum.amount ?? 0;
      const comm = grp._sum.commissionAmount ?? 0;

      manualWorkLogsCount += count;
      fromWalkInLogs += rev;
      commissionPayable += comm;

      const staffRow = staffStats.get(grp.staffId);
      if (staffRow) {
        staffRow.completedJobs += count;
        staffRow.revenueGenerated += rev;
        staffRow.commissionEarned += comm;
      }
    }

    const serviceStats = new Map<
      string,
      {
        name: string;
        serviceId: string | null;
        dealId: string | null;
        count: number;
        revenue: number;
      }
    >();

    for (const row of [...bookingTopServiceRows, ...workLogTopServiceRows]) {
      let entry = serviceStats.get(row.groupKey);
      if (!entry) {
        entry = {
          name: row.name,
          serviceId: row.serviceId,
          dealId: row.dealId,
          count: 0,
          revenue: 0,
        };
        serviceStats.set(row.groupKey, entry);
      }
      entry.count += Number(row.cnt);
      entry.revenue += Number(row.revenue);
    }

    const totalRevenue = round2(fromBookings + fromWalkInLogs);
    const totalExpenses = round2(Number(expenseAgg._sum.amount ?? 0));
    const roundedCommission = round2(commissionPayable);
    const netOwnerRevenue = round2(totalRevenue - roundedCommission);
    const netProfitAfterExpenses = round2(netOwnerRevenue - totalExpenses);
    const paidJobsCount = paidBookingsCount + manualWorkLogsCount;
    const avgTicketSize = paidJobsCount > 0 ? round2(totalRevenue / paidJobsCount) : 0;

    // 3. Client Retention (computed natively in PostgreSQL)
    const uniqueClients = Number(retentionRows[0]?.uniqueClients ?? 0);
    const returningClients = Number(retentionRows[0]?.returningClients ?? 0);
    const newClients = uniqueClients - returningClients;
    const retentionRatePct =
      uniqueClients > 0 ? round2((returningClients / uniqueClients) * 100) : 0;
    const clientRetention = {
      uniqueClients,
      newClients,
      returningClients,
      retentionRatePct,
    };

    // 4. Final sorted arrays
    const topServices = [...serviceStats.values()]
      .map((item) => ({
        ...item,
        revenue: round2(item.revenue),
      }))
      .sort((a, b) => b.revenue - a.revenue || b.count - a.count || a.name.localeCompare(b.name))
      .slice(0, 10);

    const formattedByWeekday = byWeekday.map((row) => ({
      ...row,
      revenue: round2(row.revenue),
    }));

    const staffLeaderboard = [...staffStats.values()]
      .map((row) => ({
        ...row,
        revenueGenerated: round2(row.revenueGenerated),
        commissionEarned: round2(row.commissionEarned),
        avgTicketSize:
          row.completedJobs > 0 ? round2(row.revenueGenerated / row.completedJobs) : 0,
      }))
      .sort(
        (a, b) =>
          b.revenueGenerated - a.revenueGenerated ||
          b.completedJobs - a.completedJobs ||
          a.fullName.localeCompare(b.fullName),
      );

    return {
      scope: {
        branchId: query.branchId ?? null,
        branchCount: scope.branches.length,
        currency: scope.primaryCurrency,
        isMultiCurrency: scope.isMultiCurrency,
        period: range.effectivePeriod,
        from: range.fromStr,
        to: range.toStr,
      },
      overview: {
        totalBookings,
        completedBookings,
        cancelledBookings,
        noShowBookings,
        completionRatePct,
        noShowRatePct,
        manualWorkLogsCount,
        totalRevenue,
        fromBookings: round2(fromBookings),
        fromWalkInLogs: round2(fromWalkInLogs),
        totalDiscounts: round2(totalDiscounts),
        totalExpenses,
        commissionPayable: roundedCommission,
        netOwnerRevenue,
        netProfitAfterExpenses,
        avgTicketSize,
      },
      topServices,
      peakHours,
      byWeekday: formattedByWeekday,
      clientRetention,
      staffLeaderboard,
    };
  }

  // ---------------------------------------------------------------------------
  // 2. Monthly / Custom Payroll (JSON + Formula-Safe RFC-4180 CSV)
  // ---------------------------------------------------------------------------

  async getOwnerPayroll(ownerId: string, query: PayrollQueryDto) {
    const scope = await this.resolveOwnerScope(ownerId, query.branchId);
    const period = this.resolvePayrollRange(query, scope.primaryTimezone);

    const timeFilter: Prisma.DateTimeFilter = {
      gte: period.startUtc,
      lt: period.endUtc,
    };
    const branchFilter = query.branchId ? { branchId: query.branchId } : {};

    const bookingWhere: Prisma.BookingWhereInput = {
      brandId: scope.brandId,
      ...branchFilter,
      status: BookingStatus.COMPLETED,
      paymentStatus: PaymentStatus.PAID,
      completedAt: timeFilter,
    };

    const workLogWhere: Prisma.StaffWorkLogWhereInput = {
      brandId: scope.brandId,
      ...branchFilter,
      status: WorkLogStatus.COMPLETED,
      voidedAt: null,
      performedAt: timeFilter,
    };

    const staffSelect = {
      id: true,
      fullName: true,
      title: true,
      earningType: true,
      baseSalary: true,
      deletedAt: true,
      branchId: true,
      branch: {
        select: {
          id: true,
          name: true,
          currency: true,
          brand: { select: { name: true } },
        },
      },
    } as const;

    const [paidBookingGroups, workLogGroups, activeStaffMembers] = await Promise.all([
      this.prisma.booking.groupBy({
        by: ['staffId'],
        where: bookingWhere,
        _count: { _all: true },
        _sum: {
          totalPrice: true,
          commissionTotal: true,
        },
      }),
      this.prisma.staffWorkLog.groupBy({
        by: ['staffId'],
        where: workLogWhere,
        _count: { _all: true },
        _sum: {
          amount: true,
          commissionAmount: true,
        },
      }),
      this.prisma.staff.findMany({
        where: {
          brandId: scope.brandId,
          ...branchFilter,
          deletedAt: null,
        },
        select: staffSelect,
      }),
    ]);

    const activeIds = new Set(activeStaffMembers.map((s) => s.id));
    const archivedIds = new Set<string>();
    for (const grp of paidBookingGroups) {
      if (!activeIds.has(grp.staffId)) archivedIds.add(grp.staffId);
    }
    for (const grp of workLogGroups) {
      if (!activeIds.has(grp.staffId)) archivedIds.add(grp.staffId);
    }

    const archivedStaffMembers =
      archivedIds.size > 0
        ? await this.prisma.staff.findMany({
            where: {
              id: { in: [...archivedIds] },
              brandId: scope.brandId,
              ...branchFilter,
            },
            select: staffSelect,
          })
        : [];

    const staffMembers = [...activeStaffMembers, ...archivedStaffMembers];

    const payrollMap = new Map<
      string,
      {
        staffId: string;
        fullName: string;
        roleTitle: string;
        branchId: string;
        branchName: string;
        currency: string;
        isArchived: boolean;
        earningType: EarningType;
        monthlyBaseSalary: number;
        baseSalary: number;
        commissionEarned: number;
        grossPayable: number;
        completedJobs: number;
        fromBookingsJobs: number;
        fromManualLogsJobs: number;
        revenueGenerated: number;
      }
    >();

    for (const member of staffMembers) {
      const monthlyBaseSalary =
        member.earningType === EarningType.COMMISSION ? 0 : member.baseSalary;
      const baseSalary = period.isFullMonth
        ? monthlyBaseSalary
        : round2((monthlyBaseSalary * period.daysInRange) / period.prorationBaseDays);

      payrollMap.set(member.id, {
        staffId: member.id,
        fullName: member.fullName,
        roleTitle: member.title,
        branchId: member.branchId,
        branchName: formatBranchDisplayName(member.branch.brand.name, member.branch.name),
        currency: member.branch.currency.trim(),
        isArchived: member.deletedAt !== null,
        earningType: member.earningType,
        monthlyBaseSalary,
        baseSalary,
        commissionEarned: 0,
        grossPayable: baseSalary,
        completedJobs: 0,
        fromBookingsJobs: 0,
        fromManualLogsJobs: 0,
        revenueGenerated: 0,
      });
    }

    for (const grp of paidBookingGroups) {
      const row = payrollMap.get(grp.staffId);
      if (!row) continue;
      const count = grp._count._all;
      row.fromBookingsJobs += count;
      row.completedJobs += count;
      row.revenueGenerated += grp._sum.totalPrice ?? 0;
      row.commissionEarned += grp._sum.commissionTotal ?? 0;
    }

    for (const grp of workLogGroups) {
      const row = payrollMap.get(grp.staffId);
      if (!row) continue;
      const count = grp._count._all;
      row.fromManualLogsJobs += count;
      row.completedJobs += count;
      row.revenueGenerated += grp._sum.amount ?? 0;
      row.commissionEarned += grp._sum.commissionAmount ?? 0;
    }

    let totalBaseSalary = 0;
    let totalCommissionEarned = 0;
    let totalGrossPayable = 0;
    let totalCompletedJobs = 0;
    let totalRevenueGenerated = 0;

    const staff = [...payrollMap.values()]
      .map((row) => {
        const commissionEarned = round2(row.commissionEarned);
        const revenueGenerated = round2(row.revenueGenerated);
        const grossPayable = round2(row.baseSalary + commissionEarned);

        totalBaseSalary += row.baseSalary;
        totalCommissionEarned += commissionEarned;
        totalGrossPayable += grossPayable;
        totalCompletedJobs += row.completedJobs;
        totalRevenueGenerated += revenueGenerated;

        return {
          ...row,
          commissionEarned,
          revenueGenerated,
          grossPayable,
        };
      })
      .sort(
        (a, b) =>
          b.grossPayable - a.grossPayable ||
          b.revenueGenerated - a.revenueGenerated ||
          a.fullName.localeCompare(b.fullName),
      );

    return {
      periodLabel: period.periodLabel,
      scope: {
        branchId: query.branchId ?? null,
        branchCount: scope.branches.length,
        currency: scope.primaryCurrency,
        isMultiCurrency: scope.isMultiCurrency,
        timezone: scope.primaryTimezone,
        month: period.month,
        from: period.fromStr,
        to: period.toStr,
        isFullMonth: period.isFullMonth,
      },
      summary: {
        totalStaff: staff.length,
        totalBaseSalary: round2(totalBaseSalary),
        totalCommissionEarned: round2(totalCommissionEarned),
        totalGrossPayable: round2(totalGrossPayable),
        totalCompletedJobs,
        totalRevenueGenerated: round2(totalRevenueGenerated),
      },
      staff,
    };
  }

  buildPayrollCsv(payroll: Awaited<ReturnType<AnalyticsService['getOwnerPayroll']>>): string {
    const headers = [
      'Staff ID',
      'Full Name',
      'Role Title',
      'Branch',
      'Archived',
      'Earning Type',
      'Currency',
      'Monthly Base Salary',
      'Base Salary Payable',
      'Commission Earned',
      'Gross Payable',
      'Completed Jobs',
      'Booking Jobs',
      'Manual Work Log Jobs',
      'Revenue Generated',
    ];

    const lines: string[] = [headers.map((h) => sanitizeCsvCell(h)).join(',')];

    for (const row of payroll.staff) {
      const cells = [
        row.staffId,
        row.fullName,
        row.roleTitle,
        row.branchName,
        row.isArchived ? 'Yes' : 'No',
        row.earningType,
        row.currency,
        row.monthlyBaseSalary.toFixed(2),
        row.baseSalary.toFixed(2),
        row.commissionEarned.toFixed(2),
        row.grossPayable.toFixed(2),
        row.completedJobs,
        row.fromBookingsJobs,
        row.fromManualLogsJobs,
        row.revenueGenerated.toFixed(2),
      ];
      lines.push(cells.map((cell) => sanitizeCsvCell(cell)).join(','));
    }

    return `${lines.join('\r\n')}\r\n`;
  }

  // ---------------------------------------------------------------------------
  // Private Helpers
  // ---------------------------------------------------------------------------

  private async resolveOwnerScope(ownerId: string, branchId?: string) {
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
            brandId: true,
            name: true,
            timezone: true,
            currency: true,
          },
        },
      },
    });

    if (!brand) {
      throw new NotFoundException({
        code: 'BRAND_NOT_FOUND',
        message: 'Salon brand not found',
      });
    }

    if (branchId) {
      const target = await this.prisma.branch.findUnique({
        where: { id: branchId },
        select: {
          id: true,
          brandId: true,
          name: true,
          timezone: true,
          currency: true,
        },
      });
      if (!target) {
        throw new NotFoundException({
          code: 'BRANCH_NOT_FOUND',
          message: 'Branch not found',
        });
      }
      if (target.brandId !== brand.id) {
        throw new ForbiddenException({
          code: 'FORBIDDEN',
          message: 'You do not own this branch',
        });
      }

      return {
        brandId: brand.id,
        branches: [target],
        primaryTimezone: target.timezone,
        primaryCurrency: target.currency.trim(),
        isMultiCurrency: false,
      };
    }

    const currencies = new Set(brand.branches.map((b) => b.currency.trim().toUpperCase()));
    return {
      brandId: brand.id,
      branches: brand.branches,
      primaryTimezone: brand.branches[0]?.timezone ?? 'Asia/Karachi',
      primaryCurrency: (brand.branches[0]?.currency ?? brand.currency).trim(),
      isMultiCurrency: currencies.size > 1,
    };
  }

  private resolveAnalyticsRange(
    query: AnalyticsQueryDto,
    timezone: string,
  ): {
    effectivePeriod: AnalyticsPeriod;
    fromStr: string;
    toStr: string;
    startUtc: Date;
    endUtc: Date;
  } {
    const now = new Date();
    const todayStr = getLocalDateString(now, timezone);

    if (query.from || query.to || query.period === 'custom') {
      if (!query.from && !query.to) {
        throw new BadRequestException({
          code: 'DATE_RANGE_REQUIRED',
          message: 'from and/or to date is required when period is custom',
        });
      }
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
      const fromStr = query.from ?? query.to!;
      const toStr = query.to ?? (fromStr <= todayStr ? todayStr : fromStr);
      if (fromStr > toStr) {
        throw new BadRequestException({
          code: 'INVALID_DATE_RANGE',
          message: 'from date must be less than or equal to to date',
        });
      }
      if (countInclusiveDays(fromStr, toStr) > MAX_CUSTOM_RANGE_DAYS) {
        throw new BadRequestException({
          code: 'DATE_RANGE_TOO_LARGE',
          message: 'Date range cannot exceed 366 days',
        });
      }
      return {
        effectivePeriod: 'custom',
        fromStr,
        toStr,
        startUtc: getDayRangeUtc(fromStr, timezone).startUtc,
        endUtc: getDayRangeUtc(toStr, timezone).endUtc,
      };
    }

    const [yearStr, monthStr] = todayStr.split('-');
    const year = Number(yearStr);
    const month = Number(monthStr);

    if (query.period === 'today') {
      const { startUtc, endUtc } = getDayRangeUtc(todayStr, timezone);
      return {
        effectivePeriod: 'today',
        fromStr: todayStr,
        toStr: todayStr,
        startUtc,
        endUtc,
      };
    }

    if (query.period === 'this_week') {
      const dayNum = Number(todayStr.slice(8, 10));
      const dow = new Date(Date.UTC(year, month - 1, dayNum)).getUTCDay();
      const daysSinceMonday = (dow + 6) % 7;
      const fromStr = addDaysToDateString(todayStr, -daysSinceMonday);
      const toStr = addDaysToDateString(fromStr, 6);
      return {
        effectivePeriod: 'this_week',
        fromStr,
        toStr,
        startUtc: getDayRangeUtc(fromStr, timezone).startUtc,
        endUtc: getDayRangeUtc(toStr, timezone).endUtc,
      };
    }

    if (query.period === 'last_30_days') {
      const fromStr = addDaysToDateString(todayStr, -29);
      return {
        effectivePeriod: 'last_30_days',
        fromStr,
        toStr: todayStr,
        startUtc: getDayRangeUtc(fromStr, timezone).startUtc,
        endUtc: getDayRangeUtc(todayStr, timezone).endUtc,
      };
    }

    if (query.period === 'this_year') {
      const fromStr = `${yearStr}-01-01`;
      const toStr = `${yearStr}-12-31`;
      return {
        effectivePeriod: 'this_year',
        fromStr,
        toStr,
        startUtc: getDayRangeUtc(fromStr, timezone).startUtc,
        endUtc: getDayRangeUtc(toStr, timezone).endUtc,
      };
    }

    // Default: this_month
    const lastDay = getDaysInCalendarMonth(year, month).toString().padStart(2, '0');
    const fromStr = `${yearStr}-${monthStr}-01`;
    const toStr = `${yearStr}-${monthStr}-${lastDay}`;
    return {
      effectivePeriod: 'this_month',
      fromStr,
      toStr,
      startUtc: getDayRangeUtc(fromStr, timezone).startUtc,
      endUtc: getDayRangeUtc(toStr, timezone).endUtc,
    };
  }

  private resolvePayrollRange(
    query: PayrollQueryDto,
    timezone: string,
  ): {
    periodLabel: string;
    month: string | null;
    fromStr: string;
    toStr: string;
    startUtc: Date;
    endUtc: Date;
    isFullMonth: boolean;
    daysInRange: number;
    prorationBaseDays: number;
  } {
    const todayStr = getLocalDateString(new Date(), timezone);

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
      const fromStr = query.from ?? query.to!;
      const toStr = query.to ?? (fromStr <= todayStr ? todayStr : fromStr);
      if (fromStr > toStr) {
        throw new BadRequestException({
          code: 'INVALID_DATE_RANGE',
          message: 'from date must be less than or equal to to date',
        });
      }
      const daysInRange = countInclusiveDays(fromStr, toStr);
      if (daysInRange > MAX_CUSTOM_RANGE_DAYS) {
        throw new BadRequestException({
          code: 'DATE_RANGE_TOO_LARGE',
          message: 'Date range cannot exceed 366 days',
        });
      }

      const [fromYearStr, fromMonthStr, fromDayStr] = fromStr.split('-');
      const fromYear = Number(fromYearStr);
      const fromMonth = Number(fromMonthStr);
      const daysInFromMonth = getDaysInCalendarMonth(fromYear, fromMonth);
      const expectedMonthEnd = `${fromYearStr}-${fromMonthStr}-${daysInFromMonth.toString().padStart(2, '0')}`;
      const isFullMonth = fromDayStr === '01' && toStr === expectedMonthEnd;

      return {
        periodLabel: isFullMonth ? `${fromYearStr}-${fromMonthStr}` : `${fromStr}_to_${toStr}`,
        month: isFullMonth ? `${fromYearStr}-${fromMonthStr}` : null,
        fromStr,
        toStr,
        startUtc: getDayRangeUtc(fromStr, timezone).startUtc,
        endUtc: getDayRangeUtc(toStr, timezone).endUtc,
        isFullMonth,
        daysInRange,
        prorationBaseDays: daysInFromMonth,
      };
    }

    const targetMonth = query.month ?? todayStr.slice(0, 7);
    const [yearStr, monthStr] = targetMonth.split('-');
    const year = Number(yearStr);
    const month = Number(monthStr);
    const daysInMonth = getDaysInCalendarMonth(year, month);
    const fromStr = `${yearStr}-${monthStr}-01`;
    const toStr = `${yearStr}-${monthStr}-${daysInMonth.toString().padStart(2, '0')}`;

    return {
      periodLabel: targetMonth,
      month: targetMonth,
      fromStr,
      toStr,
      startUtc: getDayRangeUtc(fromStr, timezone).startUtc,
      endUtc: getDayRangeUtc(toStr, timezone).endUtc,
      isFullMonth: true,
      daysInRange: daysInMonth,
      prorationBaseDays: daysInMonth,
    };
  }
}
