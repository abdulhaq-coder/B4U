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
  NotificationType,
  Prisma,
  ReviewStatus,
  Role,
} from '@prisma/client';
import { mediaUrl } from '../../common/utils/media-url.util';
import { PrismaService } from '../../prisma/prisma.service';
import { AuthUser } from '../auth/interfaces/jwt-payload.interface';
import { NotificationsService } from '../notifications/notifications.service';
import { formatBranchDisplayName } from '../staff/staff.mapper';
import { CreateReviewDto } from './dto/create-review.dto';
import { ListBranchReviewsQueryDto } from './dto/list-branch-reviews-query.dto';
import { ListOwnerReviewsQueryDto } from './dto/list-owner-reviews-query.dto';
import { ReplyReviewDto } from './dto/reply-review.dto';
import { UpdateReviewDto } from './dto/update-review.dto';

const REVIEW_INCLUDE = {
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
} as const satisfies Prisma.ReviewInclude;

type ReviewWithDetails = Prisma.ReviewGetPayload<{ include: typeof REVIEW_INCLUDE }>;

const OWNER_REVIEW_INCLUDE = {
  ...REVIEW_INCLUDE,
  branch: {
    select: {
      id: true,
      name: true,
      brand: { select: { name: true } },
    },
  },
} as const satisfies Prisma.ReviewInclude;

@Injectable()
export class ReviewsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
  ) {}

  async listBranchReviews(branchId: string, query: ListBranchReviewsQueryDto) {
    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
      select: { id: true, status: true, ratingAvg: true, reviewsCount: true },
    });

    if (!branch || branch.status !== BranchStatus.APPROVED) {
      throw new NotFoundException({
        code: 'SALON_NOT_FOUND',
        message: 'Salon branch not found',
      });
    }

    const where: Prisma.ReviewWhereInput = {
      branchId,
      status: ReviewStatus.PUBLISHED,
      ...(query.serviceId ? { serviceId: query.serviceId } : {}),
      ...(query.dealId ? { dealId: query.dealId } : {}),
      ...(query.rating !== undefined ? { rating: query.rating } : {}),
    };

    const orderBy: Prisma.ReviewOrderByWithRelationInput[] =
      query.sort === 'highest'
        ? [{ rating: 'desc' }, { createdAt: 'desc' }]
        : query.sort === 'lowest'
          ? [{ rating: 'asc' }, { createdAt: 'desc' }]
          : [{ createdAt: 'desc' }];

    const [total, rows, grouped] = await Promise.all([
      this.prisma.review.count({ where }),
      this.prisma.review.findMany({
        where,
        orderBy,
        skip: query.skip,
        take: query.limit,
        include: REVIEW_INCLUDE,
      }),
      this.prisma.review.groupBy({
        by: ['rating'],
        where: { branchId, status: ReviewStatus.PUBLISHED },
        _count: { _all: true },
      }),
    ]);

    const breakdown: Record<1 | 2 | 3 | 4 | 5, number> = {
      1: 0,
      2: 0,
      3: 0,
      4: 0,
      5: 0,
    };
    for (const bucket of grouped) {
      if (bucket.rating >= 1 && bucket.rating <= 5) {
        breakdown[bucket.rating as 1 | 2 | 3 | 4 | 5] = bucket._count._all;
      }
    }

    return {
      total,
      page: query.page,
      limit: query.limit,
      totalPages: Math.ceil(total / query.limit),
      summary: {
        ratingAvg: branch.ratingAvg,
        reviewsCount: branch.reviewsCount,
        breakdown,
      },
      data: rows.map((row) => this.mapReview(row)),
    };
  }

  async createReview(branchId: string, customerId: string, dto: CreateReviewDto) {
    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
      select: { id: true, brandId: true, status: true },
    });

    if (!branch || branch.status !== BranchStatus.APPROVED) {
      throw new NotFoundException({
        code: 'SALON_NOT_FOUND',
        message: 'Salon branch not found',
      });
    }

    await this.validateServiceAndDeal(branch.brandId, dto.serviceId, dto.dealId);

    const hasCompletedBooking =
      (await this.prisma.booking.count({
        where: {
          branchId: branch.id,
          customerId,
          status: BookingStatus.COMPLETED,
        },
      })) > 0;

    try {
      const result = await this.prisma.$transaction(async (tx) => {
        // Row-lock the customer row so concurrent standalone reviews for the same branch cannot race
        await tx.$queryRaw`SELECT "id" FROM "users" WHERE "id" = ${customerId} FOR UPDATE`;

        const existingStandalone = await tx.review.findFirst({
          where: {
            branchId: branch.id,
            authorId: customerId,
            bookingId: null,
          },
          select: { id: true },
        });

        if (existingStandalone) {
          throw new ConflictException({
            code: 'REVIEW_ALREADY_EXISTS',
            message: 'You have already reviewed this salon branch. You can update your review instead.',
          });
        }

        const created = await tx.review.create({
          data: {
            branchId: branch.id,
            authorId: customerId,
            serviceId: dto.serviceId ?? null,
            dealId: dto.dealId ?? null,
            rating: dto.rating,
            comment: dto.comment,
            isVerifiedBooking: hasCompletedBooking,
          },
          include: REVIEW_INCLUDE,
        });

        const branchRating = await this.recomputeBranchRating(tx, branch.id);
        return { review: created, branchRating };
      });

      return {
        ...this.mapReview(result.review),
        branchSummary: result.branchRating,
      };
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ConflictException({
          code: 'REVIEW_ALREADY_EXISTS',
          message: 'You have already reviewed this salon branch. You can update your review instead.',
        });
      }
      throw err;
    }
  }

  async updateReview(reviewId: string, customerId: string, dto: UpdateReviewDto) {
    const existing = await this.prisma.review.findUnique({
      where: { id: reviewId },
      include: {
        branch: { select: { id: true, brandId: true } },
      },
    });

    if (!existing) {
      throw new NotFoundException({
        code: 'REVIEW_NOT_FOUND',
        message: 'Review not found',
      });
    }
    if (existing.authorId !== customerId) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'You can only edit your own review',
      });
    }

    if (dto.serviceId !== undefined || dto.dealId !== undefined) {
      await this.validateServiceAndDeal(
        existing.branch.brandId,
        dto.serviceId ?? undefined,
        dto.dealId ?? undefined,
      );
    }

    const data: Prisma.ReviewUncheckedUpdateInput = {};
    if (dto.rating !== undefined) data.rating = dto.rating;
    if (dto.comment !== undefined) data.comment = dto.comment;
    if (dto.serviceId !== undefined) data.serviceId = dto.serviceId;
    if (dto.dealId !== undefined) data.dealId = dto.dealId;
    if (existing.staffId) {
      if (dto.staffRating !== undefined) data.staffRating = dto.staffRating;
      if (dto.staffComment !== undefined) {
        data.staffComment = dto.staffComment ? dto.staffComment : null;
      }
    }

    const result = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.review.update({
        where: { id: reviewId },
        data,
        include: REVIEW_INCLUDE,
      });

      const branchRating = await this.recomputeBranchRating(tx, existing.branchId);
      if (existing.staffId) {
        await this.recomputeStaffRating(tx, existing.staffId);
      }
      return { review: updated, branchRating };
    });

    return {
      ...this.mapReview(result.review),
      branchSummary: result.branchRating,
    };
  }

  async deleteReview(reviewId: string, user: AuthUser) {
    const existing = await this.prisma.review.findUnique({
      where: { id: reviewId },
      select: { id: true, branchId: true, authorId: true, staffId: true },
    });

    if (!existing) {
      throw new NotFoundException({
        code: 'REVIEW_NOT_FOUND',
        message: 'Review not found',
      });
    }
    if (user.role !== Role.ADMIN && existing.authorId !== user.id) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'You do not have permission to delete this review',
      });
    }

    const branchRating = await this.prisma.$transaction(async (tx) => {
      await tx.review.delete({ where: { id: reviewId } });
      const rating = await this.recomputeBranchRating(tx, existing.branchId);
      if (existing.staffId) {
        await this.recomputeStaffRating(tx, existing.staffId);
      }
      return rating;
    });

    return {
      message: 'Review deleted successfully',
      id: reviewId,
      branchSummary: branchRating,
    };
  }

  // ---------------------------------------------------------------------------
  // Owner Reviews & Replies
  // ---------------------------------------------------------------------------

  async listOwnerReviews(ownerId: string, query: ListOwnerReviewsQueryDto) {
    const brand = await this.prisma.brand.findUnique({
      where: { ownerId },
      select: { id: true },
    });

    if (!brand) {
      return {
        summary: { total: 0, unrepliedCount: 0, avgRating: 0 },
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

    const scopeWhere: Prisma.ReviewWhereInput = {
      status: ReviewStatus.PUBLISHED,
      branch: { brandId: brand.id },
      ...(query.branchId ? { branchId: query.branchId } : {}),
    };

    const where: Prisma.ReviewWhereInput = {
      ...scopeWhere,
      ...(query.rating !== undefined ? { rating: query.rating } : {}),
      ...(query.replied === 'replied'
        ? { ownerReply: { not: null } }
        : query.replied === 'unreplied'
          ? { ownerReply: null }
          : {}),
    };

    const [summaryAgg, unrepliedCount, total, rows] = await Promise.all([
      this.prisma.review.aggregate({
        where: scopeWhere,
        _count: { _all: true },
        _avg: { rating: true },
      }),
      this.prisma.review.count({
        where: { ...scopeWhere, ownerReply: null },
      }),
      this.prisma.review.count({ where }),
      this.prisma.review.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }],
        skip: query.skip,
        take: query.limit,
        include: OWNER_REVIEW_INCLUDE,
      }),
    ]);

    const avgRating = summaryAgg._avg.rating
      ? Math.round(summaryAgg._avg.rating * 100) / 100
      : 0;

    return {
      summary: {
        total: summaryAgg._count._all,
        unrepliedCount,
        avgRating,
      },
      total,
      page: query.page,
      limit: query.limit,
      totalPages: Math.ceil(total / query.limit),
      data: rows.map((row) => ({
        ...this.mapReview(row),
        branch: {
          id: row.branch.id,
          name: row.branch.name,
          displayName: formatBranchDisplayName(row.branch.brand.name, row.branch.name),
        },
      })),
    };
  }

  async replyToReview(ownerId: string, reviewId: string, dto: ReplyReviewDto) {
    const existing = await this.prisma.review.findUnique({
      where: { id: reviewId },
      select: {
        id: true,
        branchId: true,
        authorId: true,
        branch: {
          select: {
            id: true,
            name: true,
            brand: { select: { name: true, ownerId: true } },
          },
        },
      },
    });

    if (!existing) {
      throw new NotFoundException({
        code: 'REVIEW_NOT_FOUND',
        message: 'Review not found',
      });
    }
    if (existing.branch.brand.ownerId !== ownerId) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'You do not own this review',
      });
    }

    const updated = await this.prisma.review.update({
      where: { id: reviewId },
      data: {
        ownerReply: dto.reply,
        ownerRepliedAt: new Date(),
        ownerRepliedById: ownerId,
      },
      include: REVIEW_INCLUDE,
    });

    const salonName = formatBranchDisplayName(existing.branch.brand.name, existing.branch.name);
    const snippet = dto.reply.length > 120 ? `${dto.reply.slice(0, 120)}...` : dto.reply;
    await this.notifications.notify({
      userId: existing.authorId,
      type: NotificationType.REVIEW_REPLIED,
      title: 'Salon Replied to Your Review',
      body: `${salonName} replied to your review: "${snippet}"`,
      data: {
        reviewId: updated.id,
        branchId: existing.branchId,
      },
    });

    return this.mapReview(updated);
  }

  async deleteReviewReply(ownerId: string, reviewId: string) {
    const existing = await this.prisma.review.findUnique({
      where: { id: reviewId },
      select: {
        id: true,
        branch: { select: { brand: { select: { ownerId: true } } } },
      },
    });

    if (!existing) {
      throw new NotFoundException({
        code: 'REVIEW_NOT_FOUND',
        message: 'Review not found',
      });
    }
    if (existing.branch.brand.ownerId !== ownerId) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'You do not own this review',
      });
    }

    const updated = await this.prisma.review.update({
      where: { id: reviewId },
      data: {
        ownerReply: null,
        ownerRepliedAt: null,
        ownerRepliedById: null,
      },
      include: REVIEW_INCLUDE,
    });

    return this.mapReview(updated);
  }

  // ---------------------------------------------------------------------------
  // Private Helpers
  // ---------------------------------------------------------------------------

  private async validateServiceAndDeal(brandId: string, serviceId?: string, dealId?: string) {
    if (serviceId) {
      const service = await this.prisma.service.findUnique({
        where: { id: serviceId },
        select: { id: true, brandId: true },
      });
      if (!service || service.brandId !== brandId) {
        throw new BadRequestException({
          code: 'INVALID_SERVICE',
          message: 'serviceId must reference a service belonging to this salon brand',
        });
      }
    }

    if (dealId) {
      const deal = await this.prisma.deal.findUnique({
        where: { id: dealId },
        select: { id: true, brandId: true },
      });
      if (!deal || deal.brandId !== brandId) {
        throw new BadRequestException({
          code: 'INVALID_DEAL',
          message: 'dealId must reference a deal belonging to this salon brand',
        });
      }
    }
  }

  private async recomputeBranchRating(tx: Prisma.TransactionClient, branchId: string) {
    const agg = await tx.review.aggregate({
      where: { branchId, status: ReviewStatus.PUBLISHED },
      _avg: { rating: true },
      _count: { _all: true },
    });

    const ratingAvg = agg._avg.rating ? Math.round(agg._avg.rating * 100) / 100 : 0;
    const reviewsCount = agg._count._all;

    await tx.branch.update({
      where: { id: branchId },
      data: { ratingAvg, reviewsCount },
    });

    return { ratingAvg, reviewsCount };
  }

  private async recomputeStaffRating(tx: Prisma.TransactionClient, staffId: string) {
    const agg = await tx.review.aggregate({
      where: {
        staffId,
        status: ReviewStatus.PUBLISHED,
        staffRating: { not: null },
      },
      _avg: { staffRating: true },
      _count: { _all: true },
    });

    const ratingAvg = agg._avg.staffRating ? Math.round(agg._avg.staffRating * 100) / 100 : 0;
    const reviewsCount = agg._count._all;

    await tx.staff.update({
      where: { id: staffId },
      data: { ratingAvg, reviewsCount },
    });

    return { ratingAvg, reviewsCount };
  }

  private mapReview(row: ReviewWithDetails) {
    return {
      id: row.id,
      bookingId: row.bookingId,
      branchId: row.branchId,
      rating: row.rating,
      comment: row.comment,
      staffId: row.staffId,
      staffRating: row.staffRating,
      staffComment: row.staffComment,
      isVerifiedBooking: row.isVerifiedBooking,
      status: row.status,
      ownerReply: row.ownerReply,
      ownerRepliedAt: row.ownerRepliedAt,
      author: {
        id: row.author.id,
        fullName: row.author.fullName,
        avatarUrl: row.author.avatar ? mediaUrl(row.author.avatar.key) : null,
      },
      staff: row.staff,
      service: row.service,
      deal: row.deal,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }
}
