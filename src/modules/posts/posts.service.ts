import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import {
  BranchStatus,
  MediaPurpose,
  PostReportStatus,
  PostStatus,
  Prisma,
  Role,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { AuthUser } from '../auth/interfaces/jwt-payload.interface';
import { MediaService } from '../media/media.service';
import { haversineDistanceKm } from '../salons/geo.util';
import { CreatePostDto, PostMediaInputDto } from './dto/create-post.dto';
import { ListPostsQueryDto } from './dto/list-posts-query.dto';
import { ModeratePostDto } from './dto/moderate-post.dto';
import { ReportPostDto } from './dto/report-post.dto';
import { UpdatePostDto } from './dto/update-post.dto';
import { mapPostResponse, POST_INCLUDE, PostWithDetails } from './posts.mapper';

const VIEW_DEDUPE_TTL_SECONDS = 3600;

@Injectable()
export class PostsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly media: MediaService,
    private readonly redis: RedisService,
  ) {}

  computeTrendingScore(likes: number, saves: number, views: number, createdAt: Date): number {
    const ageHours = Math.max(0, (Date.now() - createdAt.getTime()) / 3_600_000);
    return Number(
      ((likes * 3 + saves * 5 + views * 0.2 + 1) / Math.pow(ageHours + 2, 1.3)).toFixed(6),
    );
  }

  async createPost(ownerId: string, dto: CreatePostDto) {
    const branch = await this.prisma.branch.findUnique({
      where: { id: dto.branchId },
      include: { brand: { select: { ownerId: true } } },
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

    await this.validateCategoryHierarchy(dto.categoryId, dto.subcategoryId ?? null);
    await this.validateServiceAndDeal(branch.brandId, dto.serviceId, dto.dealId);
    const linkedStaff = dto.staffId
      ? await this.validateStaff(branch.brandId, dto.staffId)
      : null;
    this.validateMediaInputs(dto.media);

    const now = new Date();
    const initialTrendingScore = this.computeTrendingScore(0, 0, 0, now);
    const resolvedStylistName = dto.taggedStylistName ?? linkedStaff?.fullName ?? null;
    const resolvedStylistRole = dto.taggedStylistRole ?? linkedStaff?.title ?? null;

    const createdId = await this.prisma.$transaction(async (tx) => {
      const post = await tx.post.create({
        data: {
          branchId: dto.branchId,
          authorId: ownerId,
          caption: dto.caption,
          categoryId: dto.categoryId,
          subcategoryId: dto.subcategoryId ?? null,
          serviceId: dto.serviceId ?? null,
          dealId: dto.dealId ?? null,
          staffId: dto.staffId ?? null,
          taggedStylistName: resolvedStylistName,
          taggedStylistRole: resolvedStylistRole,
          trendingScore: initialTrendingScore,
          createdAt: now,
        },
        select: { id: true },
      });

      const usedBy = `POST:${post.id}`;
      await this.claimPostMedia(tx, ownerId, usedBy, dto.media);

      await tx.postMedia.createMany({
        data: dto.media.map((item, idx) => ({
          postId: post.id,
          mediaId: item.mediaId,
          thumbnailId: item.thumbnailId ?? null,
          sortOrder: idx,
        })),
      });

      return post.id;
    });

    const fullPost = await this.prisma.post.findUniqueOrThrow({
      where: { id: createdId },
      include: POST_INCLUDE,
    });

    return mapPostResponse(fullPost, { viewerId: ownerId });
  }

  async listOwnerPosts(ownerId: string, query: ListPostsQueryDto) {
    const salonType = query.salonType ?? query.gender;
    const branchFilter: Prisma.BranchWhereInput = {
      ...(query.cityId ? { cityId: query.cityId } : {}),
      ...(salonType ? { type: salonType } : {}),
    };

    const where: Prisma.PostWhereInput = {
      authorId: ownerId,
      status: { not: PostStatus.REMOVED },
      ...(query.categoryId ? { categoryId: query.categoryId } : {}),
      ...(query.subcategoryId ? { subcategoryId: query.subcategoryId } : {}),
      ...(query.branchId ? { branchId: query.branchId } : {}),
      ...(Object.keys(branchFilter).length > 0 ? { branch: branchFilter } : {}),
      ...(query.serviceId ? { serviceId: query.serviceId } : {}),
      ...(query.dealId ? { dealId: query.dealId } : {}),
      ...(query.search ? { OR: this.buildSearchOr(query.search) } : {}),
    };

    return this.paginateAndMapPosts(where, [{ createdAt: 'desc' }], query.page, query.limit, ownerId);
  }

  async updatePost(ownerId: string, postId: string, dto: UpdatePostDto) {
    const existing = await this.prisma.post.findUnique({
      where: { id: postId },
      include: {
        branch: { include: { brand: { select: { ownerId: true } } } },
        media: true,
      },
    });

    if (!existing) {
      throw new NotFoundException({
        code: 'POST_NOT_FOUND',
        message: 'Post not found',
      });
    }
    if (existing.authorId !== ownerId && existing.branch.brand.ownerId !== ownerId) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'You do not have permission to edit this post',
      });
    }
    if (existing.status === PostStatus.REMOVED) {
      throw new BadRequestException({
        code: 'POST_REMOVED',
        message: 'Removed posts cannot be updated',
      });
    }

    const nextCategoryId = dto.categoryId ?? existing.categoryId;
    let nextSubcategoryId: string | null = existing.subcategoryId;

    if (dto.subcategoryId !== undefined) {
      nextSubcategoryId = dto.subcategoryId;
    } else if (dto.categoryId !== undefined && dto.categoryId !== existing.categoryId) {
      nextSubcategoryId = null;
    }

    if (dto.categoryId !== undefined || dto.subcategoryId !== undefined) {
      await this.validateCategoryHierarchy(nextCategoryId, nextSubcategoryId);
    }

    if (dto.serviceId !== undefined || dto.dealId !== undefined) {
      await this.validateServiceAndDeal(
        existing.branch.brandId,
        dto.serviceId ?? undefined,
        dto.dealId ?? undefined,
      );
    }

    const linkedStaff = dto.staffId
      ? await this.validateStaff(existing.branch.brandId, dto.staffId)
      : null;

    if (dto.media !== undefined) {
      this.validateMediaInputs(dto.media);
    }

    const nextStylistName =
      linkedStaff !== null
        ? (dto.taggedStylistName ?? linkedStaff.fullName)
        : dto.taggedStylistName;
    const nextStylistRole =
      linkedStaff !== null
        ? (dto.taggedStylistRole ?? linkedStaff.title)
        : dto.taggedStylistRole;

    const updateData: Prisma.PostUpdateInput = {
      ...(dto.caption !== undefined ? { caption: dto.caption } : {}),
      ...(dto.categoryId !== undefined ? { category: { connect: { id: nextCategoryId } } } : {}),
      ...(dto.subcategoryId !== undefined ||
      (dto.categoryId !== undefined && dto.categoryId !== existing.categoryId)
        ? nextSubcategoryId
          ? { subcategory: { connect: { id: nextSubcategoryId } } }
          : { subcategory: { disconnect: true } }
        : {}),
      ...(dto.serviceId !== undefined
        ? dto.serviceId
          ? { service: { connect: { id: dto.serviceId } } }
          : { service: { disconnect: true } }
        : {}),
      ...(dto.dealId !== undefined
        ? dto.dealId
          ? { deal: { connect: { id: dto.dealId } } }
          : { deal: { disconnect: true } }
        : {}),
      ...(dto.staffId !== undefined
        ? dto.staffId
          ? { staff: { connect: { id: dto.staffId } } }
          : { staff: { disconnect: true } }
        : {}),
      ...(nextStylistName !== undefined ? { taggedStylistName: nextStylistName } : {}),
      ...(nextStylistRole !== undefined ? { taggedStylistRole: nextStylistRole } : {}),
    };

    await this.prisma.$transaction(async (tx) => {
      if (dto.media !== undefined) {
        const usedBy = `POST:${existing.id}`;
        await this.claimPostMedia(tx, ownerId, usedBy, dto.media);

        const nextMediaIds = new Set<string>();
        for (const item of dto.media) {
          nextMediaIds.add(item.mediaId);
          if (item.thumbnailId) nextMediaIds.add(item.thumbnailId);
        }

        const removedIds: string[] = [];
        for (const oldItem of existing.media) {
          if (!nextMediaIds.has(oldItem.mediaId)) removedIds.push(oldItem.mediaId);
          if (oldItem.thumbnailId && !nextMediaIds.has(oldItem.thumbnailId)) {
            removedIds.push(oldItem.thumbnailId);
          }
        }

        await tx.postMedia.deleteMany({ where: { postId: existing.id } });
        await tx.postMedia.createMany({
          data: dto.media.map((item, idx) => ({
            postId: existing.id,
            mediaId: item.mediaId,
            thumbnailId: item.thumbnailId ?? null,
            sortOrder: idx,
          })),
        });

        if (removedIds.length) {
          await this.media.release(tx, removedIds);
        }
      }

      if (Object.keys(updateData).length > 0) {
        await tx.post.update({
          where: { id: existing.id },
          data: updateData,
        });
      }
    });

    const updated = await this.prisma.post.findUniqueOrThrow({
      where: { id: existing.id },
      include: POST_INCLUDE,
    });

    const [liked, saved] = await Promise.all([
      this.prisma.postLike.findUnique({
        where: { postId_userId: { postId: updated.id, userId: ownerId } },
        select: { postId: true },
      }),
      this.prisma.postSave.findUnique({
        where: { postId_userId: { postId: updated.id, userId: ownerId } },
        select: { postId: true },
      }),
    ]);

    return mapPostResponse(updated, {
      viewerId: ownerId,
      likedIds: liked ? new Set([updated.id]) : undefined,
      savedIds: saved ? new Set([updated.id]) : undefined,
    });
  }

  async deletePost(ownerId: string, postId: string) {
    const existing = await this.prisma.post.findUnique({
      where: { id: postId },
      include: {
        branch: { include: { brand: { select: { ownerId: true } } } },
        media: { select: { mediaId: true, thumbnailId: true } },
      },
    });

    if (!existing) {
      throw new NotFoundException({
        code: 'POST_NOT_FOUND',
        message: 'Post not found',
      });
    }
    if (existing.authorId !== ownerId && existing.branch.brand.ownerId !== ownerId) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'You do not have permission to delete this post',
      });
    }

    const mediaIdsToRelease: string[] = [];
    for (const item of existing.media) {
      mediaIdsToRelease.push(item.mediaId);
      if (item.thumbnailId) mediaIdsToRelease.push(item.thumbnailId);
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.post.delete({ where: { id: existing.id } });
      await this.media.release(tx, mediaIdsToRelease);
    });

    return { message: 'Post deleted successfully', id: existing.id };
  }

  async listExplore(query: ListPostsQueryDto, viewer?: AuthUser) {
    const hasLat = query.lat !== undefined;
    const hasLng = query.lng !== undefined;
    if (hasLat !== hasLng) {
      throw new BadRequestException({
        code: 'INVALID_COORDINATES',
        message: 'Both lat and lng must be provided together',
      });
    }

    const tab = query.tab ?? 'all';
    const hasGeo = hasLat && hasLng;
    const salonType = query.salonType ?? query.gender;

    if (tab === 'my') {
      if (!viewer) {
        throw new UnauthorizedException({
          code: 'UNAUTHORIZED',
          message: 'Authentication is required to view your posts',
        });
      }
      if (viewer.role !== Role.OWNER) {
        throw new ForbiddenException({
          code: 'OWNER_ONLY',
          message: 'Only salon owners can view the My Posts tab',
        });
      }

      const branchFilter: Prisma.BranchWhereInput = {
        ...(query.cityId ? { cityId: query.cityId } : {}),
        ...(salonType ? { type: salonType } : {}),
      };

      const where: Prisma.PostWhereInput = {
        authorId: viewer.id,
        status: { not: PostStatus.REMOVED },
        ...(query.categoryId ? { categoryId: query.categoryId } : {}),
        ...(query.subcategoryId ? { subcategoryId: query.subcategoryId } : {}),
        ...(query.branchId ? { branchId: query.branchId } : {}),
        ...(Object.keys(branchFilter).length > 0 ? { branch: branchFilter } : {}),
        ...(query.serviceId ? { serviceId: query.serviceId } : {}),
        ...(query.dealId ? { dealId: query.dealId } : {}),
        ...(query.search ? { OR: this.buildSearchOr(query.search) } : {}),
      };

      return this.paginateAndMapPosts(
        where,
        [{ createdAt: 'desc' }],
        query.page,
        query.limit,
        viewer.id,
        hasGeo ? { lat: query.lat!, lng: query.lng! } : undefined,
      );
    }

    const where: Prisma.PostWhereInput = {
      status: PostStatus.PUBLISHED,
      branch: {
        status: BranchStatus.APPROVED,
        ...(query.cityId ? { cityId: query.cityId } : {}),
        ...(salonType ? { type: salonType } : {}),
      },
      ...(query.categoryId ? { categoryId: query.categoryId } : {}),
      ...(query.subcategoryId ? { subcategoryId: query.subcategoryId } : {}),
      ...(query.branchId ? { branchId: query.branchId } : {}),
      ...(query.serviceId ? { serviceId: query.serviceId } : {}),
      ...(query.dealId ? { dealId: query.dealId } : {}),
      ...(query.search ? { OR: this.buildSearchOr(query.search) } : {}),
    };

    if (tab === 'discover' || (tab === 'all' && hasGeo)) {
      return this.listDiscoverFeed(where, query, viewer?.id);
    }

    const orderBy: Prisma.PostOrderByWithRelationInput[] =
      tab === 'trending'
        ? [{ trendingScore: 'desc' }, { createdAt: 'desc' }]
        : [{ createdAt: 'desc' }];

    return this.paginateAndMapPosts(
      where,
      orderBy,
      query.page,
      query.limit,
      viewer?.id,
      hasGeo ? { lat: query.lat!, lng: query.lng! } : undefined,
    );
  }

  private async listDiscoverFeed(
    where: Prisma.PostWhereInput,
    query: ListPostsQueryDto,
    viewerId?: string,
  ) {
    const hasGeo = query.lat !== undefined && query.lng !== undefined;
    const radiusKm = query.radiusKm ?? 25;
    const poolTake = Math.min(300, Math.max(100, (query.skip + query.limit) * 5));

    const [total, candidates] = await this.prisma.$transaction([
      this.prisma.post.count({ where }),
      this.prisma.post.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }],
        take: poolTake,
        include: POST_INCLUDE,
      }),
    ]);

    const nowMs = Date.now();
    const scored = candidates.map((post) => {
      const distanceKm =
        hasGeo && post.branch.latitude !== null && post.branch.longitude !== null
          ? haversineDistanceKm(query.lat!, query.lng!, post.branch.latitude, post.branch.longitude, 2)
          : null;

      const hoursSincePublished = Math.max(0, (nowMs - post.createdAt.getTime()) / 3_600_000);
      const baseScore =
        (post.likesCount * 2 + post.savesCount * 4 + post.viewsCount * 0.1 + 10) /
        Math.pow(hoursSincePublished + 2, 1.3);
      const proximityBoost =
        distanceKm !== null && distanceKm <= radiusKm
          ? 25 * (1 - distanceKm / (radiusKm * 1.25)) + 15
          : 0;

      return {
        post,
        distanceKm,
        totalScore: baseScore + proximityBoost,
      };
    });

    scored.sort((a, b) => {
      if (b.totalScore !== a.totalScore) return b.totalScore - a.totalScore;
      return b.post.createdAt.getTime() - a.post.createdAt.getTime();
    });

    const applyDiversity = !query.branchId && !query.search;
    const ranked = applyDiversity
      ? this.applyPerSalonDiversityCap(scored, query.limit)
      : scored;

    const pageSlice = ranked.slice(query.skip, query.skip + query.limit);
    const { likedIds, savedIds } = await this.batchViewerFlags(
      pageSlice.map((entry) => entry.post),
      viewerId,
    );

    return {
      total,
      page: query.page,
      limit: query.limit,
      totalPages: Math.ceil(total / query.limit),
      data: pageSlice.map((entry) =>
        mapPostResponse(entry.post, {
          viewerId,
          likedIds,
          savedIds,
          distanceKm: entry.distanceKm,
        }),
      ),
    };
  }

  /**
   * Greedily re-ranks candidates so within each page window (size `pageSize`),
   * no single `branchId` appears more than 2 times AND no 2 consecutive posts
   * belong to the same `branchId`. Gracefully falls back when diversity cannot
   * be satisfied (e.g. single-salon DB) so posts are never dropped.
   */
  private applyPerSalonDiversityCap<T extends { post: { branchId: string } }>(
    sortedCandidates: T[],
    pageSize: number,
  ): T[] {
    const remaining = [...sortedCandidates];
    const ranked: T[] = [];
    const effectivePageSize = Math.max(1, pageSize);
    let windowBranchCounts = new Map<string, number>();

    while (remaining.length > 0) {
      if (ranked.length % effectivePageSize === 0) {
        windowBranchCounts = new Map<string, number>();
      }

      const prevBranchId = ranked.length > 0 ? ranked[ranked.length - 1].post.branchId : null;

      let chosenIdx = remaining.findIndex((item) => {
        const branchId = item.post.branchId;
        return branchId !== prevBranchId && (windowBranchCounts.get(branchId) ?? 0) === 0;
      });

      if (chosenIdx === -1) {
        chosenIdx = remaining.findIndex((item) => {
          const branchId = item.post.branchId;
          return branchId !== prevBranchId && (windowBranchCounts.get(branchId) ?? 0) < 2;
        });
      }

      if (chosenIdx === -1) {
        chosenIdx = remaining.findIndex(
          (item) => (windowBranchCounts.get(item.post.branchId) ?? 0) < 2,
        );
      }

      if (chosenIdx === -1) {
        chosenIdx = remaining.findIndex((item) => item.post.branchId !== prevBranchId);
      }

      if (chosenIdx === -1) {
        chosenIdx = 0;
      }

      const [chosen] = remaining.splice(chosenIdx, 1);
      ranked.push(chosen);
      windowBranchCounts.set(
        chosen.post.branchId,
        (windowBranchCounts.get(chosen.post.branchId) ?? 0) + 1,
      );
    }

    return ranked;
  }

  async getPost(postId: string, viewer?: AuthUser, viewerIp?: string) {
    const post = await this.prisma.post.findUnique({
      where: { id: postId },
      include: POST_INCLUDE,
    });

    if (!post || post.status === PostStatus.REMOVED) {
      throw new NotFoundException({
        code: 'POST_NOT_FOUND',
        message: 'Post not found',
      });
    }

    const isPubliclyVisible =
      post.status === PostStatus.PUBLISHED && post.branch.status === BranchStatus.APPROVED;
    const isOwner =
      !!viewer && (post.authorId === viewer.id || post.branch.brand.ownerId === viewer.id);
    const isAdmin = viewer?.role === Role.ADMIN;

    if (!isPubliclyVisible && !isOwner && !isAdmin) {
      throw new NotFoundException({
        code: 'POST_NOT_FOUND',
        message: 'Post not found',
      });
    }

    let viewsCount = post.viewsCount;
    let trendingScore = post.trendingScore;

    if (isPubliclyVisible && !isOwner && !isAdmin) {
      const shouldIncrementView = await this.shouldCountView(
        post.id,
        viewer?.id ?? viewerIp ?? 'anon',
      );
      if (shouldIncrementView) {
        viewsCount = post.viewsCount + 1;
        trendingScore = this.computeTrendingScore(
          post.likesCount,
          post.savesCount,
          viewsCount,
          post.createdAt,
        );
        await this.prisma.post.update({
          where: { id: post.id },
          data: { viewsCount: { increment: 1 }, trendingScore },
        });
      }
    }

    let likedIds: Set<string> | undefined;
    let savedIds: Set<string> | undefined;

    if (viewer) {
      const [like, save] = await Promise.all([
        this.prisma.postLike.findUnique({
          where: { postId_userId: { postId: post.id, userId: viewer.id } },
          select: { postId: true },
        }),
        this.prisma.postSave.findUnique({
          where: { postId_userId: { postId: post.id, userId: viewer.id } },
          select: { postId: true },
        }),
      ]);
      if (like) likedIds = new Set([post.id]);
      if (save) savedIds = new Set([post.id]);
    }

    return mapPostResponse(
      { ...post, viewsCount, trendingScore },
      { viewerId: viewer?.id, likedIds, savedIds },
    );
  }

  async toggleLike(postId: string, userId: string) {
    const post = await this.prisma.post.findUnique({
      where: { id: postId },
      select: {
        id: true,
        status: true,
        authorId: true,
        likesCount: true,
        savesCount: true,
        viewsCount: true,
        createdAt: true,
        branch: { select: { status: true, brand: { select: { ownerId: true } } } },
      },
    });

    if (
      !post ||
      post.status !== PostStatus.PUBLISHED ||
      (post.branch.status !== BranchStatus.APPROVED &&
        post.authorId !== userId &&
        post.branch.brand.ownerId !== userId)
    ) {
      throw new NotFoundException({
        code: 'POST_NOT_FOUND',
        message: 'Post not found',
      });
    }

    try {
      return await this.prisma.$transaction(async (tx) => {
        const existing = await tx.postLike.findUnique({
          where: { postId_userId: { postId, userId } },
          select: { postId: true },
        });

        if (existing) {
          const deleted = await tx.postLike.deleteMany({ where: { postId, userId } });
          if (deleted.count === 0) {
            const current = await tx.post.findUniqueOrThrow({
              where: { id: postId },
              select: { likesCount: true },
            });
            return { postId, liked: false, likesCount: Math.max(0, current.likesCount) };
          }

          const updated = await tx.post.update({
            where: { id: postId },
            data: { likesCount: { decrement: 1 } },
            select: { likesCount: true, savesCount: true, viewsCount: true, createdAt: true },
          });
          const nextLikes = Math.max(0, updated.likesCount);
          const trendingScore = this.computeTrendingScore(
            nextLikes,
            updated.savesCount,
            updated.viewsCount,
            updated.createdAt,
          );
          await tx.post.update({
            where: { id: postId },
            data: {
              ...(updated.likesCount < 0 ? { likesCount: 0 } : {}),
              trendingScore,
            },
          });

          return { postId, liked: false, likesCount: nextLikes };
        }

        await tx.postLike.create({ data: { postId, userId } });
        const updated = await tx.post.update({
          where: { id: postId },
          data: { likesCount: { increment: 1 } },
          select: { likesCount: true, savesCount: true, viewsCount: true, createdAt: true },
        });
        const trendingScore = this.computeTrendingScore(
          updated.likesCount,
          updated.savesCount,
          updated.viewsCount,
          updated.createdAt,
        );
        await tx.post.update({
          where: { id: postId },
          data: { trendingScore },
        });

        return { postId, liked: true, likesCount: updated.likesCount };
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const current = await this.prisma.post.findUnique({
          where: { id: postId },
          select: { likesCount: true },
        });
        return { postId, liked: true, likesCount: Math.max(0, current?.likesCount ?? 0) };
      }
      throw err;
    }
  }

  async toggleSave(postId: string, userId: string) {
    const post = await this.prisma.post.findUnique({
      where: { id: postId },
      select: {
        id: true,
        status: true,
        authorId: true,
        likesCount: true,
        savesCount: true,
        viewsCount: true,
        createdAt: true,
        branch: { select: { status: true, brand: { select: { ownerId: true } } } },
      },
    });

    if (
      !post ||
      post.status !== PostStatus.PUBLISHED ||
      (post.branch.status !== BranchStatus.APPROVED &&
        post.authorId !== userId &&
        post.branch.brand.ownerId !== userId)
    ) {
      throw new NotFoundException({
        code: 'POST_NOT_FOUND',
        message: 'Post not found',
      });
    }

    try {
      return await this.prisma.$transaction(async (tx) => {
        const existing = await tx.postSave.findUnique({
          where: { postId_userId: { postId, userId } },
          select: { postId: true },
        });

        if (existing) {
          const deleted = await tx.postSave.deleteMany({ where: { postId, userId } });
          if (deleted.count === 0) {
            const current = await tx.post.findUniqueOrThrow({
              where: { id: postId },
              select: { savesCount: true },
            });
            return { postId, saved: false, savesCount: Math.max(0, current.savesCount) };
          }

          const updated = await tx.post.update({
            where: { id: postId },
            data: { savesCount: { decrement: 1 } },
            select: { likesCount: true, savesCount: true, viewsCount: true, createdAt: true },
          });
          const nextSaves = Math.max(0, updated.savesCount);
          const trendingScore = this.computeTrendingScore(
            updated.likesCount,
            nextSaves,
            updated.viewsCount,
            updated.createdAt,
          );
          await tx.post.update({
            where: { id: postId },
            data: {
              ...(updated.savesCount < 0 ? { savesCount: 0 } : {}),
              trendingScore,
            },
          });

          return { postId, saved: false, savesCount: nextSaves };
        }

        await tx.postSave.create({ data: { postId, userId } });
        const updated = await tx.post.update({
          where: { id: postId },
          data: { savesCount: { increment: 1 } },
          select: { likesCount: true, savesCount: true, viewsCount: true, createdAt: true },
        });
        const trendingScore = this.computeTrendingScore(
          updated.likesCount,
          updated.savesCount,
          updated.viewsCount,
          updated.createdAt,
        );
        await tx.post.update({
          where: { id: postId },
          data: { trendingScore },
        });

        return { postId, saved: true, savesCount: updated.savesCount };
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const current = await this.prisma.post.findUnique({
          where: { id: postId },
          select: { savesCount: true },
        });
        return { postId, saved: true, savesCount: Math.max(0, current?.savesCount ?? 0) };
      }
      throw err;
    }
  }

  async listSaved(userId: string, page = 1, limit = 10) {
    const skip = (page - 1) * limit;
    const where: Prisma.PostSaveWhereInput = {
      userId,
      post: {
        status: PostStatus.PUBLISHED,
        branch: { status: BranchStatus.APPROVED },
      },
    };

    const [total, rows] = await this.prisma.$transaction([
      this.prisma.postSave.count({ where }),
      this.prisma.postSave.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        include: { post: { include: POST_INCLUDE } },
      }),
    ]);

    const posts = rows.map((r) => r.post);
    const postIds = posts.map((p) => p.id);
    const likes = postIds.length
      ? await this.prisma.postLike.findMany({
          where: { userId, postId: { in: postIds } },
          select: { postId: true },
        })
      : [];

    const likedIds = new Set(likes.map((l) => l.postId));
    const savedIds = new Set(postIds);

    return {
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
      data: posts.map((post) => mapPostResponse(post, { viewerId: userId, likedIds, savedIds })),
    };
  }

  async listLiked(userId: string, page = 1, limit = 10) {
    const skip = (page - 1) * limit;
    const where: Prisma.PostLikeWhereInput = {
      userId,
      post: {
        status: PostStatus.PUBLISHED,
        branch: { status: BranchStatus.APPROVED },
      },
    };

    const [total, rows] = await this.prisma.$transaction([
      this.prisma.postLike.count({ where }),
      this.prisma.postLike.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        include: { post: { include: POST_INCLUDE } },
      }),
    ]);

    const posts = rows.map((r) => r.post);
    const postIds = posts.map((p) => p.id);
    const saves = postIds.length
      ? await this.prisma.postSave.findMany({
          where: { userId, postId: { in: postIds } },
          select: { postId: true },
        })
      : [];

    const likedIds = new Set(postIds);
    const savedIds = new Set(saves.map((s) => s.postId));

    return {
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
      data: posts.map((post) => mapPostResponse(post, { viewerId: userId, likedIds, savedIds })),
    };
  }

  async reportPost(postId: string, userId: string, dto: ReportPostDto) {
    const post = await this.prisma.post.findUnique({
      where: { id: postId },
      select: {
        id: true,
        status: true,
        authorId: true,
        branch: { select: { status: true, brand: { select: { ownerId: true } } } },
      },
    });

    if (!post || post.status !== PostStatus.PUBLISHED || post.branch.status !== BranchStatus.APPROVED) {
      throw new NotFoundException({
        code: 'POST_NOT_FOUND',
        message: 'Post not found',
      });
    }

    if (post.authorId === userId || post.branch.brand.ownerId === userId) {
      throw new BadRequestException({
        code: 'CANNOT_REPORT_OWN_POST',
        message: 'You cannot report your own post',
      });
    }

    try {
      const report = await this.prisma.$transaction(async (tx) => {
        const created = await tx.postReport.create({
          data: {
            postId,
            reporterId: userId,
            reason: dto.reason,
            details: dto.details ?? null,
          },
        });

        await tx.post.update({
          where: { id: postId },
          data: { reportsCount: { increment: 1 } },
        });

        return created;
      });

      return {
        id: report.id,
        postId: report.postId,
        reason: report.reason,
        details: report.details,
        status: report.status,
        createdAt: report.createdAt,
      };
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ConflictException({
          code: 'ALREADY_REPORTED',
          message: 'You have already reported this post',
        });
      }
      throw err;
    }
  }

  async listReported(page = 1, limit = 20) {
    const skip = (page - 1) * limit;
    const where: Prisma.PostWhereInput = {
      status: { not: PostStatus.REMOVED },
      reports: { some: { status: PostReportStatus.OPEN } },
    };

    const [total, posts] = await this.prisma.$transaction([
      this.prisma.post.count({ where }),
      this.prisma.post.findMany({
        where,
        orderBy: [{ reportsCount: 'desc' }, { updatedAt: 'desc' }],
        skip,
        take: limit,
        include: {
          ...POST_INCLUDE,
          _count: {
            select: {
              reports: { where: { status: PostReportStatus.OPEN } },
            },
          },
          reports: {
            orderBy: { createdAt: 'desc' },
            take: 50,
            include: {
              reporter: { select: { id: true, fullName: true, email: true } },
            },
          },
        },
      }),
    ]);

    return {
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
      data: posts.map((post) => ({
        ...mapPostResponse(post),
        reportsCount: post.reportsCount,
        openReportsCount: post._count.reports,
        moderatedAt: post.moderatedAt,
        reports: post.reports.map((r) => ({
          id: r.id,
          reason: r.reason,
          details: r.details,
          status: r.status,
          reporter: r.reporter,
          reviewedAt: r.reviewedAt,
          createdAt: r.createdAt,
        })),
      })),
    };
  }

  async moderatePost(postId: string, adminId: string, dto: ModeratePostDto) {
    const post = await this.prisma.post.findUnique({
      where: { id: postId },
      include: { media: { select: { mediaId: true, thumbnailId: true } } },
    });

    if (!post) {
      throw new NotFoundException({
        code: 'POST_NOT_FOUND',
        message: 'Post not found',
      });
    }

    if (post.status === PostStatus.REMOVED) {
      throw new BadRequestException({
        code: 'POST_ALREADY_REMOVED',
        message: 'Permanently removed posts cannot be modified or restored',
      });
    }

    const now = new Date();

    const updated = await this.prisma.$transaction(async (tx) => {
      switch (dto.action) {
        case 'HIDE': {
          await tx.postReport.updateMany({
            where: { postId, status: PostReportStatus.OPEN },
            data: { status: PostReportStatus.REVIEWED, reviewedById: adminId, reviewedAt: now },
          });
          return tx.post.update({
            where: { id: postId },
            data: {
              status: PostStatus.HIDDEN,
              hiddenReason: dto.reason ?? null,
              moderatedById: adminId,
              moderatedAt: now,
            },
          });
        }
        case 'RESTORE': {
          return tx.post.update({
            where: { id: postId },
            data: {
              status: PostStatus.PUBLISHED,
              hiddenReason: null,
              moderatedById: adminId,
              moderatedAt: now,
            },
          });
        }
        case 'REMOVE': {
          const mediaIdsToRelease: string[] = [];
          for (const item of post.media) {
            mediaIdsToRelease.push(item.mediaId);
            if (item.thumbnailId) mediaIdsToRelease.push(item.thumbnailId);
          }

          await tx.postMedia.deleteMany({ where: { postId } });
          await this.media.release(tx, mediaIdsToRelease);
          await tx.postReport.updateMany({
            where: { postId, status: PostReportStatus.OPEN },
            data: { status: PostReportStatus.REVIEWED, reviewedById: adminId, reviewedAt: now },
          });

          return tx.post.update({
            where: { id: postId },
            data: {
              status: PostStatus.REMOVED,
              hiddenReason: dto.reason ?? null,
              moderatedById: adminId,
              moderatedAt: now,
            },
          });
        }
        case 'DISMISS_REPORTS': {
          await tx.postReport.updateMany({
            where: { postId, status: PostReportStatus.OPEN },
            data: { status: PostReportStatus.DISMISSED, reviewedById: adminId, reviewedAt: now },
          });
          return tx.post.update({
            where: { id: postId },
            data: {
              moderatedById: adminId,
              moderatedAt: now,
            },
          });
        }
      }
    });

    return {
      postId: updated.id,
      action: dto.action,
      status: updated.status,
      hiddenReason: updated.hiddenReason,
      moderatedAt: updated.moderatedAt,
    };
  }

  private async validateServiceAndDeal(brandId: string, serviceId?: string, dealId?: string) {
    if (serviceId) {
      const service = await this.prisma.service.findUnique({
        where: { id: serviceId },
        select: { id: true, brandId: true },
      });
      if (!service || service.brandId !== brandId) {
        throw new BadRequestException({
          code: 'INVALID_SERVICE',
          message: 'serviceId must reference a service belonging to the same salon brand',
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
          message: 'dealId must reference a deal belonging to the same salon brand',
        });
      }
    }
  }

  private async validateStaff(brandId: string, staffId: string) {
    const staff = await this.prisma.staff.findUnique({
      where: { id: staffId },
      select: { id: true, brandId: true, fullName: true, title: true, deletedAt: true },
    });

    if (!staff || staff.deletedAt !== null || staff.brandId !== brandId) {
      throw new BadRequestException({
        code: 'INVALID_STAFF',
        message: 'Selected staff member is invalid',
      });
    }

    return staff;
  }

  private async validateCategoryHierarchy(categoryId: string, subcategoryId: string | null) {
    const category = await this.prisma.serviceCategory.findUnique({
      where: { id: categoryId },
      select: { id: true, isActive: true, parentId: true },
    });

    if (!category || !category.isActive || category.parentId !== null) {
      throw new BadRequestException({
        code: 'INVALID_CATEGORY',
        message: 'categoryId must reference an active top-level service category',
      });
    }

    if (subcategoryId) {
      const subcategory = await this.prisma.serviceCategory.findUnique({
        where: { id: subcategoryId },
        select: { id: true, isActive: true, parentId: true },
      });

      if (!subcategory || !subcategory.isActive || subcategory.parentId !== categoryId) {
        throw new BadRequestException({
          code: 'INVALID_SUBCATEGORY',
          message: 'subcategoryId must reference an active subcategory belonging to categoryId',
        });
      }
    }
  }

  private validateMediaInputs(media: PostMediaInputDto[]) {
    const mediaIds = new Set<string>();
    const thumbnailIds = new Set<string>();

    for (const item of media) {
      if (mediaIds.has(item.mediaId) || thumbnailIds.has(item.mediaId)) {
        throw new BadRequestException({
          code: 'DUPLICATE_MEDIA',
          message: 'Duplicate mediaId values are not allowed in a single post',
        });
      }
      mediaIds.add(item.mediaId);

      if (item.thumbnailId) {
        if (thumbnailIds.has(item.thumbnailId) || mediaIds.has(item.thumbnailId)) {
          throw new BadRequestException({
            code: 'DUPLICATE_MEDIA',
            message: 'Duplicate or conflicting thumbnailId values are not allowed',
          });
        }
        thumbnailIds.add(item.thumbnailId);
      }
    }
  }

  private async claimPostMedia(
    tx: Prisma.TransactionClient,
    ownerId: string,
    usedBy: string,
    mediaInputs: PostMediaInputDto[],
  ) {
    const mediaIds = mediaInputs.map((m) => m.mediaId);
    const claimedMedia = await this.media.claim(tx, {
      ids: mediaIds,
      ownerId,
      purpose: [MediaPurpose.POST_IMAGE, MediaPurpose.POST_VIDEO],
      usedBy,
    });

    const mediaMap = new Map(claimedMedia.map((a) => [a.id, a]));
    const thumbnailIds: string[] = [];

    for (const item of mediaInputs) {
      if (item.thumbnailId) {
        const paired = mediaMap.get(item.mediaId);
        if (!paired || paired.purpose !== MediaPurpose.POST_VIDEO) {
          throw new BadRequestException({
            code: 'INVALID_THUMBNAIL',
            message: 'Thumbnails can only be attached to POST_VIDEO media assets',
          });
        }
        thumbnailIds.push(item.thumbnailId);
      }
    }

    if (thumbnailIds.length) {
      await this.media.claim(tx, {
        ids: thumbnailIds,
        ownerId,
        purpose: MediaPurpose.VIDEO_THUMBNAIL,
        usedBy,
      });
    }
  }

  private buildSearchOr(search: string): Prisma.PostWhereInput[] {
    return [
      { caption: { contains: search, mode: 'insensitive' } },
      { taggedStylistName: { contains: search, mode: 'insensitive' } },
      { staff: { fullName: { contains: search, mode: 'insensitive' } } },
      { branch: { name: { contains: search, mode: 'insensitive' } } },
      { branch: { addressLine: { contains: search, mode: 'insensitive' } } },
      { branch: { brand: { name: { contains: search, mode: 'insensitive' } } } },
      { category: { name: { contains: search, mode: 'insensitive' } } },
      { subcategory: { name: { contains: search, mode: 'insensitive' } } },
    ];
  }

  private async paginateAndMapPosts(
    where: Prisma.PostWhereInput,
    orderBy: Prisma.PostOrderByWithRelationInput[],
    page: number,
    limit: number,
    viewerId?: string,
    viewerCoords?: { lat: number; lng: number },
  ) {
    const skip = (page - 1) * limit;

    const [total, posts] = await this.prisma.$transaction([
      this.prisma.post.count({ where }),
      this.prisma.post.findMany({
        where,
        orderBy,
        skip,
        take: limit,
        include: POST_INCLUDE,
      }),
    ]);

    const { likedIds, savedIds } = await this.batchViewerFlags(posts, viewerId);

    return {
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
      data: posts.map((post) => {
        const distanceKm =
          viewerCoords && post.branch.latitude !== null && post.branch.longitude !== null
            ? haversineDistanceKm(
                viewerCoords.lat,
                viewerCoords.lng,
                post.branch.latitude,
                post.branch.longitude,
                2,
              )
            : null;
        return mapPostResponse(post, { viewerId, likedIds, savedIds, distanceKm });
      }),
    };
  }

  private async batchViewerFlags(posts: PostWithDetails[], viewerId?: string) {
    if (!viewerId || !posts.length) {
      return { likedIds: undefined, savedIds: undefined };
    }

    const postIds = posts.map((p) => p.id);
    const [likes, saves] = await Promise.all([
      this.prisma.postLike.findMany({
        where: { userId: viewerId, postId: { in: postIds } },
        select: { postId: true },
      }),
      this.prisma.postSave.findMany({
        where: { userId: viewerId, postId: { in: postIds } },
        select: { postId: true },
      }),
    ]);

    return {
      likedIds: new Set(likes.map((l) => l.postId)),
      savedIds: new Set(saves.map((s) => s.postId)),
    };
  }

  private async shouldCountView(postId: string, viewerKey: string): Promise<boolean> {
    if (!this.redis.isReady()) return true;
    try {
      const key = `post:view:${postId}:${viewerKey}`;
      const setResult = await this.redis
        .getClient()
        .set(key, '1', 'EX', VIEW_DEDUPE_TTL_SECONDS, 'NX');
      return setResult === 'OK';
    } catch {
      return true;
    }
  }
}
