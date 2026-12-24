import { BookingStatus, Prisma } from '@prisma/client';
import { mediaUrl } from '../../common/utils/media-url.util';
import { getLocalPartsInTimezone } from '../../common/utils/time.util';
import { formatBranchDisplayName } from '../staff/staff.mapper';

export const BOOKING_DETAIL_INCLUDE = {
  branch: {
    select: {
      id: true,
      name: true,
      phone: true,
      addressLine: true,
      timezone: true,
      currency: true,
      images: {
        orderBy: [{ sortOrder: 'asc' as const }],
        take: 1,
        select: { media: { select: { key: true } } },
      },
      brand: {
        select: {
          id: true,
          name: true,
          ownerId: true,
          logo: { select: { key: true } },
        },
      },
    },
  },
  staff: {
    select: {
      id: true,
      fullName: true,
      title: true,
      phone: true,
      avatar: { select: { key: true } },
    },
  },
  customer: {
    select: {
      id: true,
      fullName: true,
      email: true,
      phone: true,
      avatar: { select: { key: true } },
    },
  },
  items: {
    orderBy: [{ sortOrder: 'asc' as const }],
  },
  review: {
    select: {
      id: true,
      rating: true,
      comment: true,
      staffRating: true,
      staffComment: true,
      createdAt: true,
    },
  },
} as const satisfies Prisma.BookingInclude;

export type BookingWithDetails = Prisma.BookingGetPayload<{
  include: typeof BOOKING_DETAIL_INCLUDE;
}>;

export function mapBooking(booking: BookingWithDetails, includeOwnerFields = true) {
  const timezone = booking.branch.timezone;
  const startLocal = getLocalPartsInTimezone(booking.startsAt, timezone);
  const endLocal = getLocalPartsInTimezone(booking.endsAt, timezone);
  const endTime =
    endLocal.minutesFromMidnight === 0 && endLocal.dateStr !== startLocal.dateStr
      ? '24:00'
      : endLocal.timeHHmm;

  const items = booking.items.map((item) => ({
    id: item.id,
    serviceId: item.serviceId,
    dealId: item.dealId,
    itemName: item.itemName,
    unitPrice: item.unitPrice,
    durationMin: item.durationMin,
    ...(includeOwnerFields
      ? {
          commissionPercent: item.commissionPercent,
          commissionAmount: item.commissionAmount,
        }
      : {}),
    sortOrder: item.sortOrder,
  }));

  return {
    id: booking.id,
    bookingCode: booking.bookingCode,
    brandId: booking.brandId,
    branchId: booking.branchId,
    source: booking.source,
    status: booking.status,
    date: startLocal.dateStr,
    startTime: startLocal.timeHHmm,
    endTime,
    startsAt: booking.startsAt,
    endsAt: booking.endsAt,
    timezone,
    totalDurationMin: booking.totalDurationMin,
    totalPrice: booking.totalPrice,
    discountAmount: Number(booking.discountAmount),
    promoCodeId: booking.promoCodeId,
    clientId: booking.clientId,
    currency: booking.currency,
    paymentMethod: booking.paymentMethod,
    paymentStatus: booking.paymentStatus,
    paidAt: booking.paidAt,
    notes: booking.notes,
    ...(includeOwnerFields
      ? {
          earningTypeSnapshot: booking.earningTypeSnapshot,
          commissionTotal: booking.commissionTotal,
        }
      : {}),
    customer: {
      id: booking.customerId,
      name: booking.customerName,
      phone: booking.customerPhone,
      email: booking.customerEmail,
      avatarUrl: booking.customer?.avatar ? mediaUrl(booking.customer.avatar.key) : null,
    },
    branch: {
      id: booking.branch.id,
      name: booking.branch.name,
      displayName: formatBranchDisplayName(booking.branch.brand.name, booking.branch.name),
      phone: booking.branch.phone,
      addressLine: booking.branch.addressLine,
      timezone: booking.branch.timezone,
      currency: booking.branch.currency,
      logoUrl: booking.branch.brand.logo ? mediaUrl(booking.branch.brand.logo.key) : null,
      coverImageUrl: booking.branch.images[0]?.media
        ? mediaUrl(booking.branch.images[0].media.key)
        : null,
    },
    staff: {
      id: booking.staff.id,
      fullName: booking.staff.fullName,
      title: booking.staff.title,
      ...(includeOwnerFields ? { phone: booking.staff.phone } : {}),
      avatarUrl: booking.staff.avatar ? mediaUrl(booking.staff.avatar.key) : null,
    },
    items,
    cancelledBy: booking.cancelledBy,
    cancellationReason: booking.cancellationReason,
    acceptedAt: booking.acceptedAt,
    completedAt: booking.completedAt,
    cancelledAt: booking.cancelledAt,
    noShowAt: booking.noShowAt,
    rescheduledAt: booking.rescheduledAt,
    rescheduleCount: booking.rescheduleCount,
    hasReviewed: Boolean(booking.review),
    canReview: booking.status === BookingStatus.COMPLETED && !booking.review,
    review: booking.review ?? null,
    createdAt: booking.createdAt,
    updatedAt: booking.updatedAt,
  };
}
