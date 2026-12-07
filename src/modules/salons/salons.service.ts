import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  BookingStatus,
  BranchStatus,
  MediaPurpose,
  PostStatus,
  Prisma,
  ReviewStatus,
  Role,
  Weekday,
} from '@prisma/client';
import { mediaUrl } from '../../common/utils/media-url.util';
import { formatSalonAudience } from '../../common/utils/salon-audience.util';
import {
  formatMinutesToTime,
  getLocalDateString,
  getWeekdayForDateString,
  localDateTimeToUtc,
} from '../../common/utils/time.util';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { AuthUser } from '../auth/interfaces/jwt-payload.interface';
import {
  buildActiveDealWhere,
  buildBranchDealWhere,
  computeDiscountedPrice,
  formatDealSummary,
} from '../catalog/catalog.util';
import { AvailableNowSalonsQueryDto } from './dto/available-now-salons-query.dto';
import { ExploreSalonsQueryDto } from './dto/explore-salons-query.dto';
import { ListBranchCatalogQueryDto } from './dto/list-branch-catalog-query.dto';
import { ListBranchDealsQueryDto } from './dto/list-branch-deals-query.dto';
import { ListBranchServicesQueryDto } from './dto/list-branch-services-query.dto';
import { ListSavedSalonsQueryDto } from './dto/list-saved-salons-query.dto';
import { computeBoundingBox, GeoBoundingBox, haversineDistanceKm } from './geo.util';

const MARKET_INSIGHTS_TTL_SECONDS = 60;
const GEO_CANDIDATE_CAP = 2000;
const INSIGHTS_BRANCH_CAP = 1000;
const AVAILABLE_NOW_CANDIDATE_CAP = 100;

const WEEKDAY_ORDER: Record<Weekday, number> = {
  MONDAY: 0,
  TUESDAY: 1,
  WEDNESDAY: 2,
  THURSDAY: 3,
  FRIDAY: 4,
  SATURDAY: 5,
  SUNDAY: 6,
};

export interface MarketInsights {
  topCategory: { id: string; name: string; slug: string } | null;
  activeDealsCount: number;
  specialties: Array<{ id: string; name: string; slug: string; salonsCount: number }>;
}

const EXPLORE_BRANCH_INCLUDE = {
  city: { select: { id: true, name: true, province: true } },
  brand: {
    select: {
      id: true,
      name: true,
      currency: true,
      verifiedAt: true,
      logo: { select: { key: true } },
    },
  },
  images: {
    orderBy: { sortOrder: 'asc' as const },
    take: 1,
    include: { media: { select: { key: true } } },
  },
  serviceOverrides: {
    where: { isAvailable: false },
    select: { serviceId: true },
  },
} as const satisfies Prisma.BranchInclude;

type ExploreBranchRow = Prisma.BranchGetPayload<{ include: typeof EXPLORE_BRANCH_INCLUDE }>;

type RelatedPostPreviewRow = {
  id: string;
  caption: string;
  media: Array<{
    media: { key: string; purpose: MediaPurpose };
    thumbnail: { key: string } | null;
  }>;
};

@Injectable()
export class SalonsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  // ---------------------------------------------------------------------------
  // GET /api/v1/salons/explore
  // ---------------------------------------------------------------------------

  async exploreSalons(query: ExploreSalonsQueryDto, viewer?: AuthUser) {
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
    const effectiveSort = query.sort ?? (hasGeo ? 'nearest' : 'rating');
    const now = new Date();
    const activeDealWhere = buildActiveDealWhere(now);
    const bbox = hasGeo ? computeBoundingBox(query.lat!, query.lng!, radiusKm) : undefined;

    const andFilters: Prisma.BranchWhereInput[] = [];

    if (query.excludeOwn && viewer) {
      andFilters.push({ brand: { ownerId: { not: viewer.id } } });
    }

    if (query.categoryId) {
      andFilters.push({
        brand: {
          services: {
            some: {
              isActive: true,
              OR: [{ categoryId: query.categoryId }, { subcategoryId: query.categoryId }],
            },
          },
        },
      });
    }

    if (query.hasDeals) {
      andFilters.push({
        OR: [
          { dealBranches: { some: { deal: activeDealWhere } } },
          {
            brand: {
              deals: {
                some: {
                  ...activeDealWhere,
                  branches: { none: {} },
                },
              },
            },
          },
        ],
      });
    }

    if (query.search) {
      andFilters.push({
        OR: [
          { name: { contains: query.search, mode: 'insensitive' } },
          { addressLine: { contains: query.search, mode: 'insensitive' } },
          { brand: { name: { contains: query.search, mode: 'insensitive' } } },
          {
            staffMembers: {
              some: {
                deletedAt: null,
                isOnline: true,
                OR: [
                  { fullName: { contains: query.search, mode: 'insensitive' } },
                  { title: { contains: query.search, mode: 'insensitive' } },
                ],
              },
            },
          },
          {
            brand: {
              services: {
                some: {
                  isActive: true,
                  name: { contains: query.search, mode: 'insensitive' },
                },
              },
            },
          },
          {
            dealBranches: {
              some: {
                deal: {
                  ...activeDealWhere,
                  name: { contains: query.search, mode: 'insensitive' },
                },
              },
            },
          },
          {
            brand: {
              deals: {
                some: {
                  ...activeDealWhere,
                  branches: { none: {} },
                  name: { contains: query.search, mode: 'insensitive' },
                },
              },
            },
          },
        ],
      });
    }

    const salonType = query.type ?? query.gender;

    const where: Prisma.BranchWhereInput = {
      status: BranchStatus.APPROVED,
      ...(query.cityId ? { cityId: query.cityId } : {}),
      ...(salonType ? { type: salonType } : {}),
      ...(query.featuredOnly ? { isFeatured: true } : {}),
      ...(bbox
        ? {
            latitude: { gte: bbox.minLat, lte: bbox.maxLat },
            longitude: { gte: bbox.minLng, lte: bbox.maxLng },
          }
        : {}),
      ...(andFilters.length ? { AND: andFilters } : {}),
    };

    const insightsPromise = this.getMarketInsights({
      cityId: query.cityId,
      lat: query.lat,
      lng: query.lng,
      radiusKm,
      bbox,
      now,
    });

    let total = 0;
    let orderedBranches: ExploreBranchRow[] = [];
    const distanceByBranchId = new Map<string, number>();
    const needsOverrideCheck = Boolean(query.categoryId || query.search);

    if (hasGeo) {
      const candidates = await this.prisma.branch.findMany({
        where,
        select: {
          id: true,
          brandId: true,
          name: true,
          addressLine: true,
          latitude: true,
          longitude: true,
          isFeatured: true,
          ratingAvg: true,
          reviewsCount: true,
          createdAt: true,
          brand: { select: { name: true } },
          serviceOverrides: {
            where: { isAvailable: false },
            select: { serviceId: true },
          },
        },
        orderBy: [{ ratingAvg: 'desc' }, { reviewsCount: 'desc' }],
        take: GEO_CANDIDATE_CAP,
      });

      let withinRadius = candidates
        .filter((c): c is typeof c & { latitude: number; longitude: number } =>
          c.latitude !== null && c.longitude !== null,
        )
        .map((c) => ({
          ...c,
          distanceKm: haversineDistanceKm(query.lat!, query.lng!, c.latitude, c.longitude),
        }))
        .filter((c) => c.distanceKm <= radiusKm);

      if (needsOverrideCheck && withinRadius.length > 0) {
        withinRadius = await this.filterCandidatesByBranchAvailability(withinRadius, {
          categoryId: query.categoryId,
          search: query.search,
          activeDealWhere,
        });
      }

      withinRadius.sort((a, b) => {
        if (effectiveSort === 'featured') {
          if (a.isFeatured !== b.isFeatured) return a.isFeatured ? -1 : 1;
          if (b.ratingAvg !== a.ratingAvg) return b.ratingAvg - a.ratingAvg;
          if (b.reviewsCount !== a.reviewsCount) return b.reviewsCount - a.reviewsCount;
          return a.distanceKm - b.distanceKm;
        }
        if (effectiveSort === 'nearest') {
          if (a.distanceKm !== b.distanceKm) return a.distanceKm - b.distanceKm;
          if (b.ratingAvg !== a.ratingAvg) return b.ratingAvg - a.ratingAvg;
          return b.reviewsCount - a.reviewsCount;
        }
        if (effectiveSort === 'popular') {
          if (b.reviewsCount !== a.reviewsCount) return b.reviewsCount - a.reviewsCount;
          if (b.ratingAvg !== a.ratingAvg) return b.ratingAvg - a.ratingAvg;
          return a.distanceKm - b.distanceKm;
        }
        // rating
        if (b.ratingAvg !== a.ratingAvg) return b.ratingAvg - a.ratingAvg;
        if (b.reviewsCount !== a.reviewsCount) return b.reviewsCount - a.reviewsCount;
        return a.distanceKm - b.distanceKm;
      });

      total = withinRadius.length;
      const pageSlice = withinRadius.slice(query.skip, query.skip + query.limit);
      const pageIds = pageSlice.map((c) => c.id);
      for (const item of pageSlice) {
        distanceByBranchId.set(item.id, item.distanceKm);
      }

      if (pageIds.length > 0) {
        const fetched = await this.prisma.branch.findMany({
          where: { id: { in: pageIds } },
          include: EXPLORE_BRANCH_INCLUDE,
        });
        const byId = new Map(fetched.map((b) => [b.id, b]));
        orderedBranches = pageIds
          .map((id) => byId.get(id))
          .filter((b): b is ExploreBranchRow => b !== undefined);
      }
    } else {
      const orderBy: Prisma.BranchOrderByWithRelationInput[] =
        effectiveSort === 'featured'
          ? [{ isFeatured: 'desc' }, { ratingAvg: 'desc' }, { reviewsCount: 'desc' }, { createdAt: 'desc' }]
          : effectiveSort === 'popular'
            ? [{ reviewsCount: 'desc' }, { ratingAvg: 'desc' }, { createdAt: 'desc' }]
            : [{ ratingAvg: 'desc' }, { reviewsCount: 'desc' }, { createdAt: 'desc' }];

      if (needsOverrideCheck) {
        const candidates = await this.prisma.branch.findMany({
          where,
          orderBy,
          select: {
            id: true,
            brandId: true,
            name: true,
            addressLine: true,
            brand: { select: { name: true } },
            serviceOverrides: {
              where: { isAvailable: false },
              select: { serviceId: true },
            },
          },
          take: GEO_CANDIDATE_CAP,
        });

        const filtered = await this.filterCandidatesByBranchAvailability(candidates, {
          categoryId: query.categoryId,
          search: query.search,
          activeDealWhere,
        });

        total = filtered.length;
        const pageIds = filtered.slice(query.skip, query.skip + query.limit).map((c) => c.id);

        if (pageIds.length > 0) {
          const fetched = await this.prisma.branch.findMany({
            where: { id: { in: pageIds } },
            include: EXPLORE_BRANCH_INCLUDE,
          });
          const byId = new Map(fetched.map((b) => [b.id, b]));
          orderedBranches = pageIds
            .map((id) => byId.get(id))
            .filter((b): b is ExploreBranchRow => b !== undefined);
        }
      } else {
        const [count, rows] = await this.prisma.$transaction([
          this.prisma.branch.count({ where }),
          this.prisma.branch.findMany({
            where,
            orderBy,
            skip: query.skip,
            take: query.limit,
            include: EXPLORE_BRANCH_INCLUDE,
          }),
        ]);

        total = count;
        orderedBranches = rows;
      }
    }

    // Batch-fetch services, deals & saved status for all brands/branches on this page (zero N+1)
    const uniqueBrandIds = [...new Set(orderedBranches.map((b) => b.brandId))];
    const pageBranchIds = orderedBranches.map((b) => b.id);
    const [brandServices, brandDeals, savedSalonRows, marketInsights] = await Promise.all([
      uniqueBrandIds.length
        ? this.prisma.service.findMany({
            where: { brandId: { in: uniqueBrandIds }, isActive: true },
            orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
            select: { id: true, brandId: true, name: true },
          })
        : Promise.resolve([]),
      uniqueBrandIds.length
        ? this.prisma.deal.findMany({
            where: { brandId: { in: uniqueBrandIds }, ...activeDealWhere },
            orderBy: [{ isFeatured: 'desc' }, { sortOrder: 'asc' }, { createdAt: 'desc' }],
            select: {
              id: true,
              brandId: true,
              name: true,
              description: true,
              discountedPrice: true,
              branches: { select: { branchId: true } },
              items: {
                orderBy: { sortOrder: 'asc' },
                select: {
                  service: { select: { name: true, price: true, durationMin: true } },
                },
              },
            },
          })
        : Promise.resolve([]),
      viewer && pageBranchIds.length > 0
        ? this.prisma.savedSalon.findMany({
            where: {
              userId: viewer.id,
              branchId: { in: pageBranchIds },
            },
            select: { branchId: true },
          })
        : Promise.resolve([]),
      insightsPromise,
    ]);

    const savedBranchIds = new Set(savedSalonRows.map((row) => row.branchId));

    const servicesByBrand = new Map<string, Array<{ id: string; name: string }>>();
    for (const s of brandServices) {
      const list = servicesByBrand.get(s.brandId);
      if (list) list.push({ id: s.id, name: s.name });
      else servicesByBrand.set(s.brandId, [{ id: s.id, name: s.name }]);
    }

    type BrandDealLite = (typeof brandDeals)[number];
    const dealsByBrand = new Map<string, BrandDealLite[]>();
    for (const d of brandDeals) {
      const list = dealsByBrand.get(d.brandId);
      if (list) list.push(d);
      else dealsByBrand.set(d.brandId, [d]);
    }

    const data = orderedBranches.map((branch) => {
      const unavailableIds = new Set(branch.serviceOverrides.map((o) => o.serviceId));
      const availableServices = (servicesByBrand.get(branch.brandId) ?? []).filter(
        (s) => !unavailableIds.has(s.id),
      );

      const applicableDeals = (dealsByBrand.get(branch.brandId) ?? []).filter(
        (d) =>
          d.branches.length === 0 || d.branches.some((db) => db.branchId === branch.id),
      );

      const featuredPackages = applicableDeals.slice(0, 2).map((d) => {
        const summary = formatDealSummary(
          { description: d.description, discountedPrice: d.discountedPrice },
          d.items.map((i) => i.service),
        );
        return {
          id: d.id,
          name: d.name,
          description: summary.description,
          originalPrice: summary.originalPrice,
          discountedPrice: summary.discountedPrice,
          savingsPercent: summary.savingsPercent,
        };
      });

      const displayName = branch.name ? `${branch.brand.name} – ${branch.name}` : branch.brand.name;

      return {
        id: branch.id,
        brandId: branch.brandId,
        name: branch.name,
        displayName,
        ...formatSalonAudience(branch.type),
        addressLine: branch.addressLine,
        city: branch.city.name,
        cityId: branch.city.id,
        province: branch.city.province,
        latitude: branch.latitude,
        longitude: branch.longitude,
        distanceKm: distanceByBranchId.get(branch.id) ?? null,
        currency: branch.currency || branch.brand.currency,
        coverImageUrl: branch.images[0] ? mediaUrl(branch.images[0].media.key) : null,
        logoUrl: branch.brand.logo ? mediaUrl(branch.brand.logo.key) : null,
        ratingAvg: branch.ratingAvg,
        reviewsCount: branch.reviewsCount,
        isFeatured: branch.isFeatured,
        autoConfirmBookings: branch.autoConfirmBookings,
        isSaved: viewer ? savedBranchIds.has(branch.id) : false,
        activeDealsCount: applicableDeals.length,
        activeServicesCount: availableServices.length,
        featuredPackages,
        servicesOffered: {
          items: availableServices.slice(0, 4).map((s) => s.name),
          totalCount: availableServices.length,
        },
      };
    });

    return {
      total,
      page: query.page,
      limit: query.limit,
      totalPages: Math.ceil(total / query.limit),
      marketInsights,
      data,
    };
  }

  // ---------------------------------------------------------------------------
  // GET /api/v1/salons/available-now (INSTANT Book Now — Zero N+1)
  // ---------------------------------------------------------------------------

  async listAvailableNowSalons(query: AvailableNowSalonsQueryDto, viewer?: AuthUser) {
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
    const withinMinutes = query.withinMinutes ?? 120;
    const durationMin = query.durationMin ?? 30;
    const salonType = query.type ?? query.gender;
    const now = new Date();
    const windowEnd = new Date(now.getTime() + withinMinutes * 60_000);
    const maxEndUtc = new Date(windowEnd.getTime() + durationMin * 60_000);
    const bbox = hasGeo ? computeBoundingBox(query.lat!, query.lng!, radiusKm) : undefined;

    const where: Prisma.BranchWhereInput = {
      status: BranchStatus.APPROVED,
      ...(query.cityId ? { cityId: query.cityId } : {}),
      ...(salonType ? { type: salonType } : {}),
      ...(bbox
        ? {
            latitude: { gte: bbox.minLat, lte: bbox.maxLat },
            longitude: { gte: bbox.minLng, lte: bbox.maxLng },
          }
        : {}),
      ...(query.categoryId
        ? {
            brand: {
              services: {
                some: {
                  isActive: true,
                  OR: [{ categoryId: query.categoryId }, { subcategoryId: query.categoryId }],
                },
              },
            },
          }
        : {}),
    };

    const rawCandidates = await this.prisma.branch.findMany({
      where,
      orderBy: [{ isFeatured: 'desc' }, { ratingAvg: 'desc' }, { reviewsCount: 'desc' }],
      take: AVAILABLE_NOW_CANDIDATE_CAP,
      include: {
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
          orderBy: { sortOrder: 'asc' },
          take: 1,
          include: { media: { select: { key: true } } },
        },
        hours: {
          select: { day: true, opensAtMin: true, closesAtMin: true },
        },
        ...(query.categoryId
          ? {
              serviceOverrides: {
                where: { isAvailable: false },
                select: { serviceId: true },
              },
            }
          : {}),
      },
    });

    const distanceByBranchId = new Map<string, number>();
    let candidates = rawCandidates;

    if (hasGeo) {
      candidates = rawCandidates.filter((b) => {
        if (b.latitude === null || b.longitude === null) return false;
        const dist = haversineDistanceKm(query.lat!, query.lng!, b.latitude, b.longitude);
        if (dist <= radiusKm) {
          distanceByBranchId.set(b.id, dist);
          return true;
        }
        return false;
      });
    }

    if (query.categoryId && candidates.length > 0) {
      const brandIds = [...new Set(candidates.map((c) => c.brandId))];
      const catServices = await this.prisma.service.findMany({
        where: {
          brandId: { in: brandIds },
          isActive: true,
          OR: [{ categoryId: query.categoryId }, { subcategoryId: query.categoryId }],
        },
        select: { id: true, brandId: true },
      });
      const catServiceIdsByBrand = new Map<string, string[]>();
      for (const s of catServices) {
        const list = catServiceIdsByBrand.get(s.brandId) ?? [];
        list.push(s.id);
        catServiceIdsByBrand.set(s.brandId, list);
      }
      candidates = candidates.filter((c) => {
        const brandServiceIds = catServiceIdsByBrand.get(c.brandId) ?? [];
        if (brandServiceIds.length === 0) return false;
        const disabled = new Set(
          ('serviceOverrides' in c && Array.isArray(c.serviceOverrides)
            ? c.serviceOverrides
            : []
          ).map((o: { serviceId: string }) => o.serviceId),
        );
        return brandServiceIds.some((sid) => !disabled.has(sid));
      });
    }

    if (candidates.length === 0) {
      return {
        items: [],
        meta: {
          total: 0,
          page: query.page,
          limit: query.limit,
          totalPages: 0,
        },
      };
    }

    const branchIds = candidates.map((b) => b.id);
    const localDatesSet = new Set<string>();
    const branchDatesMap = new Map<string, string[]>();

    for (const branch of candidates) {
      const startDateStr = getLocalDateString(now, branch.timezone);
      const endDateStr = getLocalDateString(windowEnd, branch.timezone);
      const dates = startDateStr === endDateStr ? [startDateStr] : [startDateStr, endDateStr];
      branchDatesMap.set(branch.id, dates);
      for (const d of dates) localDatesSet.add(d);
    }

    const maxBufferMs =
      Math.max(0, ...candidates.map((b) => b.bookingBufferMin ?? 0)) * 60_000;
    const bookingLookbackMs = Math.max(60 * 60_000, maxBufferMs);

    const [holidays, staffRows, timeOffRows, bookingRows, savedRows] = await Promise.all([
      this.prisma.branchHoliday.findMany({
        where: {
          branchId: { in: branchIds },
          date: { in: [...localDatesSet] },
        },
        select: {
          branchId: true,
          date: true,
          isFullDay: true,
          closedFromMinute: true,
          closedToMinute: true,
        },
      }),
      this.prisma.staff.findMany({
        where: {
          branchId: { in: branchIds },
          isOnline: true,
          deletedAt: null,
        },
        select: { id: true, branchId: true },
      }),
      this.prisma.staffTimeOff.findMany({
        where: {
          branchId: { in: branchIds },
          startsAt: { lt: maxEndUtc },
          endsAt: { gt: now },
        },
        select: { staffId: true, startsAt: true, endsAt: true },
      }),
      this.prisma.booking.findMany({
        where: {
          branchId: { in: branchIds },
          status: { in: [BookingStatus.PENDING, BookingStatus.CONFIRMED] },
          startsAt: { lt: new Date(maxEndUtc.getTime() + maxBufferMs) },
          endsAt: { gt: new Date(now.getTime() - bookingLookbackMs) },
        },
        select: { staffId: true, branchId: true, startsAt: true, endsAt: true },
      }),
      viewer
        ? this.prisma.savedSalon.findMany({
            where: {
              userId: viewer.id,
              branchId: { in: branchIds },
            },
            select: { branchId: true },
          })
        : Promise.resolve([]),
    ]);

    const holidaysByBranchDate = new Map<string, typeof holidays>();
    for (const h of holidays) {
      const key = `${h.branchId}:${h.date}`;
      const list = holidaysByBranchDate.get(key) ?? [];
      list.push(h);
      holidaysByBranchDate.set(key, list);
    }

    const staffByBranch = new Map<string, string[]>();
    for (const s of staffRows) {
      const list = staffByBranch.get(s.branchId) ?? [];
      list.push(s.id);
      staffByBranch.set(s.branchId, list);
    }

    const timeOffsByStaff = new Map<string, Array<{ startsAt: Date; endsAt: Date }>>();
    for (const t of timeOffRows) {
      const list = timeOffsByStaff.get(t.staffId) ?? [];
      list.push({ startsAt: t.startsAt, endsAt: t.endsAt });
      timeOffsByStaff.set(t.staffId, list);
    }

    const bookingsByStaff = new Map<string, Array<{ startsAt: Date; endsAt: Date }>>();
    for (const b of bookingRows) {
      const list = bookingsByStaff.get(b.staffId) ?? [];
      list.push({ startsAt: b.startsAt, endsAt: b.endsAt });
      bookingsByStaff.set(b.staffId, list);
    }

    const savedBranchIds = new Set(savedRows.map((row) => row.branchId));

    const matched: Array<{
      branch: (typeof candidates)[number];
      distanceKm: number | null;
      nextSlotStartMs: number;
      nextAvailableSlot: {
        date: string;
        startTime: string;
        endTime: string;
        startsAt: string;
        endsAt: string;
        availableStaffCount: number;
      };
    }> = [];

    for (const branch of candidates) {
      const branchStaffIds = staffByBranch.get(branch.id);
      if (!branchStaffIds || branchStaffIds.length === 0) continue;

      const hoursByDay = new Map(branch.hours.map((h) => [h.day, h]));
      if (hoursByDay.size === 0) continue;

      const bufferMs = (branch.bookingBufferMin ?? 0) * 60_000;
      const busyByStaff = new Map<string, Array<{ startsAt: Date; endsAt: Date }>>();
      for (const sid of branchStaffIds) {
        const intervals: Array<{ startsAt: Date; endsAt: Date }> = [];
        const staffBookings = bookingsByStaff.get(sid);
        if (staffBookings) {
          for (const bk of staffBookings) {
            intervals.push({
              startsAt: bufferMs > 0 ? new Date(bk.startsAt.getTime() - bufferMs) : bk.startsAt,
              endsAt: bufferMs > 0 ? new Date(bk.endsAt.getTime() + bufferMs) : bk.endsAt,
            });
          }
        }
        const staffOffs = timeOffsByStaff.get(sid);
        if (staffOffs) {
          for (const off of staffOffs) {
            intervals.push(off);
          }
        }
        if (intervals.length > 0) {
          busyByStaff.set(sid, intervals);
        }
      }

      const candidateDates = branchDatesMap.get(branch.id) ?? [];
      let foundSlot: {
        date: string;
        startTime: string;
        endTime: string;
        startsAt: string;
        endsAt: string;
        availableStaffCount: number;
      } | null = null;
      let foundStartMs = 0;

      for (const dateStr of candidateDates) {
        const weekday = getWeekdayForDateString(dateStr);
        const hours = hoursByDay.get(weekday);
        if (!hours) continue;

        const dayHolidays = holidaysByBranchDate.get(`${branch.id}:${dateStr}`) ?? [];
        if (dayHolidays.some((h) => h.isFullDay)) continue;

        const partialHolidays = dayHolidays.filter(
          (h): h is typeof h & { closedFromMinute: number; closedToMinute: number } =>
            !h.isFullDay && h.closedFromMinute !== null && h.closedToMinute !== null,
        );

        const firstAlignedMin = Math.ceil(hours.opensAtMin / 30) * 30;
        for (
          let slotStartMin = firstAlignedMin;
          slotStartMin + durationMin <= hours.closesAtMin;
          slotStartMin += 30
        ) {
          const slotEndMin = slotStartMin + durationMin;
          const blockedByHoliday = partialHolidays.some(
            (h) => h.closedFromMinute < slotEndMin && h.closedToMinute > slotStartMin,
          );
          if (blockedByHoliday) continue;

          const slotStartUtc = localDateTimeToUtc(dateStr, slotStartMin, branch.timezone);
          if (slotStartUtc <= now) continue;
          if (slotStartUtc > windowEnd) break;

          const slotEndUtc = new Date(slotStartUtc.getTime() + durationMin * 60_000);

          let availableStaffCount = 0;
          for (const sid of branchStaffIds) {
            const intervals = busyByStaff.get(sid);
            const hasOverlap =
              intervals?.some((b) => b.startsAt < slotEndUtc && b.endsAt > slotStartUtc) ?? false;
            if (!hasOverlap) {
              availableStaffCount += 1;
            }
          }

          if (availableStaffCount > 0) {
            foundStartMs = slotStartUtc.getTime();
            foundSlot = {
              date: dateStr,
              startTime: formatMinutesToTime(slotStartMin),
              endTime: formatMinutesToTime(slotEndMin),
              startsAt: slotStartUtc.toISOString(),
              endsAt: slotEndUtc.toISOString(),
              availableStaffCount,
            };
            break;
          }
        }

        if (foundSlot) break;
      }

      if (foundSlot) {
        matched.push({
          branch,
          distanceKm: distanceByBranchId.get(branch.id) ?? null,
          nextSlotStartMs: foundStartMs,
          nextAvailableSlot: foundSlot,
        });
      }
    }

    matched.sort((a, b) => {
      if (hasGeo) {
        const distDiff = (a.distanceKm ?? Infinity) - (b.distanceKm ?? Infinity);
        if (distDiff !== 0) return distDiff;
      }
      if (a.nextSlotStartMs !== b.nextSlotStartMs) {
        return a.nextSlotStartMs - b.nextSlotStartMs;
      }
      if (b.branch.ratingAvg !== a.branch.ratingAvg) {
        return b.branch.ratingAvg - a.branch.ratingAvg;
      }
      return b.branch.reviewsCount - a.branch.reviewsCount;
    });

    const total = matched.length;
    const pageSlice = matched.slice(query.skip, query.skip + query.limit);

    const items = pageSlice.map(({ branch, distanceKm, nextAvailableSlot }) => {
      const displayName = branch.name ? `${branch.brand.name} – ${branch.name}` : branch.brand.name;
      return {
        id: branch.id,
        brandName: branch.brand.name,
        branchName: branch.name,
        displayName,
        address: branch.addressLine,
        city: branch.city.name,
        coverImage: branch.images[0] ? mediaUrl(branch.images[0].media.key) : null,
        logo: branch.brand.logo ? mediaUrl(branch.brand.logo.key) : null,
        ratingAvg: branch.ratingAvg,
        reviewsCount: branch.reviewsCount,
        isFeatured: branch.isFeatured,
        ...formatSalonAudience(branch.type),
        distanceKm,
        isSaved: viewer ? savedBranchIds.has(branch.id) : false,
        nextAvailableSlot,
      };
    });

    return {
      items,
      meta: {
        total,
        page: query.page,
        limit: query.limit,
        totalPages: Math.ceil(total / query.limit),
      },
    };
  }

  // ---------------------------------------------------------------------------
  // POST /api/v1/salons/:branchId/save & GET /api/v1/salons/saved
  // ---------------------------------------------------------------------------

  async toggleSaveSalon(branchId: string, userId: string) {
    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
      select: { id: true, status: true },
    });

    if (!branch || branch.status !== BranchStatus.APPROVED) {
      throw new NotFoundException({
        code: 'SALON_NOT_FOUND',
        message: 'Salon branch not found',
      });
    }

    let saved = false;
    const deleted = await this.prisma.savedSalon.deleteMany({
      where: { userId, branchId },
    });

    if (deleted.count > 0) {
      saved = false;
    } else {
      try {
        await this.prisma.savedSalon.create({
          data: { userId, branchId },
        });
        saved = true;
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
          saved = true;
        } else {
          throw err;
        }
      }
    }

    const savedSalonsCount = await this.prisma.savedSalon.count({
      where: {
        userId,
        branch: { status: BranchStatus.APPROVED },
      },
    });

    return {
      branchId,
      saved,
      savedSalonsCount,
    };
  }

  async listSavedSalons(userId: string, query: ListSavedSalonsQueryDto) {
    const hasLat = query.lat !== undefined;
    const hasLng = query.lng !== undefined;
    if (hasLat !== hasLng) {
      throw new BadRequestException({
        code: 'INVALID_COORDINATES',
        message: 'Both lat and lng must be provided together',
      });
    }
    const hasGeo = hasLat && hasLng;

    const where: Prisma.SavedSalonWhereInput = {
      userId,
      branch: { status: BranchStatus.APPROVED },
    };

    const [total, rows] = await this.prisma.$transaction([
      this.prisma.savedSalon.count({ where }),
      this.prisma.savedSalon.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }],
        skip: query.skip,
        take: query.limit,
        include: {
          branch: {
            include: {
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
                orderBy: { sortOrder: 'asc' },
                take: 1,
                include: { media: { select: { key: true } } },
              },
            },
          },
        },
      }),
    ]);

    const data = rows.map((row) => {
      const b = row.branch;
      const distanceKm =
        hasGeo && b.latitude !== null && b.longitude !== null
          ? haversineDistanceKm(query.lat!, query.lng!, b.latitude, b.longitude)
          : null;
      const displayName = b.name ? `${b.brand.name} – ${b.name}` : b.brand.name;

      return {
        branchId: b.id,
        brandId: b.brandId,
        brandName: b.brand.name,
        branchName: b.name,
        displayName,
        ...formatSalonAudience(b.type),
        address: b.addressLine,
        city: b.city.name,
        cityId: b.city.id,
        province: b.city.province,
        coverImage: b.images[0] ? mediaUrl(b.images[0].media.key) : null,
        logo: b.brand.logo ? mediaUrl(b.brand.logo.key) : null,
        ratingAvg: b.ratingAvg,
        reviewsCount: b.reviewsCount,
        isFeatured: b.isFeatured,
        distanceKm,
        isSaved: true,
        savedAt: row.createdAt,
      };
    });

    return {
      total,
      page: query.page,
      limit: query.limit,
      totalPages: Math.ceil(total / query.limit),
      data,
    };
  }

  // ---------------------------------------------------------------------------
  // GET /api/v1/salons/:branchId (Full Salon Profile)
  // ---------------------------------------------------------------------------

  async getSalonProfile(branchId: string, viewer?: AuthUser) {
    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
      include: {
        city: { select: { id: true, name: true, province: true } },
        brand: {
          select: {
            id: true,
            ownerId: true,
            name: true,
            bio: true,
            currency: true,
            verifiedAt: true,
            logo: { select: { key: true } },
          },
        },
        images: {
          orderBy: { sortOrder: 'asc' },
          include: { media: { select: { id: true, key: true } } },
        },
        hours: true,
        serviceOverrides: true,
      },
    });

    this.assertBranchVisible(branch, viewer);

    const now = new Date();
    const unavailableIds = branch.serviceOverrides
      .filter((o) => !o.isAvailable)
      .map((o) => o.serviceId);
    const overrideMap = new Map(branch.serviceOverrides.map((o) => [o.serviceId, o]));

    const servicesWhere: Prisma.ServiceWhereInput = {
      brandId: branch.brandId,
      isActive: true,
      ...(unavailableIds.length ? { id: { notIn: unavailableIds } } : {}),
    };

    const dealsWhere: Prisma.DealWhereInput = {
      brandId: branch.brandId,
      ...buildBranchDealWhere(branch.id, now),
    };

    const postsWhere: Prisma.PostWhereInput = {
      branchId: branch.id,
      status: PostStatus.PUBLISHED,
    };

    const reviewsWhere: Prisma.ReviewWhereInput = {
      branchId: branch.id,
      status: ReviewStatus.PUBLISHED,
    };

    const [
      servicesPreviewRows,
      totalServicesCount,
      dealsPreviewRows,
      totalDealsCount,
      recentPostsRows,
      totalPostsCount,
      recentReviewsRows,
      totalReviewsCount,
    ] = await Promise.all([
      this.prisma.service.findMany({
        where: servicesWhere,
        orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
        take: 6,
        include: {
          category: { select: { id: true, name: true, slug: true, icon: true } },
          subcategory: { select: { id: true, name: true, slug: true, icon: true } },
          image: { select: { key: true } },
          _count: {
            select: {
              posts: { where: { branchId: branch.id, status: PostStatus.PUBLISHED } },
            },
          },
        },
      }),
      this.prisma.service.count({ where: servicesWhere }),
      this.prisma.deal.findMany({
        where: dealsWhere,
        orderBy: [{ isFeatured: 'desc' }, { sortOrder: 'asc' }, { createdAt: 'desc' }],
        take: 4,
        include: {
          image: { select: { key: true } },
          items: {
            orderBy: { sortOrder: 'asc' },
            include: {
              service: {
                select: { id: true, name: true, price: true, durationMin: true },
              },
            },
          },
          _count: {
            select: {
              posts: { where: { branchId: branch.id, status: PostStatus.PUBLISHED } },
            },
          },
        },
      }),
      this.prisma.deal.count({ where: dealsWhere }),
      this.prisma.post.findMany({
        where: postsWhere,
        orderBy: { createdAt: 'desc' },
        take: 5,
        select: {
          id: true,
          caption: true,
          likesCount: true,
          savesCount: true,
          createdAt: true,
          service: { select: { id: true, name: true } },
          deal: { select: { id: true, name: true } },
          media: {
            orderBy: { sortOrder: 'asc' },
            select: {
              media: { select: { key: true, purpose: true } },
              thumbnail: { select: { key: true } },
            },
          },
        },
      }),
      this.prisma.post.count({ where: postsWhere }),
      this.prisma.review.findMany({
        where: reviewsWhere,
        orderBy: { createdAt: 'desc' },
        take: 5,
        include: {
          author: {
            select: { id: true, fullName: true, avatar: { select: { key: true } } },
          },
          staff: { select: { id: true, fullName: true, title: true } },
          service: { select: { id: true, name: true } },
          deal: { select: { id: true, name: true } },
        },
      }),
      this.prisma.review.count({ where: reviewsWhere }),
    ]);

    let likedPostIds = new Set<string>();
    let isSaved = false;
    if (viewer) {
      const [likes, savedRow] = await Promise.all([
        recentPostsRows.length > 0
          ? this.prisma.postLike.findMany({
              where: { userId: viewer.id, postId: { in: recentPostsRows.map((p) => p.id) } },
              select: { postId: true },
            })
          : Promise.resolve([]),
        this.prisma.savedSalon.findUnique({
          where: { userId_branchId: { userId: viewer.id, branchId: branch.id } },
          select: { id: true },
        }),
      ]);
      likedPostIds = new Set(likes.map((l) => l.postId));
      isSaved = Boolean(savedRow);
    }

    const currency = branch.currency || branch.brand.currency;
    const displayName = branch.name ? `${branch.brand.name} – ${branch.name}` : branch.brand.name;

    const servicesPreview = servicesPreviewRows.map((s) => {
      const ov = overrideMap.get(s.id);
      const effectivePrice = ov?.priceOverride ?? s.price;
      const effectiveDiscount = ov?.discountPercentOverride ?? s.discountPercent;
      const effectiveDuration = ov?.durationMinOverride ?? s.durationMin;

      return {
        id: s.id,
        name: s.name,
        description: s.description,
        price: effectivePrice,
        discountPercent: effectiveDiscount,
        discountedPrice: computeDiscountedPrice(effectivePrice, effectiveDiscount),
        currency,
        durationMin: effectiveDuration,
        category: s.category,
        subcategory: s.subcategory,
        imageUrl: s.image ? mediaUrl(s.image.key) : null,
        postsCount: s._count.posts,
      };
    });

    const dealsPreview = dealsPreviewRows.map((d) => {
      const items = d.items.map((item) => item.service);
      const pricing = formatDealSummary(
        { description: d.description, discountedPrice: d.discountedPrice },
        items,
      );

      return {
        id: d.id,
        name: d.name,
        description: pricing.description,
        originalPrice: pricing.originalPrice,
        discountedPrice: pricing.discountedPrice,
        savingsAmount: pricing.savingsAmount,
        savingsPercent: pricing.savingsPercent,
        totalDurationMin: pricing.totalDurationMin,
        currency,
        imageUrl: d.image ? mediaUrl(d.image.key) : null,
        isFeatured: d.isFeatured,
        endsAt: d.endsAt,
        services: items.map((s) => ({ id: s.id, name: s.name, durationMin: s.durationMin })),
        postsCount: d._count.posts,
      };
    });

    const recentPosts = recentPostsRows.map((p) => {
      const first = p.media[0];
      const coverUrl = first
        ? mediaUrl(
            first.media.purpose === MediaPurpose.POST_VIDEO && first.thumbnail
              ? first.thumbnail.key
              : first.media.key,
          )
        : null;

      return {
        id: p.id,
        caption: p.caption,
        coverUrl,
        mediaType:
          first?.media.purpose === MediaPurpose.POST_VIDEO ? ('VIDEO' as const) : ('IMAGE' as const),
        mediaCount: p.media.length,
        likesCount: p.likesCount,
        savesCount: p.savesCount,
        service: p.service,
        deal: p.deal,
        viewer: {
          isLiked: viewer ? likedPostIds.has(p.id) : false,
        },
        createdAt: p.createdAt,
      };
    });

    const openingHours = [...branch.hours]
      .sort((a, b) => WEEKDAY_ORDER[a.day] - WEEKDAY_ORDER[b.day])
      .map((h) => ({
        day: h.day,
        opensAt: formatMinutesToTime(h.opensAtMin),
        closesAt: formatMinutesToTime(h.closesAtMin),
      }));

    const recentReviews = recentReviewsRows.map((r) => ({
      id: r.id,
      bookingId: r.bookingId,
      rating: r.rating,
      comment: r.comment,
      staffId: r.staffId,
      staffRating: r.staffRating,
      staffComment: r.staffComment,
      isVerifiedBooking: r.isVerifiedBooking,
      ownerReply: r.ownerReply,
      ownerRepliedAt: r.ownerRepliedAt,
      createdAt: r.createdAt,
      author: {
        id: r.author.id,
        fullName: r.author.fullName,
        avatarUrl: r.author.avatar ? mediaUrl(r.author.avatar.key) : null,
      },
      staff: r.staff,
      service: r.service,
      deal: r.deal,
    }));

    return {
      isSaved,
      branch: {
        id: branch.id,
        brandId: branch.brandId,
        name: branch.name,
        displayName,
        bio: branch.brand.bio,
        ...formatSalonAudience(branch.type),
        phone: branch.phone,
        addressLine: branch.addressLine,
        city: branch.city.name,
        cityId: branch.city.id,
        province: branch.city.province,
        latitude: branch.latitude,
        longitude: branch.longitude,
        timezone: branch.timezone,
        currency,
        logoUrl: branch.brand.logo ? mediaUrl(branch.brand.logo.key) : null,
        ratingAvg: branch.ratingAvg,
        reviewsCount: branch.reviewsCount,
        isFeatured: branch.isFeatured,
        isSaved,
        autoConfirmBookings: branch.autoConfirmBookings,
        verifiedAt: branch.brand.verifiedAt,
      },
      gallery: branch.images.map((img) => ({
        id: img.media.id,
        url: mediaUrl(img.media.key),
        sortOrder: img.sortOrder,
      })),
      servicesPreview,
      totalServicesCount,
      dealsPreview,
      totalDealsCount,
      recentPosts,
      totalPostsCount,
      openingHours,
      timezone: branch.timezone,
      recentReviews,
      totalReviewsCount,
    };
  }

  // ---------------------------------------------------------------------------
  // GET /api/v1/salons/:branchId/catalog (Unified Services & Deals Catalog)
  // ---------------------------------------------------------------------------

  async getBranchCatalog(branchId: string, query: ListBranchCatalogQueryDto) {
    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
      select: {
        id: true,
        brandId: true,
        status: true,
        currency: true,
        brand: { select: { currency: true } },
        serviceOverrides: true,
      },
    });

    if (!branch || branch.status !== BranchStatus.APPROVED) {
      throw new NotFoundException({
        code: 'SALON_NOT_FOUND',
        message: 'Salon branch not found',
      });
    }

    const now = new Date();
    const currency = (branch.currency || branch.brand.currency).trim();
    const unavailableIds = branch.serviceOverrides
      .filter((o) => !o.isAvailable)
      .map((o) => o.serviceId);
    const overrideMap = new Map(branch.serviceOverrides.map((o) => [o.serviceId, o]));

    const includeServices = query.type !== 'deals';
    const includeDeals = query.type !== 'services';

    const serviceSearchFilter: Prisma.ServiceWhereInput = query.search
      ? {
          OR: [
            { name: { contains: query.search, mode: 'insensitive' } },
            { description: { contains: query.search, mode: 'insensitive' } },
          ],
        }
      : {};

    const dealSearchFilter: Prisma.DealWhereInput = query.search
      ? {
          OR: [
            { name: { contains: query.search, mode: 'insensitive' } },
            { description: { contains: query.search, mode: 'insensitive' } },
          ],
        }
      : {};

    const fetchServices = () =>
      this.prisma.service.findMany({
        where: {
          brandId: branch.brandId,
          isActive: true,
          ...(unavailableIds.length ? { id: { notIn: unavailableIds } } : {}),
          ...serviceSearchFilter,
        },
        orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
        include: {
          category: { select: { id: true, name: true, slug: true, icon: true } },
          subcategory: { select: { id: true, name: true, slug: true, icon: true } },
          image: { select: { key: true } },
        },
      });

    const fetchDeals = () =>
      this.prisma.deal.findMany({
        where: {
          brandId: branch.brandId,
          ...buildBranchDealWhere(branch.id, now),
          ...dealSearchFilter,
        },
        orderBy: [{ isFeatured: 'desc' }, { sortOrder: 'asc' }, { createdAt: 'desc' }],
        include: {
          image: { select: { key: true } },
          items: {
            orderBy: { sortOrder: 'asc' },
            include: {
              service: {
                select: {
                  id: true,
                  name: true,
                  price: true,
                  durationMin: true,
                  categoryId: true,
                  subcategoryId: true,
                  category: { select: { id: true, name: true, slug: true, icon: true } },
                },
              },
            },
          },
        },
      });

    const [serviceRows, dealRows, staffAssignments] = await Promise.all([
      includeServices
        ? fetchServices()
        : Promise.resolve<Awaited<ReturnType<typeof fetchServices>>>([]),
      includeDeals
        ? fetchDeals()
        : Promise.resolve<Awaited<ReturnType<typeof fetchDeals>>>([]),
      this.prisma.staffService.findMany({
        where: {
          staff: {
            branchId: branch.id,
            deletedAt: null,
            isOnline: true,
          },
        },
        orderBy: [{ isSpecialty: 'desc' }, { staff: { fullName: 'asc' } }],
        select: {
          serviceId: true,
          staff: {
            select: {
              id: true,
              fullName: true,
              title: true,
              avatar: { select: { key: true } },
            },
          },
        },
      }),
    ]);

    const stylistByServiceId = new Map<
      string,
      { id: string; fullName: string; roleTitle: string; avatarUrl: string | null }
    >();
    for (const row of staffAssignments) {
      if (!stylistByServiceId.has(row.serviceId)) {
        stylistByServiceId.set(row.serviceId, {
          id: row.staff.id,
          fullName: row.staff.fullName,
          roleTitle: row.staff.title,
          avatarUrl: row.staff.avatar ? mediaUrl(row.staff.avatar.key) : null,
        });
      }
    }

    // Build categoryCounts across all items matching `type` + `search` BEFORE `categoryId` filter
    const categoryCountMap = new Map<string, { id: string; name: string; count: number }>();
    const bumpCategory = (cat: { id: string; name: string } | null | undefined) => {
      if (!cat) return;
      const existing = categoryCountMap.get(cat.id);
      if (existing) existing.count += 1;
      else categoryCountMap.set(cat.id, { id: cat.id, name: cat.name, count: 1 });
    };

    for (const s of serviceRows) {
      bumpCategory(s.category);
    }
    for (const d of dealRows) {
      bumpCategory(d.items[0]?.service.category ?? null);
    }

    const totalMatchingBeforeCat = serviceRows.length + dealRows.length;
    const distinctCategoryCounts = [...categoryCountMap.values()].sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count;
      return a.name.localeCompare(b.name);
    });
    const categoryCounts: Array<{ id: string | null; name: string; count: number }> = [
      { id: null, name: 'All', count: totalMatchingBeforeCat },
      ...distinctCategoryCounts,
    ];

    const filteredServices = query.categoryId
      ? serviceRows.filter(
          (s) => s.categoryId === query.categoryId || s.subcategoryId === query.categoryId,
        )
      : serviceRows;

    const filteredDeals = query.categoryId
      ? dealRows.filter((d) =>
          d.items.some(
            (item) =>
              item.service.categoryId === query.categoryId ||
              item.service.subcategoryId === query.categoryId,
          ),
        )
      : dealRows;

    const mappedServices = filteredServices.map((s) => {
      const ov = overrideMap.get(s.id);
      const effectivePrice = ov?.priceOverride ?? s.price;
      const effectiveDiscount = ov?.discountPercentOverride ?? s.discountPercent;
      const effectiveDuration = ov?.durationMinOverride ?? s.durationMin;
      const finalPrice = computeDiscountedPrice(effectivePrice, effectiveDiscount);

      return {
        itemType: 'SERVICE' as const,
        id: s.id,
        name: s.name,
        description: s.description,
        category: s.category,
        durationMin: effectiveDuration,
        price: finalPrice,
        originalPrice: effectivePrice,
        discountPercent: effectiveDiscount,
        image: s.image ? mediaUrl(s.image.key) : null,
        stylistPreview: stylistByServiceId.get(s.id) ?? null,
        validUntil: null as Date | null,
      };
    });

    const mappedDeals = filteredDeals.map((d) => {
      const dealServices = d.items.map((item) => {
        const ov = overrideMap.get(item.service.id);
        return {
          id: item.service.id,
          name: item.service.name,
          price: ov?.priceOverride ?? item.service.price,
          durationMin: ov?.durationMinOverride ?? item.service.durationMin,
          category: item.service.category,
        };
      });

      const pricing = formatDealSummary(
        { description: d.description, discountedPrice: d.discountedPrice },
        dealServices,
      );

      let stylistPreview: {
        id: string;
        fullName: string;
        roleTitle: string;
        avatarUrl: string | null;
      } | null = null;
      for (const ds of dealServices) {
        const found = stylistByServiceId.get(ds.id);
        if (found) {
          stylistPreview = found;
          break;
        }
      }

      return {
        itemType: 'DEAL' as const,
        id: d.id,
        name: d.name,
        description: pricing.description,
        category: dealServices[0]?.category ?? null,
        durationMin: pricing.totalDurationMin > 0 ? pricing.totalDurationMin : 30,
        price: pricing.discountedPrice,
        originalPrice: pricing.originalPrice,
        discountPercent: pricing.savingsPercent,
        image: d.image ? mediaUrl(d.image.key) : null,
        stylistPreview,
        validUntil: d.endsAt,
      };
    });

    const items = [...mappedServices, ...mappedDeals];

    return {
      branchId: branch.id,
      currency,
      totalItems: items.length,
      servicesCount: mappedServices.length,
      dealsCount: mappedDeals.length,
      categoryCounts,
      items,
    };
  }

  // ---------------------------------------------------------------------------
  // GET /api/v1/salons/:branchId/services
  // ---------------------------------------------------------------------------

  async listBranchServices(
    branchId: string,
    query: ListBranchServicesQueryDto,
    viewer?: AuthUser,
  ) {
    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
      include: {
        brand: { select: { ownerId: true, currency: true } },
        serviceOverrides: true,
      },
    });

    this.assertBranchVisible(branch, viewer);

    const unavailableIds = branch.serviceOverrides
      .filter((o) => !o.isAvailable)
      .map((o) => o.serviceId);
    const overrideMap = new Map(branch.serviceOverrides.map((o) => [o.serviceId, o]));

    const where: Prisma.ServiceWhereInput = {
      brandId: branch.brandId,
      isActive: true,
      ...(unavailableIds.length ? { id: { notIn: unavailableIds } } : {}),
      ...(query.categoryId ? { categoryId: query.categoryId } : {}),
      ...(query.subcategoryId ? { subcategoryId: query.subcategoryId } : {}),
      ...(query.search
        ? {
            OR: [
              { name: { contains: query.search, mode: 'insensitive' } },
              { description: { contains: query.search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    const [total, rows] = await this.prisma.$transaction([
      this.prisma.service.count({ where }),
      this.prisma.service.findMany({
        where,
        orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
        skip: query.skip,
        take: query.limit,
        include: {
          category: { select: { id: true, name: true, slug: true, icon: true } },
          subcategory: { select: { id: true, name: true, slug: true, icon: true } },
          image: { select: { key: true } },
          _count: {
            select: {
              posts: { where: { branchId: branch.id, status: PostStatus.PUBLISHED } },
            },
          },
          posts: {
            where: { branchId: branch.id, status: PostStatus.PUBLISHED },
            orderBy: { createdAt: 'desc' },
            take: 2,
            select: {
              id: true,
              caption: true,
              media: {
                orderBy: { sortOrder: 'asc' },
                take: 1,
                select: {
                  media: { select: { key: true, purpose: true } },
                  thumbnail: { select: { key: true } },
                },
              },
            },
          },
        },
      }),
    ]);

    const currency = branch.currency || branch.brand.currency;

    return {
      total,
      page: query.page,
      limit: query.limit,
      totalPages: Math.ceil(total / query.limit),
      data: rows.map((s) => {
        const ov = overrideMap.get(s.id);
        const effectivePrice = ov?.priceOverride ?? s.price;
        const effectiveDiscount = ov?.discountPercentOverride ?? s.discountPercent;
        const effectiveDuration = ov?.durationMinOverride ?? s.durationMin;

        return {
          id: s.id,
          name: s.name,
          description: s.description,
          price: effectivePrice,
          discountPercent: effectiveDiscount,
          discountedPrice: computeDiscountedPrice(effectivePrice, effectiveDiscount),
          currency,
          durationMin: effectiveDuration,
          category: s.category,
          subcategory: s.subcategory,
          imageUrl: s.image ? mediaUrl(s.image.key) : null,
          relatedPostsCount: s._count.posts,
          relatedPostsPreview: s.posts.map((p) => this.mapRelatedPostPreview(p)),
        };
      }),
    };
  }

  // ---------------------------------------------------------------------------
  // GET /api/v1/salons/:branchId/deals
  // ---------------------------------------------------------------------------

  async listBranchDeals(
    branchId: string,
    query: ListBranchDealsQueryDto,
    viewer?: AuthUser,
  ) {
    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
      include: {
        brand: { select: { ownerId: true, currency: true } },
      },
    });

    this.assertBranchVisible(branch, viewer);

    const now = new Date();
    const baseDealWhere = buildBranchDealWhere(branch.id, now);
    const where: Prisma.DealWhereInput = {
      brandId: branch.brandId,
      ...baseDealWhere,
      ...(query.search
        ? {
            AND: [
              ...(Array.isArray(baseDealWhere.AND) ? baseDealWhere.AND : []),
              {
                OR: [
                  { name: { contains: query.search, mode: 'insensitive' } },
                  { description: { contains: query.search, mode: 'insensitive' } },
                ],
              },
            ],
          }
        : {}),
    };

    const [total, rows] = await this.prisma.$transaction([
      this.prisma.deal.count({ where }),
      this.prisma.deal.findMany({
        where,
        orderBy: [{ isFeatured: 'desc' }, { sortOrder: 'asc' }, { createdAt: 'desc' }],
        skip: query.skip,
        take: query.limit,
        include: {
          image: { select: { key: true } },
          items: {
            orderBy: { sortOrder: 'asc' },
            include: {
              service: {
                select: {
                  id: true,
                  name: true,
                  price: true,
                  durationMin: true,
                  image: { select: { key: true } },
                },
              },
            },
          },
          _count: {
            select: {
              posts: { where: { branchId: branch.id, status: PostStatus.PUBLISHED } },
            },
          },
          posts: {
            where: { branchId: branch.id, status: PostStatus.PUBLISHED },
            orderBy: { createdAt: 'desc' },
            take: 2,
            select: {
              id: true,
              caption: true,
              media: {
                orderBy: { sortOrder: 'asc' },
                take: 1,
                select: {
                  media: { select: { key: true, purpose: true } },
                  thumbnail: { select: { key: true } },
                },
              },
            },
          },
        },
      }),
    ]);

    const currency = branch.currency || branch.brand.currency;

    return {
      total,
      page: query.page,
      limit: query.limit,
      totalPages: Math.ceil(total / query.limit),
      data: rows.map((d) => {
        const items = d.items.map((item) => item.service);
        const pricing = formatDealSummary(
          { description: d.description, discountedPrice: d.discountedPrice },
          items,
        );

        return {
          id: d.id,
          name: d.name,
          description: pricing.description,
          originalPrice: pricing.originalPrice,
          discountedPrice: pricing.discountedPrice,
          savingsAmount: pricing.savingsAmount,
          savingsPercent: pricing.savingsPercent,
          totalDurationMin: pricing.totalDurationMin,
          currency,
          imageUrl: d.image ? mediaUrl(d.image.key) : null,
          isFeatured: d.isFeatured,
          startsAt: d.startsAt,
          endsAt: d.endsAt,
          services: items.map((s) => ({
            id: s.id,
            name: s.name,
            price: s.price,
            durationMin: s.durationMin,
            imageUrl: s.image ? mediaUrl(s.image.key) : null,
          })),
          relatedPostsCount: d._count.posts,
          relatedPostsPreview: d.posts.map((p) => this.mapRelatedPostPreview(p)),
        };
      }),
    };
  }

  // ---------------------------------------------------------------------------
  // Private Helpers
  // ---------------------------------------------------------------------------

  private assertBranchVisible<
    T extends { status: BranchStatus; brand: { ownerId: string } },
  >(branch: T | null, viewer?: AuthUser): asserts branch is T {
    if (!branch) {
      throw new NotFoundException({
        code: 'SALON_NOT_FOUND',
        message: 'Salon branch not found',
      });
    }

    const isPublic = branch.status === BranchStatus.APPROVED;
    const isOwner = !!viewer && branch.brand.ownerId === viewer.id;
    const isAdmin = viewer?.role === Role.ADMIN;

    if (!isPublic && !isOwner && !isAdmin) {
      throw new NotFoundException({
        code: 'SALON_NOT_FOUND',
        message: 'Salon branch not found',
      });
    }
  }

  private mapRelatedPostPreview(post: RelatedPostPreviewRow) {
    const first = post.media[0];
    const thumbnailUrl = first
      ? mediaUrl(
          first.media.purpose === MediaPurpose.POST_VIDEO && first.thumbnail
            ? first.thumbnail.key
            : first.media.key,
        )
      : null;

    return {
      id: post.id,
      caption: post.caption,
      thumbnailUrl,
    };
  }

  private async filterCandidatesByBranchAvailability<
    T extends {
      id: string;
      brandId: string;
      name: string | null;
      addressLine: string;
      brand: { name: string };
      serviceOverrides: Array<{ serviceId: string }>;
    },
  >(
    candidates: T[],
    params: {
      categoryId?: string;
      search?: string;
      activeDealWhere: Prisma.DealWhereInput;
    },
  ): Promise<T[]> {
    const affected = candidates.filter((c) => c.serviceOverrides.length > 0);
    if (affected.length === 0) {
      return candidates;
    }

    const affectedBrandIds = [...new Set(affected.map((c) => c.brandId))];
    const searchLower = params.search?.toLowerCase();

    // Only branches whose brand/branch name/address doesn't already match `search` need service/deal/staff verification
    const searchVerifyBranches = searchLower
      ? affected.filter(
          (c) =>
            !c.brand.name.toLowerCase().includes(searchLower) &&
            !(c.name ?? '').toLowerCase().includes(searchLower) &&
            !c.addressLine.toLowerCase().includes(searchLower),
        )
      : [];
    const searchVerifyBrandIds = [...new Set(searchVerifyBranches.map((c) => c.brandId))];
    const searchVerifyBranchIds = searchVerifyBranches.map((c) => c.id);

    const [categoryServices, searchServices, searchDeals, searchStaffBranches] = await Promise.all([
      params.categoryId
        ? this.prisma.service.findMany({
            where: {
              brandId: { in: affectedBrandIds },
              isActive: true,
              OR: [
                { categoryId: params.categoryId },
                { subcategoryId: params.categoryId },
              ],
            },
            select: { id: true, brandId: true },
          })
        : Promise.resolve([]),
      params.search && searchVerifyBrandIds.length > 0
        ? this.prisma.service.findMany({
            where: {
              brandId: { in: searchVerifyBrandIds },
              isActive: true,
              name: { contains: params.search, mode: 'insensitive' },
            },
            select: { id: true, brandId: true },
          })
        : Promise.resolve([]),
      params.search && searchVerifyBrandIds.length > 0
        ? this.prisma.deal.findMany({
            where: {
              brandId: { in: searchVerifyBrandIds },
              ...params.activeDealWhere,
              name: { contains: params.search, mode: 'insensitive' },
            },
            select: {
              brandId: true,
              branches: { select: { branchId: true } },
            },
          })
        : Promise.resolve([]),
      params.search && searchVerifyBranchIds.length > 0
        ? this.prisma.staff.findMany({
            where: {
              branchId: { in: searchVerifyBranchIds },
              deletedAt: null,
              isOnline: true,
              OR: [
                { fullName: { contains: params.search, mode: 'insensitive' } },
                { title: { contains: params.search, mode: 'insensitive' } },
              ],
            },
            select: { branchId: true },
          })
        : Promise.resolve([]),
    ]);

    const categoryServiceIdsByBrand = new Map<string, string[]>();
    for (const s of categoryServices) {
      const list = categoryServiceIdsByBrand.get(s.brandId);
      if (list) list.push(s.id);
      else categoryServiceIdsByBrand.set(s.brandId, [s.id]);
    }

    const searchServiceIdsByBrand = new Map<string, string[]>();
    for (const s of searchServices) {
      const list = searchServiceIdsByBrand.get(s.brandId);
      if (list) list.push(s.id);
      else searchServiceIdsByBrand.set(s.brandId, [s.id]);
    }

    const searchDealsByBrand = new Map<string, Array<{ branches: Array<{ branchId: string }> }>>();
    for (const d of searchDeals) {
      const list = searchDealsByBrand.get(d.brandId);
      if (list) list.push(d);
      else searchDealsByBrand.set(d.brandId, [d]);
    }

    const staffMatchedBranchIds = new Set(searchStaffBranches.map((s) => s.branchId));

    return candidates.filter((branch) => {
      if (branch.serviceOverrides.length === 0) return true;
      const unavailableIds = new Set(branch.serviceOverrides.map((o) => o.serviceId));

      if (params.categoryId) {
        const brandCatServiceIds = categoryServiceIdsByBrand.get(branch.brandId) ?? [];
        const hasAvailableCategoryService = brandCatServiceIds.some(
          (sid) => !unavailableIds.has(sid),
        );
        if (!hasAvailableCategoryService) return false;
      }

      if (searchLower) {
        const nameOrAddressMatches =
          branch.brand.name.toLowerCase().includes(searchLower) ||
          (branch.name ?? '').toLowerCase().includes(searchLower) ||
          branch.addressLine.toLowerCase().includes(searchLower) ||
          staffMatchedBranchIds.has(branch.id);

        if (!nameOrAddressMatches) {
          const applicableDealMatches = (searchDealsByBrand.get(branch.brandId) ?? []).some(
            (d) =>
              d.branches.length === 0 || d.branches.some((db) => db.branchId === branch.id),
          );
          if (!applicableDealMatches) {
            const availableServiceMatches = (
              searchServiceIdsByBrand.get(branch.brandId) ?? []
            ).some((sid) => !unavailableIds.has(sid));
            if (!availableServiceMatches) return false;
          }
        }
      }

      return true;
    });
  }

  private async getMarketInsights(params: {
    cityId?: string;
    lat?: number;
    lng?: number;
    radiusKm: number;
    bbox?: GeoBoundingBox;
    now: Date;
  }): Promise<MarketInsights> {
    const hasGeo = params.lat !== undefined && params.lng !== undefined;
    const keyParts = ['salons:insights'];
    if (params.cityId) {
      keyParts.push(`city:${params.cityId}`);
    }
    if (hasGeo) {
      const radiusBucket =
        params.radiusKm <= 10
          ? 10
          : params.radiusKm <= 25
            ? 25
            : params.radiusKm <= 50
              ? 50
              : params.radiusKm <= 100
                ? 100
                : 200;
      keyParts.push(`geo:${params.lat!.toFixed(1)}:${params.lng!.toFixed(1)}:${radiusBucket}`);
    }
    if (keyParts.length === 1) {
      keyParts.push('global');
    }
    const cacheKey = keyParts.join(':');

    if (this.redis.isReady()) {
      try {
        const cached = await this.redis.getClient().get(cacheKey);
        if (cached) {
          return JSON.parse(cached) as MarketInsights;
        }
      } catch {
        // Best-effort cache read
      }
    }

    const areaWhere: Prisma.BranchWhereInput = {
      status: BranchStatus.APPROVED,
      ...(params.cityId ? { cityId: params.cityId } : {}),
      ...(params.bbox
        ? {
            latitude: { gte: params.bbox.minLat, lte: params.bbox.maxLat },
            longitude: { gte: params.bbox.minLng, lte: params.bbox.maxLng },
          }
        : {}),
    };

    const areaBranches = await this.prisma.branch.findMany({
      where: areaWhere,
      select: { id: true, brandId: true },
      take: INSIGHTS_BRANCH_CAP,
    });

    if (areaBranches.length === 0) {
      const empty: MarketInsights = {
        topCategory: null,
        activeDealsCount: 0,
        specialties: [],
      };
      await this.cacheMarketInsights(cacheKey, empty);
      return empty;
    }

    const brandBranchCount = new Map<string, number>();
    for (const b of areaBranches) {
      brandBranchCount.set(b.brandId, (brandBranchCount.get(b.brandId) ?? 0) + 1);
    }
    const uniqueBrandIds = [...brandBranchCount.keys()];
    const areaBranchIds = areaBranches.map((b) => b.id);
    const activeDealWhere = buildActiveDealWhere(params.now);

    const [activeDealsCount, services] = await Promise.all([
      this.prisma.deal.count({
        where: {
          brandId: { in: uniqueBrandIds },
          ...activeDealWhere,
          OR: [
            { branches: { none: {} } },
            { branches: { some: { branchId: { in: areaBranchIds } } } },
          ],
        },
      }),
      this.prisma.service.findMany({
        where: { brandId: { in: uniqueBrandIds }, isActive: true },
        distinct: ['brandId', 'categoryId'],
        select: {
          brandId: true,
          category: { select: { id: true, name: true, slug: true } },
        },
      }),
    ]);

    const categoryMap = new Map<
      string,
      { id: string; name: string; slug: string; brandIds: Set<string> }
    >();

    for (const s of services) {
      let entry = categoryMap.get(s.category.id);
      if (!entry) {
        entry = {
          id: s.category.id,
          name: s.category.name,
          slug: s.category.slug,
          brandIds: new Set<string>(),
        };
        categoryMap.set(s.category.id, entry);
      }
      entry.brandIds.add(s.brandId);
    }

    const specialties = [...categoryMap.values()]
      .map((entry) => {
        let salonsCount = 0;
        for (const bid of entry.brandIds) {
          salonsCount += brandBranchCount.get(bid) ?? 0;
        }
        return {
          id: entry.id,
          name: entry.name,
          slug: entry.slug,
          salonsCount,
        };
      })
      .sort((a, b) => b.salonsCount - a.salonsCount || a.name.localeCompare(b.name))
      .slice(0, 5);

    const insights: MarketInsights = {
      topCategory: specialties[0]
        ? { id: specialties[0].id, name: specialties[0].name, slug: specialties[0].slug }
        : null,
      activeDealsCount,
      specialties,
    };

    await this.cacheMarketInsights(cacheKey, insights);
    return insights;
  }

  private async cacheMarketInsights(cacheKey: string, insights: MarketInsights) {
    if (!this.redis.isReady()) return;
    try {
      await this.redis
        .getClient()
        .set(cacheKey, JSON.stringify(insights), 'EX', MARKET_INSIGHTS_TTL_SECONDS);
    } catch {
      // Best-effort cache write
    }
  }
}
