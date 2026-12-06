import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  BranchStatus,
  MediaPurpose,
  PostStatus,
  Prisma,
  ReviewStatus,
  Role,
  Weekday,
} from '@prisma/client';
import { mediaUrl } from '../../common/utils/media-url.util';
import { formatMinutesToTime } from '../../common/utils/time.util';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { AuthUser } from '../auth/interfaces/jwt-payload.interface';
import {
  buildActiveDealWhere,
  buildBranchDealWhere,
  computeDiscountedPrice,
  formatDealSummary,
} from '../catalog/catalog.util';
import { ExploreSalonsQueryDto } from './dto/explore-salons-query.dto';
import { ListBranchDealsQueryDto } from './dto/list-branch-deals-query.dto';
import { ListBranchServicesQueryDto } from './dto/list-branch-services-query.dto';
import { computeBoundingBox, GeoBoundingBox, haversineDistanceKm } from './geo.util';

const MARKET_INSIGHTS_TTL_SECONDS = 60;
const GEO_CANDIDATE_CAP = 2000;
const INSIGHTS_BRANCH_CAP = 1000;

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
          { brand: { name: { contains: query.search, mode: 'insensitive' } } },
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

    const where: Prisma.BranchWhereInput = {
      status: BranchStatus.APPROVED,
      ...(query.cityId ? { cityId: query.cityId } : {}),
      ...(query.type ? { type: query.type } : {}),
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
          latitude: true,
          longitude: true,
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
        effectiveSort === 'popular'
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

    // Batch-fetch services & deals for all brands on this page (zero N+1)
    const uniqueBrandIds = [...new Set(orderedBranches.map((b) => b.brandId))];
    const [brandServices, brandDeals, marketInsights] = await Promise.all([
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
      insightsPromise,
    ]);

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
        type: branch.type,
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
          service: { select: { id: true, name: true } },
          deal: { select: { id: true, name: true } },
        },
      }),
      this.prisma.review.count({ where: reviewsWhere }),
    ]);

    let likedPostIds = new Set<string>();
    if (viewer && recentPostsRows.length > 0) {
      const likes = await this.prisma.postLike.findMany({
        where: { userId: viewer.id, postId: { in: recentPostsRows.map((p) => p.id) } },
        select: { postId: true },
      });
      likedPostIds = new Set(likes.map((l) => l.postId));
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
      rating: r.rating,
      comment: r.comment,
      isVerifiedBooking: r.isVerifiedBooking,
      ownerReply: r.ownerReply,
      ownerRepliedAt: r.ownerRepliedAt,
      createdAt: r.createdAt,
      author: {
        id: r.author.id,
        fullName: r.author.fullName,
        avatarUrl: r.author.avatar ? mediaUrl(r.author.avatar.key) : null,
      },
      service: r.service,
      deal: r.deal,
    }));

    return {
      branch: {
        id: branch.id,
        brandId: branch.brandId,
        name: branch.name,
        displayName,
        bio: branch.brand.bio,
        type: branch.type,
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

    // Only branches whose brand/branch name doesn't already match `search` need service/deal verification
    const searchVerifyBranches = searchLower
      ? affected.filter(
          (c) =>
            !c.brand.name.toLowerCase().includes(searchLower) &&
            !(c.name ?? '').toLowerCase().includes(searchLower),
        )
      : [];
    const searchVerifyBrandIds = [...new Set(searchVerifyBranches.map((c) => c.brandId))];

    const [categoryServices, searchServices, searchDeals] = await Promise.all([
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
        const nameMatches =
          branch.brand.name.toLowerCase().includes(searchLower) ||
          (branch.name ?? '').toLowerCase().includes(searchLower);

        if (!nameMatches) {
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
