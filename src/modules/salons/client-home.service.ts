import { BadRequestException, Injectable } from '@nestjs/common';
import { BookingStatus, BranchStatus, Prisma, Role } from '@prisma/client';
import { mediaUrl } from '../../common/utils/media-url.util';
import { formatSalonAudience } from '../../common/utils/salon-audience.util';
import { getLocalPartsInTimezone } from '../../common/utils/time.util';
import { PrismaService } from '../../prisma/prisma.service';
import { AuthUser } from '../auth/interfaces/jwt-payload.interface';
import { formatBranchDisplayName } from '../staff/staff.mapper';
import { ClientHomeQueryDto } from './dto/client-home-query.dto';
import { computeBoundingBox, haversineDistanceKm } from './geo.util';

const NEARBY_CANDIDATE_CAP = 200;

const HOME_SALON_INCLUDE = {
  city: { select: { id: true, name: true, province: true } },
  brand: {
    select: {
      id: true,
      name: true,
      currency: true,
      logo: { select: { key: true } },
    },
  },
  images: {
    orderBy: { sortOrder: 'asc' as const },
    take: 1,
    include: { media: { select: { key: true } } },
  },
} as const satisfies Prisma.BranchInclude;

type HomeSalonRow = Prisma.BranchGetPayload<{ include: typeof HOME_SALON_INCLUDE }>;

@Injectable()
export class ClientHomeService {
  constructor(private readonly prisma: PrismaService) {}

  async getHome(query: ClientHomeQueryDto, viewer?: AuthUser) {
    const hasLat = query.lat !== undefined;
    const hasLng = query.lng !== undefined;
    if (hasLat !== hasLng) {
      throw new BadRequestException({
        code: 'INVALID_COORDINATES',
        message: 'Both lat and lng must be provided together',
      });
    }

    const hasGeo = hasLat && hasLng;
    const radiusKm = query.radiusKm ?? 25;
    const limit = query.limit ?? 6;
    const salonType = query.type ?? query.gender;
    const now = new Date();

    let effectiveCityId = query.cityId;
    if (!effectiveCityId && viewer) {
      const user = await this.prisma.user.findUnique({
        where: { id: viewer.id },
        select: { cityId: true },
      });
      effectiveCityId = user?.cityId ?? undefined;
    }

    const bbox = hasGeo ? computeBoundingBox(query.lat!, query.lng!, radiusKm) : undefined;

    const featuredPromise = this.prisma.branch.findMany({
      where: {
        status: BranchStatus.APPROVED,
        isFeatured: true,
        ...(query.cityId ? { cityId: query.cityId } : {}),
        ...(salonType ? { type: salonType } : {}),
      },
      orderBy: [{ ratingAvg: 'desc' }, { reviewsCount: 'desc' }, { createdAt: 'desc' }],
      take: limit,
      include: HOME_SALON_INCLUDE,
    });

    const upcomingBookingsPromise =
      viewer?.role === Role.CUSTOMER
        ? this.prisma.booking.findMany({
            where: {
              customerId: viewer.id,
              status: { in: [BookingStatus.PENDING, BookingStatus.CONFIRMED] },
              endsAt: { gt: now },
            },
            orderBy: [{ startsAt: 'asc' }, { createdAt: 'asc' }],
            take: 5,
            select: {
              id: true,
              bookingCode: true,
              status: true,
              startsAt: true,
              endsAt: true,
              totalDurationMin: true,
              totalPrice: true,
              currency: true,
              branch: {
                select: {
                  id: true,
                  name: true,
                  addressLine: true,
                  timezone: true,
                  brand: {
                    select: {
                      name: true,
                      logo: { select: { key: true } },
                    },
                  },
                  images: {
                    orderBy: { sortOrder: 'asc' },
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
              items: {
                orderBy: [{ sortOrder: 'asc' }],
                select: {
                  id: true,
                  serviceId: true,
                  dealId: true,
                  itemName: true,
                  unitPrice: true,
                  durationMin: true,
                },
              },
            },
          })
        : Promise.resolve([]);

    const nearbyPromise = hasGeo
      ? this.prisma.branch
          .findMany({
            where: {
              status: BranchStatus.APPROVED,
              ...(query.cityId ? { cityId: query.cityId } : {}),
              ...(salonType ? { type: salonType } : {}),
              latitude: { gte: bbox!.minLat, lte: bbox!.maxLat },
              longitude: { gte: bbox!.minLng, lte: bbox!.maxLng },
            },
            orderBy: [{ ratingAvg: 'desc' }, { reviewsCount: 'desc' }],
            take: NEARBY_CANDIDATE_CAP,
            include: HOME_SALON_INCLUDE,
          })
          .then((candidates) =>
            candidates
              .filter(
                (b): b is HomeSalonRow & { latitude: number; longitude: number } =>
                  b.latitude !== null && b.longitude !== null,
              )
              .map((b) => ({
                branch: b,
                distanceKm: haversineDistanceKm(query.lat!, query.lng!, b.latitude, b.longitude),
              }))
              .filter((entry) => entry.distanceKm <= radiusKm)
              .sort((a, b) => {
                if (a.distanceKm !== b.distanceKm) return a.distanceKm - b.distanceKm;
                if (b.branch.ratingAvg !== a.branch.ratingAvg) {
                  return b.branch.ratingAvg - a.branch.ratingAvg;
                }
                return b.branch.reviewsCount - a.branch.reviewsCount;
              })
              .slice(0, limit),
          )
      : this.prisma.branch
          .findMany({
            where: {
              status: BranchStatus.APPROVED,
              ...(effectiveCityId ? { cityId: effectiveCityId } : {}),
              ...(salonType ? { type: salonType } : {}),
            },
            orderBy: [{ ratingAvg: 'desc' }, { reviewsCount: 'desc' }, { createdAt: 'desc' }],
            take: limit,
            include: HOME_SALON_INCLUDE,
          })
          .then((rows) => rows.map((branch) => ({ branch, distanceKm: null as number | null })));

    const popularPromise = this.prisma.branch.findMany({
      where: {
        status: BranchStatus.APPROVED,
        ...(effectiveCityId ? { cityId: effectiveCityId } : {}),
        ...(salonType ? { type: salonType } : {}),
      },
      orderBy: [{ ratingAvg: 'desc' }, { reviewsCount: 'desc' }, { createdAt: 'desc' }],
      take: limit,
      include: HOME_SALON_INCLUDE,
    });

    const unreadNotificationsPromise = viewer
      ? this.prisma.notification.count({
          where: { userId: viewer.id, readAt: null },
        })
      : Promise.resolve(0);

    const savedSalonsCountPromise = viewer
      ? this.prisma.savedSalon.count({
          where: {
            userId: viewer.id,
            branch: { status: BranchStatus.APPROVED },
          },
        })
      : Promise.resolve(0);

    const unreadChatCountPromise =
      viewer?.role === Role.CUSTOMER
        ? this.prisma.conversation
            .aggregate({
              where: { customerId: viewer.id },
              _sum: { customerUnreadCount: true },
            })
            .then((agg) => agg._sum.customerUnreadCount ?? 0)
        : Promise.resolve(0);

    const [
      featuredRows,
      upcomingBookingRows,
      nearbyEntries,
      popularRows,
      unreadNotificationsCount,
      savedSalonsCount,
      unreadChatCount,
    ] = await Promise.all([
      featuredPromise,
      upcomingBookingsPromise,
      nearbyPromise,
      popularPromise,
      unreadNotificationsPromise,
      savedSalonsCountPromise,
      unreadChatCountPromise,
    ]);

    const allBranchIds = [
      ...new Set([
        ...featuredRows.map((b) => b.id),
        ...nearbyEntries.map((e) => e.branch.id),
        ...popularRows.map((b) => b.id),
      ]),
    ];

    let savedBranchIds = new Set<string>();
    if (viewer && allBranchIds.length > 0) {
      const savedRows = await this.prisma.savedSalon.findMany({
        where: {
          userId: viewer.id,
          branchId: { in: allBranchIds },
        },
        select: { branchId: true },
      });
      savedBranchIds = new Set(savedRows.map((row) => row.branchId));
    }

    const mapSalonCard = (branch: HomeSalonRow, distanceKm: number | null) => ({
      id: branch.id,
      branchId: branch.id,
      brandId: branch.brandId,
      brandName: branch.brand.name,
      branchName: branch.name,
      displayName: formatBranchDisplayName(branch.brand.name, branch.name),
      ...formatSalonAudience(branch.type),
      address: branch.addressLine,
      addressLine: branch.addressLine,
      city: branch.city.name,
      cityId: branch.city.id,
      province: branch.city.province,
      latitude: branch.latitude,
      longitude: branch.longitude,
      distanceKm,
      currency: (branch.currency || branch.brand.currency).trim(),
      coverImage: branch.images[0] ? mediaUrl(branch.images[0].media.key) : null,
      coverImageUrl: branch.images[0] ? mediaUrl(branch.images[0].media.key) : null,
      logo: branch.brand.logo ? mediaUrl(branch.brand.logo.key) : null,
      logoUrl: branch.brand.logo ? mediaUrl(branch.brand.logo.key) : null,
      ratingAvg: branch.ratingAvg,
      reviewsCount: branch.reviewsCount,
      isFeatured: branch.isFeatured,
      autoConfirmBookings: branch.autoConfirmBookings,
      isSaved: viewer ? savedBranchIds.has(branch.id) : false,
    });

    const featuredSalons = featuredRows.map((branch) => {
      const dist =
        hasGeo && branch.latitude !== null && branch.longitude !== null
          ? haversineDistanceKm(query.lat!, query.lng!, branch.latitude, branch.longitude)
          : null;
      return mapSalonCard(branch, dist);
    });

    const nearbySalons = nearbyEntries.map((entry) =>
      mapSalonCard(entry.branch, entry.distanceKm),
    );

    const popularSalons = popularRows.map((branch) => {
      const dist =
        hasGeo && branch.latitude !== null && branch.longitude !== null
          ? haversineDistanceKm(query.lat!, query.lng!, branch.latitude, branch.longitude)
          : null;
      return mapSalonCard(branch, dist);
    });

    const upcomingBookings = upcomingBookingRows.map((booking) => {
      const startLocal = getLocalPartsInTimezone(booking.startsAt, booking.branch.timezone);
      const endLocal = getLocalPartsInTimezone(booking.endsAt, booking.branch.timezone);
      const endTime =
        endLocal.minutesFromMidnight === 0 && endLocal.dateStr !== startLocal.dateStr
          ? '24:00'
          : endLocal.timeHHmm;

      return {
        id: booking.id,
        bookingCode: booking.bookingCode,
        status: booking.status,
        date: startLocal.dateStr,
        startTime: startLocal.timeHHmm,
        endTime,
        startsAt: booking.startsAt,
        endsAt: booking.endsAt,
        totalDurationMin: booking.totalDurationMin,
        totalPrice: booking.totalPrice,
        currency: booking.currency.trim(),
        branch: {
          id: booking.branch.id,
          brandName: booking.branch.brand.name,
          branchName: booking.branch.name,
          displayName: formatBranchDisplayName(booking.branch.brand.name, booking.branch.name),
          address: booking.branch.addressLine,
          logoUrl: booking.branch.brand.logo ? mediaUrl(booking.branch.brand.logo.key) : null,
          coverUrl: booking.branch.images[0]
            ? mediaUrl(booking.branch.images[0].media.key)
            : null,
        },
        staff: {
          id: booking.staff.id,
          fullName: booking.staff.fullName,
          title: booking.staff.title,
          avatarUrl: booking.staff.avatar ? mediaUrl(booking.staff.avatar.key) : null,
        },
        servicesSummary: booking.items.map((item) => item.itemName).join(', '),
        items: booking.items,
      };
    });

    return {
      cityId: effectiveCityId ?? null,
      hasUpcomingBookings: upcomingBookings.length > 0,
      upcomingBookings,
      featuredSalons,
      nearbySalons,
      popularSalons,
      unreadNotificationsCount,
      unreadChatCount,
      savedSalonsCount,
    };
  }
}
