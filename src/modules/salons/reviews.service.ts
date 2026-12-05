import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { BranchStatus, Prisma, ReviewStatus, Role } from '@prisma/client';
import { mediaUrl } from '../../common/utils/media-url.util';
import { PrismaService } from '../../prisma/prisma.service';
import { AuthUser } from '../auth/interfaces/jwt-payload.interface';
import { CreateReviewDto } from './dto/create-review.dto';
import { ListBranchReviewsQueryDto } from './dto/list-branch-reviews-query.dto';
import { UpdateReviewDto } from './dto/update-review.dto';

const REVIEW_INCLUDE = {
  author: {
    select: {
      id: true,
      fullName: true,
      avatar: { select: { key: true } },
    },
  },
  service: {
    select: { id: true, name: true },
  },
  deal: {
    select: { id: true, name: true },
  },
} as const satisfies Prisma.ReviewInclude;

type ReviewWithDetails = Prisma.ReviewGetPayload<{ include: typeof REVIEW_INCLUDE }>;

@Injectable()
export class ReviewsService {
  constructor(private readonly prisma: PrismaService) {}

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

    try {
      const result = await this.prisma.$transaction(async (tx) => {
        const created = await tx.review.create({
          data: {
            branchId: branch.id,
            authorId: customerId,
            serviceId: dto.serviceId ?? null,
            dealId: dto.dealId ?? null,
            rating: dto.rating,
            comment: dto.comment,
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

    const result = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.review.update({
        where: { id: reviewId },
        data,
        include: REVIEW_INCLUDE,
      });

      const branchRating = await this.recomputeBranchRating(tx, existing.branchId);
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
      select: { id: true, branchId: true, authorId: true },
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
      return this.recomputeBranchRating(tx, existing.branchId);
    });

    return {
      message: 'Review deleted successfully',
      id: reviewId,
      branchSummary: branchRating,
    };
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

  private mapReview(row: ReviewWithDetails) {
    return {
      id: row.id,
      branchId: row.branchId,
      rating: row.rating,
      comment: row.comment,
      isVerifiedBooking: row.isVerifiedBooking,
      status: row.status,
      author: {
        id: row.author.id,
        fullName: row.author.fullName,
        avatarUrl: row.author.avatar ? mediaUrl(row.author.avatar.key) : null,
      },
      service: row.service,
      deal: row.deal,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }
}
