import {
  BookingSource,
  BookingStatus,
  EarningType,
  PaymentMethod,
  Prisma,
  StaffWorkLog,
} from '@prisma/client';
import { mediaUrl } from '../../common/utils/media-url.util';

export const STAFF_DETAIL_INCLUDE = {
  avatar: { select: { key: true } },
  branch: {
    select: {
      id: true,
      name: true,
      timezone: true,
      currency: true,
      brand: {
        select: {
          id: true,
          name: true,
          ownerId: true,
        },
      },
    },
  },
  services: {
    orderBy: [{ isSpecialty: 'desc' as const }, { service: { sortOrder: 'asc' as const } }],
    include: {
      service: {
        select: {
          id: true,
          name: true,
          price: true,
          discountPercent: true,
          durationMin: true,
          isActive: true,
          category: { select: { id: true, name: true } },
        },
      },
    },
  },
} as const satisfies Prisma.StaffInclude;

export type StaffWithDetails = Prisma.StaffGetPayload<{ include: typeof STAFF_DETAIL_INCLUDE }>;

export function buildPublicStaffSelect(branchId: string) {
  return {
    id: true,
    fullName: true,
    title: true,
    ratingAvg: true,
    reviewsCount: true,
    avatar: { select: { key: true } },
    services: {
      where: {
        service: {
          isActive: true,
          branchOverrides: { none: { branchId, isAvailable: false } },
        },
      },
      orderBy: [{ isSpecialty: 'desc' as const }, { service: { sortOrder: 'asc' as const } }],
      select: {
        serviceId: true,
        isSpecialty: true,
        service: {
          select: {
            id: true,
            name: true,
          },
        },
      },
    },
  } as const satisfies Prisma.StaffSelect;
}

export type PublicStaffRow = Prisma.StaffGetPayload<{
  select: ReturnType<typeof buildPublicStaffSelect>;
}>;

export function formatBranchDisplayName(brandName: string, branchName: string | null): string {
  return branchName ? `${brandName} – ${branchName}` : brandName;
}

export function formatWorkLogEarningLabel(
  log: Pick<StaffWorkLog, 'earningTypeSnapshot' | 'commissionPercent' | 'commissionAmount'>,
  currency: string,
): string {
  if (log.earningTypeSnapshot === EarningType.SALARY) {
    return 'Included in Salary';
  }
  return `Commission: ${currency} ${log.commissionAmount.toLocaleString('en-US')} (${log.commissionPercent}%)`;
}

export function mapOwnerStaff(staff: StaffWithDetails) {
  const displayName = formatBranchDisplayName(staff.branch.brand.name, staff.branch.name);
  const services = staff.services.map((assignment) => ({
    serviceId: assignment.serviceId,
    name: assignment.service.name,
    price: assignment.service.price,
    discountPercent: assignment.service.discountPercent,
    durationMin: assignment.service.durationMin,
    isActive: assignment.service.isActive,
    category: assignment.service.category,
    commissionPercent: assignment.commissionPercent,
    isSpecialty: assignment.isSpecialty,
  }));

  const specialties = services
    .filter((s) => s.isSpecialty)
    .map((s) => ({ serviceId: s.serviceId, name: s.name }));

  return {
    id: staff.id,
    brandId: staff.brandId,
    branchId: staff.branchId,
    branch: {
      id: staff.branch.id,
      name: staff.branch.name,
      displayName,
      timezone: staff.branch.timezone,
      currency: staff.branch.currency,
    },
    fullName: staff.fullName,
    title: staff.title,
    phone: staff.phone,
    avatarId: staff.avatarId,
    avatarUrl: staff.avatar ? mediaUrl(staff.avatar.key) : null,
    earningType: staff.earningType,
    baseSalary: staff.baseSalary,
    defaultCommissionPercent: staff.defaultCommissionPercent,
    ratingAvg: Number(staff.ratingAvg),
    reviewsCount: staff.reviewsCount,
    currency: staff.branch.currency,
    isOnline: staff.isOnline,
    isArchived: staff.deletedAt !== null,
    deletedAt: staff.deletedAt,
    specialties,
    services,
    createdAt: staff.createdAt,
    updatedAt: staff.updatedAt,
  };
}

export function mapWorkLogRecord(
  log: StaffWorkLog,
  currency: string,
  source: 'WALK_IN' | 'MANUAL_WORK_LOG' = 'WALK_IN',
) {
  return {
    id: log.id,
    source,
    bookingCode: null as string | null,
    staffId: log.staffId,
    branchId: log.branchId,
    serviceId: log.serviceId,
    dealId: log.dealId,
    serviceName: log.serviceName,
    amount: log.amount,
    currency,
    earningTypeSnapshot: log.earningTypeSnapshot,
    commissionPercent: log.commissionPercent,
    commissionAmount: log.commissionAmount,
    earningLabel: formatWorkLogEarningLabel(log, currency),
    paymentMethod: log.paymentMethod,
    customerName: log.customerName,
    customerPhone: log.customerPhone,
    notes: log.notes,
    status: log.status,
    voidReason: log.voidReason,
    voidedAt: log.voidedAt,
    performedAt: log.performedAt,
    createdAt: log.createdAt,
  };
}

export interface StaffBookingRecordInput {
  id: string;
  bookingCode: string;
  source: BookingSource;
  staffId: string;
  branchId: string;
  totalPrice: number;
  currency: string;
  earningTypeSnapshot: EarningType;
  commissionTotal: number;
  paymentMethod: PaymentMethod;
  customerName: string;
  customerPhone: string | null;
  notes: string | null;
  status: BookingStatus;
  cancellationReason: string | null;
  cancelledAt: Date | null;
  startsAt: Date;
  completedAt: Date | null;
  createdAt: Date;
  items: Array<{
    serviceId: string | null;
    dealId: string | null;
    itemName: string;
    commissionPercent: number;
  }>;
}

export function mapBookingToEarningsRecord(booking: StaffBookingRecordInput) {
  const singleItem = booking.items.length === 1 ? booking.items[0] : null;
  const serviceName =
    booking.items.length > 0
      ? booking.items.map((i) => i.itemName).join(' + ')
      : 'Salon Booking';

  let commissionPercent = 0;
  if (booking.earningTypeSnapshot !== EarningType.SALARY) {
    if (singleItem) {
      commissionPercent = singleItem.commissionPercent;
    } else if (booking.totalPrice > 0) {
      commissionPercent = Math.round((booking.commissionTotal * 100) / booking.totalPrice);
    }
  }

  return {
    id: booking.id,
    source: booking.source,
    bookingCode: booking.bookingCode,
    staffId: booking.staffId,
    branchId: booking.branchId,
    serviceId: singleItem?.serviceId ?? null,
    dealId: singleItem?.dealId ?? null,
    serviceName,
    amount: booking.totalPrice,
    currency: booking.currency,
    earningTypeSnapshot: booking.earningTypeSnapshot,
    commissionPercent,
    commissionAmount: booking.commissionTotal,
    earningLabel: formatWorkLogEarningLabel(
      {
        earningTypeSnapshot: booking.earningTypeSnapshot,
        commissionPercent,
        commissionAmount: booking.commissionTotal,
      },
      booking.currency,
    ),
    paymentMethod: booking.paymentMethod,
    customerName: booking.customerName,
    customerPhone: booking.customerPhone,
    notes: booking.notes,
    status: booking.status,
    voidReason: booking.cancellationReason,
    voidedAt: booking.cancelledAt,
    performedAt: booking.completedAt ?? booking.startsAt,
    createdAt: booking.createdAt,
  };
}

export function mapPublicStaff(
  staff: PublicStaffRow,
  extra?: { completedBookingsCount?: number; ratingAvg?: number },
) {
  const services = staff.services.map((assignment) => ({
    serviceId: assignment.service.id,
    name: assignment.service.name,
    isSpecialty: assignment.isSpecialty,
  }));

  const specialties = services
    .filter((s) => s.isSpecialty)
    .map((s) => ({ serviceId: s.serviceId, name: s.name }));

  return {
    id: staff.id,
    fullName: staff.fullName,
    title: staff.title,
    avatarUrl: staff.avatar ? mediaUrl(staff.avatar.key) : null,
    completedBookingsCount: extra?.completedBookingsCount ?? 0,
    ratingAvg: extra?.ratingAvg ?? 0,
    specialties,
    services,
  };
}
